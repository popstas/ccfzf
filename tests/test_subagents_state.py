"""Сквозной прогон: поле `subagents` в ответе `--state`.

Только у живой сессии Claude, только вложенным полем: дамп (windows11-manager,
HA) его не несёт, закрытая сессия тоже. Живость — по записи окна трекера.
"""
import json
import os
import re
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from test_state_mode import run_block, run_dump, run_state

LIVE = "aaaaaaaa-1111-2222-3333-444444444444"
CLOSED = "bbbbbbbb-1111-2222-3333-444444444444"
OPUS = "claude-opus-5-5"


def reply(mid, inp=1_000_000):
    return {"type": "assistant", "message": {"id": mid, "model": OPUS,
                                             "usage": {"input_tokens": inp, "output_tokens": 0}}}


def build(tmp):
    """Две сессии одного каталога, у обеих по два субагента: начатый после
    реплики человека в T и до неё. Окно трекера — только у LIVE."""
    now = int(time.time())
    t = now - 600
    cwd = os.path.join(tmp, "proj")
    os.makedirs(cwd)
    d = os.path.join(tmp, ".claude", "projects", re.sub(r"[^a-zA-Z0-9]", "-", cwd))
    os.makedirs(d)
    for i, sid in enumerate((LIVE, CLOSED)):
        harness.write_jsonl(os.path.join(d, sid + ".jsonl"), [
            {"type": "user", "cwd": cwd, "sessionId": sid, "timestamp": harness.stamp(t),
             "message": {"role": "user", "content": "сделай X"}},
            {"type": "custom-title", "customTitle": "t%d" % i},
        ])
        sub_dir = os.path.join(d, sid, "subagents")
        os.makedirs(sub_dir)
        for aid, at in (("anew", t + 10), ("aold", t - 100)):
            with open(os.path.join(sub_dir, "agent-%s.meta.json" % aid), "w", encoding="utf-8") as fh:
                json.dump({"agentType": "general-purpose", "description": "задача " + aid,
                           "toolUseId": "toolu_" + aid, "spawnDepth": 1,
                           "requestShape": "background", "model": OPUS}, fh)
            harness.write_jsonl(os.path.join(sub_dir, "agent-%s.jsonl" % aid), [
                {"type": "user", "timestamp": harness.stamp(at), "message": {"role": "user", "content": "x"}},
                reply("m1")])
    wdir = os.path.join(tmp, ".ccfzf", "windows")
    os.makedirs(wdir)
    with open(os.path.join(wdir, "mac.json"), "w", encoding="utf-8") as fh:
        json.dump({"generated": now, "host": "mac", "pid": 1,
                   "windows": {LIVE: {"title": "t0", "lastSeen": now}}}, fh)
    return d, wdir


def state(tmp, wdir, *extra):
    return run_state(tmp, os.path.join(tmp, "dump.json"), *extra,
                     env_extra={"CCFZF_WINDOWS_DIR": wdir, "CCFZF_WINDOWS_FILE": ""})


def row(answer, sid):
    return next(s for s in answer["sessions"] if s["id"] == sid)


def test_a_live_session_carries_its_current_subagents():
    with tempfile.TemporaryDirectory() as tmp:
        _, wdir = build(tmp)
        live = row(state(tmp, wdir), LIVE)
        assert live["live"] is True
        subs = live["subagents"]
        assert [s["id"] for s in subs] == ["anew"], subs
        assert subs[0]["description"] == "задача anew"
        assert subs[0]["state"] == "active"
        assert subs[0]["costUsd"] == 4.0
        # Деньги субагента не входят в суммы родителя.
        assert "treeCostUsd" not in live
        assert not (live.get("agent") or {}).get("costUsd")


def test_a_closed_session_and_the_dump_carry_no_subagents():
    with tempfile.TemporaryDirectory() as tmp:
        _, wdir = build(tmp)
        closed = row(state(tmp, wdir), CLOSED)
        assert closed["live"] is False
        assert "subagents" not in closed
        dump = os.path.join(tmp, "dump.json")
        run_dump(tmp, dump, env_extra={"CCFZF_WINDOWS_DIR": wdir, "CCFZF_WINDOWS_FILE": ""})
        with open(dump, encoding="utf-8") as fh:
            sessions = json.load(fh)["sessions"]
        assert sessions and all("subagents" not in s for s in sessions), sessions


def test_the_dump_keeps_the_subagent_memo():
    # Файл фактов у --state и --dump общий: дамп не обнуляет памятку субагентов.
    with tempfile.TemporaryDirectory() as tmp:
        _, wdir = build(tmp)
        state(tmp, wdir)
        run_dump(tmp, os.path.join(tmp, "dump.json"),
                 env_extra={"CCFZF_WINDOWS_DIR": wdir, "CCFZF_WINDOWS_FILE": ""})
        with open(os.path.join(tmp, "facts.json"), encoding="utf-8") as fh:
            files = json.load(fh)["files"]
        assert any(p.endswith("agent-anew.jsonl") and "micros" in r
                   for p, r in files["subagents"].items()), files.get("subagents")


def test_subagents_change_the_fingerprint():
    with tempfile.TemporaryDirectory() as tmp:
        d, wdir = build(tmp)
        before = state(tmp, wdir)["fingerprint"]
        assert state(tmp, wdir, "--if-changed", before).get("unchanged") is True
        with open(os.path.join(d, LIVE, "subagents", "agent-anew.jsonl"), "a", encoding="utf-8") as fh:
            fh.write(json.dumps(reply("m2")) + "\n")
        after = state(tmp, wdir, "--if-changed", before)
        assert after.get("unchanged") is not True
        assert row(after, LIVE)["subagents"][0]["costUsd"] == 8.0


def test_the_python_block_alone_answers_with_subagents(monkeypatch):
    # Дорога Windows: пикер зовёт python-блок напрямую, без bash-обёртки.
    with tempfile.TemporaryDirectory() as tmp:
        _, wdir = build(tmp)
        monkeypatch.setenv("CCFZF_WINDOWS_DIR", wdir)
        got = run_block(tmp, os.path.join(tmp, "dump.json"), "--state")
        assert [s["id"] for s in row(got, LIVE)["subagents"]] == ["anew"]


def test_a_resumed_subagent_flips_its_state_and_the_fingerprint():
    # Конец, потом SendMessage продолжает его (`resumedAgentId`): active → done
    # → active, и каждая смена видна `--if-changed`.
    with tempfile.TemporaryDirectory() as tmp:
        d, wdir = build(tmp)
        parent = os.path.join(d, LIVE + ".jsonl")

        def append(rec):
            with open(parent, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(rec) + "\n")

        first = state(tmp, wdir)
        assert row(first, LIVE)["subagents"][0]["state"] == "active"
        append({"type": "user", "message": {"role": "user", "content":
                "<task-notification>\n<task-id>anew</task-id>\n<status>completed</status>\n</task-notification>"}})
        ended = state(tmp, wdir, "--if-changed", first["fingerprint"])
        assert ended.get("unchanged") is not True
        assert row(ended, LIVE)["subagents"][0]["state"] == "done"
        append({"type": "user", "timestamp": harness.stamp(int(time.time())),
                "toolUseResult": {"success": True, "resumedAgentId": "anew"},
                "message": {"role": "user", "content": [{"type": "tool_result", "content": "{}"}]}})
        again = state(tmp, wdir, "--if-changed", ended["fingerprint"])
        assert again.get("unchanged") is not True
        assert row(again, LIVE)["subagents"][0]["state"] == "active"
