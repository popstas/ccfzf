#!/usr/bin/env python3
"""Общие stdlib-хелперы хуков ccfzf для agy, codex и away.py.

Работает под `python3 -I -B` (только стандартная библиотека, соседей берёт рядом
с реальным файлом). Все вызовы строго fail-open: любая ошибка ввода/I/O/таймаута
не роняет ход.
"""
from __future__ import annotations

import datetime
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

HOOK_DIR = Path(__file__).resolve().parent
if str(HOOK_DIR) not in sys.path:
    sys.path.insert(0, str(HOOK_DIR))

import choices  # noqa: E402

_RE_NUMBER = re.compile(r"[0-9]+(?:\*\*)?\\?[.)]")
_RE_OPTION = re.compile(r"[a-zA-Z](?:\*\*)?[).:]")
_RE_PASTE_OPEN = re.compile(r'^(<pasted_content id="([^"]+)">)')
_RE_EMPTY_OR_DOT = re.compile(r"^\s*\.?\s*$")


def cli_path() -> Path:
    """Путь к `<repo>/cli/claude-wt.mjs` относительно реального файла модуля."""
    return HOOK_DIR.parent / "cli" / "claude-wt.mjs"


def _ccfzf_home() -> Path:
    return Path(os.path.expanduser("~")) / ".ccfzf"


def _read_json_dict(path: Path) -> dict:
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _first_line(path: Path) -> str | None:
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.readline().strip()
    except OSError:
        return None


def _children_dir(children_dir: str | Path | None = None) -> Path:
    if children_dir is not None:
        return Path(children_dir)
    return Path(os.environ.get("CCFZF_CHILDREN_DIR") or (_ccfzf_home() / "children"))


def _heads_dir(heads_dir: str | Path | None = None) -> Path:
    if heads_dir is not None:
        return Path(heads_dir)
    return Path(os.environ.get("CCFZF_HEADS_DIR") or (_ccfzf_home() / "heads"))


def _sessions_dir() -> Path:
    return Path(os.environ.get("CLAUDE_WT_SESSIONS_DIR") or (Path(os.path.expanduser("~")) / ".claude" / "sessions"))


def head_of(sid: str, children_dir: str | Path | None = None) -> str | None:
    """headId сессии по `~/.ccfzf/children/*.json`: ищет и по имени файла (`sessionId`), и по `agentId`."""
    if not isinstance(sid, str) or not sid:
        return None
    cdir = _children_dir(children_dir)
    direct = _read_json_dict(cdir / f"{sid}.json")
    h = direct.get("headId")
    if isinstance(h, str) and h and h != sid:
        return h
    try:
        names = os.listdir(cdir)
    except OSError:
        return None
    sid_low = sid.lower()
    for name in names:
        if not name.endswith(".json"):
            continue
        rec = _read_json_dict(cdir / name)
        if not rec:
            continue
        rec_sid = rec.get("sessionId")
        rec_aid = rec.get("agentId")
        if (isinstance(rec_sid, str) and rec_sid.lower() == sid_low) or (
            isinstance(rec_aid, str) and rec_aid.lower() == sid_low
        ):
            h = rec.get("headId")
            if isinstance(h, str) and h and h != sid:
                return h
    return None


def is_top_autopilot_head(
    sid: str,
    heads_dir: str | Path | None = None,
    children_dir: str | Path | None = None,
) -> bool:
    """Верхний head на автопилоте: своя метка с `autopilot: true` и нет родителя (включая поиск по `agentId`)."""
    if not isinstance(sid, str) or not sid:
        return False
    mark = _read_json_dict(_heads_dir(heads_dir) / f"{sid}.json")
    if mark.get("autopilot") is not True or mark.get("sessionId") != sid:
        return False
    return head_of(sid, children_dir) is None


def snoozed_now(path: Path, turn_at: int | float, now: int) -> bool:
    """Просьба отложить сессию (`claude-wt session snooze`) этого хода, ещё не истёкшая."""
    req = _read_json_dict(Path(path))
    if req.get("turnOver") is True:
        return False
    until, at = req.get("until"), req.get("at")
    return (
        isinstance(until, (int, float)) and not isinstance(until, bool) and until > now
        and isinstance(at, (int, float)) and not isinstance(at, bool) and at >= int(turn_at or 0)
    )


