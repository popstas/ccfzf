#!/usr/bin/env python3
"""Заголовок окна терминала для Antigravity CLI (`settings.json` -> `title.command`).

1. Печатает в stdout чистое имя сессии (единое с `ccfzf`, без эмодзи и
   управляющих символов), чтобы `windows11-manager` всегда привязывал окно
   по заголовку — в т.ч. сразу после `/rename`.
2. Сохраняет `context_window.used_percentage` и `model` в
   `~/.claude/claude-wt/<id>.status.json` (без правки `statusLine` TUI).
3. Синхронизирует `tool_confirmation_pending` в `<id>.state.json`
   (`state: "question"` / обратно в `"active"`).
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from agy_common import (  # noqa: E402
    SOURCE,
    agy_dir_of,
    clean_text,
    count_of,
    read_json_dict,
    resolve_title,
    state_dir_of,
    usage_tokens,
    valid_uuid,
)
from choices import write_atomic  # noqa: E402


def extract_model(raw_model) -> str:
    if isinstance(raw_model, dict):
        return clean_text(raw_model.get("id") or raw_model.get("display_name") or "", 120)
    if isinstance(raw_model, str):
        return clean_text(raw_model, 120)
    return ""


def sync_status_and_question(payload: dict, sid: str, cwd: str) -> None:
    if not valid_uuid(sid):
        return
    state_dir = state_dir_of()
    state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    now = int(time.time())

    # 1. Контекст и модель -> <id>.status.json
    cw = payload.get("context_window")
    model = extract_model(payload.get("model"))
    used_pct = None
    if isinstance(cw, dict):
        up = cw.get("used_percentage")
        if isinstance(up, (int, float)) and up >= 0:
            used_pct = min(100, max(0, int(round(up))))
    tokens = usage_tokens(cw)
    if used_pct is not None or model or tokens:
        status_path = state_dir / f"{sid}.status.json"
        prev_st = read_json_dict(status_path)
        new_pct = used_pct if used_pct is not None else int(prev_st.get("contextPct") or 0)
        new_model = model or prev_st.get("model") or ""
        # Стартовый кадр (current_usage null, used_percentage 0) не затирает известное.
        new_tokens = tokens or count_of(prev_st.get("contextTokens"))
        new_compact = used_pct or count_of(prev_st.get("compactPct"))
        if (prev_st.get("contextPct") != new_pct or prev_st.get("model") != new_model
                or prev_st.get("contextTokens") != new_tokens or prev_st.get("compactPct") != new_compact):
            write_atomic(status_path, {
                "contextPct": new_pct,
                "contextTokens": new_tokens,
                "compactPct": new_compact,
                "costUsd": 0,
                "model": new_model,
                "updated": now,
            })

    # 2. tool_confirmation_pending -> question / возврат в active
    if "tool_confirmation_pending" not in payload:
        return
    pending = bool(payload.get("tool_confirmation_pending"))
    state_path = state_dir / f"{sid}.state.json"
    prev = read_json_dict(state_path)
    cur_state = prev.get("state") or ""
    if pending:
        if cur_state != "question":
            updated = {
                **prev,
                "sessionId": sid,
                "source": prev.get("source") or SOURCE,
                "state": "question",
                "event": "attention",
                "turnAsked": True,
                "cwd": prev.get("cwd") or cwd,
                "updated": now,
            }
            if used_pct is not None:
                updated["contextPct"] = used_pct
            if model:
                updated["model"] = model
            write_atomic(state_path, updated)
    elif cur_state == "question":
        agent_state = str(payload.get("agent_state") or "").lower()
        if agent_state in ("working", "thinking", "tool_use", "running", "active"):
            updated = {
                **prev,
                "state": "active",
                "event": "tool-start",
                "question": "",
                "updated": now,
            }
            write_atomic(state_path, updated)


def main() -> None:
    payload = {}
    try:
        raw = sys.stdin.read()
        if raw.strip():
            data = json.loads(raw)
            if isinstance(data, dict):
                payload = data
    except Exception:
        payload = {}

    sid = payload.get("conversation_id") or payload.get("session_id") or ""
    ws = payload.get("workspace") if isinstance(payload.get("workspace"), dict) else {}
    cwd = payload.get("cwd") or ws.get("current_dir") or os.getcwd()
    payload_title = payload.get("conversation_title") or ""
    fallback_name = os.environ.get("CCFZF_AGY_NAME", "")

    try:
        sync_status_and_question(payload, sid, cwd)
    except Exception:
        pass

    title = resolve_title(
        sid, cwd, agy_dir_of(),
        payload_title=payload_title,
        fallback_name=fallback_name,
    )
    sys.stdout.write(f"{title}\n")


if __name__ == "__main__":
    main()
