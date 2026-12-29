"""claude-wt-new подтверждает диалог "Loading development channels" за человека.

Окно здесь настоящее: псевдотерминал, управляющий для обёртки. Вместо claude -
скрипт, который рисует снятые с claude 2.1.353 байты диалога и пишет в файл всё,
что пришло ему на ввод. Команды теста: `s` - назвать размер окна, `q` - выйти.
"""
import fcntl
import os
import pathlib
import select
import signal
import struct
import subprocess
import termios
import time

import pytest

from test_claude_wt_new import WRAPPER, Env, side

FIXTURES = pathlib.Path(__file__).resolve().parent / "fixtures"
CHANNEL = "server:telegram-delegate\n"

FAKE = r"""#!/usr/bin/env python3
import fcntl, os, signal, struct, sys, termios, time, tty
if sys.argv[1:] == ["agents", "--json"]:
    sys.stdout.write(open(os.environ["FAKE_AGENTS"]).read())
    sys.exit(0)

def size():
    return struct.unpack("HHHH", fcntl.ioctl(0, termios.TIOCGWINSZ, bytes(8)))[:2]

tty.setraw(0, termios.TCSANOW)
open(os.environ["FAKE_PID"], "w").write(str(os.getpid()))
time.sleep(float(os.environ.get("FAKE_DELAY", "0")))
if os.environ.get("FAKE_DIALOG"):
    os.write(1, open(os.environ["FAKE_DIALOG"], "rb").read())
os.write(1, ("[ready %s %dx%d]" % ((os.ttyname(0),) + size())).encode())
keys = open(os.environ["FAKE_KEYS"], "ab", buffering=0)
while True:
    data = os.read(0, 1024)
    if not data:
        break
    keys.write(data)
    if b"s" in data:
        os.write(1, ("[size %dx%d]" % size()).encode())
    if b"q" in data:
        break
if os.environ.get("FAKE_SIGNAL"):
    os.kill(os.getpid(), getattr(signal, os.environ["FAKE_SIGNAL"]))
    time.sleep(5)
sys.exit(int(os.environ.get("FAKE_EXIT", "0")))
"""


