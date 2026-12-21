"""Поле `agent` у Claude-строк дампа: контекст и метка сжатия.

windows11-manager читает не `--state`, а файл дампа, и по `agent` строки рисует
круг контекста и гасит сжатую сессию. Значения — те же, что в `agent` ответа
`--state`: статуслайн поверх state.json, `compactAt` — из хвоста транскрипта и
только пока сжатая сессия не продолжена. Только у живой сессии; пустое — без
ключа. Файл пишут оба режима, поэтому каждое ожидание проверяется у обоих.
"""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from harness import stamp
from test_deploy_field import both, dump_rows, make_live
from test_state_mode import A, B, build_home, run_dump

CC = harness.load()

T1, T2, T3 = 1785958060, 1785958120, 1785958180
STATUS = {"contextPct": 4, "contextTokens": 8123, "compactPct": 5, "costUsd": 1.5}


def transcript(tmp, sid):
    proj = os.path.join(tmp, ".claude", "projects")
    return os.path.join(proj, os.listdir(proj)[0], sid + ".jsonl")


def append(tmp, sid, *recs):
    with open(transcript(tmp, sid), "a", encoding="utf-8") as fh:
        for rec in recs:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")


def answer(at):
    return {"type": "assistant", "timestamp": stamp(at),
            "message": {"role": "assistant", "stop_reason": "end_turn",
                        "content": [{"type": "text", "text": "готово"}],
                        "usage": {"cache_read_input_tokens": 100}}}


def compact(tmp, sid, at):
    """Ход закончен, затем автосжатие — запись того вида, что в test_compact_boundary."""
    append(tmp, sid, answer(at - 60),
           {"type": "system", "subtype": "compact_boundary",
            "content": "Conversation compacted", "timestamp": stamp(at),
            "compactMetadata": {"trigger": "auto"}},
           {"type": "user", "isCompactSummary": True, "isVisibleInTranscriptOnly": True,
            "timestamp": stamp(at - 1),
            "message": {"role": "user", "content":
                        "This session is being continued from a previous conversation"}})


def status(tmp, sid, values=STATUS):
    d = os.path.join(tmp, ".claude", "claude-wt")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, sid + ".status.json"), "w", encoding="utf-8") as fh:
        json.dump(values, fh)


def test_a_live_compacted_session_carries_context_and_mark_from_both_writers():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        compact(tmp, A, T2)
        status(tmp, A)
        make_live(tmp, A, B)
        state, by_state, by_dump = both(tmp)
        want = {"contextPct": 4, "contextTokens": 8123, "compactPct": 5, "compactAt": T2}
        for who, rows in (("dump/state", by_state), ("dump/dump", by_dump)):
            assert rows[A].get("agent") == want, (who, rows[A])
            assert "vendor" not in rows[A], (who, rows[A])
        # Те же значения, что у --state.
        assert {k: state[A]["agent"][k] for k in want} == want, state[A]


def test_a_live_session_not_compacted_has_context_only():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        append(tmp, A, answer(T1))
        status(tmp, A)
        make_live(tmp, A)
        _, by_state, by_dump = both(tmp)
        for who, rows in (("dump/state", by_state), ("dump/dump", by_dump)):
            assert rows[A].get("agent") == {
                "contextPct": 4, "contextTokens": 8123, "compactPct": 5}, (who, rows[A])


def test_a_continued_session_loses_the_mark():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        compact(tmp, A, T2)
        status(tmp, A)
        make_live(tmp, A)
        both(tmp)  # памятка фактов помнит метку
        append(tmp, A, answer(T3))
        _, by_state, by_dump = both(tmp)
        for who, rows in (("dump/state", by_state), ("dump/dump", by_dump)):
            assert "compactAt" not in rows[A].get("agent", {}), (who, rows[A])
            assert rows[A]["agent"]["contextPct"] == 4, (who, rows[A])


def test_zeros_drop_keys_and_nothing_drops_agent():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        append(tmp, A, answer(T1))
        status(tmp, A, {"contextPct": 7, "contextTokens": 0, "compactPct": 0})
        make_live(tmp, A, B)  # у B ни статуса, ни сжатия
        _, by_state, by_dump = both(tmp)
        for who, rows in (("dump/state", by_state), ("dump/dump", by_dump)):
            assert rows[A].get("agent") == {"contextPct": 7}, (who, rows[A])
            assert "agent" not in rows[B], (who, rows[B])


def test_a_closed_session_has_no_agent():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        compact(tmp, A, T2)
        status(tmp, A)
        make_live(tmp, B)
        _, by_state, by_dump = both(tmp)
        for who, rows in (("dump/state", by_state), ("dump/dump", by_dump)):
            assert rows[A]["live"] is False, (who, rows[A])
            assert "agent" not in rows[A], (who, rows[A])


def test_dump_alone_carries_agent_without_a_state_run():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        compact(tmp, A, T2)
        status(tmp, A)
        make_live(tmp, A)
        path = os.path.join(tmp, "dump.json")
        run_dump(tmp, path)
        assert dump_rows(path)[A].get("agent", {}).get("compactAt") == T2, dump_rows(path)[A]


def test_codex_and_agy_rows_keep_their_agent():
    row = {k: "" for k in CC["DUMP_KEEP"]}
    agent = {"state": "idle", "summary": "s", "turnAt": T1, "contextPct": 3,
             "contextTokens": 9, "compactPct": 4, "compactAt": T2, "updated": T1}
    for vendor in ("codex", "agy"):
        got = CC["dump_record"]({**row, "vendor": vendor, "live": True, "agent": agent})
        assert got["agent"] == {"state": "idle", "summary": "s", "turnAt": T1,
                                "contextPct": 3, "contextTokens": 9, "compactPct": 4}, got


def test_claude_row_projects_only_context_and_mark():
    row = {k: "" for k in CC["DUMP_KEEP"]}
    hook = {"state": "idle", "updated": T1, "summary": "s", "costUsd": 2,
            "contextPct": 3, "contextTokens": 9, "compactPct": 4, "compactAt": T2,
            "cacheAt": T1}
    got = CC["dump_record"]({**row, "live": True, "agent": hook})
    assert got["agent"] == {"contextPct": 3, "contextTokens": 9, "compactPct": 4,
                            "compactAt": T2}, got
    assert "agent" not in CC["dump_record"]({**row, "live": False, "agent": hook})
    assert "agent" not in CC["dump_record"]({**row, "live": True, "agent": None})


def test_status_line_wins_over_the_hook_state():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        append(tmp, A, answer(T1))
        status(tmp, A)
        with open(os.path.join(tmp, ".claude", "claude-wt", A + ".state.json"), "w",
                  encoding="utf-8") as fh:
            json.dump({"state": "review", "updated": T1, "contextPct": 90,
                       "contextTokens": 1, "compactPct": 99}, fh)
        make_live(tmp, A)
        _, by_state, by_dump = both(tmp)
        for who, rows in (("dump/state", by_state), ("dump/dump", by_dump)):
            assert rows[A].get("agent") == {
                "contextPct": 4, "contextTokens": 8123, "compactPct": 5}, (who, rows[A])
