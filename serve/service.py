"""Служба состояния `ccfzf --serve`: отвечает клиентам по unix-сокету движком из engine.py.

Один поток: запросы, дамп по таймеру и проходы идут по очереди. Пришедшие во время прохода ждут в
очереди сокета и получают его результат. Протокол - docs/state.md, раздел State service.

Запуск - из обёртки: `service.py <k> <k аргументов ccfzf> <n> <n аргументов py state> <аргументы py dump>`.
"""
import fcntl
import json
import os
import re
import select
import socket
import stat
import sys
import time

import client

STAMP = client.stamp(client.script_path())  # до импорта движка: правка между ними не должна потеряться
import engine  # noqa: E402

DUMP_EVERY = 30  # с: дамп без запросов - не чаще и только если входы менялись
IO_TIMEOUT = 1   # с на чтение запроса: молчащий клиент не должен держать очередь
SEND_TIMEOUT = 3  # с: после этого клиент всё равно считает сам
HOLD = 2          # с: проход, нашедший изменения, - не чаще; первое после тишины видно сразу


def log(text):
    print("ccfzf --serve: " + text, file=sys.stderr, flush=True)


class _Listener(socket.socket):
    """Сокет службы с замком: пока он открыт, второй запуск не тронет путь."""
    lock = None

    def close(self):
        super().close()
        if self.lock:
            self.lock.close()


def listen(path):
    """Сокет службы с правами 0600. Заменяется только сокет, оставшийся от упавшей службы."""
    lock = open(path + ".lock", "a")  # не удаляется: замок на удалённом файле никого не держит
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        raise SystemExit("ccfzf --serve: another service holds %s.lock" % path)
    try:
        mode = os.lstat(path).st_mode
    except FileNotFoundError:
        mode = None
    if mode is not None:
        if not stat.S_ISSOCK(mode):
            raise SystemExit("ccfzf --serve: %s is not a socket, leaving it alone" % path)
        with socket.socket(socket.AF_UNIX) as probe:
            probe.settimeout(1)
            try:
                probe.connect(path)
                busy = True
            except ConnectionRefusedError:
                busy = False
            except OSError:
                busy = True
        if busy:
            raise SystemExit("ccfzf --serve: another process listens on %s" % path)
        os.unlink(path)
    s = _Listener(socket.AF_UNIX)
    s.lock = lock
    old = os.umask(0o177)
    try:
        s.bind(path)
    finally:
        os.umask(old)
    s.listen(64)
    s.setblocking(False)
    return s


