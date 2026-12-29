"""Тонкий клиент службы состояния (serve/client.py): в stdout либо весь ответ, либо ничего."""
import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time

import pytest

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "serve"))

if not hasattr(socket, "AF_UNIX"):
    pytest.skip("unix-сокетов нет", allow_module_level=True)
import client

ARGV = ["state", "/m", "/w", "/s", "500", "/wd", "/c", "/ch", "abc123", "/v", "/ac"]


@pytest.fixture
def sock(monkeypatch):
    """Путь сокета клиента. Свой короткий каталог: у sun_path потолок ~108 байт, tmp_path длиннее."""
    d = tempfile.mkdtemp(prefix="ccs-")
    path = os.path.join(d, "s")
    monkeypatch.setenv("CCFZF_STATE_SOCKET", path)
    yield path
    shutil.rmtree(d)


def serve(path, reply):
    """Служба на один запрос: прочитать строку, отдать `reply(conn)`. Возвращает список запросов."""
    s = socket.socket(socket.AF_UNIX)
    s.bind(path)
    s.listen()
    seen = []

    def one():
        conn, _ = s.accept()
        with conn, s:
            seen.append(json.loads(conn.makefile("rb").readline()))
            reply(conn)

    threading.Thread(target=one, daemon=True).start()
    return seen


def send(data):
    return lambda conn: conn.sendall(data)


def ok(body):
    return send(b"ok %d\n" % len(body) + body)


def test_no_socket_is_code_3_at_once_and_nothing_on_stdout(sock, capfdbinary):
    at = time.monotonic()
    assert client.main(ARGV) == 3
    assert time.monotonic() - at < client.CONNECT_TIMEOUT == 0.3
    assert capfdbinary.readouterr().out == b""


def test_ok_body_goes_to_stdout_byte_for_byte(sock, capfdbinary):
    body = ('{"title":"стрелка →","pad":"%s"}' % ("x" * 900000)).encode()
    serve(sock, ok(body))
    assert client.main(ARGV) == 0
    assert capfdbinary.readouterr().out == body


@pytest.mark.parametrize("reply", [
    b"ok 1000\n" + b"x" * 500,  # RF-3: служба убита посреди тела
    b"ok 1000\n",
    b"ok 10",                   # и посреди первой строки
    b"",
    b"refused env\n",
    b"nonsense\n",
])
def test_a_refusal_or_a_cut_answer_leaves_stdout_empty(sock, capfdbinary, reply):
    serve(sock, send(reply))
    assert client.main(ARGV) == 3
    assert capfdbinary.readouterr().out == b""


def test_a_silent_service_is_given_up_on(sock, capfdbinary, monkeypatch):
    assert client.ANSWER_TIMEOUT == 3
    monkeypatch.setattr(client, "ANSWER_TIMEOUT", 0.3)
    release = threading.Event()
    serve(sock, lambda conn: release.wait(5))
    at = time.monotonic()
    assert client.main(ARGV) == 3
    assert time.monotonic() - at < 2
    assert capfdbinary.readouterr().out == b""
    release.set()


def test_a_slow_trickle_does_not_stretch_the_deadline(sock, capfdbinary, monkeypatch):
    monkeypatch.setattr(client, "ANSWER_TIMEOUT", 0.3)

    def trickle(conn):
        try:
            conn.sendall(b"ok 1000\n")
            for _ in range(40):
                time.sleep(0.1)
                conn.sendall(b"x")
        except OSError:
            pass

    serve(sock, trickle)
    at = time.monotonic()
    assert client.main(ARGV) == 3
    assert time.monotonic() - at < 2
    assert capfdbinary.readouterr().out == b""


