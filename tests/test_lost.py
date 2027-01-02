"""Поле `lost`: окно сессии осталось, а процесса агента нет дольше минуты."""
import json
import os
import sys
import tempfile
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from test_codex_sessions import X, with_world
from test_state_mode import A, build_home, run_dump, run_state

CC = harness.load()


def counts(tmp, calls):
    """Несколько вызовов lost_ids над одним файлом: (windows, alive, source, now)."""
    path = os.path.join(tmp, "cache", "lost.json")
    return [CC["lost_ids"](set(win), set(alive), source, path, now) for win, alive, source, now in calls], path


def test_window_without_process_is_lost_after_a_minute():
    with tempfile.TemporaryDirectory() as tmp:
        got, _ = counts(tmp, [(["a"], [], "nb", t) for t in (0, 59, 60)])
        assert got == [set(), set(), {"a"}], got


def test_process_resets_the_count():
    with tempfile.TemporaryDirectory() as tmp:
        got, _ = counts(tmp, [(["a"], [], "nb", 0), (["a"], ["a"], "nb", 30), (["a"], [], "nb", 70)])
        assert got == [set(), set(), set()], got


def test_sources_do_not_erase_each_other():
    with tempfile.TemporaryDirectory() as tmp:
        got, _ = counts(tmp, [(["a"], [], "nb", 0), (["b"], [], "minipc", 10), (["a"], [], "nb", 60)])
        assert got[2] == {"a"}, got


def test_closed_window_is_forgotten():
    with tempfile.TemporaryDirectory() as tmp:
        _, path = counts(tmp, [(["a", "b"], [], "nb", 0), (["b"], [], "nb", 10)])
        with open(path, encoding="utf-8") as fh:
            assert json.load(fh) == {"nb": {"b": 0}}
        _, path = counts(tmp, [([], [], "nb", 20)])
        with open(path, encoding="utf-8") as fh:
            assert json.load(fh) == {}


def test_the_file_is_written_only_when_it_changes():
    with tempfile.TemporaryDirectory() as tmp:
        _, path = counts(tmp, [(["a"], [], "nb", 0)])
        os.utime(path, (1000, 1000))
        counts(tmp, [(["a"], [], "nb", 100)])
        assert os.path.getmtime(path) == 1000
        # Окон нет и отсчёта не было - файл не заводится.
        none = os.path.join(tmp, "none.json")
        assert CC["lost_ids"](set(), set(), "nb", none, 0) == set()
        assert not os.path.exists(none)


def test_empty_path_disables():
    assert CC["lost_ids"]({"a"}, set(), "nb", "", 0) == set()
    assert CC["lost_ids"]({"a"}, set(), "nb", "", 100) == set()


def test_broken_state_file():
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "lost.json")
        for junk in ("not json", "[1]", '{"nb": 5}', '{"nb": {"a": "x"}}'):
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(junk)
            assert CC["lost_ids"]({"a"}, set(), "nb", path, 100) == set(), junk
            assert CC["lost_ids"]({"a"}, set(), "nb", path, 160) == {"a"}, junk


def test_a_surrogate_id_from_the_tracker_does_not_raise():
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "lost.json")
        assert CC["lost_ids"]({"\udcff"}, set(), "nb", path, 0) == set()
        assert CC["lost_ids"]({"\udcff"}, set(), "nb", path, 60) == {"\udcff"}


def test_concurrent_sources_do_not_overwrite_each_other():
    real = CC["atomic_write"]

    def slow(*args, **kw):
        time.sleep(0.2)  # держим окно между чтением и записью
        return real(*args, **kw)

    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "lost.json")
        CC["atomic_write"] = slow
        try:
            threads = [threading.Thread(target=CC["lost_ids"], args=({"a"}, set(), src, path, 0))
                       for src in ("nb", "mac")]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        finally:
            CC["atomic_write"] = real
        with open(path, encoding="utf-8") as fh:
            assert set(json.load(fh)) == {"nb", "mac"}


# --- проводка веток: сквозной прогон обёртки ---------------------------------


def write_windows(tmp, name, *sids):
    """Каталог трекера `name` с окнами `sids`; возвращает env."""
    wdir = os.path.join(tmp, name)
    os.makedirs(wdir, exist_ok=True)
    now = int(time.time())
    with open(os.path.join(wdir, "box.json"), "w", encoding="utf-8") as fh:
        json.dump({"generated": now, "host": "box", "pid": 42, "windows": {
            sid: {"title": "t0", "desktop": 1, "lastSeen": now, "focusedAt": 0} for sid in sids}}, fh)
    return {"CCFZF_WINDOWS_DIR": wdir, "CCFZF_WINDOWS_FILE": ""}


def age_counts(tmp, secs=100):
    """Состарить все отсчёты: минута без процесса уже прошла."""
    path = os.path.join(tmp, "cache", "ccfzf", "lost.json")
    with open(path, encoding="utf-8") as fh:
        state = json.load(fh)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump({src: {sid: at - secs for sid, at in ids.items()} for src, ids in state.items()}, fh)


def rows(answer):
    return {s["id"]: s for s in answer["sessions"]}


def test_state_marks_a_window_without_a_process():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        dump = os.path.join(tmp, "dump.json")
        env = write_windows(tmp, "windows", A)
        first = run_state(tmp, dump, env_extra=env)
        assert "lost" not in rows(first)[A] and "disconnected" not in rows(first)[A], first
        age_counts(tmp)
        # Смена `lost` меняет отпечаток: на прежний приходит полный ответ.
        second = run_state(tmp, dump, "--if-changed", first["fingerprint"], env_extra=env)
        assert "unchanged" not in second, second
        row = rows(second)[A]
        assert row["lost"] is True and row["disconnected"] is True and row["live"] is True, row
        # `--state` пишет и дамп: тот же признак, без `disconnected`.
        os.unlink(dump)
        run_state(tmp, dump, env_extra=env)
        with open(dump, encoding="utf-8") as fh:
            written = rows(json.load(fh))[A]
        assert written["lost"] is True and "disconnected" not in written, written


def test_dump_marks_a_window_without_a_process():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        dump = os.path.join(tmp, "dump.json")
        env = write_windows(tmp, "windows", A)
        run_dump(tmp, dump, env_extra=env)
        age_counts(tmp)
        run_dump(tmp, dump, env_extra=env)
        with open(dump, encoding="utf-8") as fh:
            assert rows(json.load(fh))[A]["lost"] is True


def test_services_sharing_the_windows_file_keep_their_own_count():
    # У служб nb и стендов файл окон один и тот же, различаются каталоги.
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        dump = os.path.join(tmp, "dump.json")
        nb, minipc = write_windows(tmp, "windows", A), write_windows(tmp, "windows-minipc")
        run_state(tmp, dump, env_extra=nb)
        age_counts(tmp)
        run_state(tmp, dump, env_extra=minipc)
        assert rows(run_state(tmp, dump, env_extra=nb))[A]["lost"] is True


@with_world
def test_codex_window_without_a_process_is_lost_and_a_live_one_is_not(w):
    w.journal(X, name="dead-codex", flags=[])
    w.member(X, name="dead-codex", alive=False)
    env = write_windows(w.tmp, "windows", X)
    w.state(**env)
    age_counts(w.tmp)
    row = w.state(**env)[X]
    assert row["lost"] is True and row["disconnected"] is True and not row.get("live"), row

    # Тот же отсчёт, но процесс есть: не потеряна, отсчёт сброшен.
    w.member(X, name="dead-codex")
    row = w.state(**env)[X]
    assert row["live"] is True and "lost" not in row and "disconnected" not in row, row
