"""Пара `.` от `claude-wt session extend` — не ход для агрегатора.

Пикер шлёт ребёнку живого проекта `.` вместо `/compact` (решения Стаса
19.12), ребёнок отвечает `.`. Для читателей этой пары нет: начало хода
(`turnAt`), «чем занята» (`doing`), состояние по транскрипту, счёт промптов и
чистота сессии у засева доски — от хода до неё. Двигается только `cacheAt`:
ответ на `.` тронул кеш, на этом держится следующий период продления.

Пару отличает строка-намерение Enter `command: "extend"` своей сессии в
~/.ccfzf/typed.jsonl (`CLAUDE_WT_TYPED_LOG`), реплика ровно `.` не раньше 5 с
до неё и не позже 120 с после. Без строки `.` — ход человека.
"""
import json
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from harness import stamp as _stamp, human as _human  # noqa: E402

CC = harness.load()

SID = "5e5e5e5e-1111-4222-8333-444444444444"
OTHER = "6f6f6f6f-1111-4222-8333-444444444444"
T0 = 1785958000
T1, T2, T3, T4, T5 = T0 + 60, T0 + 3200, T0 + 3203, T0 + 6300, T0 + 6303


def _answer(at, text="готово", read=100):
    return {"type": "assistant", "timestamp": _stamp(at),
            "message": {"role": "assistant", "stop_reason": "end_turn",
                        "content": [{"type": "text", "text": text}],
                        "usage": {"input_tokens": 3, "output_tokens": 1,
                                  "cache_read_input_tokens": read,
                                  "cache_creation_input_tokens": 0}}}


def _boundary(at):
    return {"type": "system", "subtype": "compact_boundary", "timestamp": _stamp(at),
            "content": "Conversation compacted", "compactMetadata": {"trigger": "auto"}}


class Marks:
    """typed.jsonl во временном каталоге; кеш меток ccfzf сброшен."""

    def __init__(self, *lines):
        self.tmp = tempfile.TemporaryDirectory()
        self.log = os.path.join(self.tmp.name, "typed.jsonl")
        with open(self.log, "w", encoding="utf-8") as fh:
            for sid, at, extra in lines:
                rec = {"command": "extend", "id": sid, "text": ".", "result": "sending",
                       "step": "enter", "atSec": at}
                rec.update(extra)
                fh.write(json.dumps(rec) + "\n")
        self.saved = os.environ.get("CLAUDE_WT_TYPED_LOG")

    def __enter__(self):
        os.environ["CLAUDE_WT_TYPED_LOG"] = self.log
        CC["_EXTEND_MARKS"] = None
        return self

    def __exit__(self, *exc):
        if self.saved is None:
            os.environ.pop("CLAUDE_WT_TYPED_LOG", None)
        else:
            os.environ["CLAUDE_WT_TYPED_LOG"] = self.saved
        CC["_EXTEND_MARKS"] = None
        self.tmp.cleanup()

    def write(self, records, sid=SID):
        path = os.path.join(self.tmp.name, sid + ".jsonl")
        with open(path, "w", encoding="utf-8") as fh:
            for r in records:
                fh.write(json.dumps(r, ensure_ascii=False) + "\n")
        return path


def mark(at, sid=SID, **extra):
    return (sid, at, extra)


def facts(m, records, sid=SID):
    """(doing, turn_at, agent) из tail_facts."""
    title, doing, turn_at, _docs, _entry, agent = CC["tail_facts"](m.write(records, sid))
    return doing, turn_at, agent


BEFORE = [_human(T0, "сделай X"), _answer(T1, "готово")]
PAIR = [_human(T2, "."), _answer(T3, ".")]


def test_extend_pair_moves_cache_at_only():
    with Marks(mark(T2 - 1)) as m:
        doing, turn_at, agent = facts(m, BEFORE + PAIR)
        assert doing == "готово", doing
        assert turn_at == T0, turn_at
        assert agent["state"] == "review", agent
        assert agent["cacheAt"] == T3, agent


def test_two_extend_periods():
    with Marks(mark(T2 - 1), mark(T4 - 1)) as m:
        doing, turn_at, agent = facts(m, BEFORE + PAIR + [_human(T4, "."), _answer(T5, ".")])
        assert (doing, turn_at) == ("готово", T0)
        assert agent["state"] == "review" and agent["cacheAt"] == T5, agent


