"""Выученные списки скиллов для доски StreamDock: учёт, засев, ранжирование.

Хук wt-progress.sh пишет каждую slash-команду промпта человека в журнал с
фазой (`start` в чистой сессии, иначе `done`); `ccfzf --dock-skills`
сворачивает журнал в `dock-skills.json` для windows11-manager. Имена
скиллов и проектов здесь выдуманные.
"""
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from test_hooks import SID, SUPPORTED
from test_dock_state_hook import session_start  # noqa: F401  (ставит World.run_script)
from test_quiet_hook import HEAD_PID, World, peer

try:
    import pytest
except ImportError:
    pytest = None

CC = harness.load()
SRC = str(harness.SRC)
DAY = 86400
NOW = 1_800_000_000


def mkskill(root, *names, commands=()):
    for n in names:
        d = pathlib.Path(root) / "skills" / n
        d.mkdir(parents=True, exist_ok=True)
        (d / "SKILL.md").write_text("---\nname: %s\n---\n" % n)
    for c in commands:
        p = pathlib.Path(root) / "commands" / (c + ".md")
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("x")


class Tree:
    """HOME с глобальными скиллами, плагином и двумя проектами."""

    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = pathlib.Path(self.tmp.name)
        mkskill(self.home / ".claude", "do", "head-session", commands=("push", "sub/deep"))
        plug = self.home / "plug"
        mkskill(plug, "brainstorming", "writing-plans")
        other = self.home / "other-plug"
        mkskill(other, "writing-plans")
        self.plugins = self.home / ".claude" / "plugins" / "installed_plugins.json"
        self.plugins.parent.mkdir(parents=True)
        self.plugins.write_text(json.dumps({"version": 2, "plugins": {
            "superpowers@market": [{"installPath": str(plug)}],
            "other@market": [{"installPath": str(other)}],
        }}))
        self.vault = self.home / "vault"
        mkskill(self.vault / ".claude", "new-task", "close-task", "worklog", "telegram-message-analyze")
        self.code = self.home / "code"
        mkskill(self.code / ".claude", "deploy")

    def cands(self):
        return CC["DockCandidates"](str(self.home), str(self.plugins))

    def close(self):
        self.tmp.cleanup()


def entry(cmd, phase="done", cwd="/v", sid="s1", age_days=0.0):
    return {"at": NOW - age_days * DAY, "sid": sid, "cwd": cwd, "cmd": cmd, "phase": phase}


def rank(t, entries, cfg=None):
    return CC["dock_rank"](entries, lambda c: c, t.cands(),
                           cfg or CC["dock_config"]("/nonexistent"), NOW)


# ---- разбор промпта ----

def test_commands_anywhere_in_the_prompt_but_not_paths():
    got = CC["dock_commands"]("/do finalize, merge pr\nсм. /home/x/y и a/b, потом\n/worklog.\n"
                              "`/close-task` /superpowers:brainstorming")
    assert got == ["do", "worklog", "superpowers:brainstorming"], got
    assert CC["dock_commands"]("") == [] and CC["dock_commands"]("просто текст") == []


# ---- кандидаты ----

def test_candidates_are_project_global_and_plugin_skills():
    t = Tree()
    try:
        c = t.cands()
        v = str(t.vault)
        assert c.canon("new-task", v) == "new-task"
        assert c.canon("new-task", str(t.code)) is None, "скилл другого проекта"
        assert c.canon("do", v) == "do" and c.canon("push", v) == "push"
        assert c.canon("deep", v) == "deep", "вложенная команда — по имени файла"
        assert c.canon("superpowers:brainstorming", v) == "superpowers:brainstorming"
        assert c.canon("brainstorming", v) == "superpowers:brainstorming", "короткое имя плагина"
        assert c.canon("writing-plans", v) is None, "короткое имя двух плагинов — неоднозначно"
        assert c.canon("mcp", v) is None and c.canon("tmp.", v) is None, "встроенная и мусор"
    finally:
        t.close()


