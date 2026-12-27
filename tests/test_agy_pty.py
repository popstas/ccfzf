"""Тесты локального PTY-прокси cli/lib/bus/adapters/agy-pty.py."""
from __future__ import annotations

import json
import os
from pathlib import Path
import socket
import stat
import subprocess
import sys
import tempfile
import time

import pytest

REPO = Path(__file__).resolve().parent.parent
PROXY = REPO / "cli" / "lib" / "bus" / "adapters" / "agy-pty.py"


@pytest.fixture
def short_bus_dir():
    """Короткий каталог в /tmp для Unix-сокета (под pytest-xdist tmp_path + popen-gwN превышает 108 байт AF_UNIX)."""
    with tempfile.TemporaryDirectory(prefix="ap-") as d:
        yield Path(d) / "b"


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


def test_exit_code_forwarded_and_socket_cleaned(short_bus_dir):
    """Прозрачный запуск в PTY возвращает код выхода ребёнка и удаляет сокет."""
    bus_dir = short_bus_dir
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


def test_socket_mode_0600_and_wake_delivers_text_with_cr(tmp_path, short_bus_dir):
    """Сокет создаётся с правами 0600; wake шлёт текст и \\r в stdin ребёнка."""
    bus_dir = short_bus_dir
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


def test_draft_dirty_blocks_wake_until_cr_or_ctrl_c(tmp_path, short_bus_dir):
    """Черновик пользователя блокирует wake до \\r, ^C или ^U."""
    bus_dir = short_bus_dir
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
    env = {
        **os.environ,
        "CCFZF_AGY_PTY_TYPING_GRACE_MS": "100",
        "CCFZF_AGY_PTY_STASH_RESTORE": "0",
    }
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


def test_ansi_focus_and_mouse_do_not_set_draft_dirty(tmp_path, short_bus_dir):
    """ANSI focus/mouse последовательности не считаются набором черновика."""
    bus_dir = short_bus_dir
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


def test_standalone_esc_before_enter_does_not_wedge_draft_dirty(tmp_path, short_bus_dir):
    """Одиночный Esc перед Enter/^C не глотает сброс черновика."""
    bus_dir = short_bus_dir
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
    env = {
        **os.environ,
        "CCFZF_AGY_PTY_TYPING_GRACE_MS": "100",
        "CCFZF_AGY_PTY_STASH_RESTORE": "0",
    }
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


def test_safety_net_sweep_wakes_idle_session_with_mail(tmp_path, short_bus_dir):
    """Фоновый sweep будит простаивающий процесс при непустом ящике."""
    bus_dir = short_bus_dir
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
        b"\x1b[27;1;13~",  # modifyOtherKeys Enter
        b"\x1b[27;5;99~",  # modifyOtherKeys Ctrl+C
        b"\x1b[27;5;117~",  # modifyOtherKeys Ctrl+U
    ],
)
def test_draft_tracker_kitty_and_modify_other_keys_reset_draft(seq):
    """Enter, Ctrl+C и Ctrl+U (в конце строки) в Kitty protocol и modifyOtherKeys сбрасывают draft_dirty."""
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


def test_draft_cleared_by_state_turn_at_and_keeps_newer_draft(tmp_path, short_bus_dir):
    """Сдвиг turnAt в <id>.state.json позже last_printable_wall сбрасывает залипший draft_dirty."""
    bus_dir = short_bus_dir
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
    env = {
        **os.environ,
        "CCFZF_AGY_DIR": str(agy_dir),
        "CCFZF_AGY_PTY_TYPING_GRACE_MS": "100",
        "CCFZF_AGY_PTY_STASH_RESTORE": "0",
    }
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


def test_socket_title_action_writes_osc0_to_stdout(tmp_path, short_bus_dir):
    """Запрос action=title по Unix-сокету пишет OSC 0 в stdout прокси."""
    bus_dir = short_bus_dir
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


