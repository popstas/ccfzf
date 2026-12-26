"""Движок службы состояния: проход блока python из `ccfzf` только по изменению входов.

Второй реализации расчёта нет: блок исполняется целиком в свежем пространстве имён, как в
`tests/harness.py::run`, и его кэши «на процесс» сбрасываются сами. Между проходами живёт `Files` -
память файлов. Блок получает её переменной `FILES` и берёт оттуда `open`, `os`, `glob` и `json`,
поэтому входы прохода движок узнаёт из самого прохода, а не из списка путей.

Только Linux (inotify, /proc). Вызовы - из одного потока.
"""
import builtins
import contextlib
import ctypes
import errno
import gc
import importlib.util
import io
import json
import marshal
import os
import pathlib
import re
import stat as statmod
import struct
import sys
import time
import types

RECHECK_EVERY = 2     # с: живость процессов файлов не меняет, сверяется при запросе
FULL_EVERY = 10       # с: полный проход без смены файлов - поля от времени и вторая проба очереди ssh
SWEEP_EVERY = 60      # с: сверка всей памяти по stat - страховка от того, чего inotify не видит
RESET_EVERY = 3600    # с: память с нуля, иначе в ней копятся файлы, о которых давно не спрашивают
KEEP_MAX = 128 * 1024  # байт: файл больше (транскрипт) читается с диска, в памяти только его stat
RACY_NS = 20_000_000  # ctime не старше этого в момент stat: следующая запись могла его не сдвинуть

IN_MODIFY, IN_ATTRIB, IN_MOVED_FROM, IN_MOVED_TO = 0x2, 0x4, 0x40, 0x80
IN_CREATE, IN_DELETE, IN_DELETE_SELF, IN_MOVE_SELF = 0x100, 0x200, 0x400, 0x800
IN_Q_OVERFLOW, IN_IGNORED, IN_ONLYDIR, IN_DONT_FOLLOW = 0x4000, 0x8000, 0x1000000, 0x2000000
IN_NAMES = IN_CREATE | IN_DELETE | IN_MOVED_FROM | IN_MOVED_TO
IN_GONE = IN_DELETE_SELF | IN_MOVE_SELF
IN_MASK = IN_MODIFY | IN_ATTRIB | IN_NAMES | IN_GONE | IN_ONLYDIR | IN_DONT_FOLLOW

LIVE_ROOTS = ("/proc/", "/sys/")
# Правку с другой машины на сетевом диске inotify не показывает.
REMOTE_FS = re.compile(r"^(nfs|cifs|smb|9p|fuse|afs|ceph)")
_libc = ctypes.CDLL(None, use_errno=True)


def _again(e, path):
    """Та же ошибка новым объектом: у общего с каждым raise рос бы traceback."""
    return OSError(e.errno, e.strerror, path)


class _Text(io.StringIO):
    key = None


class _Entry:
    """DirEntry из памяти: только то, чем пользуются блок и glob."""
    __slots__ = ("name", "_dir", "_files")

    def __init__(self, files, d, name):
        self.name, self._dir, self._files = name, d, files

    @property
    def path(self):
        return os.path.join(self._dir, self.name)

    def stat(self):
        return self._files.stat(self.path)

    def is_dir(self):
        return self._files.isdir(self.path)

    def is_file(self):
        return self._files.isfile(self.path)


class _DirStat:
    def __init__(self, files, path):
        self._files, self._path = files, path
        self.st_mode = files.stat(path, False).st_mode

    def __getattr__(self, name):
        return getattr(self._files.stat(self._path), name)


class _Scan(list):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        pass

    def close(self):
        pass


