"""Поле `autopilot` строки `--state` — из метки head (`claude-wt head autopilot`)."""
import json
import os
import sqlite3
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_codex_sessions import N, X, World, complete_ev, started_ev
from test_state_mode import A, B, build_home, run_dump, run_state

from test_deploy_field import both  # noqa: E402

AGY_A = "79f7a294-9a12-41cb-8a0c-cdf78582e273"
AGY_B = "821d84c1-8794-4c6a-8ff5-bc1c7c9d154f"


def write_mark(tmp, sid, text=None, **mark):
    d = os.path.join(tmp, ".ccfzf", "heads")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, sid + ".json"), "w", encoding="utf-8") as fh:
        fh.write(json.dumps(dict({"sessionId": sid}, **mark)) if text is None else text)


def rows(tmp, env_extra=None):
    return {s["id"]: s for s in run_state(tmp, "", env_extra=env_extra)["sessions"]}


def build_agy_dir(tmp, cwd, items):
    agy = os.path.join(tmp, "agy")
    proc = os.path.join(tmp, "empty-proc")
    os.makedirs(os.path.join(agy, "annotations"), exist_ok=True)
    os.makedirs(os.path.join(agy, "presence"), exist_ok=True)
    os.makedirs(os.path.join(agy, "brain"), exist_ok=True)
    os.makedirs(proc, exist_ok=True)
    conn = sqlite3.connect(os.path.join(agy, "conversation_summaries.db"))
    conn.execute(
        "CREATE TABLE conversation_summaries ("
        "conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', "
        "preview TEXT NOT NULL DEFAULT '', step_count INTEGER NOT NULL DEFAULT 0, "
        "last_modified_time DATETIME NOT NULL, workspace_uris TEXT NOT NULL, "
        "status TEXT NOT NULL DEFAULT '', parent_conversation_id TEXT NOT NULL DEFAULT '')"
    )
    for sid, title in items:
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?, ?, '', 1, "
            "'2026-12-13 16:00:00+00:00', ?, 'CASCADE_RUN_STATUS_IDLE', '')",
            (sid, title, json.dumps(["file://" + cwd])),
        )
    conn.commit()
    conn.close()
    return {
        "CCFZF_AGY_DIR": agy,
        "CCFZF_PROC_DIR": proc,
        "CCFZF_AGY_LIVE_WAIT": "0.05",
    }


def test_autopilot_follows_the_mark():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        for mark, want in (({}, False), ({"autopilot": True}, True),
                           ({"autopilot": False}, False), ({"autopilot": "yes"}, False),
                           ({"autopilot": 1}, False)):
            write_mark(tmp, A, **mark)
            got = rows(tmp)
            assert got[A]["autopilot"] is want, (mark, got[A])
            # Нет метки — нет ключа.
            assert "autopilot" not in got[B], got[B]


def test_a_broken_mark_is_false_and_a_foreign_one_gives_no_key():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        for text in ("", "{", "[]", "{}"):
            write_mark(tmp, A, text=text)
            assert rows(tmp)[A]["autopilot"] is False, text
        write_mark(tmp, A, text=json.dumps({"sessionId": B, "autopilot": True}))
        got = rows(tmp)
        assert "autopilot" not in got[A] and "autopilot" not in got[B], got


def test_a_coordinator_has_no_autopilot():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        write_mark(tmp, A, autopilot=True)
        # Проба: у этой же строки под обычным именем поле есть.
        path = rows(tmp)[A]
        assert path["autopilot"] is True
        projects = os.path.join(tmp, ".claude", "projects")
        [transcript] = [os.path.join(d, f) for d, _, fs in os.walk(projects)
                        for f in fs if f == A + ".jsonl"]
        with open(transcript, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "custom-title", "customTitle": "co-x", "sessionId": A}) + "\n")
        got = rows(tmp)[A]
        assert got["title"] == "co-x" and "autopilot" not in got, got


def test_the_dump_does_not_carry_autopilot():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        write_mark(tmp, A, autopilot=True)
        state, by_state, by_dump = both(tmp)
        assert state[A]["autopilot"] is True
        for dump in (by_state, by_dump):
            assert "autopilot" not in dump[A], dump


def test_switching_autopilot_changes_the_fingerprint():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        prints = []
        for on in (False, True):
            write_mark(tmp, A, autopilot=on)
            prints.append(run_state(tmp, "")["fingerprint"])
        assert prints[0] != prints[1], prints


