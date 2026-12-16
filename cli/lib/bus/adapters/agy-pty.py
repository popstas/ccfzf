#!/usr/bin/env python3
"""Прозрачный локальный PTY-прокси для `claude-wt agent agy`.

Оборачивает интерактивный процесс `agy` в псевдотерминал и открывает локальный
Unix-сокет `<busDir>/pty/agy-<childPid>-<started>.sock` (права 0600) для
пробуждения простаивающей сессии без сторонних зависимостей (только stdlib).
"""
from __future__ import annotations

import argparse
import codecs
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

_ESC_SEQ_TIMEOUT_SEC = 0.25
_DOUBLE_ESC_WINDOW_SEC = 0.50
_PASTE_END = b"\x1b[201~"

# Коды клавиш для Kitty keyboard protocol и modifyOtherKeys (латиница + русская раскладка).
_KEY_C = frozenset({99, 67, 1089, 1057})      # c / C / с / С
_KEY_M = frozenset({109, 77, 1100, 1068})     # m / M / ь / Ь
_KEY_U = frozenset({117, 85, 1075, 1043})     # u / U / г / Г
_KEY_D = frozenset({100, 68, 1074, 1042})     # d / D / в / В
_KEY_W = frozenset({119, 87, 1094, 1062})     # w / W / ц / Ц
_KEY_K = frozenset({107, 75, 1083, 1051})     # k / K / л / Л
_KEY_A = frozenset({97, 65, 1092, 1060})      # a / A / ф / Ф
_KEY_E = frozenset({101, 69, 1091, 1059})     # e / E / у / У
_KEY_J = frozenset({106, 74, 1086, 1054})     # j / J / о / О
_KEY_V = frozenset({118, 86, 1084, 1052})     # v / V / м / М
_KEY_G = frozenset({103, 71, 1087, 1055})     # g / G / п / П
_KEY_Z = frozenset({122, 90, 1103, 1071})     # z / Z / я / Я
_KEY_UNDERSCORE = frozenset({95, 45, 47})     # _ / - / /
# Alt+b / Alt+f / Alt+d (слово влево/вправо, удалить слово вперёд — латиница + русская раскладка).
_KEY_ALT_WORD = frozenset({
    98, 66, 1080, 1048,   # b / B / и / И
    102, 70, 1072, 1040,  # f / F / а / А
    100, 68, 1074, 1042,  # d / D / в / В
})
_RAW_ALT_WORD = frozenset({0x62, 0x42, 0x66, 0x46, 0x64, 0x44})  # b / B / f / F / d / D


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


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name, "").strip().lower()
    if not raw:
        return default
    if raw in ("0", "false", "off", "no"):
        return False
    if raw in ("1", "true", "on", "yes"):
        return True
    return default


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


