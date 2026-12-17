"""Поле `cacheAt` в записи дампа: по нему менеджер красит остывающие карточки.

Метка — та же, что `agent.cacheAt` у `--state` (tail_facts, `cache_stamp`); в
дамп она едет полем верхнего уровня и только у живой Claude-сессии. Файл пишут
оба режима, поэтому каждое ожидание проверяется у обоих.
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

T1, T2 = 1785958060, 1785958120


def answer(tmp, sid, at):
    """Дописать в транскрипт сессии ответ агента, тронувший кеш."""
    proj = os.path.join(tmp, ".claude", "projects")
    path = os.path.join(proj, os.listdir(proj)[0], sid + ".jsonl")
    rec = {"type": "assistant", "timestamp": stamp(at),
           "message": {"role": "assistant", "stop_reason": "end_turn",
                       "content": [{"type": "text", "text": "готово"}],
                       "usage": {"cache_read_input_tokens": 100}}}
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(rec, ensure_ascii=False) + "\n")


def test_a_live_session_carries_the_mark_from_both_writers():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        answer(tmp, A, T1)
        make_live(tmp, A, B)
        state, by_state, by_dump = both(tmp)
        for who, rows in (("dump/state", by_state), ("dump/dump", by_dump)):
            assert rows[A].get("cacheAt") == T1, (who, rows[A])
            assert type(rows[A]["cacheAt"]) is int, (who, rows[A])
            # Живая, но без ответа — без ключа, а не ноль.
            assert "cacheAt" not in rows[B], (who, rows[B])
        # В ответе --state метка остаётся там, где была: внутри agent.
        assert state[A]["agent"]["cacheAt"] == T1, state[A]
        assert "cacheAt" not in state[A], state[A]


def test_dump_alone_reads_the_mark_without_a_state_run():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        answer(tmp, A, T1)
        make_live(tmp, A)
        path = os.path.join(tmp, "dump.json")
        run_dump(tmp, path)
        assert dump_rows(path)[A].get("cacheAt") == T1, dump_rows(path)[A]


def test_a_closed_session_has_no_mark():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        answer(tmp, A, T1)
        make_live(tmp, B)
        _, by_state, by_dump = both(tmp)
        for who, rows in (("dump/state", by_state), ("dump/dump", by_dump)):
            assert rows[A]["live"] is False, (who, rows[A])
            assert "cacheAt" not in rows[A], (who, rows[A])


def test_a_new_turn_moves_the_mark():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        answer(tmp, A, T1)
        make_live(tmp, A)
        both(tmp)  # памятка фактов заполнена прежней меткой
        answer(tmp, A, T2)
        _, by_state, by_dump = both(tmp)
        for who, rows in (("dump/state", by_state), ("dump/dump", by_dump)):
            assert rows[A].get("cacheAt") == T2, (who, rows[A])


def test_codex_and_agy_rows_do_not_get_the_mark():
    # Метка наружу — только из поля строки; у codex и agy его никто не ставит,
    # а `agent` их строки наверх не поднимается.
    row = {k: "" for k in CC["DUMP_KEEP"]}
    for vendor in ("codex", "agy"):
        got = CC["dump_record"]({**row, "vendor": vendor, "agent": {"cacheAt": T1}})
        assert "cacheAt" not in got and "cacheAt" not in got["agent"], got
