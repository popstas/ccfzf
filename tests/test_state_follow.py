"""`ccfzf --follow` (serve/client.py): по строке на интервал, каждая - ответ `--state --if-changed`;
читателя нет - выход, службы нет или отказ - код 3."""
import contextlib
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
sys.path.insert(0, str(ROOT / "tests"))

if not sys.platform.startswith("linux"):
    pytest.skip("служба только на Linux", allow_module_level=True)
from test_state_client import ARGV
from test_state_service import plain, short, wait_for, world  # noqa: F401 - фикстуры

# client.py как есть, но с коротким сроком молчания читателя.
RUN = "import sys; sys.path.insert(0, %r); import client; client.SILENCE = float(sys.argv[1]); " \
      "sys.exit(client.main(sys.argv[2:]))" % str(ROOT / "serve")


def doc(n, pad=0):
    return '{"generated":1,"pad":"%s","follow":true,"fingerprint":"a%d"}' % ("x" * pad, n)


UNCHANGED = '{"unchanged":true,"fingerprint":"a1","generated":2.5}'


class Fake:
    """Служба на столько запросов, сколько дано ответов; потом сокет закрыт - службы нет."""

    def __init__(self, path, replies):
        self.seen = []
        self.listener = socket.socket(socket.AF_UNIX)
        self.listener.bind(path)
        self.listener.listen()
        threading.Thread(target=self.run, args=(list(replies),), daemon=True).start()

    def run(self, replies):
        while replies:
            conn = self.listener.accept()[0]
            with conn:
                self.seen.append(json.loads(conn.makefile("rb").readline()))
                body = replies.pop(0).encode()
                if not replies:
                    self.listener.close()
                try:
                    conn.sendall(body if body.startswith(b"refused") else b"ok %d\n%s" % (len(body), body))
                except OSError:
                    pass


@pytest.fixture
def follow():
    """Запустить клиента против поддельной службы: start(replies, silence, interval) -> (Popen, Fake)."""
    d = tempfile.mkdtemp(prefix="ccs-")
    procs = []

    def start(replies, silence=30, interval="0.05", **popen):
        path = os.path.join(d, "s")
        fake = Fake(path, replies) if replies is not None else None
        io = {"stdin": subprocess.PIPE, "stdout": subprocess.PIPE, "stderr": subprocess.PIPE, **popen}
        p = subprocess.Popen([sys.executable, "-c", RUN, str(silence), "follow", interval, *ARGV[:8], "", *ARGV[9:]],
                             env={**os.environ, "CCFZF_STATE_SOCKET": path}, **io)
        procs.append(p)
        return p, fake

    yield start
    for p in procs:
        p.kill()
        p.wait()
        for f in (p.stdin, p.stdout, p.stderr):
            if f:
                with contextlib.suppress(BrokenPipeError):  # в буфере stdin остался перевод строки
                    f.close()
    shutil.rmtree(d)


def test_each_line_answers_the_fingerprint_of_the_previous_one(follow):
    replies = [doc(1), UNCHANGED, doc(2)]
    p, fake = follow(replies)
    assert p.wait(10) == 3  # ответы кончились, службы нет
    assert p.stdout.read().decode() == "".join(r + "\n" for r in replies)
    assert [r["ifChanged"] for r in fake.seen] == ["", "a1", "a1"]
    assert p.stderr.read() == b""


@pytest.mark.parametrize("reply", ["refused stale", "refused env"])
def test_a_refusal_ends_the_stream_with_nothing_more_on_stdout(follow, reply):
    """RF-2: после git pull поток поднимает читатель заново - уже новой обёрткой."""
    p, _ = follow([doc(1), reply, doc(2)])
    assert p.wait(10) == 3
    assert p.stdout.read().decode() == doc(1) + "\n"


def test_no_service_is_code_3_and_nothing_on_stdout(follow):
    p, _ = follow(None)
    assert p.wait(10) == 3
    assert p.stdout.read() == p.stderr.read() == b""