def test_real_prompt_after_extend():
    with Marks(mark(T2 - 1)) as m:
        doing, turn_at, agent = facts(m, BEFORE + PAIR + [_human(T4, "сделай Y"), _answer(T5, "сделал Y")])
        assert (doing, turn_at) == ("сделал Y", T4)
        assert agent["cacheAt"] == T5


def _head(at, text="сделай Y"):
    """Письмо head через SendMessage: в транскрипте isMeta, origin peer."""
    return {"type": "user", "isMeta": True, "promptSource": "system",
            "origin": {"kind": "peer", "from": "uds:/x.sock"}, "timestamp": _stamp(at),
            "message": {"role": "user",
                        "content": '<cross-session-message from="uds:/x.sock">' + text + '</cross-session-message>'}}


def _working(at, text="работаю над Y"):
    return {"type": "assistant", "timestamp": _stamp(at),
            "message": {"role": "assistant", "stop_reason": "tool_use",
                        "content": [{"type": "text", "text": text},
                                    {"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {}}],
                        "usage": {"input_tokens": 3, "output_tokens": 1,
                                  "cache_read_input_tokens": 100, "cache_creation_input_tokens": 0}}}


def test_head_letter_after_extend_is_seen():
    # Ход ребёнка по письму head после точки — работа, а не продление.
    with Marks(mark(T2 - 1)) as m:
        doing, _turn_at, agent = facts(m, BEFORE + PAIR + [_head(T4), _working(T5)])
        assert doing == "работаю над Y", doing
        assert agent["state"] == "active", agent
        assert agent["cacheAt"] == T5, agent
    # Автосжатие посреди этой работы — как без точки: не «сжата и простаивает».
    tail = BEFORE + PAIR + [_head(T4), _working(T4 + 1), _boundary(T4 + 2)]
    with Marks() as m:
        plain = facts(m, tail)
    with Marks(mark(T2 - 1)) as m:
        doing, turn_at, agent = facts(m, tail)
        # Начало хода — прежняя реплика человека: точка ходом не была.
        assert (doing, agent) == (plain[0], plain[2]) and turn_at == T0, (doing, turn_at, agent, plain)


def test_extend_turn_with_tools_is_hidden():
    # Ребёнок без нового вступления полез в инструменты на точку — ход всё
    # равно продление: до его end_turn ничего не видно, кроме метки кеша.
    tool_result = {"type": "user", "timestamp": _stamp(T3 + 1),
                   "message": {"role": "user", "content": [
                       {"type": "tool_result", "tool_use_id": "toolu_1", "content": "ok"}]}}
    with Marks(mark(T2 - 1)) as m:
        doing, turn_at, agent = facts(m, BEFORE + [_human(T2, "."), _working(T3, "смотрю"), tool_result,
                                                    _answer(T3 + 2, ".")])
        assert (doing, turn_at) == ("готово", T0)
        assert agent["state"] == "review" and agent["cacheAt"] == T3 + 2, agent


def test_dot_without_journal_is_a_turn():
    for lines in ([], [mark(T2 - 1, sid=OTHER)], [mark(T2 - 600)], [mark(T2 - 1, command="compact")]):
        with Marks(*lines) as m:
            doing, turn_at, agent = facts(m, BEFORE + PAIR)
            assert (doing, turn_at) == (".", T2), lines
            assert agent["cacheAt"] == T3


def test_extend_after_compaction_keeps_compact_at():
    with Marks(mark(T2 - 1)) as m:
        _doing, _turn_at, agent = facts(m, BEFORE + [_boundary(T1 + 10)] + PAIR)
        assert agent["state"] == "idle", agent
        assert agent["compactAt"] == T1 + 10, agent
        assert agent["cacheAt"] == T3, agent


def test_extend_prompt_not_counted():
    with Marks(mark(T2 - 1)) as m:
        path = m.write(BEFORE + PAIR)
        count, _at = CC["count_prompts"](path, 0, 0)
        assert count == 1, count
    with Marks() as m:
        count, _at = CC["count_prompts"](m.write(BEFORE + PAIR), 0, 0)
        assert count == 2, count


def test_dock_seed_extend_keeps_fresh():
    from test_dock_skills import Tree, user, command, boundary, write_transcript, NOW, DAY, SID as DSID
    t = Tree()
    try:
        v = str(t.vault)
        T = NOW - DAY
        rows = [user(T, "u1", command("worklog"), cwd=v), boundary(T + 60, "b1", "manual"),
                user(T + 3600, "u2", ".", cwd=v), user(T + 3700, "u3", command("new-task"), cwd=v)]
        path = os.path.join(t.tmp.name, DSID + ".jsonl")
        write_transcript(path, rows)
        plain = CC["dock_seed_file"](path, t.cands(), {}, set())
        assert plain[-1]["phase"] == "done", plain
        got = CC["dock_seed_file"](path, t.cands(), {}, set(), extend={DSID: [T + 3599]})
        assert got[-1]["phase"] == "start", got
    finally:
        t.close()


# ── Сквозь --state: инвариант записи хуковой сессии ──────────────────────

def test_state_turn_at_of_hooked_session():
    import re
    with tempfile.TemporaryDirectory() as tmp:
        cwd = os.path.join(tmp, "proj")
        os.makedirs(cwd)
        d = os.path.join(tmp, ".claude", "projects", re.sub(r"[^a-zA-Z0-9]", "-", cwd))
        os.makedirs(d)
        first = {"cwd": cwd, "type": "user", "timestamp": _stamp(T0 - 5),
                 "message": {"role": "user", "content": "привет"}}
        records = [first, {"type": "custom-title", "customTitle": "t"}] + BEFORE + PAIR
        with open(os.path.join(d, SID + ".jsonl"), "w", encoding="utf-8") as fh:
            for r in records:
                fh.write(json.dumps(r, ensure_ascii=False) + "\n")
        hooks = os.path.join(tmp, ".claude", "claude-wt")
        os.makedirs(hooks)
        # Запись, какой её оставляет хук после хода продления: прежняя, quiet.
        hook = {"sessionId": SID, "state": "review", "event": "stop", "summary": "готово",
                "lastSummary": "готово", "prompt": "сделай X", "updated": T1, "loudAt": T1,
                "turnAt": T0, "humanAt": T0, "turnFrom": "human", "quiet": True}
        with open(os.path.join(hooks, SID + ".state.json"), "w", encoding="utf-8") as fh:
            json.dump(hook, fh)
        log = os.path.join(tmp, "typed.jsonl")
        with open(log, "w", encoding="utf-8") as fh:
            fh.write(json.dumps({"command": "extend", "id": SID, "result": "sending",
                                 "step": "enter", "atSec": T2 - 1}) + "\n")
        dump_path = os.path.join(tmp, "dump.json")
        env = dict(os.environ)
        env.update({"HOME": tmp, "FZF_MARKS_FILE": os.path.join(tmp, "no-marks"),
                    "CCFZF_SESSIONS_FILE": dump_path, "CCFZF_PROJECTS_FILE": "",
                    "CCFZF_WINDOWS_FILE": "", "CCFZF_FACTS_FILE": os.path.join(tmp, "facts.json"),
                    "XDG_CACHE_HOME": os.path.join(tmp, "cache"), "CLAUDE_WT_TYPED_LOG": log})
        r = subprocess.run(["bash", os.path.join(os.path.dirname(harness.__file__), "..", "ccfzf"),
                            "--state"], capture_output=True, text=True, env=env)
        assert r.returncode == 0, r.stderr
        row = next(s for s in json.loads(r.stdout)["sessions"] if s["id"] == SID)
        agent = row["agent"]
        for k in ("state", "updated", "summary", "prompt", "turnAt"):
            assert agent.get(k) == hook[k], (k, agent)
        assert agent.get("quiet") is True, agent
        assert agent.get("cacheAt") == T3, agent
        # Без строки журнала та же пара — ход: начало хода сдвигается.
        os.remove(log)
        os.remove(os.path.join(tmp, "facts.json"))
        r = subprocess.run(["bash", os.path.join(os.path.dirname(harness.__file__), "..", "ccfzf"),
                            "--state"], capture_output=True, text=True, env=env)
        row = next(s for s in json.loads(r.stdout)["sessions"] if s["id"] == SID)
        assert row["agent"]["turnAt"] == T2, row["agent"]