def test_config_replaces_defaults_per_key():
    d = CC["dock_config"]("/nonexistent")
    assert d["ignore"] == ["compact", "clear"]
    assert "telegram-message-analyze" in d["inbox"]
    # входящие почты и утреннего разбора (claude-wt inbox open, ADR 0004) тоже не «работа над проектом»
    assert {"email-message-reply", "yesterday-analyze"} <= set(d["inbox"]), d["inbox"]
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as fh:
        json.dump({"inbox": ["/x-inbox"], "ignore": "не список"}, fh)
    try:
        got = CC["dock_config"](fh.name)
        assert got["inbox"] == ["x-inbox"] and got["ignore"] == ["compact", "clear"], got
    finally:
        os.unlink(fh.name)


# ---- ранжирование ----

def test_phases_are_separate_and_typos_dropped():
    t = Tree()
    try:
        v = str(t.vault)
        got = rank(t, [entry("new-task", "start", v), entry("worklog", "done", v),
                       entry("close-task", "done", v), entry("close-task", "done", v),
                       entry("nwe-task", "start", v)])
        assert [x["label"] for x in got[v]["start"]] == ["new-task"]
        assert [x["label"] for x in got[v]["done"]] == ["close-task", "worklog"]
        assert got[v]["done"][0] == {"text": "/close-task", "label": "close-task", "score": 2.0}
    finally:
        t.close()


def test_decay_half_life_is_two_weeks_and_one_call_does_not_reshuffle():
    t = Tree()
    try:
        v = str(t.vault)
        old = [entry("worklog", cwd=v, age_days=14) for _ in range(4)]   # 4 × 0.5 = 2
        got = rank(t, old + [entry("close-task", cwd=v)])                # 1 × 1 = 1
        assert [(x["label"], x["score"]) for x in got[v]["done"]] == [
            ("worklog", 2.0), ("close-task", 1.0)], got
        got = rank(t, [entry("worklog", cwd=v, age_days=61)])
        assert v not in got, "старше 60 дней не считается"
    finally:
        t.close()


def test_ignore_list_and_inbox_sessions():
    t = Tree()
    try:
        v = str(t.vault)
        got = rank(t, [
            entry("compact", cwd=v),
            # Сессия входящих: первая команда — разбор сообщения; вся сессия мимо.
            entry("telegram-message-analyze", "start", v, sid="inbox", age_days=1),
            entry("close-task", "done", v, sid="inbox"),
            # Та же команда посреди обычной сессии — как любая другая.
            entry("new-task", "start", v, sid="work", age_days=1),
            entry("telegram-message-analyze", "done", v, sid="work"),
        ])
        assert [x["label"] for x in got[v]["start"]] == ["new-task"], got
        assert [x["label"] for x in got[v]["done"]] == ["telegram-message-analyze"], got
    finally:
        t.close()


def test_plugin_label_is_the_skill_and_text_is_how_it_is_typed():
    t = Tree()
    try:
        v = str(t.vault)
        got = rank(t, [entry("brainstorming", cwd=v), entry("brainstorming", cwd=v),
                       entry("superpowers:brainstorming", cwd=v)])
        assert got[v]["done"] == [{"text": "/brainstorming", "label": "brainstorming", "score": 3.0}]
    finally:
        t.close()


def test_top_ten_by_score():
    t = Tree()
    try:
        names = ["s%02d" % i for i in range(12)]
        mkskill(t.home / ".claude", *names)
        v = str(t.vault)
        got = rank(t, [entry(n, cwd=v) for i, n in enumerate(names) for _ in range(i + 1)])
        labels = [x["label"] for x in got[v]["done"]]
        assert labels == list(reversed(names))[:10], labels
    finally:
        t.close()


def test_project_is_the_owner_of_the_cwd():
    t = Tree()
    try:
        v = str(t.vault)
        sub = v + "/sub"
        got = CC["dock_rank"]([entry("new-task", cwd=sub)], lambda c: v if c.startswith(v) else c,
                              t.cands(), CC["dock_config"]("/x"), NOW)
        assert list(got) == [v], got
    finally:
        t.close()


