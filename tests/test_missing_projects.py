"""Исчезнувшие и временные каталоги в списке проектов.
Запуск: python3 tests/test_missing_projects.py

Строка проекта нужна, чтобы его открыть, а в каталог, которого нет, не зайти.
Каталог из `/tmp` открыть можно, но это не проект. Такие строки не выводятся,
если у проекта нет ни закладки, ни живой сессии, ни записи у оконного трекера.
Правило одно для `projects`, `--dump` и `--state`, сессии при этом не меняются.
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

SID = "aaaaaaaa-1111-2222-3333-%012d"


def entry(cwd, sid="a", mtime=1000.0):
    return {"dir": "/d", "cwd": cwd, "files": [("/d/%s.jsonl" % sid, mtime)]}


def workdir():
    """Временный каталог теста вне `/tmp`: строки оттуда не выводятся вовсе."""
    base = os.path.realpath(tempfile.gettempdir())
    return tempfile.TemporaryDirectory(dir="/var/tmp" if CC["in_tmp"](base) else base)


def paths(dirs, live=(), marks=None, **kw):
    kw.setdefault("gone", lambda p: True)
    rows = CC["project_rows"](dirs, set(live), marks or {}, age_of=lambda p: 0.0,
                              todo_at=lambda p: [], **kw)
    return [r["path"] for r in rows]


def test_a_missing_directory_has_no_row():
    assert paths([entry("/p/gone")]) == []


def test_an_existing_directory_keeps_its_row():
    assert paths([entry("/p/one")], gone=lambda p: False) == ["/p/one"]


def test_a_returned_directory_gets_its_row_back():
    # Ничего не запоминается: каждый вызов смотрит на диск заново.
    with workdir() as tmp:
        d = os.path.join(tmp, "proj")
        assert paths([entry(d)], gone=CC["dir_gone"]) == []
        os.mkdir(d)
        assert paths([entry(d)], gone=CC["dir_gone"]) == [d]


def test_a_mark_keeps_the_row():
    assert paths([entry("/p/gone")], marks={"/p/gone": "gone"}) == ["/p/gone"]
    # И закладка без единой сессии — тоже.
    assert paths([], marks={"/p/gone": "gone"}) == ["/p/gone"]


def test_a_live_session_keeps_the_row():
    assert paths([entry("/p/gone", "s1")], live={"s1"}) == ["/p/gone"]
    assert paths([entry("/p/gone", "s1")], live={"other"}) == []


def test_a_tracker_project_keeps_the_row_with_and_without_a_hotkey():
    for rec in ({"cwd": "/p/gone", "name": "g"},
                {"cwd": "/p/gone", "name": "g", "hotkey": "Ctrl+F11"},
                {"cwd": "/p/gone/", "name": "g"}):
        assert paths([entry("/p/gone")], projects=[rec]) == ["/p/gone"], rec
    # Запись соседа с общим началом пути не держит, как и кривая запись.
    for rec in ({"cwd": "/p/gone-too"}, {"cwd": None}, {}, "junk"):
        assert paths([entry("/p/gone")], projects=[rec]) == [], rec


def test_tracked_keeps_the_row_without_changing_the_owner():
    # Режим `projects` знает проекты трекера только для этого правила: список
    # сессий за ним считает владельца без них, и строка worktree со своей
    # записью открывала бы пустой список.
    rec = [{"cwd": "/p/gone"}]
    assert paths([entry("/p/gone")], tracked=rec) == ["/p/gone"]
    assert paths([entry("/p/other")], tracked=rec) == []


def test_a_missing_subdirectory_still_counts_for_its_mark():
    rows = CC["project_rows"]([entry("/p/one/sub")], set(), {"/p/one": "one"},
                              age_of=lambda p: 0.0, todo_at=lambda p: [],
                              gone=lambda p: p == "/p/one/sub")
    assert [(r["path"], r["n"]) for r in rows] == [("/p/one", 1)], rows


def test_a_hidden_row_costs_no_todo_read():
    seen = []
    CC["project_rows"]([entry("/p/gone")], set(), {}, age_of=lambda p: 0.0,
                       todo_at=lambda p: seen.append(p) or [], gone=lambda p: True)
    assert seen == [], seen


def test_windows_paths_go_to_the_check_as_they_are():
    # Местный источник пикера на Windows зовёт этот же код: путь нельзя ни
    # отбросить, ни переписать по дороге к проверке.
    seen = []
    win = "D:\\code\\demo"
    assert paths([entry(win)], gone=lambda p: seen.append(p) or False) == [win]
    assert seen == [win], seen
    assert paths([entry(win)], projects=[{"cwd": win}]) == [win]


def test_dir_gone_is_true_only_when_the_system_says_so():
    gone = CC["dir_gone"]
    with tempfile.TemporaryDirectory() as tmp:
        f = os.path.join(tmp, "file")
        open(f, "w").close()
        assert not gone(tmp)
        assert gone(os.path.join(tmp, "nope"))
        assert gone(f), "файл — не каталог"
        assert gone(os.path.join(f, "sub")), "путь сквозь файл"
        link = os.path.join(tmp, "link")
        os.symlink(os.path.join(tmp, "nope"), link)
        assert gone(link), "ссылка в никуда"


def test_dir_gone_keeps_what_could_not_be_checked():
    # Нет прав (защита папок macOS, чужой каталог) или сбой сетевого диска —
    # не «каталога нет»: такой проект может открыться в терминале.
    real = os.stat
    for err in (PermissionError(13, "x"), OSError(5, "io"), ValueError("null byte")):
        def boom(p, *a, _err=err, **k):
            raise _err
        os.stat = boom
        try:
            got = CC["dir_gone"]("/p/one")
        finally:
            os.stat = real
        assert got is False, repr(err)


TMP_DIRS = ("/tmp", "/tmp/", "/tmp/agent/scratchpad/work", "/private/tmp",
            "/private/tmp/agent/work")


def test_a_temporary_directory_has_no_row_even_when_it_exists():
    for d in TMP_DIRS:
        assert paths([entry(d)], gone=lambda p: False) == [], d


def test_only_the_system_tmp_is_temporary():
    # Общее начало имени и `tmp` в середине пути — обычные каталоги.
    for d in ("/tmpfs/one", "/tmp-one", "/home/u/tmp", "/home/u/tmp/one",
              "/private/tmpfs", "/var/tmp/one", "D:\\tmp\\one"):
        assert paths([entry(d)], gone=lambda p: False) == [d], d


def test_a_temporary_directory_row_is_kept_by_the_same_reasons():
    here = {"gone": lambda p: False}
    for d in TMP_DIRS:
        assert paths([entry(d)], marks={d: "t"}, **here) == [d], d
        assert paths([entry(d, "s1")], live={"s1"}, **here) == [d], d
        assert paths([entry(d, "s1")], live={"other"}, **here) == [], d
        assert paths([entry(d)], projects=[{"cwd": d}], **here) == [d], d
        assert paths([entry(d)], tracked=[{"cwd": d}], **here) == [d], d


def test_a_temporary_subdirectory_still_counts_for_its_mark():
    rows = CC["project_rows"]([entry("/tmp/one/sub")], set(), {"/tmp/one": "one"},
                              age_of=lambda p: 0.0, todo_at=lambda p: [],
                              gone=lambda p: False)
    assert [(r["path"], r["n"]) for r in rows] == [("/tmp/one", 1)], rows


def test_a_temporary_directory_is_not_asked_from_the_disk():
    seen = []
    assert paths([entry("/tmp/one")], gone=lambda p: seen.append(p) or False) == []
    assert seen == [], seen


# --- три режима на одном наборе -------------------------------------------

KINDS = ("exists", "gone", "marked", "hotkey", "tracked", "live", "tmp")
KEPT = {"exists", "marked", "hotkey", "tracked", "live"}


def _fixture(tmp):
    at = {k: os.path.join(tmp, "work", k) for k in KINDS}
    at["tmp"] = "/tmp"  # каталог на месте, но временный
    os.makedirs(at["exists"])
    for i, k in enumerate(KINDS):
        d = os.path.join(tmp, ".claude", "projects", re.sub(r"[^a-zA-Z0-9]", "-", at[k]))
        os.makedirs(d)
        with open(os.path.join(d, SID % i + ".jsonl"), "w", encoding="utf-8") as fh:
            fh.write(json.dumps({"cwd": at[k], "type": "user",
                                 "message": {"role": "user", "content": "hello"}}) + "\n")
    with open(os.path.join(tmp, "marks"), "w", encoding="utf-8") as fh:
        fh.write("marked : %s\n" % at["marked"])
    wdir = os.path.join(tmp, "windows")
    os.makedirs(wdir)
    with open(os.path.join(wdir, "box.json"), "w", encoding="utf-8") as fh:
        json.dump({"generated": int(time.time()), "host": "box", "pid": 7,
                   "windows": {SID % KINDS.index("live"): {"title": "live"}},
                   "projects": [{"cwd": at["hotkey"], "name": "hotkey", "hotkey": "Ctrl+F11"},
                                {"cwd": at["tracked"], "name": "tracked"}]}, fh)
    env = dict(os.environ)
    for k in [k for k in env if k.startswith("CCFZF_")]:
        del env[k]
    env.update({"HOME": tmp, "XDG_CACHE_HOME": os.path.join(tmp, "cache"),
                "FZF_MARKS_FILE": os.path.join(tmp, "marks"),
                "CCFZF_SESSIONS_FILE": os.path.join(tmp, "sessions.json"),
                "CCFZF_PROJECTS_FILE": os.path.join(tmp, "projects.json"),
                "CCFZF_WINDOWS_FILE": "", "CCFZF_WINDOWS_DIR": wdir})
    return at, wdir, env


def _ccfzf(flag, env):
    r = subprocess.run(["bash", SRC, flag], capture_output=True, text=True, env=env)
    assert r.returncode == 0, r.stderr
    return r.stdout


def _names(found, at):
    back = {v: k for k, v in at.items()}
    return {back.get(p, p) for p in found}


def test_all_three_modes_show_the_same_projects():
    with workdir() as tmp:
        tmp = os.path.realpath(tmp)
        at, wdir, env = _fixture(tmp)

        state = json.loads(_ccfzf("--state", env))
        got = {"state": _names([p["path"] for p in state["projects"]], at)}

        _ccfzf("--dump", env)
        with open(os.path.join(tmp, "projects.json"), encoding="utf-8") as fh:
            got["dump"] = _names([p["path"] for p in json.load(fh)["projects"]], at)

        r = subprocess.run([sys.executable, "-", "projects", os.path.join(tmp, "marks"),
                            os.path.join(tmp, "index.json"), "", wdir],
                           input=harness.block(), capture_output=True, text=True, env=env)
        assert r.returncode == 0, r.stderr
        got["projects"] = _names([l.split("\t")[0] for l in r.stdout.splitlines()], at)

        assert got == {m: KEPT for m in ("state", "dump", "projects")}, got


def test_sessions_of_a_hidden_project_stay_as_they_were():
    with workdir() as tmp:
        tmp = os.path.realpath(tmp)
        at, _, env = _fixture(tmp)
        state = json.loads(_ccfzf("--state", env))
        rows = {s["id"]: s for s in state["sessions"]}
        assert len(rows) == len(KINDS), sorted(rows)
        for k in ("gone", "tmp"):
            s = rows[SID % KINDS.index(k)]
            assert s["cwd"] == at[k] and "projectCwd" not in s, s
        _ccfzf("--dump", env)
        with open(os.path.join(tmp, "sessions.json"), encoding="utf-8") as fh:
            ids = {s["id"] for s in json.load(fh)["sessions"]}
        assert {SID % KINDS.index(k) for k in ("gone", "tmp")} <= ids, ids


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
