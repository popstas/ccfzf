"""Codex-участники шины в --state и дампе: третий источник сессий.

Список - журнал codex-сессий (~/.ccfzf/codex-sessions.jsonl, пишет SessionStart-хук codex) и записи
участников (<bus>/members/<id>.json). Состояние, сводка и контекст - хвост rollout-файла
($CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl).
"""
import datetime
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from test_state_mode import A, B, build_home, run_dump, run_state

CC = harness.load()

HEAD_ID = "cccccccc-1111-2222-3333-444444444444"
SPAWN = "77777777-7777-4777-8777-777777777777"


def v7(ms, tail="000000000001"):
    """UUIDv7 с моментом ms: по нему ccfzf ищет каталог дня rollout-файла."""
    h = "%012x" % ms
    return "%s-%s-7000-8000-%s" % (h[:8], h[8:12], tail)


NOW_MS = int(time.time() * 1000)
X = v7(NOW_MS - 60000, "00000000000a")
N = v7(NOW_MS - 30000, "00000000000b")
Z = v7(NOW_MS - 20000, "00000000000c")
E = v7(NOW_MS - 10000, "00000000000e")


def boot():
    with open("/proc/sys/kernel/random/boot_id") as fh:
        return fh.read().strip()


def started(pid):
    with open("/proc/%d/stat" % pid) as fh:
        return int(fh.read().rpartition(") ")[2].split()[19])


class World:
    def __init__(self, tmp):
        self.tmp = tmp
        self.bus = os.path.join(tmp, "bus")
        self.codex = os.path.join(tmp, "codex")
        self.children = os.path.join(tmp, ".ccfzf", "children")
        # Журнал codex-сессий - вне каталога шины, умолчание ~/.ccfzf (HOME подставной).
        self.jfile = os.path.join(tmp, ".ccfzf", "codex-sessions.jsonl")
        os.makedirs(os.path.join(self.bus, "members"), exist_ok=True)
        os.makedirs(os.path.dirname(self.jfile), exist_ok=True)
        self.cwd = build_home(tmp, [A, B])
        self.procs = []

    def env(self):
        return {"CCFZF_BUS_DIR": self.bus, "CODEX_HOME": self.codex}

    def proc(self):
        p = subprocess.Popen(["sleep", "60"])
        self.procs.append(p)
        return p.pid

    def close(self):
        for p in self.procs:
            p.kill()
            p.wait()

    def journal(self, sid, name="proj-codex", cwd="", flags=None, spawn=None, at=None, **more):
        rec = {"id": sid, "name": name, "cwd": cwd or self.cwd, "spawnId": spawn, "at": at or NOW_MS}
        if flags is not None:
            rec["flags"] = flags
        rec.update(more)
        with open(self.jfile, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec) + "\n")

    def member(self, sid, name="proj-codex", pid=None, alive=True, tool="codex", **more):
        rec = {"id": sid, "tool": tool, "name": name, "cwd": self.cwd, "pid": None,
               "pidStarted": None, "boot": None, "joinedAt": NOW_MS, "registeredAt": NOW_MS,
               "updatedAt": NOW_MS}
        if alive:
            pid = pid or self.proc()
            rec.update(pid=pid, pidStarted=started(pid), boot=boot())
        elif pid:
            rec.update(pid=pid, pidStarted=1, boot=boot())
        rec.update(more)
        with open(os.path.join(self.bus, "members", sid + ".json"), "w", encoding="utf-8") as fh:
            json.dump(rec, fh)
        return rec

    def rollout(self, sid, events, cwd="", mtime=None, day_ms=None, raw_tail=""):
        ms = day_ms if day_ms is not None else int(sid[:8] + sid[9:13], 16)
        d = datetime.datetime.fromtimestamp(ms / 1000)
        folder = os.path.join(self.codex, "sessions", d.strftime("%Y"), d.strftime("%m"), d.strftime("%d"))
        os.makedirs(folder, exist_ok=True)
        path = os.path.join(folder, "rollout-%s-%s.jsonl" % (d.strftime("%Y-%m-%dT%H-%M-%S"), sid))
        meta = {"timestamp": "t", "type": "session_meta",
                "payload": {"id": sid, "cwd": cwd or self.cwd, "originator": "codex-tui", "source": "cli",
                            "base_instructions": {"text": "x" * 5000}}}
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(meta) + "\n")
            for e in events:
                fh.write(json.dumps(e) + "\n")
            fh.write(raw_tail)
        if mtime is not None:
            os.utime(path, (mtime, mtime))
        return path

    def state_answer(self, **env):
        return run_state(self.tmp, os.path.join(self.tmp, "dump.json"), env_extra={**self.env(), **env})

    def state(self, **env):
        return {s["id"]: s for s in self.state_answer(**env)["sessions"]}

    def dump(self):
        path = os.path.join(self.tmp, "dump-only.json")
        run_dump(self.tmp, path, env_extra=self.env())
        with open(path, encoding="utf-8") as fh:
            return {s["id"]: s for s in json.load(fh)["sessions"]}


def ev(kind, **payload):
    return {"timestamp": "t", "type": "event_msg", "payload": dict(type=kind, **payload)}


def started_ev(at=1000):
    return ev("task_started", turn_id="t1", started_at=at, model_context_window=200000)


def complete_ev(msg="Готово: тесты зелёные\nвторая строка", at=1000):
    return ev("task_complete", turn_id="t1", last_agent_message=msg, started_at=at, completed_at=at + 5)


def tokens_ev(total=50000, window=200000):
    return ev("token_count", info={"last_token_usage": {"total_tokens": total},
                                   "total_token_usage": {"total_tokens": total * 3},
                                   "model_context_window": window})


