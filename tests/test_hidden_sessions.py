"""Скрытие сессий по шаблонам имени: `--state`, `--dump`, `--hidden`.

Служебные сессии пропадают из списков, но не теряют адрес: под
`CCFZF_SHOW_HIDDEN` (так зовёт claude-wt) строка есть и помечена `hidden`,
а дамп без неё и тогда.
"""
import json
import os
import re
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_state_mode import SRC, _facts_env, build_home, run_dump, run_state

AUTO = "aaaaaaaa-1111-2222-3333-444444444444"   # srb-app-1207-1435
HEAD = "bbbbbbbb-1111-2222-3333-444444444444"   # srb-app-head: ручная, видна
CHECK = "cccccccc-1111-2222-3333-444444444444"  # srb-app-perm-check
NAMES = {AUTO: "srb-app-1207-1435", HEAD: "srb-app-head", CHECK: "srb-app-perm-check"}


def home(tmp):
    build_home(tmp, list(NAMES))
    d = os.path.join(tmp, ".claude", "projects")
    d = os.path.join(d, os.listdir(d)[0])
    for sid, name in NAMES.items():
        path = os.path.join(d, sid + ".jsonl")
        mtime = os.path.getmtime(path)
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "custom-title", "customTitle": name}) + "\n")
        os.utime(path, (mtime, mtime))
    return os.path.join(tmp, "dump.json")


def ids(rows):
    return sorted(r["id"] for r in rows)


def dumped(path):
    with open(path, encoding="utf-8") as fh:
        o = json.load(fh)
    assert o["shown"] == len(o["sessions"])
    return ids(o["sessions"])


def config(tmp, text):
    path = os.path.join(tmp, "hide.json")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)
    return {"CCFZF_HIDE_CONFIG": path}


def test_state_and_dump_leave_hidden_sessions_out():
    with tempfile.TemporaryDirectory() as tmp:
        dump = home(tmp)
        out = run_state(tmp, dump)
        assert ids(out["sessions"]) == [HEAD], out["sessions"]
        assert "hidden" not in out["sessions"][0]
        assert dumped(dump) == [HEAD], "дамп, переписанный из --state"
        os.unlink(dump)
        run_dump(tmp, dump)
        assert dumped(dump) == [HEAD], "--dump"


def test_show_hidden_marks_rows_but_not_the_dump():
    with tempfile.TemporaryDirectory() as tmp:
        dump = home(tmp)
        out = run_state(tmp, dump, env_extra={"CCFZF_SHOW_HIDDEN": "1"})
        assert {r["id"]: r.get("hidden", False) for r in out["sessions"]} == {
            AUTO: True, HEAD: False, CHECK: True}
        assert dumped(dump) == [HEAD]
        # Отпечаток — того ответа, что отдан.
        assert out["fingerprint"] != run_state(tmp, dump)["fingerprint"]


def test_config_replaces_defaults_and_can_turn_hiding_off():
    with tempfile.TemporaryDirectory() as tmp:
        dump = home(tmp)
        everyone = sorted(NAMES)
        seen = lambda env: ids(run_state(tmp, dump, env_extra=env)["sessions"])
        assert seen(config(tmp, '{"names": ["*-head"]}')) == sorted([AUTO, CHECK])
        assert seen(config(tmp, '{"names": []}')) == everyone
        assert seen({"CCFZF_HIDE_CONFIG": ""}) == everyone
        for broken in ("{", '{"names": "srb"}', "[1]", "[" * 100000):
            assert seen(config(tmp, broken)) == [HEAD], broken


def test_hidden_mode_answers_for_given_ids():
    with tempfile.TemporaryDirectory() as tmp:
        home(tmp)
        env = dict(os.environ, **_facts_env(tmp, ""))
        unknown = "dddddddd-1111-2222-3333-444444444444"
        r = subprocess.run(["bash", SRC, "--hidden", AUTO, HEAD, unknown],
                           capture_output=True, text=True, env=env)
        assert r.returncode == 0, r.stderr
        assert json.loads(r.stdout) == [AUTO]
        assert not os.path.exists(env["CCFZF_FACTS_FILE"]), "памятку фактов режим не пишет"


def test_hidden_mode_memoizes_titles():
    """Заголовок читается из транскрипта, только когда сменились mtime или размер."""
    with tempfile.TemporaryDirectory() as tmp:
        home(tmp)
        env = dict(os.environ, **_facts_env(tmp, ""))
        env.pop("CCFZF_HIDDEN_FILE", None)
        d = os.path.join(tmp, ".claude", "projects")
        d = os.path.join(d, os.listdir(d)[0])
        path = os.path.join(d, AUTO + ".jsonl")

        def hidden(*sids):
            r = subprocess.run(["bash", SRC, "--hidden", *sids],
                               capture_output=True, text=True, env=env)
            assert r.returncode == 0, r.stderr
            return json.loads(r.stdout)

        def rename(name):
            with open(path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps({"type": "custom-title", "customTitle": name}) + "\n")

        assert hidden(AUTO, HEAD) == [AUTO]
        # Тот же размер и mtime — ответ из памятки, файл не перечитывается.
        st = os.stat(path)
        with open(path, "r+b") as fh:
            data = fh.read().replace(b"srb-app-1207-1435", b"srb-app-head-1435")
            fh.seek(0)
            fh.write(data)
        os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns))
        assert hidden(AUTO) == [AUTO]
        # Вызов о других id записи не теряет.
        assert hidden(HEAD) == []
        assert hidden(AUTO) == [AUTO]
        rename("srb-app-head")
        assert hidden(AUTO) == [], "переименованная сессия подхватывается"
        rename("srb-app-1208-0900")
        assert hidden(AUTO) == [AUTO]


def test_snapshot_members_follow_the_hiding():
    """Участники снимков — данные трекера: скрытых в них нет, как и в `sessions`.

    Заголовок в снимке снят в момент снимка: второй участник назван по-старому,
    но его id принадлежит скрытой строке, и он уходит тоже. Под CCFZF_SHOW_HIDDEN
    снимок цел (так его читает claude-wt restore).
    """
    import time
    with tempfile.TemporaryDirectory() as tmp:
        dump = home(tmp)
        wdir = os.path.join(tmp, "windows")
        os.makedirs(wdir)
        members = [{"id": HEAD, "title": "srb-app-head", "cwd": "/x"},
                   {"id": AUTO, "title": "старое имя", "cwd": "/x"},
                   {"id": "eeeeeeee-1111-2222-3333-444444444444",
                    "title": "morning-time-x", "cwd": "/x"}]
        with open(os.path.join(wdir, "box.json"), "w", encoding="utf-8") as fh:
            json.dump({"generated": int(time.time()), "host": "box", "pid": 42, "windows": {},
                       "snapshots": [{"id": "s1", "created": 1, "sessions": members}]}, fh)
        env = {"CCFZF_WINDOWS_DIR": wdir, "CCFZF_WINDOWS_FILE": ""}
        got = lambda e: [m["id"] for m in run_state(tmp, dump, env_extra=e)["snapshots"][0]["sessions"]]
        assert got(env) == [HEAD]
        assert got({**env, "CCFZF_SHOW_HIDDEN": "1"}) == [m["id"] for m in members]
