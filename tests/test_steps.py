"""Шаги выполнения сессии (`claude-wt steps`) в ответе --state.
"""
import json
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from test_agy_sessions import SID_LIVE, setup_world
from test_codex_sessions import X, with_world
from test_state_mode import A, B, build_home, run_dump, run_state

CC = harness.load()

C = "cccccccc-1111-2222-3333-444444444444"


def _write(d, name, obj):
    with open(os.path.join(d, name), "w", encoding="utf-8") as fh:
        fh.write(obj if isinstance(obj, str) else json.dumps(obj))


def _step(name="A", percent=100, done=False):
    return {"name": name, "percent": percent, "done": done}


def _record(*steps):
    return {"sessionId": A, "steps": list(steps), "updatedAt": 5, "setBy": A}


def _hooks(tmp):
    d = os.path.join(tmp, ".claude", "claude-wt")
    os.makedirs(d, exist_ok=True)
    return d


BAD = [
    "{broken",
    "[]",
    {},
    {"steps": "A"},
    {"steps": {"0": _step()}},
    {"steps": []},
    {"steps": ["A"]},
    _record(_step(percent="100")),
    _record(_step(percent=True)),
    _record(_step(percent=0)),
    _record(_step(percent=50.5)),
    _record(_step(name="")),
    _record(_step(name="  ")),
    _record(_step(name=7)),
    _record(_step(done=1)),
    _record({"name": "A", "percent": 100}),
    _record(_step(percent=50), _step(percent=None)),  # один негодный шаг отбрасывает весь список
    '{"steps":[{"name":"\\ud800","percent":100,"done":false}]}',  # суррогат уронил бы ответ
]


def test_steps_all_keeps_three_keys_of_a_valid_list():
    with tempfile.TemporaryDirectory() as d:
        _write(d, A + ".steps.json", _record(dict(_step("ccfzf: команды", 30, True), extra=1, doneAt=1798494060), _step("Пикер", 70)))
        _write(d, "not-a-uuid.steps.json", _record(_step()))
        _write(d, A + ".state.json", {"state": "idle"})
        got = CC["steps_all"](d)
        assert got == {A: {"steps": [_step("ccfzf: команды", 30, True), _step("Пикер", 70)]}}, got


def test_steps_all_drops_a_bad_list_whole():
    for bad in BAD:
        with tempfile.TemporaryDirectory() as d:
            _write(d, A + ".steps.json", bad)
            assert CC["steps_all"](d) == {}, bad


def test_steps_all_without_the_directory_is_empty():
    assert CC["steps_all"]("/nonexistent/claude-wt") == {}


TIMES = {"startedAt": 1798494000, "forecastMin": 40, "finishedAt": 1798496000}


def _time_of(record):
    with tempfile.TemporaryDirectory() as d:
        _write(d, A + ".steps.json", record)
        row = CC["steps_all"](d).get(A, {})
        assert not row or row["steps"] == [_step()], row
        return row.get("stepsTime")


def test_steps_time_carries_the_three_times_of_a_record():
    assert _time_of(dict(_record(_step()), **TIMES)) == TIMES
    assert _time_of(dict(_record(_step()), startedAt=7)) == {"startedAt": 7}


def test_steps_time_needs_a_whole_positive_start_and_leaves_the_steps():
    assert _time_of(dict(_record(_step()), forecastMin=40, finishedAt=9)) is None
    for bad in ("1798494000", 0, -1, True, 1.5, None):
        assert _time_of(dict(_record(_step()), **dict(TIMES, startedAt=bad))) is None, bad


def test_a_bad_forecast_or_finish_drops_only_itself():
    for key in ("forecastMin", "finishedAt"):
        for bad in ("40", 0, -1, True, 1.5, None, [40]):
            got = _time_of(dict(_record(_step()), **dict(TIMES, **{key: bad})))
            assert got == {k: v for k, v in TIMES.items() if k != key}, (key, bad, got)


def test_no_steps_no_time():
    with tempfile.TemporaryDirectory() as d:
        _write(d, A + ".steps.json", dict(_record(_step(percent=0)), **TIMES))
        assert CC["steps_all"](d) == {}