def test_draft_tracker_utf8_cyrillic_emoji_and_split_chunks():
    """Кириллица, эмодзи и разрыв UTF-8 между feed() считаются по символам; Backspace до 0 очищает черновик."""
    mod = _load_proxy_module()
    tr = mod.DraftTracker(grace_sec=0.1)

    # Разрываем 2-байтовую 'П' (\xd0\x9f) и 4-байтовый эмодзи '🔥' (\xf0\x9f\x94\xa5) между вызовами feed()
    raw = "Привет🔥".encode("utf-8")
    tr.feed(raw[:1], now=1.0)
    assert tr.is_typing(1.02) is True
    tr.feed(raw[1:5], now=1.02)
    tr.feed(raw[5:13], now=1.04)  # разрыв внутри 🔥
    tr.feed(raw[13:], now=1.06)

    assert tr.draft_text == "Привет🔥"
    assert len(tr.chars) == 7
    assert tr.pos == 7
    assert tr.draft_dirty is True

    # 7 Backspace стирают все 7 символов ровно до пустого буфера
    tr.feed(b"\x7f" * 7, now=1.10)
    assert tr.chars == []
    assert tr.pos == 0
    assert tr.draft_dirty is False
    assert tr.is_typing(1.15) is True  # ещё в пределах grace
    assert tr.is_typing(1.25) is False  # после grace свободно


def test_draft_tracker_kitty_printable_shifted_and_pua():
    """Kitty printable вставляет символы с учётом shifted_key, игнорируя key release и PUA-спецклавиши."""
    mod = _load_proxy_module()
    tr = mod.DraftTracker(grace_sec=0.1)

    tr.feed(b"\x1b[97;1u", now=1.0)            # 'a'
    tr.feed(b"\x1b[97;1:3u", now=1.01)         # release 'a' — игнорируется
    tr.feed(b"\x1b[97:65;2u", now=1.02)        # Shift+'a' -> 'A' (shifted_key=65)
    tr.feed(b"\x1b[1087:1055;2u", now=1.03)    # Shift+'п' -> 'П'
    tr.feed(b"\x1b[57358;1u", now=1.04)        # PUA CapsLock (0xE00E) — игнорируется
    assert tr.draft_text == "aAП"
    assert tr.pos == 3

    tr.feed(b"\x1b[127;1u" * 3, now=1.05)      # Kitty Backspace x3
    assert tr.draft_text == ""
    assert tr.draft_dirty is False


def test_draft_tracker_editing_and_navigation():
    """Ctrl+W, Alt+Backspace, Delete, Ctrl+D (forward-delete), Ctrl+K, Ctrl+U и навигация."""
    mod = _load_proxy_module()
    tr = mod.DraftTracker(grace_sec=0.1)

    tr.feed("один два три".encode("utf-8"), now=1.0)
    assert tr.draft_text == "один два три"

    # Ctrl+W удаляет "три"
    tr.feed(b"\x17", now=1.01)
    assert tr.draft_text == "один два "

    # Alt+Backspace (ESC 0x7F) удаляет "два "
    tr.feed(b"\x1b\x7f", now=1.02)
    assert tr.draft_text == "один "

    # Kitty Alt+Backspace (127;3u) удаляет "один " -> поле пустое!
    tr.feed(b"\x1b[127;3u", now=1.03)
    assert tr.draft_text == ""
    assert tr.draft_dirty is False

    # Навигация: Home/End/←/→/^A/^E + Delete + Ctrl+D + Ctrl+K
    tr.feed(b"abcdef", now=2.0)
    tr.feed(b"\x1b[H", now=2.01)        # Home -> pos 0
    assert tr.pos == 0
    tr.feed(b"\x1b[3~", now=2.02)       # Delete -> удаляет 'a' -> "bcdef"
    assert tr.draft_text == "bcdef"
    tr.feed(b"\x1b[C", now=2.03)        # → -> pos 1 (перед 'c')
    tr.feed(b"\x04", now=2.04)          # Ctrl+D -> удаляет 'c' (НЕ сбрасывает буфер!) -> "bdef"
    assert tr.draft_text == "bdef"
    assert tr.draft_dirty is True
    tr.feed(b"\x1b[100;5u", now=2.05)   # Kitty Ctrl+D -> удаляет 'd' -> "bef"
    assert tr.draft_text == "bef"
    tr.feed(b"\x1b[1074::100;5u", now=2.06)  # Kitty Ctrl+В (рус) -> удаляет 'e' -> "bf"
    assert tr.draft_text == "bf"
    tr.feed(b"\x01", now=2.07)          # ^A -> pos 0
    tr.feed(b"\x05", now=2.08)          # ^E -> pos 2
    assert tr.pos == 2
    tr.feed(b"\x1b[D", now=2.09)        # ← -> pos 1 (перед 'f')
    tr.feed(b"\x0b", now=2.10)          # ^K -> удаляет 'f' -> "b"
    assert tr.draft_text == "b"

    # Ctrl+U из середины строки удаляет только до курсора (как в agy 1.5.32)
    tr.feed(b"1234", now=2.11)          # "b1234", pos=5
    tr.feed(b"\x1b[D\x1b[D", now=2.12)  # pos=3 (перед "34")
    tr.feed(b"\x15", now=2.13)          # ^U -> удаляет "b12", остаётся "34"
    assert tr.draft_text == "34"
    assert tr.pos == 0
    assert tr.draft_dirty is True
    tr.feed(b"\x1b[F\x15", now=2.14)    # End + ^U -> очищает целиком
    assert tr.draft_text == ""
    assert tr.draft_dirty is False

    # SS3 навигация (ESC O H / F / C / D)
    tr.feed(b"xy", now=3.0)
    tr.feed(b"\x1bOH\x1bOC\x1b[3~", now=3.01)  # Home, Right, Delete -> "x"
    assert tr.draft_text == "x"
    tr.feed(b"\x1bOF\x1bOD\x04", now=3.02)     # End, Left, ^D -> ""
    assert tr.draft_text == ""
    assert tr.draft_dirty is False


