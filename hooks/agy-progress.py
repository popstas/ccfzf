#!/usr/bin/env python3
"""Хук жизненного цикла Antigravity CLI (`agy`) -> ~/.claude/claude-wt/<id>.state.json.

Регистрируется в ~/.gemini/config/hooks.json на событиях:
SessionStart, PreInvocation, PreToolUse, PostToolUse, Stop.
Всегда завершается с кодом 0 и печатает валидный JSON (`{}` при молчании, fail-open).
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import time
import uuid

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from agy_common import (  # noqa: E402
    SOURCE,
    agy_dir_of,
    clean_text,
    count_of,
    read_db_row,
    read_json_dict,
    state_dir_of,
    transcript_facts,
    valid_uuid,
)
from choices import analyze, free_question, limited, record_answer, take_mark, write_atomic  # noqa: E402
from hook_common import (  # noqa: E402
    run_prompt_journals,
    run_stop_gates,
    run_task_status_auto,
    snoozed_now,
)

WAKE_TRIGGER = "Проверь входящие письма шины."


def _unlink(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass


def is_subagent(sid: str, agy_dir: Path) -> bool:
    root_id = os.environ.get("ANTIGRAVITY_ROOT_CONVERSATION_ID", "").strip()
    if root_id and root_id != sid:
        return True
    row = read_db_row(sid, agy_dir)
    return bool(row and row.get("parent"))


def handle(payload: dict) -> dict:
    if not isinstance(payload, dict):
        return {}
    sid = payload.get("conversationId") or os.environ.get("ANTIGRAVITY_CONVERSATION_ID", "")
    if not valid_uuid(sid):
        return {}
    event = payload.get("hookEventName") or ""
    if event not in ("SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop"):
        return {}
    agy_dir = agy_dir_of()
    if is_subagent(sid, agy_dir):
        return {}

    state_dir = state_dir_of()
    state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    state_path = state_dir / f"{sid}.state.json"
    status_path = state_dir / f"{sid}.status.json"
    wait_path = state_dir / f"{sid}.wait.json"
    snooze_path = state_dir / f"{sid}.snooze.json"
    asked_path = state_dir / f"{sid}.asked.json"
    answer_path = state_dir / f"{sid}.answer.json"
    mark_path = state_dir / f"{sid}.mark.json"
    answers_path = state_dir / f"{sid}.answers.json"
    attention_path = state_dir / f"{sid}.attention.json"
    mailin_path = state_dir / f"{sid}.mailin"
    mailturn_path = state_dir / f"{sid}.mailturn"

    prev = read_json_dict(state_path)
    status = read_json_dict(status_path)

    now = int(time.time())
    now_f = time.time()
    cwd = payload.get("cwd") or prev.get("cwd") or ""
    transcript = payload.get("transcriptPath") or prev.get("transcript") or ""
    if not transcript:
        cand = agy_dir / "brain" / sid / ".system_generated" / "logs" / "transcript.jsonl"
        if cand.is_file():
            transcript = str(cand)

    summary = prev.get("summary", "")
    last_summary = prev.get("lastSummary", "")
    summary_at = int(prev.get("summaryAt") or 0)
    turn_at = prev.get("turnAt") or 0
    prev_human_at = int(prev.get("humanAt") or 0)
    human_at = prev_human_at
    human_first = bool(prev.get("humanFirst", False))
    prev_asked_at = int(prev.get("askedAt") or 0)
    asked_at = prev_asked_at
    turn_from = prev.get("turnFrom") or "human"
    loud_at = int(prev.get("loudAt") or 0)
    quiet = False
    prompt = prev.get("prompt", "")
    question = prev.get("question", "")
    turn_asked = bool(prev.get("turnAsked", False))
    api_error = bool(prev.get("apiError", False))
    fresh = bool(prev.get("fresh", False))
    turn_id = prev.get("turnId") if isinstance(prev.get("turnId"), str) else ""
    choices = prev.get("choices") if isinstance(prev.get("choices"), dict) else None
    free_question_flag = bool(prev.get("freeQuestion", False))

    model = status.get("model") or payload.get("modelName") or prev.get("model") or ""
    context_pct = int(status.get("contextPct") or prev.get("contextPct") or 0)
    context_tokens = count_of(status.get("contextTokens") or prev.get("contextTokens"))
    compact_pct = count_of(status.get("compactPct") or prev.get("compactPct"))

    if event == "SessionStart":
        state = "idle"
        ev_name = "session"
        summary = ""
        question = ""
        turn_asked = False
        api_error = False
        fresh = True
        human_first = False
        asked_at = 0
        turn_id = ""
        choices = None
        free_question_flag = False
        _unlink(asked_path)
        _unlink(answer_path)
        _unlink(attention_path)
        _unlink(mailturn_path)
    elif event == "PreInvocation":
        state = "active"
        ev_name = "start"
        inv_num = payload.get("invocationNum")
        if inv_num == 0 or inv_num is None or not turn_at:
            turn_at = now_f
            raw_user_in = payload.get("lastUserInput")
            raw_user_in = raw_user_in if isinstance(raw_user_in, str) else ""
            # В режиме plan (`agentMode` в настройках agy) он сам приписывает `/plan ` к каждому вводу:
            # без среза письмо шины выглядит словами человека, а `1a` и «вето» не попадают в журналы.
            raw_user_in = raw_user_in.removeprefix("/plan ")
            user_in = clean_text(raw_user_in, 200)
            is_bus_wake = raw_user_in.strip() == WAKE_TRIGGER
            turn_from = "bus" if is_bus_wake else "human"
            if user_in:
                prompt = user_in
            # Промпт человека снимает объявленное ожидание и сбрасывает вопросы прошлого хода;
            # пробуждение шины external, humanAt, mark.json и прошлые вопросы не трогает.
            if not is_bus_wake:
                if inv_num in (0, None):
                    run_prompt_journals(
                        sid, cwd, raw_user_in,
                        state_dir=state_dir, asked_path=asked_path, is_human=True,
                    )
                    human_first = prev_human_at == 0
                    human_at = now
                    _unlink(mark_path)
                    _unlink(snooze_path)
                _unlink(wait_path)
                _unlink(attention_path)
                _unlink(mailturn_path)
                turn_id = ""
                choices = None
                free_question_flag = False
                _unlink(asked_path)
                _unlink(answer_path)
            summary = ""
            question = ""
            turn_asked = False
            api_error = False
            fresh = False
    elif event in ("PreToolUse", "PostToolUse"):
        state = "active"
        ev_name = "tool-start" if event == "PreToolUse" else "tool-done"
        question = ""
    else:  # Stop
        # Письмо, с которым шёл ход (шина, `<id>.mailin`), переносим в mailturn до гейтов:
        # возвращённый ход отметку не гасит, а пришедшее позже пойдёт следующему ходу.
        if mailin_path.exists():
            try:
                os.replace(mailin_path, mailturn_path)
            except OSError:
                pass
        state = "review"
        ev_name = "stop"
        question = ""
        api_error = payload.get("terminationReason") == "ERROR"
        facts = transcript_facts(transcript)
        raw_last = payload.get("lastAssistantMessage") or payload.get("last_assistant_message") or ""
        answer_text = raw_last if isinstance(raw_last, str) and raw_last.strip() else facts["answer"]

        if answer_text.strip() and not api_error:
            gate = run_stop_gates(
                sid, state_dir, answer_text,
                again=bool(payload.get("continuationActive")),
                agent="agy",
            )
            if gate is not None:
                return {"decision": "continue", "reason": gate["reason"]}

        if facts["summary"]:
            summary = facts["summary"]
            last_summary = summary
            summary_at = now
        if not status.get("contextPct") and facts["contextPct"]:
            context_pct = facts["contextPct"]
        if not count_of(status.get("contextTokens")) and facts["contextTokens"]:
            context_tokens = facts["contextTokens"]
        if not model and facts["model"]:
            model = facts["model"]
        mark_at = take_mark(mark_path)
        is_marked = isinstance(mark_at, (int, float)) and mark_at >= int(turn_at)
        has_mail_turn = mailturn_path.exists()

        has_answer = bool(answer_text.strip()) and not api_error
        new_turn_id = uuid.uuid4().hex if has_answer else ""
        short, full = analyze(answer_text, new_turn_id) if has_answer else (None, None)
        free_q = has_answer and short is None and free_question(answer_text)

        wait_rec = read_json_dict(wait_path)
        loud_override = (is_marked and has_answer) or has_mail_turn
        quiet = wait_rec.get("kind") == "external" and not loud_override
        carry = (turn_from == "bus") and (not quiet or wait_rec.get("ask") == "-")
        # Ход, в котором сессия отложила себя, тихий: громкий тут же разбудил бы её. Новый вопрос - громко.
        # На carry выше не влияет: прошлые вопросы решает только ожидание.
        if not api_error and snoozed_now(snooze_path, turn_at, now):
            quiet = not (bool(short and full) or free_q)

        has_new_q = has_answer and (
            bool(short and full) or (not (carry and isinstance(prev.get("choices"), dict)) and free_q)
        )
        asked_at = now if has_new_q else prev_asked_at

        # Вопросы прошлого хода переживают Stop только переносом (carry).
        kept = (choices, free_question_flag, turn_id)
        choices, free_question_flag, turn_id = None, False, ""
        if has_answer:
            ans_data = {"text": limited(answer_text), "at": now_f, "source": SOURCE, "turnId": new_turn_id}
            if short and full:
                asked_data = {**full, "source": SOURCE, "turnId": new_turn_id}
                write_atomic(asked_path, asked_data)
                if read_json_dict(asked_path) == asked_data:
                    write_atomic(answer_path, ans_data)
                    choices, turn_id = short, new_turn_id
                    q_item = {
                        "id": new_turn_id, "at": now, "kind": "questions",
                        "questions": full["questions"],
                    }
                    if "message" in full:
                        q_item["message"] = full["message"]
                    if is_marked:
                        q_item["marked"] = True
                    record_answer(answers_path, q_item, turn_at=turn_at)
                else:
                    _unlink(asked_path)
            elif carry and isinstance(prev.get("choices"), dict):
                choices, free_question_flag, turn_id = kept
                write_atomic(answer_path, ans_data)
                if is_marked:
                    record_answer(answers_path, {
                        "id": uuid.uuid4().hex, "at": now, "kind": "marked", "text": limited(answer_text),
                    }, turn_at=turn_at)
            else:
                _unlink(asked_path)
                write_atomic(answer_path, ans_data)
                if read_json_dict(answer_path) == ans_data:
                    free_question_flag = free_q
                    turn_id = new_turn_id
                if is_marked:
                    record_answer(answers_path, {
                        "id": uuid.uuid4().hex, "at": now, "kind": "marked", "text": limited(answer_text),
                    }, turn_at=turn_at)

            if quiet:
                why = "quiet"
            elif has_new_q:
                why = "question"
            elif is_marked:
                why = "mark"
            elif wait_path.exists():
                why = "wait"
            elif "```" in answer_text:
                why = "code"
            else:
                why = ""
            if run_task_status_auto(
                sid, state_dir, answer_text, now_f,
                asked_exists=bool(short and full), why=why,
            ) and not has_mail_turn:
                quiet = True
        else:
            _unlink(asked_path)
            _unlink(answer_path)

        if not quiet:
            loud_at = now

    record = {
        "sessionId": sid,
        "source": SOURCE,
        "state": state,
        "event": ev_name,
        "message": "",
        "summary": "" if state == "active" else summary,
        "lastSummary": last_summary,
        "summaryAt": summary_at,
        "turnAt": turn_at,
        "humanAt": human_at,
        "humanFirst": human_first,
        "askedAt": asked_at,
        "turnId": turn_id,
        "turnFrom": turn_from,
        "quiet": quiet,
        "loudAt": loud_at,
        "turnAsked": turn_asked,
        "prompt": prompt,
        "question": question,
        "choices": choices,
        "freeQuestion": free_question_flag,
        "apiError": api_error,
        "fresh": fresh,
        "codeBlocks": [],
        "codeBlocksCommand": "",
        "turnCommand": "",
        "branch": "",
        "pr_url": "",
        "costUsd": 0,
        "contextPct": context_pct,
        "contextTokens": context_tokens,
        "compactPct": compact_pct,
        "transcript": transcript,
        "cwd": cwd,
        "updated": now,
    }
    if model:
        record["model"] = model

    write_atomic(state_path, record)
    if event == "Stop":
        _unlink(mailturn_path)
    return {}


def main() -> None:
    out: dict = {}
    try:
        raw = sys.stdin.read()
        if raw.strip():
            res = handle(json.loads(raw))
            if isinstance(res, dict):
                out = res
    except Exception:
        out = {}
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
