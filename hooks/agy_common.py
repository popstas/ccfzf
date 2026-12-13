"""Общие хелперы хуков Antigravity CLI (`agy`) — только стандартная библиотека Python 3."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import sqlite3
import uuid

DEFAULT_AGY_DIR = Path.home() / ".gemini" / "antigravity-cli"
DEFAULT_STATE_DIR = Path.home() / ".claude" / "claude-wt"
SOURCE = "agy"

# Размер контекстного окна по префиксу модели (запасной путь, когда нет status.json).
# Gemini 4 подтверждено в Фазе 0: context_window_size = 1048576.
MODEL_WINDOWS = (
    ("gemini-4", 1048576),
    ("gemini-3", 1048576),
    ("gemini-2", 1048576),
    ("claude-", 200000),
)

_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]+")
_PBTXT_TITLE_RE = re.compile(r'(?:^|\n)\s*title\s*:\s*"((?:\\.|[^"\\])*)"')


def count_of(v) -> int:
    """Целое ≥ 0: мусор (строка, bool, отрицательное, null) - 0."""
    return int(v) if isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0 else 0


def usage_tokens(cw) -> int:
    """Токены контекста из `context_window.current_usage` statusline agy.

    `total_output_tokens` не берётся: он накопительный за сессию, а не размер
    контекста. Нет `current_usage` (стартовый кадр) - 0, «не знаем».
    """
    cu = cw.get("current_usage") if isinstance(cw, dict) else None
    if not isinstance(cu, dict):
        return 0
    return sum(count_of(cu.get(k)) for k in (
        "input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"))


def agy_dir_of(env=None) -> Path:
    src = env if env is not None else os.environ
    raw = src.get("CCFZF_AGY_DIR", "").strip()
    return Path(os.path.expanduser(raw)) if raw else DEFAULT_AGY_DIR


def state_dir_of(env=None) -> Path:
    src = env if env is not None else os.environ
    raw = src.get("CLAUDE_WT_STATE_DIR", "").strip()
    return Path(os.path.expanduser(raw)) if raw else DEFAULT_STATE_DIR


def valid_uuid(val) -> bool:
    if not isinstance(val, str) or not val:
        return False
    try:
        return str(uuid.UUID(val)) == val.lower()
    except ValueError:
        return False


def clean_text(s: str, limit: int = 200) -> str:
    if not isinstance(s, str):
        return ""
    s = _CTRL_RE.sub(" ", s).strip()
    return s[:limit] if limit > 0 else s


def first_line(s: str, limit: int = 200) -> str:
    if not isinstance(s, str):
        return ""
    for line in s.splitlines():
        t = clean_text(line, limit)
        if t:
            return t
    return ""


def parse_pbtxt_title(text: str) -> str:
    """Извлекает значение `title:"..."` из annotations/<id>.pbtxt (или пустую строку)."""
    if not isinstance(text, str) or not text:
        return ""
    m = _PBTXT_TITLE_RE.search(text)
    if not m:
        return ""
    raw = m.group(1)
    # Декодируем простые escape-последовательности protobuf text format.
    def _unescape(match):
        esc = match.group(1)
        if esc == '"':
            return '"'
        if esc == "\\":
            return "\\"
        if esc in ("n", "r", "t"):
            return " "
        if esc.startswith("x") and len(esc) == 3:
            try:
                ch = chr(int(esc[1:], 16))
                return "" if ord(ch) < 32 or ord(ch) == 127 else ch
            except ValueError:
                return ""
        return ""

    decoded = re.sub(r'\\(x[0-9a-fA-F]{2}|.)', _unescape, raw)
    return clean_text(decoded, 200)


def read_pbtxt_title(sid: str, agy_dir: Path) -> str:
    if not valid_uuid(sid):
        return ""
    path = Path(agy_dir) / "annotations" / f"{sid}.pbtxt"
    try:
        return parse_pbtxt_title(path.read_text(encoding="utf-8", errors="replace"))
    except OSError:
        return ""


def read_db_row(sid: str, agy_dir: Path) -> dict | None:
    """Читает строку сессии из conversation_summaries.db строго в read-only режиме."""
    if not valid_uuid(sid):
        return None
    db = Path(agy_dir) / "conversation_summaries.db"
    if not db.is_file():
        return None
    conn = None
    try:
        conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=1.0)
        cur = conn.execute(
            "SELECT title, status, parent_conversation_id, step_count "
            "FROM conversation_summaries WHERE conversation_id = ?",
            (sid,),
        )
        row = cur.fetchone()
        if not row:
            return None
        return {
            "title": row[0] or "",
            "status": row[1] or "",
            "parent": row[2] or "",
            "steps": int(row[3] or 0),
        }
    except sqlite3.Error:
        return None
    finally:
        if conn is not None:
            try:
                conn.close()
            except sqlite3.Error:
                pass


def default_title_for_cwd(cwd: str) -> str:
    base = clean_text(os.path.basename((cwd or "").rstrip("/\\")), 120)
    return f"{base}-agy" if base else "agy"


def resolve_title(
    sid: str,
    cwd: str,
    agy_dir: Path,
    *,
    payload_title: str = "",
    fallback_name: str = "",
) -> str:
    """Единое правило заголовка для `agy-title.py` и `ccfzf`:
    annotations/<id>.pbtxt -> payload_title -> SQLite title -> fallback_name -> <dir>-agy.
    """
    pb = read_pbtxt_title(sid, agy_dir)
    if pb:
        return pb
    pt = clean_text(payload_title, 200)
    if pt:
        return pt
    row = read_db_row(sid, agy_dir)
    if row:
        dt = clean_text(row.get("title", ""), 200)
        if dt:
            return dt
    fb = clean_text(fallback_name, 200)
    if fb:
        return fb
    return default_title_for_cwd(cwd)


def model_window(model: str) -> int:
    m = (model or "").lower()
    for prefix, size in MODEL_WINDOWS:
        if m.startswith(prefix):
            return size
    return 1048576


def _read_full_step_content(transcript_path: Path, step_index) -> str:
    """Дочитывает необрезанный content из соседнего transcript_full.jsonl по step_index."""
    full_path = transcript_path.with_name("transcript_full.jsonl")
    if not full_path.is_file():
        return ""
    try:
        size = full_path.stat().st_size
        tail_bytes = 2 * 1024 * 1024
        with full_path.open("rb") as fh:
            if size > tail_bytes:
                fh.seek(size - tail_bytes)
                fh.readline()
            lines = fh.read().decode("utf-8", errors="replace").splitlines()
    except OSError:
        return ""
    for line in reversed(lines):
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if (
            isinstance(rec, dict)
            and rec.get("type") == "PLANNER_RESPONSE"
            and rec.get("step_index") == step_index
            and isinstance(rec.get("content"), str)
            and rec["content"].strip()
        ):
            return rec["content"]
    return ""


def transcript_facts(transcript_path: str | Path) -> dict:
    """Извлекает из хвоста transcript.jsonl summary, answer, model, contextPct и contextTokens."""
    out = {"summary": "", "answer": "", "model": "", "contextPct": 0, "contextTokens": 0}
    if not transcript_path:
        return out
    p = Path(transcript_path)
    if not p.is_file():
        return out
    try:
        size = p.stat().st_size
        # Читаем последние 512 КБ — достаточно для нескольких последних шагов.
        tail_bytes = 512 * 1024
        with p.open("rb") as fh:
            if size > tail_bytes:
                fh.seek(size - tail_bytes)
                fh.readline()
            lines = fh.read().decode("utf-8", errors="replace").splitlines()
    except OSError:
        return out

    hit_user_input = False
    for line in reversed(lines):
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if not isinstance(rec, dict):
            continue
        rec_type = rec.get("type")
        if rec_type == "USER_INPUT":
            hit_user_input = True
            if out["model"] and out["contextPct"]:
                break
            continue
        if rec_type == "PLANNER_RESPONSE":
            if not hit_user_input and not out["answer"]:
                content = rec.get("content", "")
                trunc = rec.get("truncated_fields")
                if isinstance(trunc, list) and "content" in trunc and rec.get("step_index") is not None:
                    full_content = _read_full_step_content(p, rec.get("step_index"))
                    if full_content:
                        content = full_content
                if isinstance(content, str) and content.strip():
                    out["answer"] = content
                    if not out["summary"]:
                        out["summary"] = first_line(content, 200)
            if not out["model"] and isinstance(rec.get("model"), str):
                out["model"] = rec["model"]
            if not out["contextPct"]:
                inp = rec.get("input_tokens") or 0
                cache = rec.get("cache_read_tokens") or 0
                outp = rec.get("output_tokens") or 0
                total = (inp if isinstance(inp, (int, float)) else 0) + (
                    cache if isinstance(cache, (int, float)) else 0
                ) + (outp if isinstance(outp, (int, float)) else 0)
                if total > 0:
                    win = model_window(out["model"])
                    out["contextPct"] = min(100, max(1, round(total * 100 / win)))
                    out["contextTokens"] = int(total)
            if (out["answer"] or hit_user_input) and out["model"] and out["contextPct"]:
                break
    return out


def read_json_dict(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}