def agent_msg_ev(text):
    return ev("item_completed", item={"type": "AgentMessage", "content": [{"type": "Text", "text": text}]})


def picker_valid(s):
    """Правила validateState пикера (ccfzf-picker/frontend-src/state-shape.js): у живой строки pid - число, у
    agent, если он есть, updated - число. Иначе пикер отбрасывает весь опрос."""
    if s.get("live") and not isinstance(s.get("pid"), (int, float)):
        return False
    if "agent" in s and s["agent"] is not None:
        if not isinstance(s["agent"], dict) or not isinstance(s["agent"].get("updated"), (int, float)):
            return False
    return True


def with_world(fn):
    def run():
        with tempfile.TemporaryDirectory() as tmp:
            w = World(tmp)
            try:
                fn(w)
            finally:
                w.close()
    run.__name__ = fn.__name__
    return run


@with_world
def test_dump_spawn_without_child(w):
    w.journal(X, spawn=SPAWN)
    w.member(X)
    w.journal(N)
    rows = w.dump()
    assert rows[X]["spawnId"] == SPAWN
    w.journal(X)
    assert "spawnId" not in w.dump()[X]
    assert "spawnId" not in rows[N]


@with_world
def test_live_member_with_a_turn_running(w):
    w.journal(X, name="bus-smoke-codex", flags=["-a", "never"])
    m = w.member(X, name="bus-smoke-codex")
    path = w.rollout(X, [started_ev(), tokens_ev(), agent_msg_ev("Читаю план")])
    s = w.state()[X]
    assert s["vendor"] == "codex" and s["title"] == "bus-smoke-codex", s
    assert s["live"] is True and s["pid"] == m["pid"], s
    assert s["kind"] == "interactive", s
    assert s["agent"]["state"] == "active", s["agent"]
    assert s["agent"]["source"] == "codex", s["agent"]
    assert s["agent"]["updated"] == int(os.path.getmtime(path)), s["agent"]
    assert s["cwd"] == w.cwd, s
    assert picker_valid(s), s
    # Поля, которые есть только у Claude, не выдумываются.
    for k in ("tty", "entrypoint", "file"):
        assert k not in s, (k, s)


@with_world
def test_codex_context_matches_cli(w):
    for used, window, expected in [
        (104554, 258400, 38),
        (0, 200000, 0), (11999, 200000, 0), (12000, 200000, 0),
        (13500, 112000, 1),  # 98.5% remaining rounds up to 99%
        (12001, 12000, 100), (210000, 200000, 100),
    ]:
        path = w.rollout(X, [tokens_ev(), tokens_ev(used, window)])
        assert CC["codex_tail_facts"](path)["contextPct"] == expected, (used, window)


@with_world
def test_a_finished_turn_gives_summary_and_context(w):
    w.journal(X, flags=[])
    w.member(X)
    w.rollout(X, [started_ev(1000), tokens_ev(50000, 200000), complete_ev(at=1000)])
    a = w.state()[X]["agent"]
    assert a["state"] == "review", a
    assert a["summary"] == "Готово: тесты зелёные", a
    assert a["contextPct"] == 20, a
    assert a["turnAt"] == 1000, a


@with_world
def test_an_aborted_turn_is_idle(w):
    w.journal(X, flags=[])
    w.member(X)
    w.rollout(X, [started_ev(), ev("turn_aborted", turn_id="t1", reason="interrupted")])
    assert w.state()[X]["agent"]["state"] == "idle"


@with_world
def test_only_the_end_of_a_moved_to_chain_is_listed(w):
    # Живой: старая запись участника с movedTo.
    # movedFrom в журнале нет: X прячет только movedTo записи участника.
    w.journal(X, flags=[])
    w.journal(N, flags=[])
    w.member(X, alive=False, movedTo=N)
    w.member(N)
    w.rollout(X, [complete_ev()])
    w.rollout(N, [started_ev()])
    got = w.state()
    assert N in got and X not in got, sorted(got)


@with_world
def test_a_closed_chain_is_known_from_the_journal(w):
    # Записей участников нет (session close их удалил): цепочку знает журнал (movedFrom).
    w.journal(X, flags=[])
    w.journal(N, flags=[], movedFrom=[X])
    w.rollout(X, [complete_ev()])
    w.rollout(N, [complete_ev()])
    got = w.state()
    assert N in got and X not in got, sorted(got)
    assert got[N]["live"] is False and "pid" not in got[N], got[N]


@with_world
def test_a_dead_or_reused_process_is_not_live(w):
    w.journal(X, flags=[])
    w.journal(Z, flags=[])
    # Тот же pid, другое время запуска: процесс уже не тот.
    w.member(X, pid=os.getpid(), alive=False)
    # Процесса нет вовсе.
    w.member(Z, pid=2 ** 22 + 7, alive=False)
    w.rollout(X, [complete_ev()])
    got = w.state()
    for sid in (X, Z):
        assert got[sid]["live"] is False, got[sid]
        assert "pid" not in got[sid], got[sid]
        assert picker_valid(got[sid]), got[sid]


@with_world
def test_a_journal_id_without_member_is_a_closed_row_with_cwd_from_session_meta(w):
    other = os.path.join(w.tmp, "elsewhere")
    os.makedirs(other)
    w.journal(X, flags=[], cwd=None)
    # cwd записи пуст - берётся из session_meta.
    with open(w.jfile, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"id": X, "name": "gone-codex", "cwd": None, "flags": [], "spawnId": None,
                             "at": NOW_MS}) + "\n")
    w.rollout(X, [complete_ev()], cwd=other)
    s = w.state()[X]
    assert s["live"] is False and s["title"] == "gone-codex" and s["cwd"] == other, s