def test_draft_tracker_esc_esc_newlines_and_multiline_paste():
    """Esc Esc сбрасывает черновик; Ctrl+J, Shift+Enter, Alt+Enter и многострочный paste сохраняют."""
    mod = _load_proxy_module()
    tr = mod.DraftTracker(grace_sec=0.1)

    # Raw Esc Esc в пределах 500 мс сбрасывает
    tr.feed(b"hello", now=1.0)
    tr.feed(b"\x1b", now=1.05)
    tr.feed(b"\x1b", now=1.30)  # 250 мс <= 500 мс
    assert tr.draft_dirty is False
    assert tr.draft_text == ""

    # Kitty Esc Esc в пределах 500 мс сбрасывает
    tr.feed(b"world", now=2.0)
    tr.feed(b"\x1b[27u", now=2.05)
    tr.feed(b"\x1b[27u", now=2.20)
    assert tr.draft_dirty is False

    # Ctrl+J, Shift+Enter, Alt+Enter вставляют '\n' и НЕ сбрасывают черновик
    tr.feed(b"a", now=3.0)
    tr.feed(b"\x0a", now=3.01)          # Ctrl+J
    tr.feed(b"b", now=3.02)
    tr.feed(b"\x1b[13;2u", now=3.03)    # Kitty Shift+Enter
    tr.feed(b"c", now=3.04)
    tr.feed(b"\x1b[13;3u", now=3.05)    # Kitty Alt+Enter
    tr.feed(b"d", now=3.06)
    tr.feed(b"\x1b[27;2;13~", now=3.07) # modifyOtherKeys Shift+Enter
    tr.feed(b"e", now=3.08)
    assert tr.draft_text == "a\nb\nc\nd\ne"
    assert tr.draft_dirty is True
    assert tr.can_stash_restore(4.0) is False  # многострока запрещает stash/restore

    # Многострочный bracketed paste с \r\n и \r НЕ сбрасывает черновик
    tr.feed(b"\r", now=4.1)  # сброс
    assert tr.draft_dirty is False
    tr.feed("\x1b[200~первая\r\nвторая\rтретья\x1b[201~".encode("utf-8"), now=5.0)
    assert tr.draft_text == "первая\nвторая\nтретья"
    assert tr.draft_dirty is True
    assert tr.can_stash_restore(6.0) is False


