#!/usr/bin/env python3
"""Прозрачный локальный PTY-прокси для `claude-wt agent agy`.

Оборачивает интерактивный процесс `agy` в псевдотерминал и открывает локальный
Unix-сокет `<busDir>/pty/agy-<childPid>-<started>.sock` (права 0600) для
пробуждения простаивающей сессии без сторонних зависимостей (только stdlib).
"""
from __future__ import annotations

import argparse
import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import socket
import struct
import sys
import termios
import time
import tty
import uuid

DEFAULT_WAKE_TEXT = "Проверь входящие письма шины."
_LETTER_RE = re.compile(r"^\d{1,16}-[^.]+\.json$")
_PRESENCE_RE = re.compile(r"/presence/([0-9a-fA-F-]{36})\.lock$")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]+")
_KITTY_CTRL_RESET_KEYS = frozenset({
    99, 67,      # c / C
    117, 85,     # u / U
    100, 68,     # d / D
    109, 77,     # m / M
    1089, 1057,  # с / С (русская раскладка)
    1075, 1043,  # г / Г (русская раскладка, Ctrl+U)
    1074, 1042,  # в / В (русская раскладка, Ctrl+D)
})


def _env_sec(name: str, default_ms: float) -> float:
    raw = os.environ.get(name, "").strip()
    if raw:
        try:
            val = float(raw)
            if val >= 0:
                return val / 1000.0
        except ValueError:
            pass
    return default_ms / 1000.0


def _proc_started(pid: int) -> int:
    """Поле 22 (starttime) из /proc/<pid>/stat — совпадает с cli/lib/bus/proc.mjs."""
    try:
        raw = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
        rparen = raw.rfind(")")
        if rparen < 0:
            return 0
        fields = raw[rparen + 2 :].split()
        return int(fields[19]) if len(fields) > 19 else 0
    except (OSError, ValueError):
        return 0


def _valid_uuid(val: str) -> bool:
    try:
        return str(uuid.UUID(val)) == val.lower()
    except ValueError:
        return False


def _find_conv_id(child_pid: int) -> str | None:
    """Определяет conversationId по открытому fd -> presence/<uuid>.lock."""
    fd_dir = Path(f"/proc/{child_pid}/fd")
    try:
        entries = list(fd_dir.iterdir())
    except OSError:
        return None
    for entry in entries:
        try:
            target = os.readlink(entry)
        except OSError:
            continue
        m = _PRESENCE_RE.search(target)
        if m and _valid_uuid(m.group(1)):
            return m.group(1).lower()
    return None


def _has_mail(bus_dir: Path, conv_id: str) -> bool:
    mail_dir = bus_dir / "mail" / conv_id
    try:
        return any(_LETTER_RE.match(name) for name in os.listdir(mail_dir))
    except OSError:
        return False