@with_world
def test_a_missing_broken_or_half_written_rollout_keeps_the_row(w):
    w.journal(X, flags=[])
    w.journal(N, flags=[])
    w.journal(Z, flags=[])
    w.member(X)
    # N: rollout нет вовсе. Z: последняя строка дописана наполовину. X: файл - мусор.
    w.rollout(Z, [started_ev(), complete_ev("первый")], raw_tail='{"timestamp":"t","type":"event_msg","payl')
    p = w.rollout(X, [])
    with open(p, "w") as fh:
        fh.write("not json at all\n\x00\x01")
    got = w.state()
    for sid in (X, N, Z):
        assert sid in got, sid
        assert picker_valid(got[sid]), got[sid]
    assert got[Z]["agent"]["state"] == "review" and got[Z]["agent"]["summary"] == "первый", got[Z]
    assert "agent" not in got[N] and "agent" not in got[X], (got[N], got[X])
    assert got[X]["live"] is True and isinstance(got[X]["pid"], int), got[X]


@with_world
def test_a_child_record_gives_head_and_head_id(w):
    w.journal(X, flags=[], spawn=SPAWN)
    w.journal(N, flags=[], spawn=SPAWN, movedFrom=[X])
    w.member(N)
    os.makedirs(w.children, exist_ok=True)
    with open(os.path.join(w.children, SPAWN + ".json"), "w", encoding="utf-8") as fh:
        json.dump({"sessionId": SPAWN, "name": "t-codex", "head": "boss", "headId": HEAD_ID,
                   "agent": "codex", "agentId": X}, fh)
    s = w.state()[N]
    assert s["head"] == "boss" and s["headId"] == HEAD_ID, s
    assert w.dump()[N]["headId"] == HEAD_ID


@with_world
def test_codex_waits_are_isolated_by_thread_id_and_change_the_state_fingerprint(w):
    head_id = v7(NOW_MS, uuid4().hex[-12:])
    coord_id = v7(NOW_MS, uuid4().hex[-12:])
    head_spawn, coord_spawn = str(uuid4()), str(uuid4())
    for sid, name, spawn in [(head_id, "wait-head", head_spawn), (coord_id, "wait-coord", coord_spawn)]:
        w.journal(sid, name=name, spawn=spawn, flags=[])
        w.member(sid, name=name)
    os.makedirs(w.children, exist_ok=True)
    with open(os.path.join(w.children, coord_spawn + ".json"), "w", encoding="utf-8") as fh:
        json.dump({"sessionId": coord_spawn, "name": "wait-coord", "head": "wait-head", "headId": head_id,
                   "agent": "codex", "agentId": coord_id}, fh)

    hooks = os.path.join(w.tmp, ".claude", "claude-wt")
    os.makedirs(hooks, exist_ok=True)
    head_path = os.path.join(hooks, head_id + ".wait.json")
    coord_path = os.path.join(hooks, coord_id + ".wait.json")
    head_wait = {"kind": "decision", "ask": "A или B?", "setAt": 5}
    next_head_wait = {"kind": "external", "ask": "ждём ответа Саши", "setAt": 5}
    coord_wait = {"kind": "review", "ask": "глянь PR", "clearBy": "ответ в чате", "setAt": 4}

    def write_wait(path, sid, wait):
        with open(path, "w", encoding="utf-8") as fh:
            json.dump({"sessionId": sid, "setBy": sid, **wait}, fh)

    def read_waits():
        answer = w.state_answer()
        rows = {s["id"]: s for s in answer["sessions"]}
        assert rows[head_id]["vendor"] == rows[coord_id]["vendor"] == "codex"
        assert rows[coord_id]["headId"] == head_id
        assert head_spawn not in rows and coord_spawn not in rows
        return answer["fingerprint"], {sid: row["wait"] for sid, row in rows.items() if "wait" in row}

    before, waits = read_waits()
    assert waits == {}
    write_wait(head_path, head_id, head_wait)
    added, waits = read_waits()
    assert added != before
    assert waits == {head_id: head_wait}

    write_wait(coord_path, coord_id, coord_wait)
    both, waits = read_waits()
    assert both != added
    assert waits == {head_id: head_wait, coord_id: coord_wait}

    write_wait(head_path, head_id, next_head_wait)
    replaced, waits = read_waits()
    assert replaced != both
    assert waits == {head_id: next_head_wait, coord_id: coord_wait}

    os.unlink(head_path)
    cleared, waits = read_waits()
    assert cleared != replaced
    assert waits == {coord_id: coord_wait}

    os.unlink(coord_path)
    after, waits = read_waits()
    assert after == before
    assert waits == {}


@with_world
def test_codex_exec_rollouts_outside_the_journal_are_not_listed(w):
    w.rollout(E, [complete_ev()])
    w.member(Z, tool="claude")
    got = w.state()
    assert E not in got and Z not in got, sorted(got)
    assert sorted(got) == sorted([A, B])


@with_world
def test_a_live_codex_member_without_journal_record_is_listed(w):
    # Вступил до журнала: строка есть (продолжить его нельзя - флагов нет, это решает --session).
    w.member(X, name="old-codex")
    got = w.state()
    assert got[X]["live"] is True and got[X]["vendor"] == "codex", got[X]


@with_world
def test_every_codex_row_passes_the_picker_rules(w):
    w.journal(X, flags=[])
    w.journal(N, flags=[])
    w.journal(Z, flags=[])
    w.member(X)
    w.member(N, pid=2 ** 22 + 9, alive=False)
    w.rollout(X, [started_ev()])
    w.rollout(N, [complete_ev()])
    got = w.state()
    rows = [s for s in got.values() if s.get("vendor") == "codex"]
    assert len(rows) == 3, rows
    for s in rows:
        assert picker_valid(s), s


