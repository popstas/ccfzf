"""Шаги выполнения сессии (`claude-wt steps`) в ответе --state.
"""
import json
import os
import sys
import tempfile
from pathlib import Path

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from test_agy_sessions import SID_LIVE, setup_world
from test_codex_sessions import X, with_world
from test_state_mode import A, B, build_home, run_dump, run_state

CC = harness.load()

C = "cccccccc-1111-2222-3333-444444444444"
DEFAULT_TYPES = str(harness.SRC.parent / "cli" / "lib" / "step-types.json")


@pytest.fixture(autouse=True)
def own_home(monkeypatch, tmp_path):
    """Блок внутри процесса читает типы из ~/.config: настоящий список Стаса тесты не видят."""
    monkeypatch.setenv("HOME", str(tmp_path))
    return tmp_path


def _write(d, name, obj):
    with open(os.path.join(d, name), "w", encoding="utf-8") as fh:
        fh.write(obj if isinstance(obj, str) else json.dumps(obj))


def _step(name="A", percent=100, done=False):
    return {"name": name, "percent": percent, "done": done}


def _typed(step, type="other", color="project"):
    """Шаг, каким его отдаёт `--state` с прочитанным списком типов."""
    return dict(step, type=type, color=color)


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


def test_steps_all_keeps_three_keys_of_a_list_without_types():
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


def _types_of(*steps, default=DEFAULT_TYPES):
    with tempfile.TemporaryDirectory() as d:
        _write(d, A + ".steps.json", _record(*(dict(_step(n), **extra) for n, extra in steps)))
        return [(s.get("type"), s.get("color")) for s in CC["steps_all"](d, default)[A]["steps"]]


def _type_names(*names):
    return [t for t, _ in _types_of(*((n, {}) for n in names))]


def test_a_type_is_guessed_from_the_start_of_a_word():
    assert _type_names("Разведка кода", "Правки пикера", "Приёмка", "Прогон тестов", "Мерж и выкатка",
                       "Отчёт", "Docs") == ["research", "code", "review", "check", "deploy", "text", "text"]
    # Не начало слова - не совпадение; приставка до двоеточия без поля type - часть названия.
    assert _type_names("Перевыкатка", "Допрогон", "ccfzf: команды") == ["other"] * 3


def test_a_short_word_matches_only_whole():
    assert _type_names("PR", "Открыть pr, ждать", "Код", "Док") == ["code", "code", "code", "text"]
    assert _type_names("Prometheus", "Кодекс", "Доказать") == ["other"] * 3


def test_the_earlier_match_in_the_name_wins_then_the_type_higher_in_the_list(own_home):
    assert _type_names("Выкатка и проверка", "Ревью и PR", "Проверка и выкатка") == ["deploy", "review", "check"]
    types = {"types": [{"id": "one", "name": "1", "color": "red", "words": ["стенд"]},
                       {"id": "two", "name": "2", "color": "blue", "words": ["стендап"]},
                       {"id": "other", "name": "-", "color": "grey", "words": []}]}
    (own_home / ".config").mkdir()
    _write(own_home / ".config", "claude-wt-step-types.json", types)
    assert _types_of(("Стендап", {})) == [("one", "red")]
    types["types"][:2] = types["types"][1::-1]
    _write(own_home / ".config", "claude-wt-step-types.json", types)
    assert _types_of(("Стендап", {}), ("Ревью", {})) == [("two", "blue"), ("other", "grey")]


def test_an_explicit_type_wins_and_an_unknown_one_falls_back_to_words():
    assert _types_of(("Выкатка", {"type": "code"}), ("Выкатка", {"type": "gone"}), ("Выкатка", {"type": 7})) == [
        ("code", "blue"), ("deploy", "crimson"), ("deploy", "crimson")]


def test_a_bad_types_file_leaves_steps_without_type_and_color(own_home):
    (own_home / ".config").mkdir()
    other = {"id": "other", "name": "-", "color": "grey", "words": []}
    for bad in ("{broken", "[]", {}, {"types": []}, {"types": [dict(other, color="pink")]},
                {"types": [dict(other, id="code")]}, {"types": [dict(other, words=[7])]},
                {"types": [dict(other, id="\ud800")]}):
        _write(own_home / ".config", "claude-wt-step-types.json", bad)
        assert _types_of(("Выкатка", {"type": "other"})) == [(None, None)], bad
    os.remove(own_home / ".config" / "claude-wt-step-types.json")
    assert _types_of(("Выкатка", {}), default="") == [(None, None)]
    assert _types_of(("Выкатка", {}), default="/nonexistent.json") == [(None, None)]


TIMES = {"startedAt": 1798494000, "forecastMin": 40, "finishedAt": 1798496000}
# Что уходит наружу при несделанном шаге без отметок: идущий начался вместе со счётом.
SHOWN = dict(TIMES, nowStartedAt=TIMES["startedAt"])