def _has_question_shape(text: str) -> bool:
    return bool(_RE_NUMBER.search(text) and _RE_OPTION.search(text))


def _run_gate_script(script: Path, args: list[str], answer_text: str) -> dict | None:
    try:
        res = subprocess.run(
            [sys.executable, "-I", "-B", str(script), *args],
            input=answer_text.encode("utf-8", "replace"),
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=2,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if res.returncode != 0 or not res.stdout:
        return None
    try:
        out = json.loads(res.stdout.decode("utf-8", "replace"))
    except ValueError:
        return None
    if isinstance(out, dict) and out.get("decision") == "block" and isinstance(out.get("reason"), str):
        return {"decision": "block", "reason": out["reason"]}
    return None


def _stamp_turn(path: Path, turn_key: str) -> None:
    if not turn_key:
        return
    rec = _read_json_dict(path)
    if rec:
        rec["turn"] = turn_key
        choices.write_atomic(path, rec)


def run_stop_gates(
    sid: str,
    state_dir: str | Path,
    answer_text: str,
    *,
    again: bool,
    agent: str,
    turn_key: str = "",
) -> dict | None:
    """Гейты Stop: consult.py (верхний autopilot head) и away.py (без headId).

    Учитывает `turn_key` (`codexTurnId`), чтобы повторный Stop без `stop_hook_active`
    не зацикливал возврат. Возвращает `{"decision": "block", "reason": ...}` или None.
    """
    if not sid or not isinstance(answer_text, str) or not answer_text.strip():
        return None
    sdir = Path(state_dir)
    consult_path = sdir / f"{sid}.consult.json"
    away_path = sdir / f"{sid}.away.json"
    consult_rec = _read_json_dict(consult_path)
    away_rec = _read_json_dict(away_path)

    consult_open = consult_rec.get("open") is True and (
        again or (bool(turn_key) and consult_rec.get("turn") == turn_key)
    )
    away_open = away_rec.get("open") is True and (
        again or (bool(turn_key) and away_rec.get("turn") == turn_key)
    )

    consult_again = "1" if (again or consult_open) else ""
    away_again = "1" if (again or away_open) else ""
    held_away = "1" if away_open else ""
    held_consult = "1" if consult_open else ""
    may_ask = _has_question_shape(answer_text)

    if is_top_autopilot_head(sid) and (consult_open or away_open or may_ask):
        gate = _run_gate_script(
            HOOK_DIR / "consult.py",
            [sid, str(sdir), consult_again, held_away],
            answer_text,
        )
        if gate is not None:
            _stamp_turn(consult_path, turn_key)
            return gate

    if head_of(sid) is None and (away_open or may_ask):
        gate = _run_gate_script(
            HOOK_DIR / "away.py",
            [sid, str(sdir), away_again, held_consult, agent or "claude"],
            answer_text,
        )
        if gate is not None:
            _stamp_turn(away_path, turn_key)
            return gate

    return None


def _unwrap_paste(prompt: str) -> str:
    m = _RE_PASTE_OPEN.match(prompt)
    if not m:
        return prompt
    close = f'</pasted_content id="{m.group(2)}">'
    rest = prompt[m.end():]
    idx = rest.find(close)
    if idx < 0:
        return prompt
    return rest[:idx] + rest[idx + len(close):]


def run_prompt_journals(
    sid: str,
    cwd: str,
    prompt: str,
    *,
    state_dir: str | Path,
    asked_path: Path,
    is_human: bool,
) -> None:
    """На промпте человека: `decisions.py veto` (на «вето…») и `divergence.py` (если есть asked_path и цифра)."""
    if not is_human or not sid or not isinstance(prompt, str) or not prompt:
        return
    body = _unwrap_paste(prompt)
    raw = body.lstrip()

    # 1. Вето Стаса
    if raw[:4].lower() == "вето" and (len(raw) == 4 or raw[4].isspace()):
        log = os.environ.get("CCFZF_DECISIONS_LOG")
        if log is None:
            log = str(_ccfzf_home() / "decisions" / "decisions.jsonl")
        if log:
            script = os.environ.get("DECISIONS_PY") or str(HOOK_DIR / "decisions.py")
            try:
                subprocess.run(
                    [
                        sys.executable, "-I", "-B", script, "veto",
                        "--session", sid, "--cwd", cwd or "", "--log", log,
                        "--children", str(_children_dir()),
                        "--heads", str(_heads_dir()),
                        "--sessions", str(_sessions_dir()),
                    ],
                    input=raw.encode("utf-8", "replace"),
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=2,
                )
            except (OSError, subprocess.SubprocessError):
                pass

    # 2. Журнал расхождений (выбор варианта ответа `1a`, `1 - текст`, …)
    asked = Path(asked_path)
    if asked.exists() and raw[:1].isdigit():
        log = os.environ.get("CCFZF_DIVERGENCE_LOG")
        if log is None:
            log = str(_ccfzf_home() / "decisions" / "divergence.jsonl")
        if log:
            script = os.environ.get("DIVERGENCE_PY") or str(HOOK_DIR / "divergence.py")
            try:
                subprocess.run(
                    [
                        sys.executable, "-I", "-B", script,
                        "--prompt-file", "-", "--asked", str(asked),
                        "--session", sid, "--cwd", cwd or "", "--log", log,
                    ],
                    input=body.encode("utf-8", "replace"),
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=2,
                )
            except (OSError, subprocess.SubprocessError):
                pass


def run_task_status_auto(
    sid: str,
    state_dir: str | Path,
    answer_text: str,
    answer_at: int | float | str,
    *,
    asked_exists: bool,
    why: str,
) -> bool:
    """Отвязанный `claude-wt task status --detect --auto` и опрос `<sid>.attention.json` (до 1 с).

    Возвращает True, только если Jev вернул `quiet: true` именно для `answer_at`.
    """
    if not sid or not isinstance(answer_text, str) or _RE_EMPTY_OR_DOT.match(answer_text):
        return False
    home = Path(os.path.expanduser("~"))
    conf = _read_json_dict(home / ".config" / "claude-wt-statuses.json")
    settings = conf.get("settings")
    if not isinstance(settings, dict) or settings.get("atTurnEnd") is not True:
        return False

    sdir = Path(state_dir)
    att_path = sdir / f"{sid}.attention.json"
    gate = _first_line(home / ".ccfzf" / "attention-gate") or ""
    label = False
    if gate != "off":
        if why:
            choices.write_atomic(att_path, {"at": answer_at, "why": why})
        elif shutil.which("node"):
            label = True

    body = {
        "text": answer_text,
        "at": answer_at,
        "questions": bool(asked_exists),
        "attention": label,
    }
    log_path = home / ".ccfzf" / "task-status.log"
    payload_path = None
    try:
        sdir.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=f".{sid}.ts.", suffix=".json", dir=str(sdir))
        payload_path = Path(tmp_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(body, f, ensure_ascii=False)
        except Exception:
            try:
                payload_path.unlink(missing_ok=True)
            except OSError:
                pass
            raise
        subprocess.Popen(
            [
                sys.executable, "-I", "-B", str(Path(__file__).resolve()),
                "--task-status-worker", str(cli_path()), sid, str(log_path), str(payload_path),
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
    except OSError:
        if payload_path is not None:
            try:
                payload_path.unlink(missing_ok=True)
            except OSError:
                pass
        return False

    if not label:
        return False

    deadline = time.monotonic() + 1.0
    while True:
        data = _read_json_dict(att_path)
        if data.get("at") == answer_at:
            return data.get("quiet") is True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.05)


def _task_status_worker(cli: str, sid: str, log_path: str, payload_path: str) -> None:
    payload = b""
    try:
        with open(payload_path, "rb") as f:
            payload = f.read()
    finally:
        try:
            os.unlink(payload_path)
        except OSError:
            pass
    try:
        res = subprocess.run(
            ["node", cli, "task", "status", "--session-id", sid, "--detect", "--auto"],
            input=payload,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=30,
        )
        if res.returncode == 0:
            return
        err = (res.stdout or b"").decode("utf-8", "replace").strip()[:300]
    except Exception as e:  # noqa: BLE001 - фоновый процесс молчит
        err = str(e)[:300]
    try:
        os.makedirs(os.path.dirname(log_path) or ".", exist_ok=True)
        now_iso = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(f"{now_iso} {sid} {err}\n")
    except OSError:
        pass


if __name__ == "__main__":
    try:
        if len(sys.argv) == 6 and sys.argv[1] == "--task-status-worker":
            _task_status_worker(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5])
    except Exception:  # noqa: BLE001 - fail-open
        pass