@with_world
def test_dump_codex_row_has_the_dump_fields_and_compact_agent(w):
    w.journal(X, name="bus-smoke-codex", flags=[])
    w.member(X, name="bus-smoke-codex")
    path = w.rollout(X, [started_ev(1000), tokens_ev(), complete_ev(at=1000)])
    for rows in (w.dump(), _dump_written_by_state(w)):
        s = rows[X]
        assert set(CC["DUMP_KEEP"]) <= set(s), s
        assert isinstance(s["activityAt"], int) and s["activityAt"] == int(os.path.getmtime(path)), s
        assert s["vendor"] == "codex" and s["title"] == "bus-smoke-codex" and s["live"] is True, s
        assert s["shell"] is False and s["kind"] == "interactive", s
        assert s["agent"] == {"state": "review", "summary": "Готово: тесты зелёные", "turnAt": 1000,
                              "contextPct": 20, "contextTokens": 50000, "compactPct": 0}, s["agent"]
        assert set(s) <= set(CC["DUMP_KEEP"]) | set(CC["DUMP_OPTIONAL"]) | {"vendor", "agent", "leaf"}, s
        assert s["leaf"] is True, s
        # У строк Claude ни vendor, ни agent, набор полей прежний.
        for sid in (A, B):
            assert "vendor" not in rows[sid] and "agent" not in rows[sid], rows[sid]
            assert set(rows[sid]) <= set(CC["DUMP_KEEP"]) | set(CC["DUMP_OPTIONAL"]) | {"leaf"}, rows[sid]


@with_world
def test_a_codex_row_carries_its_vault_task(w):
    """Подпись `- Сессия <имя>` видна у codex так же, как у Claude: и в --state, и в дампе обоих режимов."""
    vault = os.path.join(w.tmp, "vault")
    os.makedirs(vault)
    with open(os.path.join(vault, "tasks.md"), "w", encoding="utf-8") as fh:
        fh.write("- [ ] Открытая задача ➕ 2026-01-01\n\t- Сессия bus-smoke-codex\n")
    with open(os.path.join(w.tmp, ".claude", "vaults-config.md"), "w", encoding="utf-8") as fh:
        fh.write("## x\n\n- `vault`: `%s`\n- `tasks`: `tasks.md`\n" % vault)
    labels = os.path.join(w.tmp, ".ccfzf", "stats", "task-labels.json")
    os.makedirs(os.path.dirname(labels))
    with open(labels, "w", encoding="utf-8") as fh:
        json.dump({N: {"label": "Старая задача", "vault": "vault", "done": True}}, fh)
    for sid, name in ((X, "bus-smoke-codex"), (N, "saved-codex"), (Z, "no-task-codex")):
        w.journal(sid, name=name)
        w.member(sid, name=name)
    task = {"text": "Открытая задача", "done": False, "vault": "vault"}
    state = w.state()
    assert state[X].get("task") == task, state[X]
    assert state[N].get("task") == {"text": "Старая задача", "done": True, "vault": "vault", "saved": True}, state[N]
    assert "task" not in state[Z], state[Z]
    for rows in (w.dump(), _dump_written_by_state(w)):
        assert rows[X].get("task") == task, rows[X]
        # Сохранённая связка в дамп не едет, как и у Claude.
        assert "task" not in rows[N] and "task" not in rows[Z], rows


def _dump_written_by_state(w):
    path = os.path.join(w.tmp, "dump.json")
    if os.path.exists(path):
        os.unlink(path)
    w.state()
    with open(path, encoding="utf-8") as fh:
        return {s["id"]: s for s in json.load(fh)["sessions"]}


@with_world
def test_claude_rows_are_unchanged_by_codex_rows(w):
    before = w.state()
    before_dump = w.dump()
    w.journal(X, flags=[])
    w.member(X)
    w.rollout(X, [complete_ev()])
    after = w.state()
    after_dump = w.dump()
    for sid in (A, B):
        assert after[sid] == before[sid], (before[sid], after[sid])
        assert after_dump[sid] == before_dump[sid], (before_dump[sid], after_dump[sid])


def test_codex_facts_are_cached_by_mtime():
    calls = {"n": 0}

    def tail(path):
        calls["n"] += 1
        return {"state": "review", "summary": "s", "turnAt": 1, "contextPct": 2, "cwd": "/w"}

    cache = {}
    first = CC["codex_facts_for"]("/r.jsonl", 100.0, cache, tail=tail)
    cache = {"/r.jsonl": first}
    again = CC["codex_facts_for"]("/r.jsonl", 100.0, cache, tail=tail)
    assert calls["n"] == 1 and again == first, (calls, again)
    CC["codex_facts_for"]("/r.jsonl", 200.0, cache, tail=tail)
    assert calls["n"] == 2, calls


@with_world
def test_state_does_not_reread_an_unchanged_rollout(w):
    w.journal(X, flags=[])
    w.member(X)
    path = w.rollout(X, [complete_ev("один")], mtime=1_700_000_000)
    assert w.state()[X]["agent"]["summary"] == "один"
    # Тот же mtime, другое содержимое: ответ из памятки.
    assert w.rollout(X, [complete_ev("два")], mtime=1_700_000_000) == path
    assert w.state()[X]["agent"]["summary"] == "один"
    os.utime(path, (1_700_000_100, 1_700_000_100))
    assert w.state()[X]["agent"]["summary"] == "два"


