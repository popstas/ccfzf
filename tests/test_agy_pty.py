"""Тесты локального PTY-прокси cli/lib/bus/adapters/agy-pty.py."""
from __future__ import annotations

import json
import os
from pathlib import Path
import socket
import stat
import subprocess
import sys
import time

import pytest

REPO = Path(__file__).resolve().parent.parent
PROXY = REPO / "cli" / "lib" / "bus" / "adapters" / "agy-pty.py"


def wait_for_sock(pty_dir: Path, timeout: float = 5.0) -> Path:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if pty_dir.is_dir():
            socks = sorted(pty_dir.glob("agy-*.sock"))
            if socks:
                return socks[0]
        time.sleep(0.03)
    raise AssertionError(f"Сокет agy-*.sock не появился в {pty_dir}")


def send_wake(sock_path: Path, payload: dict, timeout: float = 3.0) -> dict:
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(timeout)
        s.connect(str(sock_path))
        s.sendall((json.dumps(payload) + "\n").encode("utf-8"))
        data = b""
        while b"\n" not in data:
            chunk = s.recv(4096)
            if not chunk:
                break
            data += chunk
    return json.loads(data.decode("utf-8").strip())


def wait_for_file_text(path: Path, needle: str, timeout: float = 5.0) -> str:
    deadline = time.monotonic() + timeout
    last = ""
    while time.monotonic() < deadline:
        if path.is_file():
            last = path.read_text(encoding="utf-8", errors="replace")
            if needle in last:
                return last
        time.sleep(0.03)
    raise AssertionError(f"Не дождались {needle!r} в {path}; последнее: {last!r}")