def _read_state_snapshot(state_dir: Path, conv_id: str) -> tuple[str | None, float | None]:
    state_file = state_dir / f"{conv_id}.state.json"
    try:
        data = json.loads(state_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, None
    if not isinstance(data, dict):
        return None, None
    st = data.get("state")
    state = st if isinstance(st, str) else None
    raw_turn = data.get("turnAt")
    turn_at = (
        float(raw_turn)
        if isinstance(raw_turn, (int, float)) and not isinstance(raw_turn, bool) and raw_turn > 0
        else None
    )
    return state, turn_at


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
    _, turn_at = _read_state_snapshot(state_dir, conv_id)
    return turn_at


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
    """Отслеживает черновик пользователя в stdin (UTF-8 shadow-буфер + разбор ANSI/Kitty/paste)."""

    def __init__(self, grace_sec: float) -> None:
        self.grace_sec = grace_sec
        self.chars: list[str] = []
        self.pos = 0
        self.opaque = False
        self.last_printable_at = 0.0
        self.last_printable_wall = 0.0
        self._utf8 = codecs.getincrementaldecoder("utf-8")("replace")
        # Состояния парсера escape-последовательностей:
        # normal | esc | csi | ss3 | osc | osc_esc | str_seq | str_esc | x10_mouse | paste
        self._esc_state = "normal"
        self._esc_at = 0.0
        self._last_esc_key_at = 0.0
        self._csi_buf = bytearray()
        self._x10_remaining = 0
        self._paste_end_buf = bytearray()
        self._paste_prev_cr = False

    @property
    def draft_dirty(self) -> bool:
        return bool(self.chars) or self.opaque

    @property
    def draft_text(self) -> str:
        return "".join(self.chars)

    @staticmethod
    def _parse_int(raw: str) -> int | None:
        if not raw or not raw.isdigit():
            return None
        return int(raw)

    @classmethod
    def _parse_mod_event(cls, raw: str) -> tuple[int, int] | None:
        """Разбирает поле `mod[:event_type]` из CSI-параметра."""
        mod = 1
        event_type = 1
        if not raw:
            return mod, event_type
        sub = raw.split(":")
        if sub[0]:
            parsed_mod = cls._parse_int(sub[0])
            if parsed_mod is None:
                return None
            mod = parsed_mod
        if len(sub) >= 2 and sub[1]:
            parsed_ev = cls._parse_int(sub[1])
            if parsed_ev is not None:
                event_type = parsed_ev
        return mod, event_type

    def _touch(self, now: float, wall_now: float) -> None:
        self.last_printable_at = now
        self.last_printable_wall = wall_now

    def _reset_draft(self) -> None:
        self.chars.clear()
        self.pos = 0
        self.opaque = False
        self._utf8.reset()

    def restore_draft(self, text: str, pos: int, wall_now: float | None = None) -> None:
        """Восстанавливает shadow-буфер после успешного stash/restore."""
        self.chars = list(text)
        self.pos = max(0, min(len(self.chars), pos))
        self.opaque = False
        self.last_printable_at = 0.0
        self.last_printable_wall = time.time() if wall_now is None else wall_now
        self._utf8.reset()
        self._esc_state = "normal"
        self._last_esc_key_at = 0.0
        self._csi_buf.clear()
        self._x10_remaining = 0
        self._paste_end_buf.clear()
        self._paste_prev_cr = False

    def mark_opaque(self, now: float, wall_now: float | None = None) -> None:
        """Помечает содержимое поля неизвестным (запрет stash/restore до очистки или нового хода)."""
        self.chars.clear()
        self.pos = 0
        self.opaque = True
        self._utf8.reset()
        self._touch(now, time.time() if wall_now is None else wall_now)

    def _insert_text(self, text: str, now: float, wall_now: float) -> None:
        if not text:
            return
        self.chars[self.pos : self.pos] = list(text)
        self.pos += len(text)
        self._touch(now, wall_now)

    def _backspace(self, now: float, wall_now: float) -> None:
        if self.pos > 0:
            del self.chars[self.pos - 1]
            self.pos -= 1
        self._touch(now, wall_now)

    def _delete_forward(self, now: float, wall_now: float) -> None:
        if self.pos < len(self.chars):
            del self.chars[self.pos]
        self._touch(now, wall_now)

    def _delete_word_left(self, now: float, wall_now: float) -> None:
        i = self.pos
        while i > 0 and self.chars[i - 1].isspace():
            i -= 1
        while i > 0 and not self.chars[i - 1].isspace():
            i -= 1
        if i < self.pos:
            del self.chars[i : self.pos]
            self.pos = i
        self._touch(now, wall_now)

    def _kill_to_end(self, now: float, wall_now: float) -> None:
        if self.pos < len(self.chars):
            try:
                nl = self.chars.index("\n", self.pos)
            except ValueError:
                del self.chars[self.pos :]
            else:
                if nl == self.pos:
                    del self.chars[self.pos]
                else:
                    del self.chars[self.pos : nl]
        self._touch(now, wall_now)

    def _kill_to_start(self, now: float, wall_now: float) -> None:
        """Ctrl+U: в agy 1.5.32 удаляет от начала текущей строки до курсора."""
        if self.pos > 0:
            start = 0
            for idx in range(self.pos - 1, -1, -1):
                if self.chars[idx] == "\n":
                    start = idx + 1
                    break
            del self.chars[start : self.pos]
            self.pos = start
        if not self.chars:
            self.opaque = False
        else:
            self._touch(now, wall_now)

    def _move_left(self, count: int, now: float, wall_now: float) -> None:
        if self.chars:
            self.pos = max(0, self.pos - max(1, count))
            self._touch(now, wall_now)

    def _move_right(self, count: int, now: float, wall_now: float) -> None:
        if self.chars:
            self.pos = min(len(self.chars), self.pos + max(1, count))
            self._touch(now, wall_now)

    def _move_line_start(self, now: float, wall_now: float) -> None:
        if not self.chars:
            return
        start = 0
        for idx in range(self.pos - 1, -1, -1):
            if self.chars[idx] == "\n":
                start = idx + 1
                break
        self.pos = start
        self._touch(now, wall_now)

    def _move_line_end(self, now: float, wall_now: float) -> None:
        if not self.chars:
            return
        try:
            self.pos = self.chars.index("\n", self.pos)
        except ValueError:
            self.pos = len(self.chars)
        self._touch(now, wall_now)

    def _handle_ctrl_key(self, keys: set[int], now: float, wall_now: float) -> None:
        if keys & (_KEY_C | _KEY_M):
            self._reset_draft()
            return
        if keys & _KEY_U:
            self._kill_to_start(now, wall_now)
            return
        if keys & _KEY_D:
            if self.chars or self.opaque:
                self._delete_forward(now, wall_now)
            return
        if keys & _KEY_W:
            self._delete_word_left(now, wall_now)
            return
        if keys & _KEY_K:
            self._kill_to_end(now, wall_now)
            return
        if keys & _KEY_A:
            self._move_line_start(now, wall_now)
            return
        if keys & _KEY_E:
            self._move_line_end(now, wall_now)
            return
        if keys & _KEY_J:
            self._insert_text("\n", now, wall_now)
            return
        if keys & (_KEY_V | _KEY_G | _KEY_UNDERSCORE):
            self.opaque = True
            self._touch(now, wall_now)

    @staticmethod
    def _valid_printable_cp(cp: int | None) -> bool:
        if cp is None:
            return False
        if cp < 0x20 or cp == 0x7F or cp > 0x10FFFF:
            return False
        # Суррогаты (0xD800..0xDFFF) и PUA-спецклавиши Kitty (0xE000..0xF8FF)
        if 0xD800 <= cp <= 0xF8FF:
            return False
        return True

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
            shifted_key = self._parse_int(key_sub[1]) if len(key_sub) >= 2 and key_sub[1] else None
            base_key = self._parse_int(key_sub[2]) if len(key_sub) >= 3 and key_sub[2] else None
            parsed_me = self._parse_mod_event(parts[1] if len(parts) >= 2 else "")
            if parsed_me is None:
                return
            mod, event_type = parsed_me
            if event_type == 3:  # key release
                return
            eff = max(0, mod - 1) & 0x0F  # без CapsLock (64) и NumLock (128)

            if keycode == 27 and eff == 0:
                if self._last_esc_key_at > 0 and (now - self._last_esc_key_at) <= _DOUBLE_ESC_WINDOW_SEC:
                    self._reset_draft()
                    self._last_esc_key_at = 0.0
                else:
                    self._last_esc_key_at = now
                return
            self._last_esc_key_at = 0.0

            if keycode in (13, 57414):
                if eff == 0:
                    self._reset_draft()
                elif eff in (1, 2):  # Shift+Enter / Alt+Enter
                    self._insert_text("\n", now, wall_now)
                return
            if keycode in (127, 8):
                if eff == 0:
                    self._backspace(now, wall_now)
                elif eff == 2:  # Alt+Backspace
                    self._delete_word_left(now, wall_now)
                return
            if keycode == 9:
                if eff == 0:  # Tab (Shift+Tab eff==1 переключает режим в agy, не трогает черновик)
                    self.opaque = True
                    self._touch(now, wall_now)
                return

            keys = {keycode}
            if base_key is not None:
                keys.add(base_key)
            if eff == 2:  # Alt
                if (keys & _KEY_ALT_WORD) and self.chars:
                    self.opaque = True
                    self._touch(now, wall_now)
                return
            if eff == 4:  # Ctrl
                self._handle_ctrl_key(keys, now, wall_now)
                return
            if eff == 5:  # Ctrl+Shift
                if keys & (_KEY_Z | _KEY_UNDERSCORE):
                    self.opaque = True
                    self._touch(now, wall_now)
                return
            if eff in (0, 1):
                if eff == 1 and self._valid_printable_cp(shifted_key):
                    self._insert_text(chr(shifted_key), now, wall_now)
                elif len(parts) >= 3 and parts[2]:
                    cps = [self._parse_int(p) for p in parts[2].split(":")]
                    out = "".join(chr(cp) for cp in cps if self._valid_printable_cp(cp))
                    if out:
                        self._insert_text(out, now, wall_now)
                elif self._valid_printable_cp(keycode):
                    ch = chr(keycode)
                    if eff == 1 and ch.isalpha():
                        ch = ch.upper()
                    self._insert_text(ch, now, wall_now)
            return

        if final == 0x7E:  # '~' — bracketed paste, спецклавиши, modifyOtherKeys
            if text == "200":
                self._esc_state = "paste"
                self._utf8.reset()
                self._paste_end_buf.clear()
                self._paste_prev_cr = False
                self._last_esc_key_at = 0.0
                return
            if text == "201":
                return

            parts = text.split(";")
            # xterm modifyOtherKeys: 27;mod;keycode~
            if len(parts) == 3 and parts[0] == "27":
                self._last_esc_key_at = 0.0
                mod = self._parse_int(parts[1])
                keycode = self._parse_int(parts[2])
                if mod is None or keycode is None:
                    return
                eff = max(0, mod - 1) & 0x0F
                if keycode == 13:
                    if eff == 0:
                        self._reset_draft()
                    elif eff in (1, 2):
                        self._insert_text("\n", now, wall_now)
                elif eff == 2 and keycode in _KEY_ALT_WORD and self.chars:
                    self.opaque = True
                    self._touch(now, wall_now)
                elif eff == 4:
                    self._handle_ctrl_key({keycode}, now, wall_now)
                elif eff == 5 and keycode in _KEY_Z:
                    self.opaque = True
                    self._touch(now, wall_now)
                return

            code = self._parse_int(parts[0])
            if code is None:
                return
            parsed_me = self._parse_mod_event(parts[1] if len(parts) >= 2 else "")
            if parsed_me is None:
                return
            mod, event_type = parsed_me
            if event_type == 3:
                return
            eff = max(0, mod - 1) & 0x0F
            self._last_esc_key_at = 0.0

            if code == 3:  # Delete
                if eff == 0:
                    self._delete_forward(now, wall_now)
                elif self.chars:
                    self.opaque = True
                    self._touch(now, wall_now)
            elif code in (1, 7):  # Home
                if eff == 0:
                    self._move_line_start(now, wall_now)
                elif self.chars:
                    self.opaque = True
                    self._touch(now, wall_now)
            elif code in (4, 8):  # End
                if eff == 0:
                    self._move_line_end(now, wall_now)
                elif self.chars:
                    self.opaque = True
                    self._touch(now, wall_now)
            elif code == 15 and eff == 0:  # F5
                self.opaque = True
                self._touch(now, wall_now)
            return

        if final in (0x41, 0x42, 0x43, 0x44, 0x48, 0x46):  # A/B/C/D/H/F
            parts = text.split(";") if text else [""]
            count = self._parse_int(parts[0]) if parts[0] else 1
            if count is None:
                return
            parsed_me = self._parse_mod_event(parts[1] if len(parts) >= 2 else "")
            if parsed_me is None:
                return
            mod, event_type = parsed_me
            if event_type == 3:
                return
            eff = max(0, mod - 1) & 0x0F
            self._last_esc_key_at = 0.0

            if final in (0x41, 0x42):  # Up / Down — история
                self.opaque = True
                self._touch(now, wall_now)
            elif final == 0x43:  # Right
                if eff == 0:
                    self._move_right(count, now, wall_now)
                elif self.chars:
                    self.opaque = True
                    self._touch(now, wall_now)
            elif final == 0x44:  # Left
                if eff == 0:
                    self._move_left(count, now, wall_now)
                elif self.chars:
                    self.opaque = True
                    self._touch(now, wall_now)
            elif final == 0x48:  # Home
                if eff == 0:
                    self._move_line_start(now, wall_now)
                elif self.chars:
                    self.opaque = True
                    self._touch(now, wall_now)
            elif final == 0x46:  # End
                if eff == 0:
                    self._move_line_end(now, wall_now)
                elif self.chars:
                    self.opaque = True
                    self._touch(now, wall_now)

    def _handle_ss3(self, b: int, now: float, wall_now: float) -> None:
        self._last_esc_key_at = 0.0
        if b in (0x41, 0x42):  # Up / Down
            self.opaque = True
            self._touch(now, wall_now)
        elif b == 0x43:  # Right
            self._move_right(1, now, wall_now)
        elif b == 0x44:  # Left
            self._move_left(1, now, wall_now)
        elif b == 0x48:  # Home
            self._move_line_start(now, wall_now)
        elif b == 0x46:  # End
            self._move_line_end(now, wall_now)

    def _feed_paste_byte(self, b: int, now: float, wall_now: float) -> None:
        # Ищем маркер конца вставки \x1b[201~
        if self._paste_end_buf:
            expected = _PASTE_END[len(self._paste_end_buf)]
            if b == expected:
                self._paste_end_buf.append(b)
                if len(self._paste_end_buf) == len(_PASTE_END):
                    self._paste_end_buf.clear()
                    self._utf8.reset()
                    self._paste_prev_cr = False
                    self._esc_state = "normal"
                return
            # Не совпало с \x1b[201~ — сбрасываем буфер; если сам байт ESC, начинаем новый поиск.
            self._paste_end_buf.clear()
            self._utf8.reset()
            self.opaque = True
            self._touch(now, wall_now)
            if b == 0x1B:
                self._paste_end_buf.append(b)
                return

        if b == 0x1B:
            self._utf8.reset()
            self._paste_end_buf.append(b)
            return

        if b == 0x0D:  # CR внутри вставки -> перенос строки, не отправка
            self._utf8.reset()
            self._paste_prev_cr = True
            self._insert_text("\n", now, wall_now)
            return
        if b == 0x0A:  # LF внутри вставки -> перенос строки (CRLF схлопываем в один \n)
            self._utf8.reset()
            if self._paste_prev_cr:
                self._paste_prev_cr = False
                return
            self._insert_text("\n", now, wall_now)
            return
        self._paste_prev_cr = False

        if b == 0x09:  # Tab внутри вставки
            self._utf8.reset()
            self._insert_text("\t", now, wall_now)
            return
        if b < 0x20 or b == 0x7F:
            self._utf8.reset()
            return
        decoded = self._utf8.decode(bytes([b]))
        if decoded:
            self._insert_text(decoded, now, wall_now)
        else:
            self._touch(now, wall_now)

    def feed(self, data: bytes, now: float, wall_now: float | None = None) -> None:
        wnow = time.time() if wall_now is None else wall_now
        for b in data:
            st = self._esc_state
            if st == "paste":
                self._feed_paste_byte(b, now, wnow)
                continue
            if st == "x10_mouse":
                self._x10_remaining -= 1
                if self._x10_remaining <= 0:
                    self._x10_remaining = 0
                    self._esc_state = "normal"
                continue
            if st == "esc":
                if b == 0x1B:
                    if (now - self._esc_at) <= _DOUBLE_ESC_WINDOW_SEC:
                        self._reset_draft()
                        self._esc_state = "normal"
                        self._last_esc_key_at = 0.0
                    else:
                        self._esc_at = now
                    continue
                if (now - self._esc_at) < _ESC_SEQ_TIMEOUT_SEC:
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
                    if b in (0x7F, 0x08):  # Alt+Backspace
                        self._esc_state = "normal"
                        self._last_esc_key_at = 0.0
                        self._delete_word_left(now, wnow)
                        continue
                    if 0x20 <= b <= 0x7E:  # Alt+<printable> (напр. Alt+S) — глотаем без вставки
                        self._esc_state = "normal"
                        self._last_esc_key_at = 0.0
                        if b in _RAW_ALT_WORD and self.chars:
                            self.opaque = True
                            self._touch(now, wnow)
                        continue
                # Одиночный Esc перед управляющим байтом (\r, ^C, ^U) или после таймаута:
                # сбрасываем состояние и обрабатываем байт как обычный.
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
                    if b == 0x4D and params == b"":  # Legacy X10 mouse: ESC [ M <cb> <cx> <cy>
                        self._esc_state = "x10_mouse"
                        self._x10_remaining = 3
                        continue
                    self._handle_csi(params, b, now, wnow)
                elif len(self._csi_buf) < 64:
                    self._csi_buf.append(b)
                continue
            if st == "ss3":
                self._esc_state = "normal"
                self._handle_ss3(b, now, wnow)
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
                self._utf8.reset()
                self._esc_state = "esc"
                self._esc_at = now
                continue

            self._last_esc_key_at = 0.0
            if b < 0x20 or b == 0x7F:
                self._utf8.reset()
                if b in (0x0D, 0x03):  # CR, ^C
                    self._reset_draft()
                elif b == 0x0A:  # ^J — перенос строки без отправки
                    self._insert_text("\n", now, wnow)
                elif b == 0x15:  # ^U — до начала текущей строки
                    self._kill_to_start(now, wnow)
                elif b == 0x04:  # ^D — forward-delete 1 символа при непустом буфере
                    if self.chars or self.opaque:
                        self._delete_forward(now, wnow)
                elif b == 0x17:  # ^W — удалить слово слева
                    self._delete_word_left(now, wnow)
                elif b == 0x0B:  # ^K — удалить до конца строки
                    self._kill_to_end(now, wnow)
                elif b == 0x01:  # ^A — начало строки
                    self._move_line_start(now, wnow)
                elif b == 0x05:  # ^E — конец строки
                    self._move_line_end(now, wnow)
                elif b in (0x7F, 0x08):  # Backspace
                    self._backspace(now, wnow)
                elif b in (0x09, 0x16, 0x07, 0x1F):  # Tab, ^V, ^G, ^_
                    self.opaque = True
                    self._touch(now, wnow)
                continue

            decoded = self._utf8.decode(bytes([b]))
            if decoded:
                self._insert_text(decoded, now, wnow)
            else:
                self._touch(now, wnow)

    def clear_if_turn_started(self, turn_at: float | None) -> bool:
        """Сбрасывает черновик, если agy уже стартовал ход позже последнего ввода."""
        if (
            self.draft_dirty
            and isinstance(turn_at, (int, float))
            and not isinstance(turn_at, bool)
            and float(turn_at) > self.last_printable_wall
        ):
            self._reset_draft()
            self.last_printable_at = 0.0
            return True
        return False

    def is_recently_typing(self, now: float) -> bool:
        return self.last_printable_at > 0 and (now - self.last_printable_at) < self.grace_sec

    def is_typing(self, now: float) -> bool:
        if self.draft_dirty:
            return True
        return self.is_recently_typing(now)

    def can_stash_restore(self, now: float) -> bool:
        """True, если черновик — «чистая» однострочка без активного меню и пауза grace прошла."""
        if not self.chars or self.opaque:
            return False
        if self.is_recently_typing(now):
            return False
        if self.chars[0] == "/":
            return False
        for ch in self.chars:
            if ch in ("\n", "\r", "\x1b", "@"):
                return False
        return True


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
    trigger_wake,
    set_title,
    get_status,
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
            text = req.get("text")
            if not isinstance(text, str) or not text.strip():
                text = default_text
            ok, reason = trigger_wake(text, now)
            resp = {"ok": True} if ok else {"ok": False, "reason": reason}
        elif action == "title":
            raw_name = req.get("name")
            ok, reason = set_title(raw_name if isinstance(raw_name, str) else "")
            resp = {"ok": True} if ok else {"ok": False, "reason": reason}
        elif action == "status":
            resp = get_status(time.monotonic())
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
    stash_restore_enabled = _env_bool("CCFZF_AGY_PTY_STASH_RESTORE", True)
    restore_wait_sec = _env_sec("CCFZF_AGY_PTY_RESTORE_WAIT_MS", 2500.0)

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
        wake_tx: dict | None = None
        last_wake_at = 0.0
        next_sweep_at = time.monotonic() + sweep_interval_sec
        stdin_open = True

        def sync_draft() -> None:
            if wake_tx is not None or not tracker.draft_dirty:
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

        def get_status(now: float) -> dict:
            return {
                "ok": True,
                "draftLen": len(tracker.chars),
                "opaque": bool(tracker.opaque),
                "typing": bool(tracker.is_typing(now)),
                "txActive": wake_tx is not None,
                "stashRestore": bool(stash_restore_enabled),
            }

        def replay_stdin_buf(
            buf: list[tuple[bytes, float, float]],
            min_mono: float,
            min_wall: float,
        ) -> None:
            for chunk, ts_mono, ts_wall in buf:
                tracker.feed(chunk, max(ts_mono, min_mono), max(ts_wall, min_wall))
                _write_all(master_fd, chunk)

        def finish_wake_tx(restored: bool, cur_turn_at: float | None, now: float) -> None:
            nonlocal wake_tx
            tx = wake_tx
            wake_tx = None
            if tx is None:
                return
            wall_mark = max(time.time(), cur_turn_at or 0.0)
            if restored:
                saved_text: str = tx["saved_text"]
                saved_pos: int = tx["saved_pos"]
                payload = b"\x1b[200~" + saved_text.encode("utf-8") + b"\x1b[201~"
                move_left = len(saved_text) - saved_pos
                if move_left > 0:
                    payload += b"\x1b[D" * move_left
                _write_all(master_fd, payload)
                tracker.restore_draft(saved_text, saved_pos, wall_now=wall_mark)
            else:
                # Безопасный выход по таймауту: не дублируем черновик поверх неотправленного wake.
                tracker.mark_opaque(now, wall_mark)
            replay_stdin_buf(tx["stdin_buf"], min_mono=now, min_wall=wall_mark)

        def trigger_wake(text: str, now: float) -> tuple[bool, str]:
            nonlocal pending_cr_at, wake_tx, last_wake_at
            if wake_tx is not None or pending_cr_at is not None:
                return False, "wake pending"
            sync_draft()
            clean = text.replace("\r", " ").replace("\n", " ").strip()
            if not clean:
                return False, "empty wake text"

            if not tracker.is_typing(now):
                _write_all(master_fd, clean.encode("utf-8"))
                pending_cr_at = now + cr_delay_sec
                last_wake_at = now
                return True, ""

            if stash_restore_enabled and tracker.can_stash_restore(now):
                conv_id = _find_conv_id(child_pid)
                prev_state, prev_turn_at = (
                    _read_state_snapshot(state_dir, conv_id) if conv_id else (None, None)
                )
                wake_tx = {
                    "phase": "wait_cr",
                    "saved_text": tracker.draft_text,
                    "saved_pos": tracker.pos,
                    "conv_id": conv_id,
                    "prev_state": prev_state,
                    "prev_turn_at": prev_turn_at or 0.0,
                    "cr_at": now + cr_delay_sec,
                    "deadline": now + cr_delay_sec + restore_wait_sec,
                    "stdin_buf": [],
                }
                # Очищаем однострочный черновик (^E^U) и шлём wake-триггер.
                _write_all(master_fd, b"\x05\x15" + clean.encode("utf-8"))
                last_wake_at = now
                return True, ""

            return False, "user typing"

        while True:
            now = time.monotonic()
            if pending_cr_at is not None and now >= pending_cr_at:
                _write_all(master_fd, b"\r")
                pending_cr_at = None

            if wake_tx is not None:
                if wake_tx["phase"] == "wait_cr" and now >= wake_tx["cr_at"]:
                    _write_all(master_fd, b"\r")
                    wake_tx["phase"] = "wait_turn"
                    wake_tx["deadline"] = now + restore_wait_sec
                if wake_tx is not None and wake_tx["phase"] == "wait_turn":
                    cid = wake_tx["conv_id"] or _find_conv_id(child_pid)
                    if cid:
                        wake_tx["conv_id"] = cid
                        cur_state, cur_turn_at = _read_state_snapshot(state_dir, cid)
                        turn_shifted = cur_turn_at is not None and cur_turn_at > wake_tx["prev_turn_at"]
                        became_active = cur_state == "active" and wake_tx["prev_state"] != "active"
                        if turn_shifted or became_active:
                            finish_wake_tx(True, cur_turn_at, now)
                    if wake_tx is not None and now >= wake_tx["deadline"]:
                        finish_wake_tx(False, None, now)

            if now >= next_sweep_at:
                next_sweep_at = now + sweep_interval_sec
                sync_draft()
                can_wake = (not tracker.is_typing(now)) or (
                    stash_restore_enabled and tracker.can_stash_restore(now)
                )
                if (
                    wake_tx is None
                    and pending_cr_at is None
                    and can_wake
                    and (now - last_wake_at) >= cooldown_sec
                ):
                    conv_id = _find_conv_id(child_pid)
                    if conv_id and _has_mail(bus_dir, conv_id) and _is_idle_state(state_dir, conv_id, idle_min_sec):
                        trigger_wake(default_wake_text, now)

            timeout = min(0.25, max(0.01, next_sweep_at - now))
            if pending_cr_at is not None:
                timeout = min(timeout, max(0.005, pending_cr_at - now))
            if wake_tx is not None:
                if wake_tx["phase"] == "wait_cr":
                    timeout = min(timeout, max(0.005, wake_tx["cr_at"] - now))
                else:
                    timeout = min(timeout, 0.02, max(0.005, wake_tx["deadline"] - now))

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
                elif wake_tx is not None:
                    wake_tx["stdin_buf"].append((inp, time.monotonic(), time.time()))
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
                    _handle_client(conn, trigger_wake, set_title, get_status, default_wake_text)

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