def test_draft_tracker_false_sticky_fixes():
    """Alt+S, разрыв ESC+[I (100 мс < 250 мс), X10 mouse и standalone ESC+CR не вызывают ложных залипаний."""
    mod = _load_proxy_module()
    tr = mod.DraftTracker(grace_sec=0.1)

    # Alt+S (ESC 's') проглатывается без вставки и без draft_dirty
    tr.feed(b"\x1bs", now=1.0)
    assert tr.draft_text == ""
    assert tr.draft_dirty is False
    assert tr.is_typing(1.01) is False

    # Разрыв ESC и [I на 100 мс (SSH-джиттер < 250 мс) не роняет '[I' в normal
    tr.feed(b"\x1b", now=2.0)
    tr.feed(b"[I", now=2.10)
    assert tr.draft_text == ""
    assert tr.draft_dirty is False
    assert tr.is_typing(2.11) is False

    # Legacy X10 mouse: ESC [ M <cb> <cx> <cy> — 3 байта после M проглатываются
    tr.feed(b"\x1b[M !#", now=3.0)
    assert tr.draft_text == ""
    assert tr.draft_dirty is False
    assert tr.is_typing(3.01) is False

    # Совместимость с standalone ESC перед Enter: b"draft\x1b\r" сбрасывает черновик
    tr.feed(b"draft\x1b\r", now=4.0)
    assert tr.draft_text == ""
    assert tr.draft_dirty is False


@pytest.mark.parametrize(
    "seq",
    [
        b"\x1b[A",          # Up (CSI)
        b"\x1b[B",          # Down (CSI)
        b"\x1bOA",          # Up (SS3)
        b"\x1bOB",          # Down (SS3)
        b"\x09",            # Tab
        b"\x1b[9u",         # Kitty Tab
        b"\x16",            # Ctrl+V
        b"\x1b[118;5u",     # Kitty Ctrl+V
        b"\x07",            # Ctrl+G
        b"\x1b[103;5u",     # Kitty Ctrl+G
        b"\x1f",            # Ctrl+_
        b"\x1b[122;6u",     # Kitty Ctrl+Shift+Z
        b"\x1b[15~",        # F5
    ],
)
def test_draft_tracker_opaque_triggers(seq):
    """История, Tab, Ctrl+V, Ctrl+G, Ctrl+_, Ctrl+Shift+Z и F5 ставят opaque=True."""
    mod = _load_proxy_module()
    tr = mod.DraftTracker(grace_sec=0.1)
    tr.feed(seq, now=1.0, wall_now=100.0)
    assert tr.opaque is True
    assert tr.draft_dirty is True
    assert tr.can_stash_restore(2.0) is False
    # turnAt позже ввода сбрасывает opaque
    assert tr.clear_if_turn_started(101.0) is True
    assert tr.opaque is False
    assert tr.draft_dirty is False


def test_draft_tracker_stash_eligibility_rules():
    """Slash-команды, @-упоминания, многострока запрещают stash; Shift+Tab не ставит opaque."""
    mod = _load_proxy_module()
    tr = mod.DraftTracker(grace_sec=0.1)

    # Shift+Tab (переключение режима agy) не ставит opaque и не делает буфер грязным
    tr.feed(b"\x1b[Z\x1b[9;2u", now=1.0)
    assert tr.opaque is False
    assert tr.draft_dirty is False

    # Чистый однострочный черновик разрешён после grace
    tr.feed("привет мир".encode("utf-8"), now=2.0)
    assert tr.can_stash_restore(2.05) is False  # внутри grace
    assert tr.can_stash_restore(2.20) is True   # после grace

    # Начинается с '/' — запрещён
    tr.feed(b"\r/help", now=3.0)
    assert tr.can_stash_restore(4.0) is False

    # Содержит '@' — запрещён
    tr.feed(b"\rcheck @file.py", now=5.0)
    assert tr.can_stash_restore(6.0) is False


