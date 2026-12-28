"""Служба состояния (serve/service.py): очередь запросов, отказы, дамп по таймеру - на поддельном
движке; перезапуск и равенство ответов - на настоящем `ccfzf --serve` из копии репозитория."""
import fcntl
import json
import os
import pathlib
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import types

import pytest

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "serve"))
sys.path.insert(0, str(ROOT / "tests"))

if not sys.platform.startswith("linux"):
    pytest.skip("служба только на Linux", allow_module_level=True)
import client
import engine
import service
from test_state_mode import _facts_env, build_home

# Свои id: служба видит /proc всей машины, а A и B поднимают процессами соседние тесты.
E = "eeeeeeee-5555-2222-3333-444444444444"
F = "ffffffff-6666-2222-3333-444444444444"

STATE = ["state", "/m", "/w", "/s", "500", "/wd", "/c", "/ch", "", "/v", "/ac"]
DUMP = ["dump", "/m", "/s", "/p", "/w", "500", "/wd", "/ch", "/v"]
ENV = {"CCFZF_X": "1"}
STAMP = 1000.0


@pytest.fixture
def short():
    """Каталог под сокет: у sun_path потолок ~108 байт, tmp_path длиннее."""
    d = tempfile.mkdtemp(prefix="ccs-")
    yield d
    shutil.rmtree(d)


def full(n):
    return '{"pass":%d,"fingerprint":"ab%d"}' % (n, n)


class Fake:
    def __init__(self):
        self.passes, self.dumps = 0, 0
        self.changed, self.error = False, None
        self.gate = threading.Event()
        self.gate.set()
        self.entered = threading.Event()

    def state(self, if_changed=""):
        """Каждый вызов - проход: сколько раз служба позвала движок, столько и проходов."""
        assert if_changed == ""
        self.entered.set()
        assert self.gate.wait(5)
        if self.error:
            raise self.error
        self.passes += 1
        return full(self.passes)

    def dirty(self, mode="state"):
        assert mode == "dump"
        return self.changed

    def dump(self):
        self.dumps += 1
        self.changed = False


class Served:
    """Service в своём потоке."""

    def __init__(self, path, eng):
        self.path, self.eng, self.restarts, self.stop = path, eng, [], False
        self.svc = service.Service(eng, service.listen(path), "/repo/ccfzf", STATE, DUMP, ENV, "/home/x",
                                   STAMP, lambda: self.restarts.append(1))
        self.svc.next_dump = time.monotonic() + 3600
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start()

    def run(self):
        while not self.stop:
            self.svc.step(0.02)

    def ask(self, **over):
        return answer(self.open(**over))

    def open(self, **over):
        req = {"op": "state", "script": "/repo/ccfzf", "argv": STATE, "env": ENV, "home": "/home/x",
               "scriptMtime": STAMP, "ifChanged": "", "fresh": False, **over}
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(5)
        s.connect(self.path)
        s.sendall(json.dumps(req).encode() + b"\n")
        return s

    def close(self):
        self.stop = True
        if isinstance(self.eng, Fake):
            self.eng.gate.set()
        self.thread.join(5)
        self.svc.listener.close()


def answer(s):
    with s:
        head, _, body = s.makefile("rb").read().partition(b"\n")
    if head.startswith(b"ok "):
        assert int(head[3:]) == len(body)
        return body.decode()
    assert not body
    return head.decode()


@pytest.fixture
def served(short, monkeypatch):
    made = []

    def make(eng=None):
        made.append(Served(os.path.join(short, "s"), eng or Fake()))
        return made[-1]

    yield make
    for s in made:
        s.close()


@pytest.fixture
def clock(monkeypatch):
    """Часы службы и `generated` движка: [секунды]."""
    now = [100.0]
    fake = types.SimpleNamespace(monotonic=lambda: now[0], time=lambda: now[0])
    monkeypatch.setattr(service, "time", fake)
    monkeypatch.setattr(engine, "time", fake)
    return now


class Steady(Fake):
    """Отпечаток меняется, только когда тест сменил `version`."""
    version = 1

    def state(self, if_changed=""):
        self.passes += 1
        return '{"generated":%r,"fingerprint":"ab%d"}' % (service.time.time(), self.version)


def throttled(served):
    """(служба, запрос state мимо сокета): по сокету быстрые запросы подряд сошли бы за ждавших проход."""
    s = served(Steady())
    return s, lambda fresh=False: json.loads(s.svc._body({"op": "state", "fresh": fresh, "ifChanged": ""}, False))