def test_the_request(sock, capfdbinary, monkeypatch):
    for k in [k for k in os.environ if k.startswith("CCFZF_") and k != "CCFZF_STATE_SOCKET"]:
        monkeypatch.delenv(k)
    monkeypatch.setenv("CCFZF_SHOW_HIDDEN", "1")
    monkeypatch.setenv("CCFZF_STATE_DUMP_MAX_AGE", "0")
    monkeypatch.setenv("CODEX_HOME", "/codex")
    monkeypatch.delenv("XDG_CACHE_HOME", raising=False)
    seen = serve(sock, ok(b"{}"))
    assert client.main(ARGV) == 0
    req = seen[0]
    assert req["op"] == "state"
    assert req["argv"] == ARGV[:8] + [""] + ARGV[9:]
    assert req["ifChanged"] == "abc123"
    assert req["fresh"] is True
    assert req["script"] == str(ROOT / "ccfzf")
    assert req["home"] == os.path.expanduser("~")
    env = req["env"]
    assert env["CCFZF_SHOW_HIDDEN"] == "1" and env["CODEX_HOME"] == "/codex"
    assert "XDG_CACHE_HOME" not in env
    assert "CCFZF_STATE_DUMP_MAX_AGE" not in env and "CCFZF_STATE_SOCKET" not in env


@pytest.mark.parametrize("value,fresh,sent", [
    (None, False, False), ("0", True, False), ("-1", True, False),
    ("5", False, True),   # служба так часто не пишет - пусть откажет, и обёртка посчитает сама
    ("junk", False, True),
])
def test_the_dump_age(sock, capfdbinary, monkeypatch, value, fresh, sent):
    monkeypatch.delenv("CCFZF_STATE_DUMP_MAX_AGE", raising=False)
    if value is not None:
        monkeypatch.setenv("CCFZF_STATE_DUMP_MAX_AGE", value)
    seen = serve(sock, ok(b"{}"))
    assert client.main(ARGV) == 0
    assert seen[0]["fresh"] is fresh
    assert ("CCFZF_STATE_DUMP_MAX_AGE" in seen[0]["env"]) is sent


@pytest.mark.parametrize("argv,env", [
    (ARGV[:1] + ["marks"] + ARGV[2:], {}),
    (ARGV[:6] + ["../c"] + ARGV[7:], {}),
    (ARGV, {"CCFZF_HIDE_CONFIG": "hide.json"}),
    (ARGV, {"CODEX_HOME": "codex"}),
    (ARGV, {"XDG_CACHE_HOME": "cache"}),
    (ARGV, {"CLAUDE_WT_TYPED_LOG": "typed.jsonl"}),
    (ARGV, {"CLAUDE_WT_TELEGRAM_DIR": "connect"}),
    (ARGV, {"CLAUDE_WT_TELEGRAM_CONFIG": "telegram.env"}),
    (ARGV[:1] + ["500"] + ARGV[2:], {}),  # числом может быть только предел
])
def test_a_relative_path_is_not_asked_about(sock, capfdbinary, monkeypatch, argv, env):
    """Относительный путь у службы и клиента из разных каталогов - разные файлы."""
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    seen = serve(sock, ok(b"{}"))
    assert client.main(argv) == 3
    assert seen == [] and capfdbinary.readouterr().out == b""


def test_the_stamp_is_the_newest_of_the_script_and_serve(tmp_path):
    """RF-1: после git pull мог смениться один serve/*.py, а не ccfzf."""
    (tmp_path / "serve").mkdir()
    script = tmp_path / "ccfzf"
    script.write_text("x")
    for name in ("engine.py", "service.py"):
        (tmp_path / "serve" / name).write_text("x")
    (tmp_path / "serve" / "note.txt").write_text("x")
    for p in (script, *(tmp_path / "serve").iterdir()):
        os.utime(p, (1000, 1000))
    assert client.stamp(str(script)) == 1000
    os.utime(tmp_path / "serve" / "engine.py", (2000, 2000))
    assert client.stamp(str(script)) == 2000
    os.utime(script, (3000, 3000))
    assert client.stamp(str(script)) == 3000
    os.utime(tmp_path / "serve" / "note.txt", (4000, 4000))
    assert client.stamp(str(script)) == 3000


def test_a_reader_that_went_away_is_not_code_3(sock):
    """Часть ответа уже могла уйти в stdout: считать самим и дописывать нельзя."""
    serve(sock, ok(b"x" * 4_000_000))
    r, w = os.pipe()
    os.close(r)
    p = subprocess.run([sys.executable, str(ROOT / "serve" / "client.py"), *ARGV], stdout=w, stderr=subprocess.PIPE)
    os.close(w)
    assert p.returncode == 4