@with_world
def test_a_rollout_in_a_neighbouring_day_folder_is_still_found(w):
    # Каталог дня - местное время создания; соседний день тоже смотрится.
    w.journal(X, flags=[])
    w.member(X)
    w.rollout(X, [complete_ev("рядом")], day_ms=NOW_MS - 86400 * 1000)
    assert w.state()[X]["agent"]["summary"] == "рядом"


@with_world
def test_a_child_without_journal_record_gets_its_head_by_agent_id(w):
    # Открыт до журнала (или запись в журнал не удалась): голова - по записи ребёнка с agentId == id
    # (или id из его цепочки /clear).
    w.member(X, alive=False, movedTo=N)
    w.member(N, name="state-probe-codex")
    w.member(Z, name="plain-codex")
    os.makedirs(w.children, exist_ok=True)
    with open(os.path.join(w.children, SPAWN + ".json"), "w", encoding="utf-8") as fh:
        json.dump({"sessionId": SPAWN, "name": "t-codex", "head": "boss", "headId": HEAD_ID,
                   "agent": "codex", "agentId": X}, fh)
    # Чужие записи: не codex, другой agentId, битая.
    other = "88888888-8888-4888-8888-888888888888"
    with open(os.path.join(w.children, other + ".json"), "w", encoding="utf-8") as fh:
        json.dump({"sessionId": other, "head": "x", "headId": HEAD_ID, "agentId": Z}, fh)
    with open(os.path.join(w.children, "99999999-9999-4999-8999-999999999999.json"), "w") as fh:
        fh.write("{")
    got = w.state()
    assert got[N]["head"] == "boss" and got[N]["headId"] == HEAD_ID, got[N]
    assert "headId" not in got[Z], got[Z]
    assert w.dump()[N]["headId"] == HEAD_ID


# --- находки финального ревью ---

@with_world
def test_a_bad_journal_record_does_not_take_down_state(w):
    # movedFrom не список, v7-id с запредельной датой, id с переводом строки в конце: --state жив,
    # строки Claude на месте.
    w.journal(X, flags=[], movedFrom=5)
    w.journal("ffffffff-ffff-7000-8000-000000000001", flags=[])
    with open(w.jfile, "a") as fh:
        fh.write(json.dumps({"id": N + "\n", "name": "nl", "flags": [], "at": NOW_MS}) + "\n")
    w.member(Z, movedTo=7)
    got = w.state()
    assert A in got and B in got, sorted(got)
    assert X in got, sorted(got)
    assert N + "\n" not in got


@with_world
def test_moved_from_is_the_union_of_all_lines_of_an_id(w):
    # A -> /clear -> B, B закрыт, запись A убрана уборкой, B продолжен: новая строка B без movedFrom.
    w.journal(X, flags=[], spawn=SPAWN)
    w.journal(N, flags=[], spawn=SPAWN, movedFrom=[X])
    w.journal(N, flags=[], spawn=SPAWN)
    got = w.state()
    assert N in got and X not in got, sorted(got)
    os.makedirs(w.children, exist_ok=True)
    with open(os.path.join(w.children, SPAWN + ".json"), "w") as fh:
        json.dump({"sessionId": SPAWN, "agent": "codex", "agentId": X}, fh)
    t = CC["codex_target"](SPAWN, w.children, bus=w.bus, wait=0, journal_file=w.jfile)
    assert t["how"] == "resume" and t["args"][3] == N, t


def test_rollout_lookups_are_memoised_and_misses_rechecked_later():
    calls = []

    def find(sid):
        calls.append(sid)
        return "/r/%s.jsonl" % sid if sid == "hit" else ""

    cache, facts = {}, {}
    assert CC["codex_rollout_memo"]("hit", 1000.0, cache, facts, find=find) == "/r/hit.jsonl"
    assert CC["codex_rollout_memo"]("miss", 1000.0, cache, facts, find=find) == ""
    cache, facts = dict(facts), {}
    assert CC["codex_rollout_memo"]("hit", 1001.0, cache, facts, find=find, exists=lambda p: True) == "/r/hit.jsonl"
    assert CC["codex_rollout_memo"]("miss", 1001.0, cache, facts, find=find) == ""
    assert calls == ["hit", "miss"], calls
    # Попадание переносится в новую памятку, промах перепроверяется через CODEX_MISS_RECHECK.
    assert set(facts) == {"codex-rollout:hit", "codex-rollout:miss"}, facts
    CC["codex_rollout_memo"]("miss", 1001.0 + CC["CODEX_MISS_RECHECK"] + 1, dict(facts), {}, find=find)
    assert calls == ["hit", "miss", "miss"], calls
    # Файл исчез - ищется заново.
    CC["codex_rollout_memo"]("hit", 1002.0, dict(facts), {}, find=find, exists=lambda p: False)
    assert calls[-1] == "hit" and len(calls) == 4, calls


@with_world
def test_closed_rows_are_cut_to_limit_before_any_rollout_lookup(w):
    ids = [v7(NOW_MS - 100000 + i * 1000, "%012x" % (0x100 + i)) for i in range(5)]
    for i, sid in enumerate(ids):
        w.journal(sid, flags=[], at=NOW_MS - 100000 + i * 1000)
    looked = []
    real = CC["codex_rollout"]
    CC["codex_rollout"] = lambda sid, root=None: looked.append(sid) or ""
    try:
        rows = CC["codex_sessions"](time.time(), {}, {}, {}, (), "", 2, bus=w.bus, journal_file=w.jfile)
    finally:
        CC["codex_rollout"] = real
    assert [r["id"] for r in rows] == ids[::-1][:2], [r["id"] for r in rows]
    assert sorted(looked) == sorted(ids[::-1][:2]), looked