def test_a_stream_of_changes_is_passed_once_in_two_seconds(served, clock):
    s, ask = throttled(served)
    got = []
    for i in range(10):
        clock[0], s.eng.version = 100.0 + i, i
        got.append(ask())
    assert s.eng.passes == 5
    assert [o["fingerprint"] for o in got] == ["ab%d" % (i - i % 2) for i in range(10)]
    assert [o["generated"] for o in got] == [100.0 + i for i in range(10)]  # как у ответа из памяти


def test_the_first_change_after_quiet_is_passed_at_once(served, clock):
    s, ask = throttled(served)
    for at in (100.0, 105.0):
        clock[0] = at
        ask()
    s.eng.version, clock[0] = 2, 105.1  # прошлый проход изменений не нашёл
    assert ask()["fingerprint"] == "ab2" and s.eng.passes == 3
    s.eng.version, clock[0] = 3, 106.0
    assert ask()["fingerprint"] == "ab2" and s.eng.passes == 3


def test_fresh_is_passed_even_within_two_seconds(served, clock):
    s, ask = throttled(served)
    ask()
    s.eng.version = 2
    assert ask()["fingerprint"] == "ab1"
    assert ask(fresh=True)["fingerprint"] == "ab2" and s.eng.passes == 2
    assert s.eng.dumps == 1


@pytest.mark.parametrize("arg", [6, 10], ids=["comments", "autocompact"])
def test_the_readers_own_action_is_not_held(served, clock, tmp_path, arg):
    """Пикер показывает комментарий и автокомпакт сразу: прошлый проход откатил бы их на экране."""
    s, ask = throttled(served)
    path = tmp_path / "own.json"
    s.svc.argv["state"][arg] = str(path)
    ask()
    for version, text in ((2, "{}"), (3, '{"a": 1}')):  # файл появился, потом переписан
        s.eng.version = version
        path.write_text(text)
        assert ask()["fingerprint"] == "ab%d" % version
    s.eng.version = 4
    assert ask()["fingerprint"] == "ab3"  # файлы те же - держим дальше


def test_a_request_during_a_pass_gets_its_result_and_the_pass_is_one(served, monkeypatch):
    """RF-4."""
    monkeypatch.setattr(service, "HOLD", 0, raising=False)
    s = served()
    s.eng.gate.clear()
    first = s.open()
    assert s.eng.entered.wait(5)
    second = s.open(ifChanged="ab0")
    time.sleep(0.05)
    s.eng.gate.set()
    assert answer(first) == answer(second) == full(1)
    assert s.eng.passes == 1
    assert s.ask() == full(2)  # пришёл после прохода - своя проверка


def test_the_socket_is_private(served):
    s = served()
    assert stat.S_IMODE(os.stat(s.path).st_mode) == 0o600


@pytest.mark.parametrize("over,why", [
    ({"env": {"CCFZF_X": "2"}}, "env"),
    ({"env": {}}, "env"),
    ({"env": {**ENV, "CCFZF_SHOW_HIDDEN": "1"}}, "env"),
    ({"argv": STATE[:4] + ["5"] + STATE[5:]}, "env"),
    ({"home": "/home/y"}, "env"),
    ({"op": "dump"}, "env"),                                     # argv не от dump
    ({"op": "search"}, "env"),
    ({"script": "/other/ccfzf"}, "script"),
    ({"script": "/other/ccfzf", "scriptMtime": STAMP + 9}, "script"),  # чужая копия не перезапускает
])
def test_a_different_request_is_refused(served, over, why):
    """RF-6."""
    s = served()
    assert s.ask(**over) == "refused " + why
    assert s.eng.passes == 0 and s.eng.dumps == 0 and s.restarts == []
    assert s.ask() == full(1)


def test_newer_code_is_refused_and_restarts(served):
    """RF-1. Отказ раньше сверки argv и env: в новом коде они могли смениться."""
    s = served()
    assert s.ask(scriptMtime=STAMP + 1, env={}) == "refused stale"
    wait_for(lambda: s.restarts)
    assert s.eng.passes == 0


def test_if_changed_is_answered_from_the_same_result(served):
    s = served()
    s.eng.gate.clear()
    first = s.open(ifChanged="ab1")
    assert s.eng.entered.wait(5)
    second = s.open()
    s.eng.gate.set()
    short_answer = json.loads(answer(first))
    assert short_answer.pop("generated") > 0 and short_answer == {"unchanged": True, "fingerprint": "ab1"}
    assert answer(second) == full(1) and s.eng.passes == 1