def winsize(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


class Window:
    """claude-wt-new в своём окне: пара pty, где slave - его терминал."""

    def __init__(self, channels=CHANNEL, dialog="dev-channels-dialog-120.bin",
                 **extra):
        self.e = e = Env()
        e.fake.write_text(FAKE, encoding="utf-8")
        side(e, channels=channels)
        self.keys_file = e.root / "keys"
        self.pid_file = e.root / "pid"
        env = {"FAKE_KEYS": str(self.keys_file), "FAKE_PID": str(self.pid_file)}
        if dialog:
            env["FAKE_DIALOG"] = str(FIXTURES / dialog)
        env.update(extra)
        self.master, slave = os.openpty()
        winsize(slave, 40, 100)
        self.tty = os.ttyname(slave)
        self.p = subprocess.Popen(
            [str(WRAPPER), *map(str, e.good())], env=e.env(env),
            stdin=slave, stdout=slave, stderr=slave, start_new_session=True,
            preexec_fn=lambda: fcntl.ioctl(0, termios.TIOCSCTTY, 0))
        os.close(slave)
        self.seen = b""

    def pump(self, seconds, until=None):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if until and until in self.seen:
                return
            if self.master is None:
                return
            if select.select([self.master], [], [], 0.05)[0]:
                try:
                    data = os.read(self.master, 65536)
                except OSError:
                    return
                if not data:
                    return
                self.seen += data
        assert not until, (until, self.seen)

    def type(self, data):
        os.write(self.master, data)

    def keys(self):
        return self.keys_file.read_bytes() if self.keys_file.exists() else b""

    def finish(self):
        """Дать команду выйти и вернуть код обёртки."""
        self.type(b"q")
        return self.wait()

    def wait(self):
        end = time.monotonic() + 15
        while self.p.poll() is None and time.monotonic() < end:
            self.pump(0.1)
        assert self.p.poll() is not None, self.seen
        return self.p.returncode

    def close(self):
        if self.master is not None:
            os.close(self.master)
            self.master = None

    def fake_alive(self):
        try:
            os.kill(int(self.pid_file.read_text()), 0)
        except ProcessLookupError:
            return False
        return True


@pytest.fixture
def window():
    opened = []

    def make(*args, **kw):
        w = Window(*args, **kw)
        opened.append(w)
        return w

    yield make
    for w in opened:
        if w.p.poll() is None:
            os.killpg(w.p.pid, signal.SIGKILL)
            w.p.wait()
        w.close()


@pytest.mark.parametrize("dialog", ["dev-channels-dialog-120.bin",
                                    "dev-channels-dialog-40.bin"])
def test_the_dialog_is_confirmed_with_one_enter(window, dialog):
    w = window(dialog=dialog)
    w.pump(10, until=b"[ready ")
    w.pump(2.5)
    assert w.keys() == b"\r", w.seen
    assert w.finish() == 0
    assert w.keys() == b"\rq"


def other_channel_listed(raw):
    return raw.replace(b"server:telegram-delegate",
                       b"server:telegram-delegate, server:x-1")


def exit_selected(raw):
    return raw.replace(b"\xe2\x9d\xaf\x1b[5G", b" \x1b[5G").replace(
        b"\x1b[5G\x1b[38;5;248m2.", b"\xe2\x9d\xaf\x1b[5G\x1b[38;5;248m2.")


def another_dialog(raw):
    return raw.replace(b"Loading\x1b[20Gdevelopment", b"Trusting\x1b[20Gdevelopment")


@pytest.mark.parametrize("change", [other_channel_listed, exit_selected,
                                    another_dialog])
def test_an_unexpected_screen_gets_no_key(window, tmp_path, change):
    raw = (FIXTURES / "dev-channels-dialog-120.bin").read_bytes()
    assert change(raw) != raw
    changed = tmp_path / "dialog.bin"
    changed.write_bytes(change(raw))
    w = window(dialog=str(changed))
    w.pump(10, until=b"[ready ")
    w.pump(2.5)
    assert w.keys() == b""
    assert w.finish() == 0


def test_a_dialog_after_the_deadline_gets_no_key(window):
    w = window(FAKE_DELAY="1.5", CCFZF_DEV_CHANNELS_CONFIRM_SEC="0.5")
    w.pump(10, until=b"[ready ")
    w.pump(2.5)
    assert w.keys() == b""
    assert w.finish() == 0


@pytest.mark.parametrize("channels,extra", [
    ("server:x-1\n", {}),
    ("server:telegram-delegate\nserver:x-1\n", {}),
    (None, {}),
    (CHANNEL, {"CCFZF_DEV_CHANNELS_CONFIRM_SEC": "0"}),
])
def test_everything_else_keeps_the_window_terminal(window, channels, extra):
    w = window(channels=channels, **extra)
    w.pump(10, until=b"[ready ")
    assert b"[ready " + w.tty.encode() + b" " in w.seen
    w.pump(2.5)
    assert w.keys() == b""
    assert w.finish() == 0


def test_typing_size_and_exit_code_pass_through(window):
    w = window(FAKE_DELAY="0.5", FAKE_EXIT="7")
    w.type(b"ab")
    w.pump(10, until=b" 40x100]")
    assert b"[ready " + w.tty.encode() + b" " not in w.seen, "not wrapped"
    w.pump(2.5)
    w.type(b"cd")
    winsize(w.master, 50, 120)
    w.pump(0.5)
    w.type(b"s")
    w.pump(5, until=b"[size 50x120]")
    assert w.finish() == 7
    assert w.keys() == b"ab\rcdsq"


def test_a_session_killed_by_term_ends_with_zero(window):
    w = window(FAKE_SIGNAL="SIGTERM")
    w.pump(10, until=b"[ready ")
    assert w.finish() == 0


@pytest.mark.parametrize("sig", [signal.SIGTERM, signal.SIGHUP])
def test_a_signal_to_the_window_reaches_claude(window, sig):
    w = window()
    w.pump(10, until=b"[ready ")
    os.killpg(w.p.pid, sig)
    assert w.wait() == 0
    assert not w.fake_alive()


def test_a_closed_window_ends_claude(window):
    w = window()
    w.pump(10, until=b"[ready ")
    w.close()
    assert w.wait() == 0
    assert not w.fake_alive()