def test_seed_counts_only_before_the_live_journal():
    with tempfile.TemporaryDirectory() as d:
        log, seed = os.path.join(d, "log.jsonl"), os.path.join(d, "seed.jsonl")
        CC["write_jsonl"](seed, [entry("a", age_days=3), entry("b", age_days=1)])
        CC["write_jsonl"](log, [entry("c", age_days=2)])
        assert [r["cmd"] for r in CC["dock_entries"](log, seed)] == ["a", "c"]
        os.unlink(log)
        assert [r["cmd"] for r in CC["dock_entries"](log, seed)] == ["a", "b"]


# ---- засев из истории ----

def rec(kind, ts, uid, **kw):
    r = {"type": kind, "timestamp": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(ts)),
         "uuid": uid, "cwd": kw.pop("cwd", "/v")}
    r.update(kw)
    return r


def user(ts, uid, content, **kw):
    return rec("user", ts, uid, message={"role": "user", "content": content}, **kw)


def command(name, args=""):
    s = "<command-message>%s</command-message>\n<command-name>/%s</command-name>" % (name, name)
    return s + ("\n<command-args>%s</command-args>" % args if args else "")


def boundary(ts, uid, trigger):
    return rec("system", ts, uid, subtype="compact_boundary", content="Conversation compacted",
               compactMetadata={"trigger": trigger})


def write_transcript(path, rows):
    with open(path, "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")


def seed_of(t, rows, autocompact=None, seen=None):
    path = os.path.join(t.tmp.name, SID + ".jsonl")
    write_transcript(path, rows)
    got = CC["dock_seed_file"](path, t.cands(), autocompact or {}, set() if seen is None else seen)
    return [(r["cmd"], r["phase"]) for r in got]


def test_seed_phase_follows_freshness():
    t = Tree()
    try:
        v = str(t.vault)
        T = NOW - DAY
        rows = [
            user(T, "u0", command("mcp"), cwd=v),                       # встроенная — не ход
            user(T + 1, "u1", command("new-task", "купить X\n/worklog"), cwd=v),
            user(T + 2, "u2", "и ещё /close-task", cwd=v),
            boundary(T + 3, "b1", "auto"),
            user(T + 4, "u3", command("worklog"), cwd=v),
            boundary(T + 5, "b2", "manual"),
            user(T + 6, "u4", '<cross-session-message from="uds:/x/1.sock">задача</cross-session-message>', cwd=v),
            user(T + 7, "u5", command("close-task"), cwd=v),
            boundary(T + 8, "b3", "manual"),
            user(T + 9, "u6", "<task-notification>готово</task-notification>", cwd=v),
            user(T + 10, "u7", [{"type": "tool_result", "content": "/new-task"}], cwd=v),
            user(T + 11, "u8", command("new-task"), cwd=v),
        ]
        assert seed_of(t, rows) == [
            ("new-task", "start"), ("worklog", "start"), ("close-task", "done"),
            ("worklog", "done"), ("close-task", "done"), ("new-task", "start")]
    finally:
        t.close()


def test_seed_picker_autocompact_is_not_fresh_and_copies_are_skipped():
    t = Tree()
    try:
        v = str(t.vault)
        T = NOW - DAY
        rows = [user(T, "u1", command("worklog"), cwd=v), boundary(T + 60, "b1", "manual"),
                user(T + 70, "u2", command("new-task"), cwd=v)]
        assert seed_of(t, rows, autocompact={SID: [T + 30]})[-1] == ("new-task", "done")
        assert seed_of(t, rows, seen={"u2"}) == [("worklog", "start")], "uuid уже из другого файла"
        # Форк: копия истории ходом считается, первая новая команда — `done`.
        assert seed_of(t, [rows[0], user(T + 80, "u9", command("close-task"), cwd=v)],
                       seen={"u1"}) == [("close-task", "done")]
    finally:
        t.close()


# ---- хук: учёт на submit ----

@pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin") if pytest else (lambda f: f)
def test_hook_logs_commands_with_phase_and_kicks_the_recount():
    w = World()
    try:
        log = w.root / "log.jsonl"
        kicked = w.root / "kicked"
        stub = w.root / "ccfzf-stub"
        stub.write_text('echo "$@" >>"%s"\n' % kicked)
        env = {"CCFZF_DOCK_SKILLS_LOG": str(log), "CCFZF_BIN": str(stub)}
        session_start(w)
        w.hook("start", env=env, hook_event_name="UserPromptSubmit",
               prompt="/new-task купить X\n/worklog")
        w.hook("stop", env=env, hook_event_name="Stop", last_assistant_message="Готово.")
        w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt="см. /home/a и /close-task")
        w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt="без команд")
        w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt=peer(HEAD_PID, "/do x"))
        rows = [json.loads(line) for line in log.read_text().splitlines()]
        assert [(r["cmd"], r["phase"]) for r in rows] == [
            ("new-task", "start"), ("worklog", "start"), ("close-task", "done")], rows
        assert rows[0]["sid"] == SID and rows[0]["cwd"] == str(w.cwd) and rows[0]["at"] > 0
        for _ in range(50):
            if kicked.exists() and len(kicked.read_text().splitlines()) == 2:
                break
            time.sleep(0.05)
        assert kicked.read_text().splitlines() == ["--dock-skills"] * 2
    finally:
        w.close()


@pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin") if pytest else (lambda f: f)
def test_prune_keeps_the_skill_lists():
    w = World()
    try:
        f = w.state_dir / "dock-skills.json"
        f.write_text("{}")
        old = time.time() - 30 * DAY
        os.utime(str(f), (old, old))
        w.start("сделай X")
        assert f.exists()
    finally:
        w.close()


# ---- сквозной: ccfzf --dock-skills(-seed) ----

def test_dock_skills_file_shape_end_to_end():
    t = Tree()
    try:
        home = t.home
        v = str(t.vault)
        proj = home / ".claude" / "projects" / "-vault"
        proj.mkdir(parents=True)
        T = time.time() - DAY
        write_transcript(proj / (SID + ".jsonl"), [
            user(T, "u1", command("new-task"), cwd=v),
            user(T + 1, "u2", command("worklog"), cwd=v)])
        out = home / "out" / "dock-skills.json"
        log = home / "log.jsonl"
        log.write_text(json.dumps({"at": int(time.time()), "sid": "x", "cwd": v,
                                   "cmd": "close-task", "phase": "done"}) + "\n")
        env = dict(os.environ, HOME=str(home), FZF_MARKS_FILE=str(home / "no-marks"),
                   CCFZF_WINDOWS_FILE="", CCFZF_DOCK_SKILLS_FILE=str(out),
                   CCFZF_DOCK_SKILLS_LOG=str(log), CCFZF_DOCK_SKILLS_SEED=str(home / "seed.jsonl"),
                   CCFZF_DOCK_SKILLS_CONFIG=str(home / "none.json"))
        r = subprocess.run(["bash", SRC, "--dock-skills-seed"], capture_output=True, text=True, env=env)
        assert r.returncode == 0, r.stderr
        got = json.loads(out.read_text())
        assert got["version"] == 1 and abs(got["generated"] - time.time()) < 60, got
        assert list(got["projects"]) == [v], got
        p = got["projects"][v]
        assert [x["label"] for x in p["start"]] == ["new-task"], p
        assert sorted(x["label"] for x in p["done"]) == ["close-task", "worklog"], p
        assert all(set(x) == {"text", "label", "score"} for x in p["start"] + p["done"])
        # Пересчёт без засева берёт засев, уже лежащий рядом.
        out.unlink()
        r = subprocess.run(["bash", SRC, "--dock-skills"], capture_output=True, text=True, env=env)
        assert r.returncode == 0, r.stderr
        assert json.loads(out.read_text())["projects"][v] == p
    finally:
        t.close()