def _start_raw_proxy(
    tmp_path: Path,
    bus_dir: Path,
    conv_id: str,
    stop_marker: bytes,
    extra_env: dict[str, str] | None = None,
    initial_state: dict | None = None,
):
    state_dir = tmp_path / "state"
    agy_dir = tmp_path / "agy"
    (agy_dir / "presence").mkdir(parents=True)
    lock_file = agy_dir / "presence" / f"{conv_id}.lock"
    lock_file.write_text("", encoding="utf-8")
    state_dir.mkdir(parents=True)
    state_path = state_dir / f"{conv_id}.state.json"
    if initial_state is not None:
        state_path.write_text(json.dumps(initial_state), encoding="utf-8")

    out_file = tmp_path / "child.bin"
    child_code = (
        "import os, sys, tty\n"
        f"lock_fh = open({str(lock_file)!r}, 'r+')\n"
        "fd = sys.stdin.fileno()\n"
        "tty.setraw(fd)\n"
        f"fh = open({str(out_file)!r}, 'wb', buffering=0)\n"
        "fh.write(b'RAW_READY\\n')\n"
        "buf = b''\n"
        "while True:\n"
        "  ch = os.read(fd, 256)\n"
        "  if not ch: break\n"
        "  fh.write(ch)\n"
        "  buf += ch\n"
        f"  if {stop_marker!r} in buf: break\n"
        "lock_fh.close()\n"
    )
    env = {
        **os.environ,
        "CCFZF_AGY_DIR": str(agy_dir),
        "CCFZF_AGY_PTY_TYPING_GRACE_MS": "80",
        "CCFZF_AGY_PTY_CR_DELAY_MS": "40",
        **(extra_env or {}),
    }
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
    sock = wait_for_sock(bus_dir / "pty")
    wait_for_file_text(out_file, "RAW_READY")
    return proc, sock, out_file, state_path


def wait_for_file_bytes(path: Path, needle: bytes, timeout: float = 5.0) -> bytes:
    deadline = time.monotonic() + timeout
    last = b""
    while time.monotonic() < deadline:
        if path.is_file():
            last = path.read_bytes()
            if needle in last:
                return last
        time.sleep(0.02)
    raise AssertionError(f"Не дождались {needle!r} в {path}; последнее: {last!r}")