def test_a_closed_stdin_is_the_end_at_once(follow):
    p, _ = follow([doc(1)] + [UNCHANGED] * 1000)
    assert p.stdout.readline()
    at = time.monotonic()
    p.stdin.close()
    assert p.wait(10) == 0
    assert time.monotonic() - at < 2
    assert p.stderr.read() == b""


def test_a_silent_reader_is_given_up_on_and_a_beating_one_is_not(follow):
    p, _ = follow([doc(1)] + [UNCHANGED] * 1000, silence=1, stdout=subprocess.DEVNULL)
    for _ in range(5):
        time.sleep(0.4)
        p.stdin.write(b"\n")
        p.stdin.flush()
    assert p.poll() is None
    at = time.monotonic()
    assert p.wait(10) == 0
    assert 0.5 < time.monotonic() - at < 5


def test_a_reader_that_neither_reads_nor_writes_is_given_up_on(follow):
    """Сон ноутбука: строка в 800 КБ не лезет в канал, запись стоит - срок молчания идёт всё равно."""
    p, _ = follow([doc(1, 800_000)], silence=1)
    assert p.wait(10) == 0
    assert p.stderr.read() == b""


def test_a_closed_stdout_is_the_end_without_a_traceback(follow):
    r, w = os.pipe()
    os.close(r)
    p, _ = follow([doc(1, 800_000)], stdout=w)
    os.close(w)
    assert p.wait(10) == 0
    assert p.stderr.read() == b""


# --- настоящий `ccfzf` --------------------------------------------------------

def test_the_first_line_is_the_state_answer(world):  # noqa: F811
    alone, by = world.run("--state")
    assert by == "self" and json.loads(alone)["follow"] is True  # прямой расчёт объявляет возможность
    service = world.serve()
    answered, by = world.run("--state")
    assert by == "service" and json.loads(answered)["follow"] is True
    p = subprocess.Popen([str(world.repo / "ccfzf"), "--follow"], env=world.env,
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        first = p.stdout.readline().decode()
        assert first.endswith("\n") and plain(first) == plain(answered) == plain(alone)
        second = json.loads(p.stdout.readline())
        # zellij - процессы всей машины: соседний тест может сменить ответ между строками
        assert second.get("unchanged") or plain(json.dumps(second)) == plain(first)
        service.kill()
        service.wait()
        assert p.wait(10) == 3
        assert all(json.loads(line) for line in p.stdout.read().splitlines())
        assert p.stderr.read() == b""
    finally:
        p.kill()
        p.wait()


def test_without_a_service_the_wrapper_is_code_3(world):  # noqa: F811
    r = subprocess.run([str(world.repo / "ccfzf"), "--follow"], env=world.env, capture_output=True, timeout=30)
    assert (r.returncode, r.stdout) == (3, b"")


@pytest.mark.parametrize("args", [
    ["--follow", "--state"], ["--follow", "--dump"], ["--follow", "--serve"], ["--follow", "--search"],
    ["--follow", "--if-changed", "ab"], ["--follow", "project"], ["--state", "--interval", "1"],
    ["--follow", "--interval", "0"], ["--follow", "--interval", "x"], ["--follow", "--interval", "10000"],
    ["--follow", "--interval"],
])
def test_flags_that_do_not_go_together(world, args):  # noqa: F811
    r = subprocess.run([str(world.repo / "ccfzf"), *args], env=world.env, capture_output=True, text=True, timeout=30)
    assert (r.returncode, r.stdout) == (2, ""), r.stderr


def test_the_capability_is_not_part_of_the_fingerprint(world):  # noqa: F811
    """Иначе читатель со старым отпечатком получал бы полный ответ после выкатки - и наоборот."""
    answer = json.loads(world.run("--state")[0])
    text = (world.repo / "ccfzf").read_text(encoding="utf-8")
    line = '            answer["follow"] = True\n'
    assert line in text
    (world.repo / "ccfzf").write_text(text.replace(line, "            pass\n"), encoding="utf-8")
    without = json.loads(world.run("--state", "--if-changed", answer["fingerprint"])[0])
    assert without.get("unchanged") is True