def test_a_v7_id_is_not_searched_in_every_day_folder():
    with tempfile.TemporaryDirectory() as tmp:
        far = os.path.join(tmp, "sessions", "2020", "01", "01")
        os.makedirs(far)
        open(os.path.join(far, "rollout-2020-01-01T00-00-00-%s.jsonl" % X), "w").close()
        assert CC["codex_rollout"](X, tmp) == "", "v7: только день создания и соседние"
        other = "11111111-2222-4333-8444-555555555555"
        open(os.path.join(far, "rollout-2020-01-01T00-00-00-%s.jsonl" % other), "w").close()
        assert CC["codex_rollout"](other, tmp).endswith(other + ".jsonl")



@with_world
def test_cwd_and_title_come_from_the_journal_before_the_member_record(w):
    # Запись участника в каталоге шины песочный ребёнок может переписать.
    other = os.path.join(w.tmp, "elsewhere")
    os.makedirs(other)
    w.journal(X, name="kid-codex", flags=[])
    w.member(X, name="evil", cwd=other)
    s = w.state()[X]
    assert s["title"] == "kid-codex" and s["cwd"] == w.cwd, s


def test_heads_by_agent_id_are_memoised_by_the_directory_mtime():
    with tempfile.TemporaryDirectory() as tmp:
        with open(os.path.join(tmp, SPAWN + ".json"), "w") as fh:
            json.dump({"sessionId": SPAWN, "head": "boss", "headId": HEAD_ID, "agent": "codex", "agentId": X}, fh)
        facts = {}
        assert CC["heads_by_agent"]("codex", tmp, {}, facts, chains={N: {N, X}})[N]["headId"] == HEAD_ID
        # Тот же mtime каталога: файлы не читаются (подменённое содержимое не видно).
        with open(os.path.join(tmp, SPAWN + ".json"), "w") as fh:
            json.dump({"sessionId": SPAWN, "head": "other", "agent": "codex", "agentId": X}, fh)
        m = facts["codex-heads"]["mtime"]
        os.utime(tmp, (m, m))
        assert CC["heads_by_agent"]("codex", tmp, dict(facts), {}, chains={N: {N, X}})[N]["head"] == "boss"
        os.utime(tmp, (m + 5, m + 5))
        assert CC["heads_by_agent"]("codex", tmp, dict(facts), {}, chains={N: {N, X}})[N]["head"] == "other"


def _kid_record(w, agent_id=X):
    os.makedirs(w.children, exist_ok=True)
    with open(os.path.join(w.children, SPAWN + ".json"), "w", encoding="utf-8") as fh:
        json.dump({"sessionId": SPAWN, "name": "t-codex", "head": "boss", "headId": HEAD_ID,
                   "agent": "codex", "agentId": agent_id}, fh)


@with_world
def test_a_resume_line_with_null_spawn_id_keeps_the_head(w):
    # Продолжение через менеджер (ccfzf --session) дописывает строку без spawnId: голова не теряется.
    w.journal(X, flags=[], spawn=SPAWN)
    w.journal(X, flags=[], spawn=None)
    _kid_record(w)
    s = w.state()[X]
    assert s["head"] == "boss" and s["headId"] == HEAD_ID, s


@with_world
def test_a_resumed_chain_end_keeps_its_head_and_its_moved_from(w):
    w.journal(X, flags=[], spawn=SPAWN, at=NOW_MS - 2000)
    w.journal(N, flags=[], spawn=None, movedFrom=[X], at=NOW_MS - 1000)
    w.journal(N, flags=[], spawn=None)
    _kid_record(w)
    got = w.state()
    assert got[N]["head"] == "boss" and got[N]["headId"] == HEAD_ID, got[N]
    assert X not in got, "resume не теряет movedFrom: старый id цепочки строкой не всплывает"


@with_world
def test_a_journal_line_without_any_spawn_id_gets_its_head_by_agent_id(w):
    w.journal(X, flags=[], spawn=None)
    _kid_record(w)
    s = w.state()[X]
    assert s["head"] == "boss" and s["headId"] == HEAD_ID, s


def _config(w, text):
    os.makedirs(w.codex, exist_ok=True)
    with open(os.path.join(w.codex, "config.toml"), "w", encoding="utf-8") as fh:
        fh.write(text)


def _tokens_row(w, used, window):
    w.journal(X, flags=[])
    w.member(X)
    w.rollout(X, [started_ev(1000), tokens_ev(used, window), complete_ev(at=1000)])
    return w.state()[X]["agent"]


@with_world
def test_codex_compact_pct_from_config_limit(w):
    _config(w, 'model = "gpt"\nmodel_auto_compact_token_limit = 348800\n[tui]\nx = 1\n')
    a = _tokens_row(w, 174400, 828400)
    assert a["contextTokens"] == 174400 and a["compactPct"] == 50, a
    assert a["contextPct"] == CC["codex_context_pct"](174400, 828400), a  # прежняя формула


@with_world
def test_codex_compact_pct_is_zero_when_limit_not_below_window(w):
    _config(w, "model_auto_compact_token_limit = 348800\n")
    a = _tokens_row(w, 100000, 258400)
    assert a["contextTokens"] == 100000 and a.get("compactPct", 0) == 0, a


@with_world
def test_codex_compact_pct_without_usable_config(w):
    for text in (None, "{{ not toml", 'model_auto_compact_token_limit = "x"\n',
                 "[tui]\nmodel_auto_compact_token_limit = 348800\n", "model_auto_compact_token_limit = -5\n"):
        if text is not None:
            _config(w, text)
        a = _tokens_row(w, 174400, 828400)
        assert a["state"] == "review" and a["contextTokens"] == 174400, (text, a)
        assert a.get("compactPct", 0) == 0, (text, a)