def test_keys_between_wake_text_and_cr_go_after_the_cr(tmp_path, short_bus_dir):
    conv_id = "22222222-3333-4444-8555-666666666666"
    proc, sock, out_file, _ = _start_raw_proxy(
        tmp_path, short_bus_dir, conv_id, stop_marker=b"TAIL",
        extra_env={"CCFZF_AGY_PTY_CR_DELAY_MS": "500"},
    )
    try:
        assert send_wake(sock, {"action": "wake", "text": "WAKE_MAIL"}) == {"ok": True}
        wait_for_file_bytes(out_file, b"WAKE_MAIL")
        proc.stdin.write(b"TAIL")
        proc.stdin.flush()
        raw = wait_for_file_bytes(out_file, b"TAIL")
        assert b"WAKE_MAIL\rTAIL" in raw, raw
        proc.wait(timeout=5)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def test_wake_tx_stash_restore_cursor_and_buffered_stdin(tmp_path, short_bus_dir):
    """wake_tx чистит черновик (^E^U), шлёт wake+CR, ждёт turnAt, восстанавливает paste+курсор и проигрывает stdin."""
    conv_id = "33333333-4444-4555-8666-777777777777"
    base_turn = time.time() - 5.0
    proc, sock, out_file, state_path = _start_raw_proxy(
        tmp_path,
        short_bus_dir,
        conv_id,
        stop_marker=b"TAIL_DONE",
        extra_env={"CCFZF_AGY_PTY_RESTORE_WAIT_MS": "2000"},
        initial_state={"sessionId": conv_id, "state": "review", "turnAt": base_turn, "updated": int(base_turn)},
    )
    try:
        assert proc.stdin is not None
        # Набираем кириллический черновик и сдвигаем курсор на 3 символа влево (перед " 42")
        draft = "привет мир 42"
        proc.stdin.write(draft.encode("utf-8") + b"\x1b[D\x1b[D\x1b[D")
        proc.stdin.flush()
        wait_for_file_bytes(out_file, draft.encode("utf-8") + b"\x1b[D\x1b[D\x1b[D")

        # Ждём окончания typing_grace (80 мс)
        time.sleep(0.14)

        # Стартуем wake — ответ должен прийти сразу, не блокируя сокет
        t0 = time.monotonic()
        resp = send_wake(sock, {"action": "wake", "text": "WAKE_MAIL"})
        elapsed = time.monotonic() - t0
        assert resp == {"ok": True}
        assert elapsed < 0.5

        # Во время активной транзакции повторный wake возвращает "wake pending", а status показывает txActive=True
        resp_dup = send_wake(sock, {"action": "wake", "text": "DUP"})
        assert resp_dup == {"ok": False, "reason": "wake pending"}
        st_active = send_wake(sock, {"action": "status"})
        assert st_active["ok"] is True
        assert st_active["txActive"] is True
        assert st_active["stashRestore"] is True
        assert st_active["draftLen"] == len(draft)
        assert draft not in json.dumps(st_active, ensure_ascii=False)

        # Ждём отправки ^E^U + WAKE_MAIL + \r в PTY
        wait_for_file_bytes(out_file, b"\x05\x15WAKE_MAIL\r")

        # Пользователь допечатывает текст во время ожидания PreInvocation — должен буферизоваться!
        proc.stdin.write(b"BUF_KEY")
        proc.stdin.flush()
        time.sleep(0.06)
        assert b"BUF_KEY" not in out_file.read_bytes()

        # Симулируем PreInvocation: сдвигаем turnAt и state -> active
        new_turn = time.time() + 0.1
        state_path.write_text(
            json.dumps({"sessionId": conv_id, "state": "active", "turnAt": new_turn, "updated": int(new_turn)}),
            encoding="utf-8",
        )

        # Проверяем: восстановился bracketed paste + 3 стрелки влево, И ТОЛЬКО ПОТОМ проигрался BUF_KEY
        expected_restore = b"\x1b[200~" + draft.encode("utf-8") + b"\x1b[201~\x1b[D\x1b[D\x1b[D"
        raw = wait_for_file_bytes(out_file, expected_restore + b"BUF_KEY")
        assert raw.index(b"\x05\x15WAKE_MAIL\r") < raw.index(expected_restore) < raw.index(b"BUF_KEY")

        # Проверяем status после восстановления: txActive=False, длина = len(draft) + len("BUF_KEY"), текста нет
        st_after = send_wake(sock, {"action": "status"})
        assert st_after["txActive"] is False
        assert st_after["opaque"] is False
        assert st_after["draftLen"] == len(draft) + len("BUF_KEY")
        assert "привет" not in json.dumps(st_after, ensure_ascii=False)
        assert "BUF_KEY" not in json.dumps(st_after, ensure_ascii=False)

        proc.stdin.write(b"TAIL_DONE")
        proc.stdin.flush()
        proc.wait(timeout=5)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def test_wake_tx_timeout_aborts_without_duplicate_and_replays_stdin(tmp_path, short_bus_dir):
    """Если turnAt не сдвинулся за RESTORE_WAIT_MS — paste не отправляется, stdin проигрывается, opaque=True."""
    conv_id = "44444444-5555-4666-8777-888888888888"
    base_turn = time.time() - 5.0
    proc, sock, out_file, _ = _start_raw_proxy(
        tmp_path,
        short_bus_dir,
        conv_id,
        stop_marker=b"AFTER_TO",
        extra_env={"CCFZF_AGY_PTY_RESTORE_WAIT_MS": "200"},
        initial_state={"sessionId": conv_id, "state": "review", "turnAt": base_turn, "updated": int(base_turn)},
    )
    try:
        assert proc.stdin is not None
        proc.stdin.write(b"my_saved_draft")
        proc.stdin.flush()
        wait_for_file_bytes(out_file, b"my_saved_draft")
        time.sleep(0.14)

        assert send_wake(sock, {"action": "wake", "text": "WAKE_TIMEOUT"}) == {"ok": True}
        wait_for_file_bytes(out_file, b"\x05\x15WAKE_TIMEOUT\r")

        # Печатаем во время ожидания — должно проиграться после таймаута
        proc.stdin.write(b"TYPED_DURING_TX")
        proc.stdin.flush()

        raw = wait_for_file_bytes(out_file, b"TYPED_DURING_TX")
        # Bracketed paste НЕ отправлялся (нет дублирования поверх неотправленного wake)
        assert b"\x1b[200~my_saved_draft\x1b[201~" not in raw

        st = send_wake(sock, {"action": "status"})
        assert st["txActive"] is False
        assert st["opaque"] is True
        assert "my_saved_draft" not in json.dumps(st)

        proc.stdin.write(b"AFTER_TO")
        proc.stdin.flush()
        proc.wait(timeout=5)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