def test_dump_and_fresh(served):
    s = served()
    assert s.ask(op="dump", argv=DUMP) == ""
    assert s.eng.dumps == 1 and s.eng.passes == 0
    assert s.ask(fresh=True) == full(1)
    assert s.eng.dumps == 2


def test_a_fresh_request_is_not_served_from_a_pass_begun_before_it(served):
    s = served()
    s.eng.gate.clear()
    first = s.open()
    assert s.eng.entered.wait(5)
    second = s.open(fresh=True)
    s.eng.gate.set()
    assert answer(first) == full(1)
    assert answer(second) == full(2)


def test_fresh_is_a_new_pass_of_the_real_engine(served, tmp_path, monkeypatch):
    """Всплеск пикера после своего действия: дамп свежий, и ответ не из памяти."""
    home = str(tmp_path / "home")
    build_home(home, [E])
    for k in [k for k in os.environ if k.startswith("CCFZF_")]:
        monkeypatch.delenv(k)
    for k, v in _facts_env(home, "").items():
        monkeypatch.setenv(k, v)
    env = {k: v for k, v in os.environ.items() if k.startswith("CCFZF_")}
    argv = ["state", home + "/marks", "", "", "500", "", "", "", "", "", ""]
    eng = engine.Engine(ROOT / "ccfzf", argv, ["dump", "", "", "", "", "500", "", "", ""], env)
    s = served(eng)
    s.ask()
    s.ask()
    n = eng.passes
    s.ask()
    assert eng.passes == n
    s.ask(fresh=True)
    assert eng.passes == n + 1


@pytest.mark.parametrize("error", [FileNotFoundError("marks"), SystemExit(2)])
def test_a_failed_pass_is_refused_and_the_service_lives(served, error):
    s = served()
    s.eng.error = error
    assert s.ask() == "refused error"
    s.eng.error = None
    assert s.ask() == full(1)


def test_a_client_that_went_away_or_sent_garbage_does_no_harm(served, monkeypatch):
    monkeypatch.setattr(service, "IO_TIMEOUT", 0.2)
    s = served()
    for data in (b"", b"{", b"[1]\n", b"not json\n", b"{}\n"):
        c = socket.socket(socket.AF_UNIX)
        c.connect(s.path)
        c.sendall(data)
        c.close()
    s.open().close()
    silent = socket.socket(socket.AF_UNIX)
    silent.connect(s.path)
    assert s.ask().startswith('{"pass"')
    silent.close()


def wait_for(fn, timeout=5):
    at = time.monotonic() + timeout
    while not fn():
        assert time.monotonic() < at
        time.sleep(0.01)


def test_the_timer_dumps_only_changes_and_not_too_often(served, monkeypatch):
    monkeypatch.setattr(service, "DUMP_EVERY", 0.3)
    monkeypatch.setattr(client, "stamp", lambda script: STAMP)
    s = served()
    s.svc.next_dump = 0
    time.sleep(0.5)
    assert s.eng.dumps == 0 and s.eng.passes == 0
    s.eng.changed = True
    wait_for(lambda: s.eng.dumps == 1)
    at = time.monotonic()
    s.eng.changed = True
    wait_for(lambda: s.eng.dumps == 2)
    assert time.monotonic() - at >= 0.2
    assert s.eng.passes == 0


def test_the_timer_restarts_on_newer_code_instead_of_dumping(served, monkeypatch):
    """Без запросов старый код не должен писать дампы и после git pull."""
    monkeypatch.setattr(service, "DUMP_EVERY", 3600)
    monkeypatch.setattr(client, "stamp", lambda script: STAMP + 1)
    s = served()
    s.eng.changed = True
    s.svc.next_dump = 0
    wait_for(lambda: s.restarts)
    assert s.eng.dumps == 0


def test_a_leftover_socket_file_is_replaced(short):
    """RF-5."""
    path = os.path.join(short, "s")
    old = socket.socket(socket.AF_UNIX)
    old.bind(path)
    old.close()
    service.listen(path).close()


