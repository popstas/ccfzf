"""Поле `autopilot` строки `--state` — из метки head (`claude-wt head autopilot`)."""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_state_mode import A, B, build_home, run_state

from test_deploy_field import both  # noqa: E402


def write_mark(tmp, sid, text=None, **mark):
    d = os.path.join(tmp, ".ccfzf", "heads")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, sid + ".json"), "w", encoding="utf-8") as fh:
        fh.write(json.dumps(dict({"sessionId": sid}, **mark)) if text is None else text)


def rows(tmp):
    return {s["id"]: s for s in run_state(tmp, "")["sessions"]}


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