def test_exit_code_forwarded_and_socket_cleaned(tmp_path):
    """Прозрачный запуск в PTY возвращает код выхода ребёнка и удаляет сокет."""
    bus_dir = tmp_path / "bus"
    r0 = subprocess.run(
        [sys.executable, str(PROXY), "--bus-dir", str(bus_dir), "--", sys.executable, "-c", "import sys; sys.exit(0)"],
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert r0.returncode == 0
    assert not list((bus_dir / "pty").glob("agy-*.sock"))

    r42 = subprocess.run(
        [sys.executable, str(PROXY), "--bus-dir", str(bus_dir), "--", sys.executable, "-c", "import sys; sys.exit(42)"],
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert r42.returncode == 42
    assert not list((bus_dir / "pty").glob("agy-*.sock"))


def test_socket_mode_0600_and_wake_delivers_text_with_cr(tmp_path):
    """Сокет создаётся с правами 0600; wake шлёт текст и \\r в stdin ребёнка."""
    bus_dir = tmp_path / "bus"
    out_file = tmp_path / "child.log"
    child_code = (
        "import sys; "
        f"fh = open({str(out_file)!r}, 'w', buffering=1); "
        "line = sys.stdin.readline(); "
        "fh.write(repr(line) + '\\n'); "
        "fh.close()"
    )
    proc = subprocess.Popen(
        [sys.executable, str(PROXY), "--bus-dir", str(bus_dir), "--", sys.executable, "-c", child_code],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        sock = wait_for_sock(bus_dir / "pty")
        mode = stat.S_IMODE(sock.stat().st_mode)
        assert mode == 0o600
        resp = send_wake(sock, {"action": "wake", "text": "PING"})
        assert resp == {"ok": True}
        content = wait_for_file_text(out_file, "PING")
        assert "PING" in content
        proc.wait(timeout=5)
        assert proc.returncode == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
    assert not sock.exists()


def test_draft_dirty_blocks_wake_until_cr_or_ctrl_c(tmp_path):
    """Черновик пользователя блокирует wake до \\r, ^C или ^U."""
    bus_dir = tmp_path / "bus"
    out_file = tmp_path / "child.log"
    child_code = (
        "import os, sys, tty\n"
        "fd = sys.stdin.fileno()\n"
        "tty.setraw(fd)\n"
        f"fh = open({str(out_file)!r}, 'wb', buffering=0)\n"
        "fh.write(b'RAW_READY\\n')\n"
        "buf = b''\n"
        "while True:\n"
        "  ch = os.read(fd, 64)\n"
        "  if not ch: break\n"
        "  fh.write(ch)\n"
        "  buf += ch\n"
        "  if b'STOP_NOW' in buf: break\n"
    )
    env = {**os.environ, "CCFZF_AGY_PTY_TYPING_GRACE_MS": "100"}
    proc = subprocess.Popen(
        [sys.executable, str(PROXY), "--bus-dir", str(bus_dir), "--", sys.executable, "-c", child_code],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )
    try:
        sock = wait_for_sock(bus_dir / "pty")
        wait_for_file_text(out_file, "RAW_READY")
        assert proc.stdin is not None
        # Пользователь начал набирать текст без Enter.
        proc.stdin.write(b"draft text")
        proc.stdin.flush()
        wait_for_file_text(out_file, "draft text")

        resp_blocked = send_wake(sock, {"action": "wake", "text": "SHOULD_NOT_GO"})
        assert resp_blocked["ok"] is False
        assert "typing" in resp_blocked["reason"]
        assert "SHOULD_NOT_GO" not in out_file.read_text(encoding="utf-8", errors="replace")

        # Сброс черновика через ^C, затем ждём короткий grace.
        proc.stdin.write(b"\x03")
        proc.stdin.flush()
        time.sleep(0.18)

        resp_after_ctrl_c = send_wake(sock, {"action": "wake", "text": "AFTER_C"})
        assert resp_after_ctrl_c == {"ok": True}
        wait_for_file_text(out_file, "AFTER_C")

        # Снова печатаем, проверяем блок, затем сбрасываем через Enter (\r).
        proc.stdin.write(b"more")
        proc.stdin.flush()
        wait_for_file_text(out_file, "more")
        assert send_wake(sock, {"action": "wake", "text": "NOPE"})["ok"] is False

        proc.stdin.write(b"\r")
        proc.stdin.flush()
        time.sleep(0.18)

        resp_stop = send_wake(sock, {"action": "wake", "text": "STOP_NOW"})
        assert resp_stop == {"ok": True}
        wait_for_file_text(out_file, "STOP_NOW")
        proc.wait(timeout=5)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def test_ansi_focus_and_mouse_do_not_set_draft_dirty(tmp_path):
    """ANSI focus/mouse последовательности не считаются набором черновика."""
    bus_dir = tmp_path / "bus"
    out_file = tmp_path / "child.log"
    child_code = (
        "import os, sys, tty\n"
        "fd = sys.stdin.fileno()\n"
        "tty.setraw(fd)\n"
        f"fh = open({str(out_file)!r}, 'wb', buffering=0)\n"
        "fh.write(b'RAW_READY\\n')\n"
        "buf = b''\n"
        "while True:\n"
        "  ch = os.read(fd, 64)\n"
        "  if not ch: break\n"
        "  fh.write(ch)\n"
        "  buf += ch\n"
        "  if b'WAKE_OK' in buf: break\n"
    )
    proc = subprocess.Popen(
        [sys.executable, str(PROXY), "--bus-dir", str(bus_dir), "--", sys.executable, "-c", child_code],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        sock = wait_for_sock(bus_dir / "pty")
        wait_for_file_text(out_file, "RAW_READY")
        assert proc.stdin is not None
        proc.stdin.write(b"\x1b[I\x1b[O\x1b[<0;10;5M\x1b[<0;10;5m")
        proc.stdin.flush()
        time.sleep(0.1)

        resp = send_wake(sock, {"action": "wake", "text": "WAKE_OK"})
        assert resp == {"ok": True}
        wait_for_file_text(out_file, "WAKE_OK")
        proc.wait(timeout=5)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def test_standalone_esc_before_enter_does_not_wedge_draft_dirty(tmp_path):
    """Одиночный Esc перед Enter/^C не глотает сброс черновика."""
    bus_dir = tmp_path / "bus"
    out_file = tmp_path / "child.log"
    child_code = (
        "import os, sys, tty\n"
        "fd = sys.stdin.fileno()\n"
        "tty.setraw(fd)\n"
        f"fh = open({str(out_file)!r}, 'wb', buffering=0)\n"
        "fh.write(b'RAW_READY\\n')\n"
        "buf = b''\n"
        "while True:\n"
        "  ch = os.read(fd, 64)\n"
        "  if not ch: break\n"
        "  fh.write(ch)\n"
        "  buf += ch\n"
        "  if b'UNWEDGED' in buf: break\n"
    )
    env = {**os.environ, "CCFZF_AGY_PTY_TYPING_GRACE_MS": "100"}
    proc = subprocess.Popen(
        [sys.executable, str(PROXY), "--bus-dir", str(bus_dir), "--", sys.executable, "-c", child_code],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )
    try:
        sock = wait_for_sock(bus_dir / "pty")
        wait_for_file_text(out_file, "RAW_READY")
        assert proc.stdin is not None
        # Пользователь набрал черновик, нажал одиночный Esc, затем Enter (\r).
        proc.stdin.write(b"draft\x1b\r")
        proc.stdin.flush()
        wait_for_file_text(out_file, "draft")
        time.sleep(0.18)

        resp = send_wake(sock, {"action": "wake", "text": "UNWEDGED"})
        assert resp == {"ok": True}
        wait_for_file_text(out_file, "UNWEDGED")
        proc.wait(timeout=5)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def test_safety_net_sweep_wakes_idle_session_with_mail(tmp_path):
    """Фоновый sweep будит простаивающий процесс при непустом ящике."""
    bus_dir = tmp_path / "bus"
    state_dir = tmp_path / "state"
    agy_dir = tmp_path / "agy"
    conv_id = "11111111-2222-4333-8444-555555555555"
    (agy_dir / "presence").mkdir(parents=True)
    lock_file = agy_dir / "presence" / f"{conv_id}.lock"
    lock_file.write_text("", encoding="utf-8")

    state_dir.mkdir(parents=True)
    (state_dir / f"{conv_id}.state.json").write_text(
        json.dumps({"sessionId": conv_id, "state": "review", "updated": int(time.time()) - 10}),
        encoding="utf-8",
    )
    mail_dir = bus_dir / "mail" / conv_id
    mail_dir.mkdir(parents=True)
    (mail_dir / "1000-msg1.json").write_text(json.dumps({"id": "msg1"}), encoding="utf-8")

    out_file = tmp_path / "child.log"
    child_code = (
        "import os, sys, tty\n"
        f"lock_fh = open({str(lock_file)!r}, 'r+')\n"
        "fd = sys.stdin.fileno()\n"
        "tty.setraw(fd)\n"
        f"fh = open({str(out_file)!r}, 'wb', buffering=0)\n"
        "buf = b''\n"
        "while True:\n"
        "  ch = os.read(fd, 128)\n"
        "  if not ch: break\n"
        "  fh.write(ch)\n"
        "  buf += ch\n"
        "  if b'SWEEP_TRIGGER' in buf and b'\\r' in buf: break\n"
        "lock_fh.close()\n"
    )
    env = {
        **os.environ,
        "CCFZF_AGY_DIR": str(agy_dir),
        "CCFZF_AGY_PTY_SWEEP_MS": "150",
        "CCFZF_AGY_PTY_IDLE_MIN_MS": "100",
        "CCFZF_AGY_PTY_COOLDOWN_MS": "500",
    }
    proc = subprocess.Popen(
        [
            sys.executable,
            str(PROXY),
            "--bus-dir",
            str(bus_dir),
            "--state-dir",
            str(state_dir),
            "--wake-text",
            "SWEEP_TRIGGER",
            "--",
            sys.executable,
            "-c",
            child_code,
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )
    try:
        wait_for_sock(bus_dir / "pty")
        content = wait_for_file_text(out_file, "SWEEP_TRIGGER", timeout=5.0)
        assert "SWEEP_TRIGGER" in content
        proc.wait(timeout=5)
        assert proc.returncode == 0
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