def test_stash_restore_disabled_and_backspace_to_empty_allows_wake(tmp_path, short_bus_dir):
    """CCFZF_AGY_PTY_STASH_RESTORE=0 блокирует непустой черновик, а стирание Backspace до 0 открывает wake."""
    conv_id = "55555555-6666-4777-8888-999999999999"
    proc, sock, out_file, _ = _start_raw_proxy(
        tmp_path,
        short_bus_dir,
        conv_id,
        stop_marker=b"OK_EMPTY\r",
        extra_env={"CCFZF_AGY_PTY_STASH_RESTORE": "0"},
    )
    try:
        assert proc.stdin is not None
        proc.stdin.write("тест".encode("utf-8"))
        proc.stdin.flush()
        wait_for_file_bytes(out_file, "тест".encode("utf-8"))
        time.sleep(0.14)

        st = send_wake(sock, {"action": "status"})
        assert st == {
            "ok": True,
            "draftLen": 4,
            "opaque": False,
            "typing": True,
            "txActive": False,
            "stashRestore": False,
        }
        # При STASH_RESTORE=0 даже после grace wake отклоняется
        assert send_wake(sock, {"action": "wake", "text": "NO"}) == {"ok": False, "reason": "user typing"}

        # Стираем все 4 кириллических символа Backspace-ом
        proc.stdin.write(b"\x7f" * 4)
        proc.stdin.flush()
        wait_for_file_bytes(out_file, b"\x7f\x7f\x7f\x7f")
        time.sleep(0.14)

        st_empty = send_wake(sock, {"action": "status"})
        assert st_empty["draftLen"] == 0
        assert st_empty["typing"] is False

        assert send_wake(sock, {"action": "wake", "text": "OK_EMPTY"}) == {"ok": True}
        raw = wait_for_file_bytes(out_file, b"OK_EMPTY\r")
        assert b"\x05\x15" not in raw  # обычный wake без stash/restore
        proc.wait(timeout=5)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)


@pytest.mark.parametrize(
    "seq",
    [
        b"\x1bb",            # raw Alt+b
        b"\x1bB",            # raw Alt+B
        b"\x1bf",            # raw Alt+f
        b"\x1bF",            # raw Alt+F
        b"\x1bd",            # raw Alt+d
        b"\x1bD",            # raw Alt+D
        b"\x1b[98;3u",       # Kitty Alt+b
        b"\x1b[66;3u",       # Kitty Alt+B
        b"\x1b[102;3u",      # Kitty Alt+f
        b"\x1b[70;3u",       # Kitty Alt+F
        b"\x1b[100;3u",      # Kitty Alt+d
        b"\x1b[68;3u",       # Kitty Alt+D
        b"\x1b[1080::98;3u", # Kitty Alt+и (русская раскладка, base=b)
        b"\x1b[27;3;98~",    # modifyOtherKeys Alt+b
    ],
)
def test_draft_tracker_alt_word_keys_opaque_only_when_non_empty(seq):
    """Alt+b/f/d на пустом поле — no-op, а при непустом черновике ставят opaque=True."""
    mod = _load_proxy_module()
    tr = mod.DraftTracker(grace_sec=0.1)

    # На пустом буфере — no-op
    tr.feed(seq, now=1.0, wall_now=100.0)
    assert tr.opaque is False
    assert tr.draft_dirty is False
    assert tr.is_typing(1.01) is False

    # На непустом буфере — opaque=True (защита от рассинхрона pos)
    tr.feed(b"one two", now=2.0, wall_now=102.0)
    assert tr.opaque is False
    tr.feed(seq, now=2.05, wall_now=102.5)
    assert tr.opaque is True
    assert tr.can_stash_restore(3.0) is False
    assert tr.last_printable_wall == 102.5