class Files:
    """Память прочитанного. Файл в ней верен, пока прежние его mtime_ns, ctime_ns, размер и inode.

    Верность держит inotify на каталоге файла и на всех каталогах над ним: событие только называет
    подозреваемый путь, решает stat. Чего inotify не видит (ссылки, сетевой диск, отказ в наблюдении),
    то сверяется по stat на каждом `refresh` (`polled`).

    `version` растёт с каждой настоящей сменой того, о чём блок спрашивал.
    """

    def __init__(self):
        self.version = 0
        self.fd = None
        self.live = {}     # что проход прочёл в /proc: путь -> байты, цель ссылки, имена, True (stat) или None (отказ)
        self.wrote = set()
        self._reset()
        self._shadow()

    # --- наблюдение ---

    def _reset(self):
        self.__del__()
        self.fd = _libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
        if self.fd < 0:
            self.fd = None
            raise OSError(ctypes.get_errno(), "inotify_init1")
        self.wds, self.dirs = {}, {}            # wd -> каталог; каталог -> видны ли его смены
        self.stats, self.names = {}, {}         # путь -> (stat или OSError, когда); каталог -> имена или OSError
        self.data, self.texts, self.parsed = {}, {}, {}
        self.full = set()                       # у кого важны mtime и размер, а не только «есть, файл, каталог»
        self.polled = set()
        self.memos, self.deps, self.frames = {}, {}, []
        self.pending = (set(), set(), set())    # события, снятые с очереди посреди прохода
        self.swept = self.born = time.monotonic()
        with builtins.open("/proc/self/mountinfo", encoding="utf-8", errors="replace") as fh:
            rows = [line.split(" - ") for line in fh]
        self.remote = {a.split()[4] for a, b in rows if REMOTE_FS.match(b)}
        self.version += 1

    def __del__(self):
        if self.fd is not None:
            os.close(self.fd)

    def _watch(self, d):
        """Видны ли смены в каталоге `d`. Каталоги над ним наблюдаются тоже: так замечаются
        переименование выше и появление `d`, которого ещё нет."""
        if d in self.dirs:
            return self.dirs[d]
        up = os.path.dirname(d)
        ok = (up == d or self._watch(up)) and d not in self.remote
        if ok:
            wd = _libc.inotify_add_watch(self.fd, os.fsencode(d), IN_MASK)
            if wd >= 0:
                ok = self.wds.setdefault(wd, d) == d  # тот же каталог под другим путём - bind mount
            else:
                ok = ctypes.get_errno() == errno.ENOENT
        self.dirs[d] = ok
        return ok

    def _drain(self):
        """События inotify -> (пути, каталоги со сменой имён, пути, под которыми сменилось всё)."""
        touched, lists, trees = set(), set(), set()
        while True:
            try:
                buf = os.read(self.fd, 1 << 16)
            except BlockingIOError:
                return touched, lists, trees
            at = 0
            while at < len(buf):
                wd, mask, _, size = struct.unpack_from("iIII", buf, at)
                name = buf[at + 16:at + 16 + size].rstrip(b"\0")
                at += 16 + size
                if mask & IN_Q_OVERFLOW:
                    self._reset()
                    return set(), set(), set()
                d = self.wds.get(wd)
                if d is None:
                    continue
                if mask & IN_IGNORED:
                    del self.wds[wd]
                    continue
                path = os.path.join(d, os.fsdecode(name)) if name else d
                touched.add(path)
                # IN_ATTRIB каталога - права: без них под ним не прочтётся ничего.
                if mask & IN_GONE or (mask & (IN_NAMES | IN_ATTRIB) and path in self.dirs):
                    trees.add(path)
                if mask & IN_NAMES:
                    lists.add(d)

    def refresh(self):
        """Сверить память с диском по событиям с прошлого раза."""
        now = time.monotonic()
        if now - self.born > RESET_EVERY:
            self._reset()
            return
        touched, lists, trees = (a | b for a, b in zip(self.pending, self._drain()))
        self.pending = (set(), set(), set())
        for d in trees:
            self._drop_tree(d)
        polled = self.polled
        if now - self.swept > SWEEP_EVERY:
            self.swept = now
            polled = set(self.stats) | set(self.names)
        for path in touched:
            self._check(path, True)
        for path in list(polled):
            self._check(path, False)
        for d in lists | set(polled):
            self._check_names(d)
            if d in lists and d in self.full:  # со сменой имён сменился и mtime каталога
                self._check(d, False)

    def absorb(self):
        """Принять файлы, которые проход записал сам: свой след - не новый вход."""
        touched, lists, trees = (a | b for a, b in zip(self.pending, self._drain()))
        self.pending = (touched - self.wrote, lists, trees)
        for path in self.wrote:
            if path in self.stats:
                self._drop(path)
                with contextlib.suppress(OSError):
                    self.stat(path, True)
        self.wrote.clear()

    def _same(self, path, a, b):
        if isinstance(a, OSError) or isinstance(b, OSError):
            return isinstance(a, OSError) and isinstance(b, OSError) and a.errno == b.errno
        if path not in self.full:
            return statmod.S_IFMT(a.st_mode) == statmod.S_IFMT(b.st_mode)
        # ctime - ради правки, после которой вернули прежний mtime: подделать его нельзя.
        return ((a.st_mtime_ns, a.st_ctime_ns, a.st_size, a.st_ino, a.st_mode)
                == (b.st_mtime_ns, b.st_ctime_ns, b.st_size, b.st_ino, b.st_mode))

    def _check(self, path, event):
        if path not in self.stats:
            return
        old, at = self.stats[path]
        new = self._real(os.stat, path)
        racy = ((event or path in self.polled) and path in self.full and not isinstance(old, OSError)
                and not statmod.S_ISDIR(old.st_mode) and old.st_ctime_ns > at - RACY_NS)
        if racy or not self._same(path, old, new):
            self._drop(path)
            self.version += 1
        else:
            self.stats[path] = (new, at)
            if event and self._linked(path, new):
                self.polled.add(path)

    @staticmethod
    def _linked(path, st):
        """Меняют ли файл под именем из другого каталога: символьная или жёсткая ссылка."""
        # shortcut: о жёсткой ссылке, созданной после чтения, ядро каталогу не сообщает - её ловит SWEEP_EVERY.
        return os.path.islink(path) or (
            not isinstance(st, OSError) and statmod.S_ISREG(st.st_mode) and st.st_nlink > 1)

    def _check_names(self, d):
        if d not in self.names:
            return
        old, new = self.names[d], self._real(self._list, d)
        gone = isinstance(new, OSError)
        if gone or isinstance(old, OSError) or set(old) != set(new):
            if gone and isinstance(old, OSError) and old.errno == new.errno:
                return
            del self.names[d]
            self._forget(d + "/")
            self.version += 1

    def _drop(self, path):
        for box in (self.stats, self.data, self.texts, self.parsed):
            box.pop(path, None)
        self.polled.discard(path)
        self._forget(path)

    def _drop_tree(self, d):
        under = d.rstrip("/") + "/"
        for path in [p for p in {**self.stats, **self.names} if p == d or p.startswith(under)]:
            self._drop(path)
            if self.names.pop(path, None) is not None:
                self._forget(path + "/")
            self.version += 1
        for path in [p for p in self.dirs if p == d or p.startswith(under)]:
            del self.dirs[path]
        for wd in [w for w, p in self.wds.items() if p == d or p.startswith(under)]:
            # Переехавший каталог держал бы прежний номер под старым путём.
            _libc.inotify_rm_watch(self.fd, wd)
            del self.wds[wd]

    # --- чтения ---

    @staticmethod
    def _real(fn, path):
        try:
            return fn(path)
        except OSError as e:
            return OSError(e.errno, e.strerror)

    @staticmethod
    def _list(d):
        with os.scandir(d) as it:
            return tuple(e.name for e in it)

    def _ours(self, path):
        if type(path) is str and path[:1] == "/" and not (path + "/").startswith(LIVE_ROOTS):
            return True
        if self.frames:
            self.frames[-1].add(None)
        return False

    def _seen(self, token):
        if self.frames:
            self.frames[-1].add(token)

    def stat(self, path, full=True):
        if not self._ours(path):
            st = os.stat(path)
            self.live.setdefault(path, True)
            return st
        if full and path not in self.full:
            # До сих пор следили только за типом: mtime в памяти мог устареть.
            self._check(path, False)
            self.full.add(path)
            if path in self.stats and self.isdir(path):
                del self.stats[path]
        self._seen(path)
        hit = self.stats.get(path)
        if hit is None:
            # Наблюдение - до stat: смена между ними иначе потерялась бы.
            seen = path == os.path.normpath(path) and self._watch(os.path.dirname(path))
            at = time.time_ns()  # до stat: вытеснение между ними скрыло бы вторую запись за тот же тик
            hit = self.stats[path] = (self._real(os.stat, path), at)
            if path in self.full and self.isdir(path):  # mtime каталога меняют имена в нём самом
                seen = self._watch(path) and seen
                hit = self.stats[path] = (self._real(os.stat, path), at)
            if not seen or self._linked(path, hit[0]):
                self.polled.add(path)
        if path.endswith(".db"):
            # sqlite в режиме WAL пишет рядом, сам файл базы стоит.
            with contextlib.suppress(OSError):
                self.stat(path + "-wal")
        if isinstance(hit[0], OSError):
            raise _again(hit[0], path)
        return hit[0]

    def os_stat(self, path):
        """os.stat блока. У каталога mtime становится входом, только если его спросят: блок обычно
        узнаёт так, есть ли каталог, а у $HOME mtime меняется каждые секунды."""
        if self.isdir(path) and self._ours(path):
            return _DirStat(self, path)
        return self.stat(path)

    def _names(self, d):
        if not self._ours(d):
            names = self._real(os.listdir, d)
            self.live[d] = None if isinstance(names, OSError) else names
        else:
            self._seen(d + "/")
            names = self.names.get(d)
            if names is None:
                if d != os.path.normpath(d) or not self._watch(d):
                    self.polled.add(d)
                names = self.names[d] = self._real(self._list, d)
        if isinstance(names, OSError):
            raise _again(names, d)
        return names

    def listdir(self, d="."):
        return list(self._names(d))

    def scandir(self, d="."):
        return _Scan(_Entry(self, d, n) for n in self._names(d))

    def _mode(self, path):
        try:
            # База sqlite спрашивается через isfile, а читается мимо памяти: нужен и её mtime.
            return self.stat(path, type(path) is str and path.endswith(".db")).st_mode
        except (OSError, ValueError):
            return 0

    def exists(self, path):
        return self._mode(path) != 0

    def lexists(self, path):
        d, name = os.path.split(path)
        try:
            return name in self._names(d)
        except OSError:
            return False

    def isdir(self, path):
        return statmod.S_ISDIR(self._mode(path))

    def isfile(self, path):
        return statmod.S_ISREG(self._mode(path))

    def readlink(self, path):
        if self._ours(path):
            if self.frames:
                self.frames[-1].add(None)  # цель ссылки память не хранит
            return os.readlink(path)
        try:
            self.live[path] = os.readlink(path)
        except OSError:
            self.live[path] = None
            raise
        return self.live[path]

    def replace(self, src, dst):
        os.replace(src, dst)
        self.wrote.add(dst)

    def open(self, path, mode="r", buffering=-1, encoding=None, errors=None, newline=None):
        ours = self._ours(path)
        plain = mode in ("r", "rb") and newline is None
        if not plain or not (ours or type(path) is str and path.startswith("/proc/")):
            return builtins.open(path, mode, buffering, encoding, errors, newline)
        if ours:
            st = self.stat(path)
            if st.st_size > KEEP_MAX or not statmod.S_ISREG(st.st_mode):
                return builtins.open(path, mode, buffering, encoding, errors)
            data = self.data.get(path)
            if data is None:
                data = self.data[path] = self._slurp(path)
        else:
            # За проход argv и имя процесса спрашивают три обхода /proc; прочее читается заново.
            data = self.live.get(path) if path.endswith(("/cmdline", "/comm")) else None
            if data is None:
                self.live[path] = None
                data = self.live[path] = self._slurp(path)
        if mode == "rb":
            return io.BytesIO(data)
        how = (encoding, errors)
        texts = self.texts.setdefault(path, {}) if ours else {}
        text = texts.get(how)
        if text is None:
            try:
                text = texts[how] = data.decode(encoding or "utf-8", errors or "strict")
            except UnicodeDecodeError:
                return builtins.open(path, mode, buffering, encoding, errors)  # откажет на чтении, как всегда
        fh = _Text(text, newline=None)
        if ours:
            fh.key = path
        return fh

    @staticmethod
    def _slurp(path):
        with builtins.open(path, "rb", 0) as fh:
            return fh.read()

    def load(self, fh, **kw):
        """json.load: разбор помнится, а отдаётся копия - блок волен её править."""
        path = getattr(fh, "key", None)
        if path is None or kw:
            return json.load(fh, **kw)
        blob = self.parsed.get(path)
        if blob is not None:
            return marshal.loads(blob)
        value = json.load(fh)
        self.parsed[path] = marshal.dumps(value)
        return value

    # --- результаты разбора ---

    def memo(self, fn):
        """Помнить результат функции, пока не сменится хоть один файл, который она читала.

        Годится функция от своих аргументов и файлов: не от времени, окружения и глобальных
        переменных. Результат общий у проходов - править его нельзя.
        """
        name = fn.__name__

        def wrap(*args):
            key = (name,) + args
            hit = self.memos.get(key)
            if hit is None:
                frame = set()
                self.frames.append(frame)
                try:
                    value = fn(*args)
                finally:
                    self.frames.pop()
                hit = (value, frame)
                if None not in frame:  # None - прочитано мимо памяти
                    self.memos[key] = hit
                    for token in frame:
                        self.deps.setdefault(token, set()).add(key)
            if self.frames:
                self.frames[-1] |= hit[1]
            return hit[0]
        return wrap

    def _forget(self, token):
        for key in self.deps.pop(token, ()):
            self.memos.pop(key, None)

    # --- подмена модулей блока ---

    def _shadow(self):
        path = types.ModuleType("posixpath")
        path.__dict__.update(os.path.__dict__)
        for name in ("exists", "lexists", "isdir", "isfile"):
            setattr(path, name, getattr(self, name))
        path.getmtime = lambda p: self.stat(p).st_mtime
        path.getsize = lambda p: self.stat(p).st_size
        self.os = types.ModuleType("os")
        self.os.__dict__.update(os.__dict__)
        self.os.path = path
        for name in ("listdir", "scandir", "readlink", "replace"):
            setattr(self.os, name, getattr(self, name))
        self.os.stat = self.os_stat
        spec = importlib.util.find_spec("glob")
        self.glob = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.glob)
        self.glob.os = self.os
        found = self.memo(self.glob.glob)
        self.glob.glob = lambda pattern: list(found(pattern))
        self.json = types.ModuleType("json")
        self.json.__dict__.update(json.__dict__)
        self.json.load = self.load