def test_a_socket_someone_listens_on_is_not_taken(short):
    """RF-5: чужой процесс, замка не держащий."""
    path = os.path.join(short, "s")
    with socket.socket(socket.AF_UNIX) as other:
        other.bind(path)
        other.listen()
        with pytest.raises(SystemExit, match="listens"):
            service.listen(path)
        c = socket.socket(socket.AF_UNIX)
        c.connect(path)
        c.close()


@pytest.mark.parametrize("kind", ["file", "link"])
def test_only_a_socket_is_removed(short, kind):
    """CCFZF_STATE_SOCKET, по ошибке указывающий на файл, не должен его стереть."""
    path = os.path.join(short, "s")
    target = os.path.join(short, "notes")
    with open(target, "w") as fh:
        fh.write("keep")
    if kind == "link":
        os.symlink(target, path)
    else:
        os.rename(target, path)
    with pytest.raises(SystemExit, match="not a socket"):
        service.listen(path)
    assert open(path).read() == "keep"


def test_two_starts_do_not_race_for_the_socket(short):
    """Пока один запуск держит замок, второй не трогает его сокет, даже ещё не слушающий."""
    path = os.path.join(short, "s")
    with open(path + ".lock", "w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        with pytest.raises(SystemExit, match="another service"):
            service.listen(path)
        assert not os.path.exists(path)
    first = service.listen(path)
    with pytest.raises(SystemExit, match="another service"):
        service.listen(path)
    first.close()
    service.listen(path).close()


# --- настоящий `ccfzf --serve` ------------------------------------------------

@pytest.fixture
def world(tmp_path, short):
    """Копия репозитория (её файлы тест волен трогать), свой HOME и служба по требованию."""
    repo = tmp_path / "repo"
    (repo / "serve").mkdir(parents=True)
    shutil.copy2(ROOT / "ccfzf", repo / "ccfzf")
    for f in (ROOT / "serve").glob("*.py"):
        shutil.copy2(f, repo / "serve" / f.name)
    home = tmp_path / "home"
    build_home(str(home), [E, F])
    (tmp_path / "bin").mkdir()
    (tmp_path / "bin" / "ccfzf").symlink_to(repo / "ccfzf")  # как ~/bin/ccfzf
    log = tmp_path / "python.log"
    shim = tmp_path / "shim"
    shim.mkdir()
    (shim / "python3").write_text('#!/bin/sh\necho "$*" >>"%s"\nexec %s "$@"\n' % (log, sys.executable))
    (shim / "python3").chmod(0o755)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("CCFZF_", "XDG_CACHE", "CODEX_HOME"))}
    env.update(HOME=str(home), FZF_MARKS_FILE=str(home / "marks"),
               CCFZF_SESSIONS_FILE=str(home / "dump.json"), CCFZF_PROJECTS_FILE=str(home / "projects.json"),
               CCFZF_STATE_SOCKET=os.path.join(short, "s"))
    procs = []

    class W:
        def serve(self, *args):
            p = subprocess.Popen([str(tmp_path / "bin" / "ccfzf"), "--serve", *args], env=env,
                                 stderr=open(tmp_path / "service.log", "ab"))
            procs.append(p)
            wait_for(lambda: self.listening() or p.poll() is not None, 30)
            assert p.poll() is None, (tmp_path / "service.log").read_text()
            return p

        def listening(self):
            c = socket.socket(socket.AF_UNIX)
            try:
                c.connect(env["CCFZF_STATE_SOCKET"])
                return True
            except OSError:
                return False
            finally:
                c.close()

        def run(self, *args, **extra):
            """(stdout, чем ответили: "service" - сам python блока не запускался)."""
            log.write_text("")
            r = subprocess.run([str(tmp_path / "bin" / "ccfzf"), *args], capture_output=True, text=True,
                               env={**env, "PATH": "%s:%s" % (shim, env["PATH"]), **extra}, timeout=60)
            assert r.returncode == 0, (r.returncode, r.stderr)
            own = any(line.startswith("- ") for line in log.read_text().splitlines())
            return r.stdout, "self" if own else "service"

    w = W()
    w.home, w.repo, w.env = home, repo, env
    yield w
    for p in procs:
        p.kill()
        p.wait()


def plain(text):
    o = json.loads(text)
    for k in ("generated", "fingerprint", "zellij"):  # zellij - процессы всей машины
        o.pop(k)
    return o


