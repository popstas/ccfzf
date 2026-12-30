"""Просьба отложить сессию (`claude-wt session snooze`) в ответе --state: поле `snooze`."""
import json
import os
import sys
import tempfile
from pathlib import Path
from uuid import uuid4

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from test_agy_sessions import setup_world
from test_codex_sessions import NOW_MS, v7, with_world
from test_state_mode import A, B, build_home, run_state

CC = harness.load()
AGY = "eeeeeeee-1111-2222-3333-444444444444"


def _write(d, sid, obj):
    with open(os.path.join(d, sid + ".snooze.json"), "w", encoding="utf-8") as fh:
        fh.write(obj if isinstance(obj, str) else json.dumps(obj))


def test_snoozes_all_keeps_only_valid_records_and_known_fields():
    bad = [
        "{broken",
        "[1]",
        {"until": 200},
        {"until": 200, "at": 0},
        {"until": 200, "at": -1},
        {"until": 200, "at": "100"},
        {"until": 200, "at": True},
        '{"until": 200, "at": Infinity}',
        {"at": 100},
        {"until": -1, "at": 100},
        {"until": "200", "at": 100},
    ]
    with tempfile.TemporaryDirectory() as d:
        _write(d, A, {"sessionId": A, "until": 200, "at": 100, "setBy": A, "turnOver": True})
        _write(d, B, {"until": 0, "at": 101})
        for i, obj in enumerate(bad):
            _write(d, "cccccccc-1111-2222-3333-%012d" % i, obj)
        _write(d, "not-a-uuid", {"until": 200, "at": 100})
        got = CC["snoozes_all"](d)
        assert got == {A: {"until": 200, "at": 100}, B: {"until": 0, "at": 101}}, got


def test_state_carries_the_request_and_a_broken_file_gives_no_field():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        hooks = os.path.join(tmp, ".claude", "claude-wt")
        os.makedirs(hooks)
        dump = os.path.join(tmp, "dump.json")
        before = run_state(tmp, dump)["fingerprint"]
        _write(hooks, A, {"until": 200, "at": 100})
        _write(hooks, B, "{broken")
        out = run_state(tmp, dump)
        by_id = {s["id"]: s for s in out["sessions"]}
        assert by_id[A]["snooze"] == {"until": 200, "at": 100}, by_id[A]
        assert "snooze" not in by_id[B], by_id[B]
        assert out["fingerprint"] != before, "пикер опрашивает с --if-changed"
        with open(dump, encoding="utf-8") as fh:
            assert all("snooze" not in s for s in json.load(fh)["sessions"]), "в дамп не едет"


@with_world
def test_codex_row_carries_the_request(w):
    sid = v7(NOW_MS, uuid4().hex[-12:])
    w.journal(sid, name="snoozer", spawn=str(uuid4()), flags=[])
    w.member(sid, name="snoozer")
    hooks = os.path.join(w.tmp, ".claude", "claude-wt")
    os.makedirs(hooks, exist_ok=True)
    _write(hooks, sid, {"until": 200, "at": 100})
    row = w.state()[sid]
    assert row["vendor"] == "codex" and row["snooze"] == {"until": 200, "at": 100}, row


def test_agy_row_carries_the_request():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        proj = tmp / "proj"
        proj.mkdir()
        w = setup_world(
            tmp,
            rows=[{"id": AGY, "title": "agy-snooze", "uris": [f"file://{proj}"]}],
            live_locks={5555: AGY},
        )
        _write(str(tmp / "home" / ".claude" / "claude-wt"), AGY, {"until": 200, "at": 100})
        rs = w["run"]("--state")
        assert rs.returncode == 0, rs.stderr
        by_id = {s["id"]: s for s in json.loads(rs.stdout)["sessions"]}
        assert by_id[AGY].get("snooze") == {"until": 200, "at": 100}