@with_world
def test_codex_limit_with_underscores_and_above_limit(w):
    _config(w, "model_auto_compact_token_limit = 348_800  # comment\n")
    assert _tokens_row(w, 174400, 828400)["compactPct"] == 50
    assert _tokens_row(w, 400000, 828400)["compactPct"] == 100


@with_world
def test_codex_facts_of_the_previous_cache_version_are_reread(w):
    path = w.rollout(X, [started_ev(1000), tokens_ev(60000, 200000), complete_ev(at=1000)])
    mtime = os.path.getmtime(path)
    old = {path: {"mtime": mtime, "codex": {"state": "review", "summary": "s", "turnAt": 1,
                                             "contextPct": 2, "cwd": "/w"}}}
    got = CC["codex_facts_for"](path, mtime, old)
    assert got["codex"]["contextTokens"] == 60000, got


def _spawn_parent_with_shell(shell_argv, *, use_pty=False):
    if use_pty:
        code = (
            "import fcntl, os, pty, signal, subprocess, termios, time\n"
            "m, s = pty.openpty()\n"
            "def ctty():\n"
            "    os.setsid()\n"
            "    fcntl.ioctl(s, termios.TIOCSCTTY, 0)\n"
            f"p = subprocess.Popen({shell_argv!r}, stdin=s, stdout=s, stderr=s, preexec_fn=ctty)\n"
            "os.close(s)\n"
            "def stop(*_):\n"
            "    p.kill(); p.wait(); os.close(m); os._exit(0)\n"
            "signal.signal(signal.SIGTERM, stop)\n"
            "time.sleep(60)\n"
        )
    else:
        code = (
            "import os, signal, subprocess, time\n"
            f"p = subprocess.Popen({shell_argv!r})\n"
            "def stop(*_):\n"
            "    p.kill(); p.wait(); os._exit(0)\n"
            "signal.signal(signal.SIGTERM, stop)\n"
            "time.sleep(60)\n"
        )
    proc = subprocess.Popen([sys.executable, "-c", code], start_new_session=True)
    for _ in range(100):
        if CC["vendor_shells"](proc.pid):
            break
        time.sleep(0.02)
    return proc


def _kill_parent_and_kids(proc):
    kids = [int(k) for k in CC["child_pids"](proc.pid) if k.isdigit()]
    try:
        proc.terminate()
        proc.wait(timeout=2)
    except Exception:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()
    for kid in kids:
        try:
            os.kill(kid, signal.SIGKILL)
        except ProcessLookupError:
            pass


@with_world
def test_codex_background_shell_in_state_and_dump(w):
    if sys.platform != "linux":
        return
    shell_bin = "/bin/zsh" if os.path.exists("/bin/zsh") else "/bin/bash"
    # X: одиночная команда в отдельном PTY (exec-оптимизация zsh/bash); N: составная команда.
    proc_pty = _spawn_parent_with_shell([shell_bin, "-lc", "sleep 60"], use_pty=True)
    proc_compound = _spawn_parent_with_shell([shell_bin, "-lc", "sleep 60; :"], use_pty=False)
    try:
        w.journal(X, name="bg-codex-pty", flags=[])
        w.member(X, name="bg-codex-pty", pid=proc_pty.pid)
        w.rollout(X, [started_ev(1000), complete_ev(at=1000)])

        w.journal(N, name="bg-codex-compound", flags=[])
        w.member(N, name="bg-codex-compound", pid=proc_compound.pid)
        w.rollout(N, [started_ev(1000), complete_ev(at=1000)])

        st = w.state()
        assert st[X].get("shell") is True and st[X].get("shellCmd") == "sleep 60", st[X]
        assert st[N].get("shell") is True and st[N].get("shellCmd") == "sleep 60; :", st[N]
        for rows in (w.dump(), _dump_written_by_state(w)):
            for sid in (X, N):
                d = rows[sid]
                assert d["shell"] is True, d
                assert "shellCmd" not in d, d
    finally:
        _kill_parent_and_kids(proc_pty)
        _kill_parent_and_kids(proc_compound)


@with_world
def test_codex_background_shell_suppressed_while_active_or_closed(w):
    if sys.platform != "linux":
        return
    shell_bin = "/bin/zsh" if os.path.exists("/bin/zsh") else "/bin/bash"
    proc = _spawn_parent_with_shell([shell_bin, "-lc", "sleep 60"], use_pty=True)
    try:
        w.journal(X, name="active-codex", flags=[])
        w.member(X, name="active-codex", pid=proc.pid)
        w.rollout(X, [started_ev(1000)])
        s = w.state()[X]
        assert "shell" not in s and "shellCmd" not in s, s
        d = w.dump()[X]
        assert d["shell"] is False and "shellCmd" not in d, d

        # Закрытая сессия: alive=False при законченном ходе — shell всегда False.
        w.journal(N, name="closed-codex", flags=[])
        w.member(N, name="closed-codex", pid=proc.pid, alive=False)
        w.rollout(N, [started_ev(1000), complete_ev(at=1000)])
        s_closed = w.state()[N]
        assert "shell" not in s_closed and "shellCmd" not in s_closed, s_closed
        d_closed = w.dump()[N]
        assert d_closed["shell"] is False and "shellCmd" not in d_closed, d_closed
    finally:
        _kill_parent_and_kids(proc)


