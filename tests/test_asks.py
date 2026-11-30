"""Признак вопросов в последнем ответе (`agent.asks`). Запуск: python3 tests/test_asks.py

Состояние и проверка вопросов те же, что у кнопок ответов на доске
(windows11-manager): canAnswer и normalizeChoices в progress-helpers.js.
Открытое окно проверяет только доска, живость сессии — только пикер.
Список отказов взят из тестов normalizeChoices, чтобы две проверки не разошлись.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

CC = harness.load()
SRC = str(harness.SRC)

SID = "aaaaaaaa-1111-2222-3333-444444444444"
FORK = "bbbbbbbb-1111-2222-3333-444444444444"
NOW = 1785958293
MARK = "придуманнаястрокаответа"


def good(**over):
    return dict({"id": "abc", "questions": [{"n": 1, "options": ["a", "b"]}],
                 "marks": [MARK]}, **over)


def agent(record, suffix=".state.json", now=NOW, **kw):
    with tempfile.TemporaryDirectory() as d:
        with open(os.path.join(d, SID + suffix), "w", encoding="utf-8") as fh:
            json.dump(record, fh)
        CC["STATUS_DIR"] = d
        return CC["agent_of"](SID, now=now, **kw)


def asks(record, **kw):
    """Что доедет до читателя: значение ключа или «нет ключа»."""
    return CC["state_agent"](agent(record, **kw)).get("asks", "no key")


def test_review_and_idle_with_questions_ask():
    for state in ("review", "idle"):
        assert asks({"state": state, "updated": NOW, "choices": good()}) is True, state


def test_other_states_have_no_key():
    for state in ("active", "question", "unknown", ""):
        got = asks({"state": state, "updated": NOW, "choices": good()})
        assert got == "no key", (state, got)


def test_no_questions_no_key():
    for rec in ({}, {"choices": None}, {"choices": good(questions=[])}):
        got = asks(dict({"state": "review", "updated": NOW}, **rec))
        assert got == "no key", (rec, got)


def test_a_stuck_active_does_not_ask():
    # Залипшая `active` уходит читателю как `idle`, но ход её не закончен:
    # вопросы в записи остались от прошлого ответа. На доске метки нет, и
    # пикер обязан совпадать.
    rec = {"state": "active", "updated": NOW, "choices": good()}
    stuck = NOW + CC["STALE_ACTIVE_AGE"] + 1
    got = agent(rec, now=stuck)
    assert got["state"] == "idle", got
    assert asks(rec, now=stuck) == "no key"
    assert asks(rec) == "no key"


def test_old_review_and_idle_still_ask():
    # settle_stale меняет только `active`, остальные состояния не стареют.
    # Вопрос, который ждёт ответа сутки, по-прежнему ждёт.
    for state in ("review", "idle"):
        rec = {"state": state, "updated": NOW, "choices": good()}
        got = agent(rec, now=NOW + 86400)
        assert got["state"] == state and got["asks"] is True, got


def test_boundaries_pass():
    az = list("abcdefghijklmnopqrstuvwxyz")
    for c in (good(questions=[{"n": 1, "options": az}], marks=["я" * 20] * 60),
              good(marks=["7" * 40]),
              good(questions=[{"n": 2, "options": ["a", "b", "c"], "text": "лишнее"},
                              {"n": 99, "options": ["a", "b"]}], extra=1)):
        assert CC["has_choices"](c) is True, c


def test_a_broken_record_is_rejected_whole():
    two = ["a", "b"]
    bad = [None, "x", 1, [], {}]
    bad += [good(id=v) for v in ("", None, 7)]
    bad += [good(questions=[{"n": 5, "options": two}, {"n": n, "options": two}])
            for n in (0, 100, 1.5, "1", None, -1, True, [1], 5)]
    bad += [good(questions=[{"n": 1, "options": o}]) for o in (
        ["a"], ["a", "c"], ["b", "c"], ["a", "b\r"], ["а", "б"], ["A", "B"],
        ["a", 1], "ab", list("abcdefghijklmnopqrstuvwxyz{"), None, [["a"], "b"])]
    bad += [good(questions=q) for q in ({}, [None], ["x"], [{}], None)]
    bad += [good(marks=m) for m in (
        [], [MARK] * 61, ["ж" * 19], ["ж" * 41], ["придуманная строка ответа"],
        [MARK + "\n"], [MARK, "коротко"], [123456789012345], MARK, None,
        ["_" * 20])]
    for c in bad:
        assert CC["has_choices"](c) is False, c
        assert asks({"state": "review", "updated": NOW, "choices": c}) == "no key", c


def test_without_a_hook_record_there_is_no_key():
    # Запись из хвоста транскрипта: вопросов там никто не разбирал.
    with tempfile.TemporaryDirectory() as d:
        CC["STATUS_DIR"] = d
        got = CC["agent_of"](SID, tail={"state": "idle", "question": "Какой?",
                                        "choices": good()}, mtime=NOW, now=NOW)
    assert got["source"] == "transcript" and "asks" not in got, got
    # Одного статуслайна мало: состояния он не знает.
    got = agent({"costUsd": 1, "choices": good()}, suffix=".status.json")
    assert "asks" not in CC["state_agent"](got), got


def test_state_record_keeps_asks_and_not_the_questions():
    rec = {"id": SID, "cwd": "/p", "title": "t", "mtime": 1.0, "live": False,
           "kind": "interactive",
           "agent": agent({"state": "review", "updated": NOW, "choices": good()})}
    out = CC["state_record"](rec)
    assert out["agent"]["asks"] is True, out
    assert "choices" not in out["agent"] and MARK not in json.dumps(
        out, ensure_ascii=False), out


def _run(tmp, records):
    cwd = os.path.join(tmp, "proj")
    d = os.path.join(tmp, ".claude", "projects", re.sub(r"[^a-zA-Z0-9]", "-", cwd))
    status = os.path.join(tmp, ".claude", "claude-wt")
    for p in (cwd, d, status):
        os.makedirs(p, exist_ok=True)
    for sid, rec in records.items():
        with open(os.path.join(d, sid + ".jsonl"), "w", encoding="utf-8") as fh:
            fh.write(json.dumps({"cwd": cwd, "type": "user",
                                 "message": {"role": "user", "content": "hello"}}) + "\n")
        with open(os.path.join(status, sid + ".state.json"), "w", encoding="utf-8") as fh:
            json.dump(rec, fh)
    env = {k: v for k, v in os.environ.items() if not k.startswith("CCFZF_")}
    env.update({"HOME": tmp, "XDG_CACHE_HOME": os.path.join(tmp, "cache"),
                "FZF_MARKS_FILE": os.path.join(tmp, "marks"),
                "CCFZF_SESSIONS_FILE": os.path.join(tmp, "dump.json"),
                "CCFZF_WINDOWS_FILE": "", "CCFZF_WINDOWS_DIR": "",
                "CCFZF_STATE_DUMP_MAX_AGE": "0"})
    r = subprocess.run(["bash", SRC, "--state"], capture_output=True, text=True, env=env)
    assert r.returncode == 0, r.stderr
    with open(os.path.join(tmp, "dump.json"), encoding="utf-8") as fh:
        dump = fh.read()
    return r.stdout, dump


def test_state_answer_carries_asks_per_session_and_the_dump_does_not():
    # Фоновый агент — отдельная сессия со своим state.json: признак у каждой
    # свой, чужой ей не достаётся. Чью запись показать, решает читатель.
    with tempfile.TemporaryDirectory() as tmp:
        tmp = os.path.realpath(tmp)
        now = int(time.time())
        out, dump = _run(tmp, {
            SID: {"state": "review", "updated": now, "choices": good()},
            FORK: {"state": "active", "updated": now, "choices": None}})
        state = json.loads(out)
        rows = {s["id"]: s["agent"] for s in state["sessions"]}
        assert rows[SID]["asks"] is True, rows
        assert "asks" not in rows[FORK], rows
        assert MARK not in out and "choices" not in out, out
        assert "asks" not in dump, dump


def test_the_fingerprint_sees_asks():
    # Иначе `--if-changed` скрыл бы смену признака.
    fp = CC["state_fingerprint"]
    base = {"sessions": [{"id": SID, "agent": {"updated": NOW}}]}
    with_asks = {"sessions": [{"id": SID, "agent": {"updated": NOW, "asks": True}}]}
    assert fp(base) != fp(with_asks)


if __name__ == "__main__":
    fails = 0
    names = [n for n in globals() if n.startswith("test_")]
    for name in sorted(names):
        try:
            globals()[name]()
            print("ok   " + name)
        except Exception as e:  # noqa: BLE001 — отчёт о любом падении
            fails += 1
            print("FAIL " + name + ": " + repr(e))
    print("%d/%d passed" % (len(names) - fails, len(names)))
    sys.exit(1 if fails else 0)
