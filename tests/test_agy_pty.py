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


def _load_proxy_module():
    import importlib.util

    spec = importlib.util.spec_from_file_location("agy_pty_mod", PROXY)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_draft_tracker_ignores_dcs_apc_pm_sos_osc_and_private_csi():
    """Стартовые ответы терминала (DCS/APC/PM/SOS/OSC/private CSI) не ставят draft_dirty."""
    mod = _load_proxy_module()
    tr = mod.DraftTracker(grace_sec=1.5)
    startup_burst = (
        b"\x1bP>|WezTerm 20240203-110809-5046fc22\x1b\\"  # DCS XTVERSION
        b"\x1bP1+r544e=787465726d\x1b\\"  # DCS XTGETTCAP
        b"\x1b_Gi=31;OK\x1b\\"  # APC Kitty graphics response
        b"\x1b^private message\x1b\\"  # PM
        b"\x1bXsos payload\x1b\\"  # SOS
        b"\x1b]11;rgb:1e1e/1e1e/2e2e\x1b\\"  # OSC 11 с ST
        b"\x1b]10;rgb:ffff/ffff/ffff\x07"  # OSC 10 с BEL
        b"\x1b[?1u"  # Kitty keyboard query response
        b"\x1b[?65;4;6;18;22c"  # DA1
        b"\x1b[>0;276;0c"  # DA2
        b"\x1b[I\x1b[O"  # Focus
    )
    tr.feed(startup_burst, now=10.0)
    assert tr.draft_dirty is False
    assert tr.is_typing(10.0) is False


@pytest.mark.parametrize(
    "seq",
    [
        b"\x1b[13u",  # Kitty Enter
        b"\x1b[13;1u",  # Kitty Enter (mod=1)
        b"\x1b[13;1:1u",  # Kitty Enter press
        b"\x1b[13;129u",  # Kitty Enter с NumLock (1 + 128)
        b"\x1b[57414u",  # Kitty KP_ENTER
        b"\x1b[99;5u",  # Kitty Ctrl+C
        b"\x1b[1089::99;5u",  # Kitty Ctrl+С (русская раскладка, base=99)
        b"\x1b[117;5u",  # Kitty Ctrl+U
        b"\x1b[1075::117;5u",  # Kitty Ctrl+Г (русская раскладка, base=117)
        b"\x1b[100;5u",  # Kitty Ctrl+D
        b"\x1b[27;1;13~",  # modifyOtherKeys Enter
        b"\x1b[27;5;99~",  # modifyOtherKeys Ctrl+C
        b"\x1b[27;5;117~",  # modifyOtherKeys Ctrl+U
    ],
)
def test_draft_tracker_kitty_and_modify_other_keys_reset_draft(seq):
    """Enter, Ctrl+C, Ctrl+U, Ctrl+D в Kitty protocol и modifyOtherKeys сбрасывают draft_dirty."""
    mod = _load_proxy_module()
    tr = mod.DraftTracker(grace_sec=0.1)
    tr.feed(b"draft text", now=1.0)
    assert tr.draft_dirty is True
    tr.feed(seq, now=1.05)
    assert tr.draft_dirty is False
    assert tr.is_typing(1.2) is False


def test_draft_tracker_kitty_shift_enter_and_release_keep_draft():
    """Shift+Enter (перенос строки) и key release не сбрасывают черновик."""
    mod = _load_proxy_module()
    tr = mod.DraftTracker(grace_sec=0.1)
    tr.feed(b"line1", now=1.0)
    assert tr.draft_dirty is True
    tr.feed(b"\x1b[13;2u", now=1.05)  # Shift+Enter
    assert tr.draft_dirty is True
    tr.feed(b"\x1b[13;1:3u", now=1.06)  # Enter release
    assert tr.draft_dirty is True


def test_draft_cleared_by_state_turn_at_and_keeps_newer_draft(tmp_path):
    """Сдвиг turnAt в <id>.state.json позже last_printable_wall сбрасывает залипший draft_dirty."""
    bus_dir = tmp_path / "bus"
    state_dir = tmp_path / "state"
    agy_dir = tmp_path / "agy"
    conv_id = "22222222-3333-4444-8555-666666666666"
    (agy_dir / "presence").mkdir(parents=True)
    lock_file = agy_dir / "presence" / f"{conv_id}.lock"
    lock_file.write_text("", encoding="utf-8")
    state_dir.mkdir(parents=True)
    state_path = state_dir / f"{conv_id}.state.json"

    out_file = tmp_path / "child.log"
    child_code = (
        "import os, sys, tty\n"
        f"lock_fh = open({str(lock_file)!r}, 'r+')\n"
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
        "  if b'TURN_WAKE' in buf: break\n"
        "lock_fh.close()\n"
    )
    env = {**os.environ, "CCFZF_AGY_DIR": str(agy_dir), "CCFZF_AGY_PTY_TYPING_GRACE_MS": "100"}
    proc = subprocess.Popen(
        [
            sys.executable,
            str(PROXY),
            "--bus-dir",
            str(bus_dir),
            "--state-dir",
            str(state_dir),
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
        sock = wait_for_sock(bus_dir / "pty")
        wait_for_file_text(out_file, "RAW_READY")
        assert proc.stdin is not None
        # Набираем текст без Enter — wake заблокирован.
        proc.stdin.write(b"stuck draft")
        proc.stdin.flush()
        wait_for_file_text(out_file, "stuck draft")
        assert send_wake(sock, {"action": "wake", "text": "BLOCKED"})["ok"] is False

        # Ход стартовал/завершился после набора черновика -> turnAt новее last_printable_wall.
        turn_at = time.time() + 0.5
        state_path.write_text(
            json.dumps({"sessionId": conv_id, "state": "review", "turnAt": turn_at, "updated": int(turn_at)}),
            encoding="utf-8",
        )
        resp_ok = send_wake(sock, {"action": "wake", "text": "TURN_WAKE"})
        assert resp_ok == {"ok": True}
        wait_for_file_text(out_file, "TURN_WAKE")
        proc.wait(timeout=5)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def test_draft_tracker_keeps_draft_typed_after_turn_at():
    """Новый черновик, набранный после turnAt, не сбрасывается страховкой turnAt."""
    mod = _load_proxy_module()
    tr = mod.DraftTracker(grace_sec=0.1)
    tr.feed(b"old", now=1.0, wall_now=100.0)
    assert tr.clear_if_turn_started(101.0) is True
    assert tr.draft_dirty is False

    tr.feed(b"new", now=2.0, wall_now=102.0)
    assert tr.clear_if_turn_started(101.0) is False
    assert tr.draft_dirty is True


def test_socket_title_action_writes_osc0_to_stdout(tmp_path):
    """Запрос action=title по Unix-сокету пишет OSC 0 в stdout прокси."""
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
        "  buf += ch\n"
        "  if b'EXIT_ME' in buf: break\n"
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

        bad = send_wake(sock, {"action": "title", "name": "  \x07\x1b "})
        assert bad["ok"] is False

        ok = send_wake(sock, {"action": "title", "name": "co-cifra-done"})
        assert ok == {"ok": True}

        assert proc.stdin is not None
        proc.stdin.write(b"EXIT_ME")
        proc.stdin.flush()
        stdout, _ = proc.communicate(timeout=5)
        assert b"\x1b]0;co-cifra-done\x07" in stdout
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