def test_wake_tx_buffered_stdin_survives_sync_draft_and_second_stash(tmp_path, short_bus_dir):
    """Регрессия: ts_wall буферизованного ввода до PreInvocation не позволяет sync_draft стереть черновик."""
    conv_id = "66666666-7777-4888-8999-aaaaaaaaaaaa"
    base_turn = time.time() - 5.0
    proc, sock, out_file, state_path = _start_raw_proxy(
        tmp_path,
        short_bus_dir,
        conv_id,
        stop_marker=b"REG_DONE",
        extra_env={"CCFZF_AGY_PTY_RESTORE_WAIT_MS": "2000"},
        initial_state={"sessionId": conv_id, "state": "review", "turnAt": base_turn, "updated": int(base_turn)},
    )
    try:
        assert proc.stdin is not None
        draft = "привет мир 42"
        proc.stdin.write(draft.encode("utf-8") + b"\x1b[D\x1b[D\x1b[D")
        proc.stdin.flush()
        wait_for_file_bytes(out_file, draft.encode("utf-8") + b"\x1b[D\x1b[D\x1b[D")
        time.sleep(0.14)

        assert send_wake(sock, {"action": "wake", "text": "WAKE_1"}) == {"ok": True}
        wait_for_file_bytes(out_file, b"\x05\x15WAKE_1\r")

        # Ввод во время wake_tx получает ts_wall < new_turn_1
        proc.stdin.write(b"BUF_KEY")
        proc.stdin.flush()
        time.sleep(0.05)

        # PreInvocation 1 с turnAt строго позже ts_wall буферизованного BUF_KEY
        new_turn_1 = time.time() + 1.0
        state_path.write_text(
            json.dumps({"sessionId": conv_id, "state": "active", "turnAt": new_turn_1, "updated": int(new_turn_1)}),
            encoding="utf-8",
        )
        expected_1 = b"\x1b[200~" + draft.encode("utf-8") + b"\x1b[201~\x1b[D\x1b[D\x1b[D"
        wait_for_file_bytes(out_file, expected_1 + b"BUF_KEY")

        # Ждём окончания grace после проигрывания BUF_KEY; state возвращается в review с тем же new_turn_1
        state_path.write_text(
            json.dumps({"sessionId": conv_id, "state": "review", "turnAt": new_turn_1, "updated": int(new_turn_1)}),
            encoding="utf-8",
        )
        time.sleep(0.14)

        # Повторный wake вызывает sync_draft(): черновик НЕ должен обнулиться, а должен пройти stash/restore целиком!
        combined = "привет мирBUF_KEY 42"
        st_before = send_wake(sock, {"action": "status"})
        assert st_before["draftLen"] == len(combined)
        assert send_wake(sock, {"action": "wake", "text": "WAKE_2"}) == {"ok": True}
        wait_for_file_bytes(out_file, b"\x05\x15WAKE_2\r")

        # Подтверждаем, что во время WAKE_2 запущен именно stash/restore (txActive=True, draftLen=len(combined))
        st_tx2 = send_wake(sock, {"action": "status"})
        assert st_tx2["txActive"] is True
        assert st_tx2["draftLen"] == len(combined)

        new_turn_2 = new_turn_1 + 1.0
        state_path.write_text(
            json.dumps({"sessionId": conv_id, "state": "active", "turnAt": new_turn_2, "updated": int(new_turn_2)}),
            encoding="utf-8",
        )
        expected_2 = b"\x1b[200~" + combined.encode("utf-8") + b"\x1b[201~\x1b[D\x1b[D\x1b[D"
        wait_for_file_bytes(out_file, expected_2)

        st_final = send_wake(sock, {"action": "status"})
        assert st_final["txActive"] is False
        assert st_final["draftLen"] == len(combined)

        proc.stdin.write(b"REG_DONE")
        proc.stdin.flush()
        proc.wait(timeout=5)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