def test_state_carries_the_steps_of_a_session_and_keeps_a_broken_one_listed():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B, C])
        hooks = _hooks(tmp)
        _write(hooks, A + ".steps.json", dict(_record(dict(_step("Пикер", 100), doneAt=1798494060)), firstForecastMin=90, **TIMES))
        _write(hooks, B + ".steps.json", _record(_step(percent="100")))
        dump = os.path.join(tmp, "dump.json")
        by_id = {s["id"]: s for s in run_state(tmp, dump)["sessions"]}
        assert by_id[A]["steps"] == [_step("Пикер", 100)], by_id[A]
        assert by_id[A]["stepsTime"] == TIMES, by_id[A]
        assert "steps" not in by_id[B] and "steps" not in by_id[C], by_id
        assert "stepsTime" not in by_id[B] and "stepsTime" not in by_id[C], by_id
        with open(dump, encoding="utf-8") as fh:  # дамп, записанный --state
            assert all(not {"steps", "stepsTime"} & set(s) for s in json.load(fh)["sessions"]), "в дамп не едет"
        only = os.path.join(tmp, "dump-only.json")
        run_dump(tmp, only)
        with open(only, encoding="utf-8") as fh:
            rows = json.load(fh)["sessions"]
        assert rows and all(not {"steps", "stepsTime"} & set(s) for s in rows), rows


def test_a_new_forecast_moves_the_fingerprint():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        hooks = _hooks(tmp)
        dump = os.path.join(tmp, "dump.json")
        _write(hooks, A + ".steps.json", dict(_record(_step()), **TIMES))
        before = run_state(tmp, dump)["fingerprint"]
        _write(hooks, A + ".steps.json", dict(_record(_step()), **dict(TIMES, forecastMin=55)))
        after = run_state(tmp, dump, "--if-changed", before)
        assert after["fingerprint"] != before
        assert after["sessions"][0]["stepsTime"]["forecastMin"] == 55, after


def test_a_done_step_moves_the_fingerprint():
    """Пикер опрашивает с --if-changed: отметка шага обязана сдвинуть отпечаток."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        hooks = _hooks(tmp)
        dump = os.path.join(tmp, "dump.json")
        _write(hooks, A + ".steps.json", _record(_step()))
        before = run_state(tmp, dump)["fingerprint"]
        assert run_state(tmp, dump, "--if-changed", before)["unchanged"] is True
        _write(hooks, A + ".steps.json", _record(_step(done=True)))
        after = run_state(tmp, dump, "--if-changed", before)
        assert after["fingerprint"] != before
        assert after["sessions"][0]["steps"] == [_step(done=True)], after


@with_world
def test_a_codex_row_carries_its_steps(w):
    w.journal(X)
    w.member(X)
    _write(_hooks(w.tmp), X + ".steps.json", dict(_record(_step()), **TIMES))
    row = w.state()[X]
    assert row["vendor"] == "codex" and row["steps"] == [_step()], row
    assert row["stepsTime"] == TIMES, row
    assert not {"steps", "stepsTime"} & set(w.dump()[X])


def test_an_agy_row_carries_its_steps():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        proj = tmp / "proj"
        proj.mkdir()
        w = setup_world(tmp, rows=[{"id": SID_LIVE, "title": "agy-steps", "uris": [f"file://{proj}"]}],
                        live_locks={5555: SID_LIVE})
        _write(tmp / "home" / ".claude" / "claude-wt", SID_LIVE + ".steps.json", dict(_record(_step()), **TIMES))
        rs = w["run"]("--state")
        assert rs.returncode == 0, rs.stderr
        by_id = {s["id"]: s for s in json.loads(rs.stdout)["sessions"]}
        assert by_id[SID_LIVE]["steps"] == [_step()], by_id[SID_LIVE]
        assert by_id[SID_LIVE]["stepsTime"] == TIMES, by_id[SID_LIVE]
        assert all(not {"steps", "stepsTime"} & set(s) for s in json.loads(w["dump"].read_text())["sessions"])