def restamp(text):
    """Ответ из памяти с `generated` = сейчас. `age` в нём нет (STATE_DROP блока), других полей от «сейчас» тоже."""
    return re.sub(r'^\{"generated":[^,]+', lambda m: '{"generated":%r' % time.time(), text, count=1)


class Engine:
    """Ответы `ccfzf --state` и `ccfzf --dump` из одного долгого процесса.

    `state_argv` и `dump_argv` - то, что обёртка передаёт в `py state` и `py dump`; `env` - переменные
    `CCFZF_*` прохода, прочих `CCFZF_*` он не видит.
    """

    def __init__(self, script, state_argv, dump_argv, env):
        self.script, self.env = pathlib.Path(script), dict(env)
        self.argv = {"state": list(state_argv), "dump": list(dump_argv)}
        if len(state_argv) > 8:
            self.argv["state"][8] = ""  # отпечаток клиента сверяет state()
        self._mtime = self.script.stat().st_mtime
        text = self.script.read_text(encoding="utf-8")
        block = text.partition("<<'PYEOF'")[2].split("\n", 1)[1].split("\nPYEOF", 1)[0]
        self.code = compile(block, str(self.script), "exec")
        self.files = Files()
        self.done = {}            # режим -> version, на которой он посчитан
        self.text = ""
        self.passes = 0
        self.passed = self.checked = 0.0
        self.shown = {}           # (cmdline, comm) -> заглянет ли блок в такой процесс (proc_shown)
        # Одни определения: argv без режима, как в tests/harness.py::load.
        defs, saved = {"__name__": "ccfzf_py"}, sys.argv
        sys.argv = ["ccfzf"]
        try:
            exec(self.code, defs)
        finally:
            sys.argv = saved
        self.proc_shown, self.child_shown = defs["proc_shown"], defs["child_shown"]

    def script_mtime(self):
        """mtime файла ccfzf, из которого загружен код."""
        return self._mtime

    def dirty(self, mode="state"):
        """Менялись ли входные файлы с прошлого прохода этого режима."""
        self.files.refresh()
        return self.done.get(mode) != self.files.version

    def state(self, if_changed=""):
        """stdout `ccfzf --state [--if-changed fp]`."""
        now = time.time()
        if self.dirty() or self._aged(now):
            self.text = self._pass("state")
            self.passed = self.checked = now
        fp = self.text.rpartition('"fingerprint":"')[2][:-2]  # последний ключ ответа
        if if_changed == fp:
            return json.dumps({"unchanged": True, "fingerprint": fp, "generated": time.time()},
                              separators=(",", ":"))
        return restamp(self.text)

    def dump(self):
        """То же, что `ccfzf --dump`."""
        if any(self.argv["dump"][2:4]):
            self.dirty("dump")
            self._pass("dump")

    def _pass(self, mode):
        version = self.files.version
        self.files.live = {}
        ns = {"__name__": "ccfzf_py", "FILES": self.files}
        out, argv = io.StringIO(), sys.argv
        env = {k: v for k, v in os.environ.items() if k.startswith("CCFZF_")}
        collect = gc.isenabled()
        gc.disable()
        try:
            for k in env:
                del os.environ[k]
            os.environ.update(self.env)
            sys.argv = ["ccfzf"] + self.argv[mode]
            with contextlib.redirect_stdout(out):
                exec(self.code, ns)
        finally:
            sys.argv = argv
            for k in self.env:
                os.environ.pop(k, None)
            os.environ.update(env)
            ns.clear()  # функции и их globals - цикл: без этого каждый проход ждал бы сборщика мусора
            if collect:
                gc.enable()
        # Отказ записи блок глотает; незаписанный дамп остаётся грязным, и следующий срок его повторит.
        targets = {os.path.expanduser(p) for p in self.argv["dump"][2:4] if p} if mode == "dump" else set()
        self.done[mode] = version if targets <= self.files.wrote else None
        self.files.absorb()
        self.passes += 1
        if mode == "state":
            self._learn()
        return out.getvalue()

    # --- то, что файлов не меняет ---

    def _aged(self, now):
        if abs(now - self.passed) >= FULL_EVERY:
            return True
        if abs(now - self.checked) < RECHECK_EVERY:
            return False
        self.checked = now
        return self._procs_changed()

    def _learn(self):
        """Разложить прочитанное в /proc: чьи файлы, чьи дети и какие argv видел проход."""
        self.cmds, self.deep, self.kids = {}, {}, {}
        for path, was in self.files.live.items():
            pid, _, what = path[len("/proc/"):].partition("/")
            if not pid.isdigit():
                continue
            if what == "cmdline":
                self.cmds[pid] = was
            elif what == "task":
                self.kids[pid] = None
            elif what != "comm" and not what.startswith("task/"):
                self.deep[path] = self._gist(path, was)
        # Процесс, который блок показывает, может умереть или стать другой программой под тем же номером.
        seen = {path.split("/")[2] for path in self.deep}
        for pid, cmd in self.cmds.items():
            if pid in seen or self._shown(cmd, self.files.live.get("/proc/%s/comm" % pid)):
                self.deep["/proc/%s/cmdline" % pid] = cmd
        for pid in self.kids:
            under = "/proc/%s/task/" % pid
            got = b" ".join(was or b"" for path, was in self.files.live.items() if path.startswith(under)
                            and path.endswith("/children"))
            self.kids[pid] = self._shells(pid, got.decode().split(), self.cmds.get)
        # Сокеты ssh, через которые вошли к агентам: блок узнаёт их так же, из окружения процесса.
        self.ports = {b"%04X:%04X" % (int(m[2]), int(m[1])) for path in self.deep if path.endswith("/environ")
                      for m in re.finditer(rb"(?:^|\0)SSH_CONNECTION=\S+ (\d+) \S+ (\d+)", self.deep[path] or b"")}

    def _procs_changed(self):
        """Изменилось ли в /proc то, что блок покажет: появился процесс, в который он заглянет
        (proc_shown), умер или сменился тот, в чьи файлы заглядывал, сменились его дети."""
        for path, was in self.deep.items():
            if self._gist(path, self._read(path, was)) != was:
                return True
        cmds = {pid: self._read("/proc/%s/cmdline" % pid, b"") for pid in os.listdir("/proc") if pid.isdigit()}
        if any(cmd is not None and cmd != self.cmds.get(pid) and self._shown(cmd, self._read("/proc/%s/comm" % pid, b""))
               for pid, cmd in cmds.items()):
            return True
        for pid, was in self.kids.items():
            if self._shells(pid, self._children(pid), lambda kid: self._read("/proc/%s/cmdline" % kid, b"")) != was:
                return True
        return self.stuck((self._read("/proc/net/tcp", b"") or b"") + b"\n"
                          + (self._read("/proc/net/tcp6", b"") or b""))

    def _shown(self, cmd, comm):
        cmd, comm = cmd or b"", comm or b""
        hit = self.shown.get((cmd, comm))
        if hit is None:
            if len(self.shown) > 5000:
                self.shown.clear()
            hit = self.shown[cmd, comm] = self.proc_shown(self._args(cmd), comm.decode("utf-8", "ignore").strip())
        return hit

    @staticmethod
    def _args(cmd):
        return (cmd or b"").decode("utf-8", "replace").rstrip("\0").split("\0")

    def _shells(self, pid, kids, read):
        """{ребёнок: cmdline} тех детей процесса, которые блок покажет."""
        parent, cmds = self._args(self.cmds.get(pid)), {kid: read(kid) for kid in kids}
        return {kid: cmd for kid, cmd in cmds.items() if self.child_shown(parent, self._args(cmd))}

    def _children(self, pid):
        return [kid for tid in self._read("/proc/%s/task" % pid, []) or ()
                for kid in (self._read("/proc/%s/task/%s/children" % (pid, tid), b"") or b"").decode().split()]

    def stuck(self, tcp):
        """Есть ли у сессии ssh-соединение с непустой очередью и повторами передачи (tcp_queues блока):
        счёт разорванной связи идёт, и пробы нужны чаще FULL_EVERY."""
        for line in tcp.splitlines():
            f = line.split()
            if (len(f) > 8 and f[3] == b"01" and not f[4].startswith(b"00000000")
                    and (f[6] != b"00000000" or f[8] != b"0")
                    and f[1][-4:] + b":" + f[2][-4:] in self.ports):
                return True
        return False

    @staticmethod
    def _read(path, like):
        """Прочесть путь /proc так же, как его читал блок; None - не вышло."""
        try:
            if like is True:  # блок спрашивал stat: важно, что процесс есть
                return os.path.exists(path)
            if isinstance(like, str):
                return os.readlink(path)
            if isinstance(like, list):
                return os.listdir(path)
            return Files._slurp(path)
        except OSError:
            return None

    @staticmethod
    def _gist(path, value):
        """Значение без того, что у живого процесса меняется само: время процессора в stat."""
        if isinstance(value, bytes) and value and path.endswith("/stat"):
            f = value.rpartition(b") ")[2].split()
            return (f[0] == b"Z", f[1], f[2], f[4], f[19])
        return value