def test_claude_dot_coordinator_has_no_autopilot():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        write_mark(tmp, A, autopilot=True)
        projects = os.path.join(tmp, ".claude", "projects")
        [transcript] = [os.path.join(d, f) for d, _, fs in os.walk(projects)
                        for f in fs if f == A + ".jsonl"]
        with open(transcript, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "custom-title", "customTitle": ".co-x", "sessionId": A}) + "\n")
        got = rows(tmp)[A]
        assert got["title"] == ".co-x" and "autopilot" not in got, got


def _assert_vendor_autopilot(tmp, sid_a, sid_b, env_extra):
    # Без метки — ключа нет.
    got = rows(tmp, env_extra)
    assert "autopilot" not in got[sid_a] and "autopilot" not in got[sid_b], got

    # {}, True, False
    for mark, want in (({}, False), ({"autopilot": True}, True), ({"autopilot": False}, False)):
        write_mark(tmp, sid_a, **mark)
        got = rows(tmp, env_extra)
        assert got[sid_a]["autopilot"] is want, (mark, got[sid_a])
        assert "autopilot" not in got[sid_b], got[sid_b]

    # Битый JSON — False.
    for text in ("", "{", "[]"):
        write_mark(tmp, sid_a, text=text)
        assert rows(tmp, env_extra)[sid_a]["autopilot"] is False, text

    # Чужой sessionId — ключа нет.
    write_mark(tmp, sid_a, text=json.dumps({"sessionId": sid_b, "autopilot": True}))
    got = rows(tmp, env_extra)
    assert "autopilot" not in got[sid_a] and "autopilot" not in got[sid_b], got

    # Переключение False -> True меняет fingerprint.
    prints = []
    for on in (False, True):
        write_mark(tmp, sid_a, autopilot=on)
        prints.append(run_state(tmp, "", env_extra=env_extra)["fingerprint"])
    assert prints[0] != prints[1], prints

    # В --dump ключа autopilot нет.
    dump_path = os.path.join(tmp, "dump-only.json")
    run_dump(tmp, dump_path, env_extra=env_extra)
    with open(dump_path, encoding="utf-8") as fh:
        dumped = {s["id"]: s for s in json.load(fh)["sessions"]}
    assert "autopilot" not in dumped[sid_a], dumped[sid_a]


def test_codex_autopilot_follows_mark_and_skips_dump():
    with tempfile.TemporaryDirectory() as tmp:
        w = World(tmp)
        try:
            w.journal(X, name="codex-a")
            w.journal(N, name="codex-b")
            w.member(X, name="codex-a")
            w.member(N, name="codex-b")
            w.rollout(X, [started_ev(), complete_ev()])
            w.rollout(N, [started_ev(), complete_ev()])
            _assert_vendor_autopilot(tmp, X, N, w.env())
        finally:
            w.close()


def test_agy_autopilot_follows_mark_and_skips_dump():
    with tempfile.TemporaryDirectory() as tmp:
        cwd = build_home(tmp, [A])
        env_extra = build_agy_dir(tmp, cwd, [(AGY_A, "agy-a"), (AGY_B, "agy-b")])
        _assert_vendor_autopilot(tmp, AGY_A, AGY_B, env_extra)


def test_codex_and_agy_coordinators_have_no_autopilot():
    with tempfile.TemporaryDirectory() as tmp:
        w = World(tmp)
        try:
            w.journal(X, name="co-x")
            w.journal(N, name=".co-x")
            w.member(X, name="co-x")
            w.member(N, name=".co-x")
            w.rollout(X, [started_ev(), complete_ev()])
            w.rollout(N, [started_ev(), complete_ev()])
            env_extra = {**w.env(), **build_agy_dir(tmp, w.cwd, [(AGY_A, "co-x"), (AGY_B, ".co-x")])}
            for sid in (X, N, AGY_A, AGY_B):
                write_mark(tmp, sid, autopilot=True)
            got = rows(tmp, env_extra)
            for sid in (X, N, AGY_A, AGY_B):
                assert "autopilot" not in got[sid], (sid, got[sid])
        finally:
            w.close()


def test_codex_clear_does_not_inherit_autopilot_mark():
    with tempfile.TemporaryDirectory() as tmp:
        w = World(tmp)
        try:
            w.journal(X, name="codex-old", flags=[])
            w.journal(N, name="codex-new", flags=[], movedFrom=[X])
            w.member(X, alive=False, movedTo=N, name="codex-old")
            w.member(N, name="codex-new")
            w.rollout(X, [started_ev(), complete_ev()])
            w.rollout(N, [started_ev(), complete_ev()])
            write_mark(tmp, X, autopilot=True)
            got = rows(tmp, w.env())
            assert X not in got and N in got, got
            assert "autopilot" not in got[N], got[N]
        finally:
            w.close()