class Service:
    """`restart` - перезапустить процесс с кодом с диска; не возвращается."""

    def __init__(self, eng, listener, script, state_argv, dump_argv, env, home, stamp, restart):
        self.eng, self.listener, self.restart = eng, listener, restart
        self.script, self.stamp, self.home, self.env = script, stamp, home, env
        state_argv = list(state_argv)
        state_argv[8] = ""  # отпечаток клиента едет отдельно
        self.argv = {"state": state_argv, "dump": list(dump_argv)}
        self.next_dump = 0.0
        self.held = 0.0  # до этого момента state отвечается прошлым проходом
        self.own = None  # файлы своих действий читателя на этом проходе, см. _own_files
        self.said = None
        self.text = ""   # полный ответ state последнего запроса - для ждавших тот же проход

    def run(self):
        while True:
            self.step()

    def step(self, cap=None):
        """Дождаться запроса или срока дампа (не дольше `cap`) и обслужить."""
        wait = max(0.0, self.next_dump - time.monotonic())
        if select.select([self.listener], [], [], wait if cap is None else min(wait, cap))[0]:
            queue, shared = self._accept(), False
            while queue:
                if self._serve(queue.pop(0), shared) and not shared:
                    shared = True
                    queue += self._accept()  # пришли, пока шёл проход, - им тот же результат
        if time.monotonic() >= self.next_dump:
            self._tick()

    def _accept(self):
        conns = []
        while True:
            try:
                conns.append(self.listener.accept()[0])
            except BlockingIOError:
                return conns

    def _serve(self, conn, shared):
        """Ответить одному клиенту. True - ответ state посчитан и годится ждущим."""
        why, counted = None, False
        with conn:
            try:
                conn.settimeout(IO_TIMEOUT)
                req = json.loads(conn.makefile("rb").readline(1 << 20))
                why = self._refusal(req)
                if why:
                    reply = b"refused %s\n" % why.encode()
                else:
                    body = self._body(req, shared)
                    counted = req["op"] == "state"
                    reply = b"ok %d\n%s" % (len(body), body)
                conn.settimeout(SEND_TIMEOUT)
                conn.sendall(reply)
            except OSError as e:
                if not isinstance(e, (BrokenPipeError, ConnectionResetError, socket.timeout)):
                    self._fail(conn, e)
            except (Exception, SystemExit) as e:  # ошибка прохода не роняет службу: клиент посчитает сам
                self._fail(conn, e)
        if why == "stale":
            log("code on disk is newer, restarting")
            self.restart()
        return counted

    def _fail(self, conn, e):
        log("request failed: %r" % e)
        try:
            conn.sendall(b"refused error\n")
        except OSError:
            pass

    def _refusal(self, req):
        if req["script"] != self.script:
            return "script"  # другая копия репозитория: её код этой службе не указ
        if req["scriptMtime"] > self.stamp:
            return "stale"  # раньше прочих сверок: в новом коде argv и env могли смениться
        differs = [k for k in sorted(self.env.keys() | req["env"].keys()) if self.env.get(k) != req["env"].get(k)]
        if req["argv"] != self.argv.get(req["op"]):
            differs.append("argv")
        if req["home"] != self.home:
            differs.append("home")
        if not differs:
            return None
        if differs != self.said:  # одна строка на причину, а не на каждый опрос
            self.said = differs
            log("refused env: " + " ".join(differs))
        return "env"

    def _body(self, req, shared):
        if req["op"] == "dump":
            self._dump()
            return b""
        if req["fresh"]:
            self._dump()
            self.eng.passed = 0  # давность прохода движка: следующий state() считает заново
        if req["fresh"] or not shared:
            now, own = time.monotonic(), self._own_files()  # stat до прохода: запись во время него не потеряется
            if req["fresh"] or own != self.own or now >= self.held:
                text = self.eng.state()
                self.held = now + HOLD if _fingerprint(text) != _fingerprint(self.text) else 0.0
                self.text, self.own = text, own
            else:
                self.text = engine.restamp(self.text)
        return _for_reader(self.text, req["ifChanged"]).encode()

    def _own_files(self):
        """Комментарии и автокомпакт: пикер ставит их на экране сразу, прошлый проход откатил бы."""
        out = []
        for i in (6, 10):  # номера в state_argv обёртки
            try:
                st = os.stat(self.argv["state"][i])
                out.append((st.st_mtime_ns, st.st_ino, st.st_size))
            except OSError:
                out.append(None)
        return out

    def _dump(self):
        self.next_dump = time.monotonic() + DUMP_EVERY
        self.eng.dump()

    def _tick(self):
        self.next_dump = time.monotonic() + DUMP_EVERY
        try:
            if client.stamp(self.script) > self.stamp:
                log("code on disk is newer, restarting")
                self.restart()
            elif self.eng.dirty("dump"):
                self.eng.dump()
        except (Exception, SystemExit) as e:  # посреди git pull файла может не быть; следующий тик повторит
            log("dump failed: %r" % e)


def _fingerprint(text):
    found = re.search(r'"fingerprint":"([0-9a-f]+)"\}$', text)
    return found and found.group(1)


def _for_reader(text, if_changed):
    """Полный ответ или короткий `--if-changed` - как Engine.state(), но из уже посчитанного: второй
    вызов движка сверил бы входы заново и сделал бы второй проход."""
    fp = _fingerprint(text)
    if if_changed != fp:
        return text
    return json.dumps({"unchanged": True, "fingerprint": fp, "generated": time.time()}, separators=(",", ":"))


def restart(script, args):
    """Той же командой через обёртку: после git pull она может собирать блоку другие аргументы."""
    os.execvp("bash", ["bash", script] + args)


def _counted(args):
    """(первые args[0] после счётчика, остальное)."""
    n = int(args[0]) + 1
    return args[1:n], args[n:]


def main(args):
    wrapper_args, rest = _counted(args)
    state_argv, dump_argv = _counted(rest)
    listener = listen(client.socket_path())
    env = {k: v for k, v in os.environ.items() if k.startswith("CCFZF_") and k not in client.SKIP}
    script = client.script_path()
    eng = engine.Engine(script, state_argv, dump_argv, env)
    expected = client.request_env()
    expected.pop("CCFZF_STATE_DUMP_MAX_AGE", None)  # движку не передан: запрос со своим сроком - отказ
    Service(eng, listener, script, state_argv, dump_argv, expected, os.path.expanduser("~"),
            STAMP, lambda: restart(script, wrapper_args)).run()


if __name__ == "__main__":
    main(sys.argv[1:])