def _time_of(record):
    with tempfile.TemporaryDirectory() as d:
        _write(d, A + ".steps.json", record)
        row = CC["steps_all"](d).get(A, {})
        assert not row or row["steps"] == [_step()], row
        return row.get("stepsTime")


def test_steps_time_carries_the_three_times_of_a_record():
    assert _time_of(dict(_record(_step()), **TIMES)) == SHOWN
    assert _time_of(dict(_record(_step()), startedAt=7)) == {"startedAt": 7, "nowStartedAt": 7}


def test_steps_time_needs_a_whole_positive_start_and_leaves_the_steps():
    assert _time_of(dict(_record(_step()), forecastMin=40, finishedAt=9)) is None
    for bad in ("1798494000", 0, -1, True, 1.5, None):
        assert _time_of(dict(_record(_step()), **dict(TIMES, startedAt=bad))) is None, bad


def test_a_bad_forecast_or_finish_drops_only_itself():
    for key in ("forecastMin", "finishedAt"):
        for bad in ("40", 0, -1, True, 1.5, None, [40]):
            got = _time_of(dict(_record(_step()), **dict(TIMES, **{key: bad})))
            assert got == {k: v for k, v in SHOWN.items() if k != key}, (key, bad, got)


def _now_start(*steps, **record):
    with tempfile.TemporaryDirectory() as d:
        _write(d, A + ".steps.json", dict(_record(*steps), **record))
        return CC["steps_all"](d)[A].get("stepsTime", {}).get("nowStartedAt")


def _done(at, name="A"):
    return dict(_step(name, 30, True), doneAt=at)


def test_the_current_step_starts_at_the_latest_mark_of_a_done_one():
    assert _now_start(_step(), startedAt=100) == 100
    # Отмечены не по порядку: берётся самая поздняя отметка, а не соседняя.
    assert _now_start(_done(300), _done(200), _step(), startedAt=100) == 300
    assert _now_start(_step(), _done(250), startedAt=100) == 250


def test_no_start_of_the_current_step_without_a_current_step_or_a_mark_of_every_done_one():
    assert _now_start(_done(200), startedAt=100) is None
    assert _now_start(_done(200), _step()) is None  # нет startedAt - нет и stepsTime
    assert _now_start(_step(done=True), _step(), startedAt=100) is None  # отмечен до появления doneAt
    for bad in ("200", 0, -1, True, 1.5, None):
        assert _now_start(_done(300), _done(bad), _step(), startedAt=100) is None, bad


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
        assert by_id[A]["steps"] == [_typed(_step("Пикер", 100))], by_id[A]
        assert by_id[A]["stepsTime"] == SHOWN, by_id[A]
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
        assert after["sessions"][0]["steps"] == [_typed(_step(done=True))], after


def test_a_moved_mark_moves_the_fingerprint():
    """Переотметили шаг: список тот же, а заливка идущего считается от новой отметки."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        hooks = _hooks(tmp)
        dump = os.path.join(tmp, "dump.json")
        _write(hooks, A + ".steps.json", dict(_record(_done(200), _step("Б", 70)), startedAt=100))
        before = run_state(tmp, dump)["fingerprint"]
        _write(hooks, A + ".steps.json", dict(_record(_done(260), _step("Б", 70)), startedAt=100))
        after = run_state(tmp, dump, "--if-changed", before)
        assert after["fingerprint"] != before
        assert after["sessions"][0]["stepsTime"] == {"startedAt": 100, "nowStartedAt": 260}, after


def test_a_changed_types_file_moves_the_fingerprint():
    """Сменили цвет в настройках - шаги те же, а пикер обязан получить новый ответ."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        hooks = _hooks(tmp)
        dump = os.path.join(tmp, "dump.json")
        _write(hooks, A + ".steps.json", _record(_step("Стенд")))
        before = run_state(tmp, dump)
        assert before["sessions"][0]["steps"] == [_typed(_step("Стенд"), "check", "amber")], before
        os.makedirs(os.path.join(tmp, ".config"))
        _write(os.path.join(tmp, ".config"), "claude-wt-step-types.json",
               {"types": [{"id": "other", "name": "-", "color": "red"}]})
        after = run_state(tmp, dump, "--if-changed", before["fingerprint"])
        assert after["fingerprint"] != before["fingerprint"]
        assert after["sessions"][0]["steps"] == [_typed(_step("Стенд"), color="red")], after


@with_world
def test_a_codex_row_carries_its_steps(w):
    w.journal(X)
    w.member(X)
    _write(_hooks(w.tmp), X + ".steps.json", dict(_record(_step()), **TIMES))
    row = w.state()[X]
    assert row["vendor"] == "codex" and row["steps"] == [_typed(_step())], row
    assert row["stepsTime"] == SHOWN, row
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
        assert by_id[SID_LIVE]["steps"] == [_typed(_step())], by_id[SID_LIVE]
        assert by_id[SID_LIVE]["stepsTime"] == SHOWN, by_id[SID_LIVE]
        assert all(not {"steps", "stepsTime"} & set(s) for s in json.loads(w["dump"].read_text())["sessions"])