def test_the_answer_with_and_without_the_service_is_the_same(world):
    alone, by = world.run("--state")
    assert by == "self"
    p = world.serve()
    for _ in range(3):
        got, by = world.run("--state")
        assert by == "service"
        assert plain(got) == plain(alone)
        assert not got.endswith("\n")
    short_answer, by = world.run("--state", "--if-changed", json.loads(got)["fingerprint"])
    assert by == "service" and json.loads(short_answer)["unchanged"] is True
    limited, by = world.run("--state", "--limit", "1")
    assert by == "self" and len(json.loads(limited)["sessions"]) == 1
    hidden, by = world.run("--state", CCFZF_SHOW_HIDDEN="1")
    assert by == "self"
    p.kill()
    p.wait()
    got, by = world.run("--state")  # остался файл сокета
    assert by == "self" and plain(got) == plain(alone)
    world.serve()
    assert world.run("--state")[1] == "service"


def test_the_service_gives_steps_written_after_its_pass(world):
    world.serve()

    def steps():
        out, by = world.run("--state")
        assert by == "service"
        return next(s.get("steps") for s in json.loads(out)["sessions"] if s["id"] == E)

    assert steps() is None
    hooks = world.home / ".claude" / "claude-wt"
    hooks.mkdir(parents=True, exist_ok=True)
    for done in (False, True):
        want = [{"name": "A", "percent": 100, "done": done}]
        (hooks / (E + ".steps.json")).write_text(json.dumps({"steps": want}))
        wait_for(lambda: steps() == want, 30)


def test_dump_goes_through_the_service(world):
    world.serve()
    for name in ("dump.json", "projects.json"):
        (world.home / name).unlink(missing_ok=True)
    out, by = world.run("--dump")
    assert (out, by) == ("", "service")
    assert {s["id"] for s in json.loads((world.home / "dump.json").read_text())["sessions"]} == {E, F}
    assert "projects" in json.loads((world.home / "projects.json").read_text())
    (world.home / "dump.json").unlink()
    assert world.run("--state", CCFZF_STATE_DUMP_MAX_AGE="0")[1] == "service"
    assert (world.home / "dump.json").exists()


@pytest.mark.parametrize("name", ["ccfzf", "serve/engine.py"])
def test_new_code_is_not_answered_by_the_old_service(world, name):
    """RF-1."""
    p = world.serve()
    assert world.run("--state")[1] == "service"
    at = time.time() + 5
    os.utime(world.repo / name, (at, at))
    assert world.run("--state")[1] == "self"
    wait_for(lambda: world.run("--state")[1] == "service", 30)
    assert p.poll() is None  # перезапустился тем же процессом


def test_the_restart_takes_new_arguments_from_the_new_wrapper(world):
    """После git pull обёртка может собирать другие аргументы: со старыми служба отказывала бы всегда."""
    world.serve()
    script = world.repo / "ccfzf"
    text = script.read_text(encoding="utf-8")
    assert "\nlimit=500\n" in text
    script.write_text(text.replace("\nlimit=500\n", "\nlimit=499\n"), encoding="utf-8")
    at = time.time() + 5
    os.utime(script, (at, at))
    assert world.run("--state")[1] == "self"
    wait_for(lambda: world.run("--state")[1] == "service", 30)


def test_a_dump_age_of_its_own_is_refused_even_when_the_service_shares_it(world):
    """Движок срок дампа не получает: совпавшее окружение дало бы его молча не выполнить."""
    world.env["CCFZF_STATE_DUMP_MAX_AGE"] = "5"
    world.serve()
    assert world.run("--state")[1] == "self"


def test_the_restart_keeps_the_limit(world):
    world.serve("--limit", "1")
    at = time.time() + 5
    os.utime(world.repo / "serve" / "engine.py", (at, at))
    assert world.run("--state", "--limit", "1")[1] == "self"
    wait_for(lambda: world.run("--state", "--limit", "1")[1] == "service", 30)
    assert world.run("--state")[1] == "self"


def test_a_second_service_does_not_take_the_socket(world):
    world.serve()
    r = subprocess.run([str(world.repo / "ccfzf"), "--serve"], env=world.env, capture_output=True, text=True,
                       timeout=60)
    assert r.returncode == 1 and "another" in r.stderr
    assert world.run("--state")[1] == "service"


def test_serve_takes_no_other_modes(world):
    for flag in (["--state"], ["--dump"], ["--print"], ["--search"]):
        r = subprocess.run([str(world.repo / "ccfzf"), "--serve", *flag], env=world.env,
                           capture_output=True, text=True, timeout=30)
        assert r.returncode == 2, (flag, r.stderr)