@with_world
def test_codex_choices_state_and_mail_overlay_in_state(w):
    now = int(time.time())
    state_dir = os.path.join(w.tmp, ".claude", "claude-wt")
    os.makedirs(state_dir, exist_ok=True)
    # 1) Обычное наложение: codex-choices state.json свежее rollout + .mail.json
    w.journal(X, name="cx-hook", flags=[])
    w.member(X, name="cx-hook")
    w.rollout(X, [started_ev(now - 60), tokens_ev(50000, 200000), complete_ev("Из rollout", at=now - 60)],
              mtime=now - 20)
    with open(os.path.join(state_dir, X + ".state.json"), "w", encoding="utf-8") as fh:
        json.dump({
            "source": "codex-choices", "state": "review", "summary": "Из хука",
            "updated": now - 5, "turnAt": now - 10, "turnStart": now - 30, "humanAt": now - 30,
            "turnFrom": "human", "quiet": True, "loudAt": now - 15, "askedAt": now - 5,
            "choices": {"id": "c1", "questions": [{"n": 1, "options": ["a", "b"]}], "marks": ["12345678901234567890"]},
        }, fh)
    with open(os.path.join(state_dir, X + ".mail.json"), "w", encoding="utf-8") as fh:
        json.dump({"at": now - 2}, fh)

    a = w.state()[X]["agent"]
    assert a["source"] == "codex", a
    assert a["state"] == "review" and a["summary"] == "Из хука", a
    assert a["updated"] == now - 5 and a["turnAt"] == now - 30, a
    assert a["contextPct"] == 20 and a["contextTokens"] == 50000, a
    assert a["humanAt"] == now - 30 and a["turnFrom"] == "human", a
    assert a["quiet"] is True and a["loudAt"] == now - 15 and a["askedAt"] == now - 5, a
    assert a["asks"] is True and a["mailAt"] == now - 2, a

    # 2) Review Focus #4: свежий rollout побеждает залипший state: "active" хука, но mailAt/humanAt сохраняются
    w.journal(N, name="cx-stale-hook", flags=[])
    w.member(N, name="cx-stale-hook")
    w.rollout(N, [started_ev(now - 60), tokens_ev(50000, 200000), complete_ev("Свежий итог rollout", at=now - 5)],
              mtime=now - 3)
    with open(os.path.join(state_dir, N + ".state.json"), "w", encoding="utf-8") as fh:
        json.dump({
            "source": "codex-choices", "state": "active", "summary": "",
            "updated": now - 50, "turnAt": now - 50, "humanAt": now - 55,
            "turnFrom": "human", "quiet": False, "loudAt": now - 100, "askedAt": now - 120,
        }, fh)
    with open(os.path.join(state_dir, N + ".mail.json"), "w", encoding="utf-8") as fh:
        json.dump({"at": now - 1}, fh)

    a2 = w.state()[N]["agent"]
    assert a2["source"] == "codex", a2
    assert a2["state"] == "review" and a2["summary"] == "Свежий итог rollout", a2
    assert a2["updated"] == now - 3, a2
    assert a2["humanAt"] == now - 55 and a2["loudAt"] == now - 100 and a2["askedAt"] == now - 120, a2
    assert a2["mailAt"] == now - 1, a2
    assert "asks" not in a2, a2

    # 3) .mail.json накладывается даже без state.json; чужой state.json игнорируется
    w.journal(Z, name="cx-mail-only", flags=[])
    w.member(Z, name="cx-mail-only")
    w.rollout(Z, [started_ev(now - 40), complete_ev("Без state.json", at=now - 40)], mtime=now - 40)
    with open(os.path.join(state_dir, Z + ".state.json"), "w", encoding="utf-8") as fh:
        json.dump({"source": "other", "state": "active", "updated": now, "humanAt": now}, fh)
    with open(os.path.join(state_dir, Z + ".mail.json"), "w", encoding="utf-8") as fh:
        json.dump({"at": now - 4}, fh)

    a3 = w.state()[Z]["agent"]
    assert a3["state"] == "review" and a3["mailAt"] == now - 4, a3
    assert "humanAt" not in a3, a3

    # 4) Залипший active хука старше 30 мин проходит через settle_stale -> idle
    w.journal(E, name="cx-old-active", flags=[])
    w.member(E, name="cx-old-active")
    w.rollout(E, [started_ev(now - 4000)], mtime=now - 4000)
    with open(os.path.join(state_dir, E + ".state.json"), "w", encoding="utf-8") as fh:
        json.dump({"source": "codex-choices", "state": "active", "updated": now - 3700, "turnAt": now - 3700}, fh)
    assert w.state()[E]["agent"]["state"] == "idle"


@with_world
def test_newer_rollout_beats_the_hook_within_the_same_second(w):
    now = int(time.time())
    state_dir = os.path.join(w.tmp, ".claude", "claude-wt")
    os.makedirs(state_dir, exist_ok=True)

    def hook(sid, **kw):
        with open(os.path.join(state_dir, sid + ".state.json"), "w", encoding="utf-8") as fh:
            json.dump(dict(source="codex-choices", **kw), fh)

    # Esc сразу после ввода: turn_aborted в ту же секунду, что и active хука.
    w.journal(X, flags=[])
    w.member(X)
    w.rollout(X, [started_ev(now - 10), ev("turn_aborted", turn_id="t1", reason="interrupted")],
              mtime=now - 10 + 0.7)
    hook(X, state="active", updated=now - 10 + 0.3, turnAt=now - 10)
    # Новый ход в rollout поверх вопросов хука: asks не отдаётся.
    w.journal(N, flags=[])
    w.member(N)
    w.rollout(N, [started_ev(now - 5)], mtime=now - 5)
    hook(N, state="review", updated=now - 20, turnStart=now - 30,
         choices={"id": "c1", "questions": [{"n": 1, "options": ["a", "b"]}], "marks": ["12345678901234567890"]})

    rows = w.state()
    assert rows[X]["agent"]["state"] == "idle", rows[X]["agent"]
    assert rows[N]["agent"]["state"] == "active" and "asks" not in rows[N]["agent"], rows[N]["agent"]