def _is_idle_state(state_dir: Path, conv_id: str, idle_min_sec: float) -> bool:
    state_file = state_dir / f"{conv_id}.state.json"
    try:
        data = json.loads(state_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(data, dict):
        return False
    if data.get("state") not in ("idle", "review"):
        return False
    updated = data.get("updated")
    if not isinstance(updated, (int, float)) or isinstance(updated, bool):
        return False
    return (time.time() - float(updated)) >= idle_min_sec


def _read_state_turn_at(state_dir: Path, conv_id: str) -> float | None:
    state_file = state_dir / f"{conv_id}.state.json"
    try:
        data = json.loads(state_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    turn_at = data.get("turnAt")
    if isinstance(turn_at, (int, float)) and not isinstance(turn_at, bool) and turn_at > 0:
        return float(turn_at)
    return None


def _write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    written = 0
    while written < len(view):
        try:
            n = os.write(fd, view[written:])
            if n <= 0:
                return
            written += n
        except OSError as exc:
            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EINTR):
                time.sleep(0.005)
                continue
            return


def _copy_winsize(src_fd: int, dst_fd: int) -> None:
    try:
        packed = fcntl.ioctl(src_fd, termios.TIOCGWINSZ, struct.pack("HHHH", 0, 0, 0, 0))
        fcntl.ioctl(dst_fd, termios.TIOCSWINSZ, packed)
    except OSError:
        pass


class DraftTracker:
    """Отслеживает, печатает ли пользователь черновик в stdin (игнорируя ответы терминала и ANSI-служебные)."""

    def __init__(self, grace_sec: float) -> None:
        self.grace_sec = grace_sec
        self.draft_dirty = False
        self.last_printable_at = 0.0
        self.last_printable_wall = 0.0
        # Состояния парсера escape-последовательностей:
        # normal | esc | csi | ss3 | osc | osc_esc | str_seq | str_esc
        self._esc_state = "normal"
        self._esc_at = 0.0
        self._csi_buf = bytearray()

    @staticmethod
    def _parse_int(raw: str) -> int | None:
        if not raw or not raw.isdigit():
            return None
        return int(raw)

    def _handle_csi(self, params: bytes, final: int, now: float, wall_now: float) -> None:
        # Приватные префиксы (?, >, <, =) — ответы терминала (DA1/DA2/Kitty query) и SGR-мышь.
        if params and params[0] in (0x3F, 0x3E, 0x3C, 0x3D):
            return
        text = params.decode("ascii", errors="ignore")
        if final == 0x75:  # 'u' — Kitty keyboard protocol
            parts = text.split(";")
            key_sub = parts[0].split(":")
            keycode = self._parse_int(key_sub[0])
            if keycode is None:
                return
            base_key = self._parse_int(key_sub[2]) if len(key_sub) >= 3 else None
            mod = 1
            event_type = 1
            if len(parts) >= 2 and parts[1]:
                mod_sub = parts[1].split(":")
                if mod_sub[0]:
                    parsed_mod = self._parse_int(mod_sub[0])
                    if parsed_mod is None:
                        return
                    mod = parsed_mod
                if len(mod_sub) >= 2 and mod_sub[1]:
                    parsed_ev = self._parse_int(mod_sub[1])
                    if parsed_ev is not None:
                        event_type = parsed_ev
            if event_type == 3:  # key release
                return
            eff = max(0, mod - 1) & 0x0F  # без CapsLock (64) и NumLock (128)
            if keycode in (13, 57414) and eff == 0:
                self.draft_dirty = False
                return
            if eff == 4 and (keycode in _KITTY_CTRL_RESET_KEYS or (base_key is not None and base_key in _KITTY_CTRL_RESET_KEYS)):
                self.draft_dirty = False
                return
            if (keycode in (13, 57414) and eff == 1) or keycode in (127, 8):
                self.last_printable_at = now
                self.last_printable_wall = wall_now
            return

        if final == 0x7E:  # '~' — xterm modifyOtherKeys (27;mod;keycode~)
            parts = text.split(";")
            if len(parts) != 3 or parts[0] != "27":
                return
            mod = self._parse_int(parts[1])
            keycode = self._parse_int(parts[2])
            if mod is None or keycode is None:
                return
            eff = max(0, mod - 1) & 0x0F
            if keycode == 13 and eff == 0:
                self.draft_dirty = False
            elif eff == 4 and keycode in _KITTY_CTRL_RESET_KEYS:
                self.draft_dirty = False

    def feed(self, data: bytes, now: float, wall_now: float | None = None) -> None:
        wnow = time.time() if wall_now is None else wall_now
        for b in data:
            st = self._esc_state
            if st == "esc":
                if (now - self._esc_at) < 0.05:
                    if b == 0x5B:  # '[' -> CSI
                        self._esc_state = "csi"
                        self._csi_buf.clear()
                        continue
                    if b == 0x4F:  # 'O' -> SS3
                        self._esc_state = "ss3"
                        continue
                    if b == 0x5D:  # ']' -> OSC
                        self._esc_state = "osc"
                        continue
                    if b in (0x50, 0x5F, 0x5E, 0x58):  # 'P' DCS, '_' APC, '^' PM, 'X' SOS
                        self._esc_state = "str_seq"
                        continue
                # Одиночный Esc (не CSI/SS3/OSC/DCS/APC/PM/SOS): сбрасываем состояние и обрабатываем байт
                # как обычный, чтобы не проглотить Enter, ^C или ^U после Esc.
                self._esc_state = "normal"
                st = "normal"
            if st == "csi":
                if b in (0x18, 0x1A):  # CAN, SUB
                    self._esc_state = "normal"
                    self._csi_buf.clear()
                    continue
                if b == 0x1B:
                    self._esc_state = "esc"
                    self._esc_at = now
                    self._csi_buf.clear()
                    continue
                # Финальный байт CSI: 0x40..0x7E
                if 0x40 <= b <= 0x7E:
                    params = bytes(self._csi_buf)
                    self._csi_buf.clear()
                    self._esc_state = "normal"
                    self._handle_csi(params, b, now, wnow)
                elif len(self._csi_buf) < 64:
                    self._csi_buf.append(b)
                continue
            if st == "ss3":
                self._esc_state = "normal"
                continue
            if st == "osc":
                if b in (0x07, 0x18, 0x1A):  # BEL, CAN, SUB
                    self._esc_state = "normal"
                elif b == 0x1B:
                    self._esc_state = "osc_esc"
                continue
            if st == "osc_esc":
                if b in (0x5C, 0x18, 0x1A):  # '\\' (ST), CAN, SUB
                    self._esc_state = "normal"
                elif b != 0x1B:
                    self._esc_state = "osc"
                continue
            if st == "str_seq":
                if b in (0x18, 0x1A):  # CAN, SUB
                    self._esc_state = "normal"
                elif b == 0x1B:
                    self._esc_state = "str_esc"
                continue
            if st == "str_esc":
                if b in (0x5C, 0x18, 0x1A):  # '\\' (ST), CAN, SUB
                    self._esc_state = "normal"
                elif b != 0x1B:
                    self._esc_state = "str_seq"
                continue

            # normal
            if b == 0x1B:  # ESC
                self._esc_state = "esc"
                self._esc_at = now
            elif b in (0x0D, 0x0A, 0x03, 0x15, 0x04):  # CR, LF, ^C, ^U, ^D
                self.draft_dirty = False
            elif b >= 0x20 and b != 0x7F:
                self.draft_dirty = True
                self.last_printable_at = now
                self.last_printable_wall = wnow
            elif b in (0x7F, 0x08):  # Backspace
                self.last_printable_at = now
                self.last_printable_wall = wnow

    def clear_if_turn_started(self, turn_at: float | None) -> bool:
        """Сбрасывает draft_dirty, если agy уже стартовал ход позже последнего печатного символа."""
        if (
            self.draft_dirty
            and isinstance(turn_at, (int, float))
            and not isinstance(turn_at, bool)
            and float(turn_at) > self.last_printable_wall
        ):
            self.draft_dirty = False
            self.last_printable_at = 0.0
            return True
        return False

    def is_typing(self, now: float) -> bool:
        if self.draft_dirty:
            return True
        if self.last_printable_at > 0 and (now - self.last_printable_at) < self.grace_sec:
            return True
        return False


def _parse_args(argv: list[str]) -> tuple[argparse.Namespace, list[str]]:
    if "--" in argv:
        idx = argv.index("--")
        own, cmd = argv[:idx], argv[idx + 1 :]
    else:
        own, cmd = argv, []
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--bus-dir", default=os.environ.get("CCFZF_BUS_DIR") or str(Path.home() / ".ccfzf" / "bus"))
    parser.add_argument(
        "--state-dir",
        default=os.environ.get("CLAUDE_WT_STATE_DIR") or str(Path.home() / ".claude" / "claude-wt"),
    )
    parser.add_argument("--wake-text", default=DEFAULT_WAKE_TEXT)
    ns = parser.parse_args(own)
    return ns, cmd


def _handle_client(
    conn: socket.socket,
    tracker: DraftTracker,
    sync_draft,
    trigger_wake,
    set_title,
    default_text: str,
) -> None:
    try:
        conn.settimeout(0.5)
        raw = b""
        while b"\n" not in raw and len(raw) < 65536:
            chunk = conn.recv(4096)
            if not chunk:
                break
            raw += chunk
        line = raw.split(b"\n", 1)[0].decode("utf-8", errors="replace").strip()
        try:
            req = json.loads(line) if line else {}
        except ValueError:
            req = {}
        action = req.get("action") if isinstance(req, dict) else None
        if action == "wake":
            now = time.monotonic()
            sync_draft()
            if tracker.is_typing(now):
                resp = {"ok": False, "reason": "user typing"}
            else:
                text = req.get("text")
                if not isinstance(text, str) or not text.strip():
                    text = default_text
                ok, reason = trigger_wake(text, now)
                resp = {"ok": True} if ok else {"ok": False, "reason": reason}
        elif action == "title":
            raw_name = req.get("name")
            ok, reason = set_title(raw_name if isinstance(raw_name, str) else "")
            resp = {"ok": True} if ok else {"ok": False, "reason": reason}
        else:
            resp = {"ok": False, "reason": "bad request"}
        conn.sendall((json.dumps(resp) + "\n").encode("utf-8"))
    except OSError:
        pass
    finally:
        try:
            conn.close()
        except OSError:
            pass


def main() -> int:
    ns, cmd = _parse_args(sys.argv[1:])
    if not cmd:
        sys.stderr.write("agy-pty.py: missing command after --\n")
        return 2

    bus_dir = Path(os.path.expanduser(ns.bus_dir))
    state_dir = Path(os.path.expanduser(ns.state_dir))
    default_wake_text = ns.wake_text or DEFAULT_WAKE_TEXT

    typing_grace_sec = _env_sec("CCFZF_AGY_PTY_TYPING_GRACE_MS", 1500.0)
    cr_delay_sec = _env_sec("CCFZF_AGY_PTY_CR_DELAY_MS", 150.0)
    sweep_interval_sec = _env_sec("CCFZF_AGY_PTY_SWEEP_MS", 3000.0)
    idle_min_sec = _env_sec("CCFZF_AGY_PTY_IDLE_MIN_MS", 2000.0)
    cooldown_sec = _env_sec("CCFZF_AGY_PTY_COOLDOWN_MS", 5000.0)

    stdin_is_tty = os.isatty(0)
    saved_termios = termios.tcgetattr(0) if stdin_is_tty else None

    child_pid, master_fd = pty.fork()
    if child_pid == 0:
        try:
            os.execvp(cmd[0], cmd)
        except OSError as exc:
            sys.stderr.write(f"agy-pty.py: exec {cmd[0]} failed: {exc}\n")
            os._exit(127)

    srv_sock: socket.socket | None = None
    sock_path: Path | None = None

    try:
        if stdin_is_tty:
            _copy_winsize(0, master_fd)
            tty.setraw(0)
            signal.signal(signal.SIGWINCH, lambda _sig, _frm: _copy_winsize(0, master_fd))

        def _forward_signal(sig, _frm):
            try:
                os.kill(child_pid, sig)
            except OSError:
                pass

        signal.signal(signal.SIGTERM, _forward_signal)
        signal.signal(signal.SIGHUP, _forward_signal)

        started = _proc_started(child_pid)
        pty_dir = bus_dir / "pty"
        pty_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            os.chmod(pty_dir, 0o700)
        except OSError:
            pass
        sock_path = pty_dir / f"agy-{child_pid}-{started}.sock"
        try:
            sock_path.unlink()
        except OSError:
            pass

        srv_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv_sock.bind(str(sock_path))
        os.chmod(sock_path, 0o600)
        srv_sock.listen(16)
        srv_sock.setblocking(False)

        tracker = DraftTracker(typing_grace_sec)
        pending_cr_at: float | None = None
        last_wake_at = 0.0
        next_sweep_at = time.monotonic() + sweep_interval_sec
        stdin_open = True

        def sync_draft() -> None:
            if not tracker.draft_dirty:
                return
            cid = _find_conv_id(child_pid)
            if cid:
                tracker.clear_if_turn_started(_read_state_turn_at(state_dir, cid))

        def set_title(raw_name: str) -> tuple[bool, str]:
            clean = _CTRL_RE.sub(" ", raw_name).strip()
            if not clean:
                return False, "empty title"
            _write_all(1, f"\x1b]0;{clean}\x07".encode("utf-8"))
            return True, ""

        def trigger_wake(text: str, now: float) -> tuple[bool, str]:
            nonlocal pending_cr_at, last_wake_at
            if pending_cr_at is not None:
                return False, "wake pending"
            clean = text.replace("\r", " ").replace("\n", " ").strip()
            if not clean:
                return False, "empty wake text"
            _write_all(master_fd, clean.encode("utf-8"))
            pending_cr_at = now + cr_delay_sec
            last_wake_at = now
            return True, ""

        while True:
            now = time.monotonic()
            if pending_cr_at is not None and now >= pending_cr_at:
                _write_all(master_fd, b"\r")
                pending_cr_at = None

            if now >= next_sweep_at:
                next_sweep_at = now + sweep_interval_sec
                sync_draft()
                if (
                    pending_cr_at is None
                    and not tracker.is_typing(now)
                    and (now - last_wake_at) >= cooldown_sec
                ):
                    conv_id = _find_conv_id(child_pid)
                    if conv_id and _has_mail(bus_dir, conv_id) and _is_idle_state(state_dir, conv_id, idle_min_sec):
                        trigger_wake(default_wake_text, now)

            timeout = min(0.25, max(0.01, next_sweep_at - now))
            if pending_cr_at is not None:
                timeout = min(timeout, max(0.005, pending_cr_at - now))

            rlist = [master_fd, srv_sock]
            if stdin_open:
                rlist.append(0)

            try:
                readable, _, _ = select.select(rlist, [], [], timeout)
            except InterruptedError:
                continue

            if master_fd in readable:
                try:
                    out = os.read(master_fd, 65536)
                except OSError:
                    break
                if not out:
                    break
                _write_all(1, out)

            if stdin_open and 0 in readable:
                try:
                    inp = os.read(0, 65536)
                except OSError:
                    stdin_open = False
                    inp = b""
                if not inp:
                    stdin_open = False
                else:
                    tracker.feed(inp, time.monotonic())
                    _write_all(master_fd, inp)

            if srv_sock in readable:
                while True:
                    try:
                        conn, _ = srv_sock.accept()
                    except BlockingIOError:
                        break
                    except OSError:
                        break
                    _handle_client(conn, tracker, sync_draft, trigger_wake, set_title, default_wake_text)

        _, status = os.waitpid(child_pid, 0)
        if os.WIFEXITED(status):
            return os.WEXITSTATUS(status)
        if os.WIFSIGNALED(status):
            return 128 + os.WTERMSIG(status)
        return 1
    finally:
        if saved_termios is not None:
            try:
                termios.tcsetattr(0, termios.TCSAFLUSH, saved_termios)
            except OSError:
                pass
        try:
            os.close(master_fd)
        except OSError:
            pass
        if srv_sock is not None:
            try:
                srv_sock.close()
            except OSError:
                pass
        if sock_path is not None:
            try:
                sock_path.unlink()
            except OSError:
                pass


if __name__ == "__main__":
    sys.exit(main())
