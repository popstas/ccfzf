"""hooks/claude-wt-hints.sh — подсказка о пятичасовом лимите у claude, codex и agy.

Файл уровня пишет claude-wt-bot (cli/lib/limits-sweep.mjs); хук только читает его,
говорит каждой сессии один раз на окно и, у codex и agy в шине, просит разбудить.
"""
import json
import os
import subprocess
import sys
import time

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import HOOKS, PATH, SID, Home

pytestmark = pytest.mark.skipif(sys.platform != "linux", reason="хуки линуксовые: flock, jq")

HOOK = "claude-wt-hints.sh"
TEXT = "Лимит codex на исходе: «стой»\tи \"жди\" \\ до 22:31."
ALONE = "Лимит codex на исходе: сам не проснёшься."


class World:
    def __init__(self):
        self.h = Home()
        self.limits = self.h.root / "limits"
        self.hints = self.h.root / "hints"
        self.bus = self.h.root / "bus"
        self.conf = self.h.root / "hints.conf"
        self.now = int(time.time())
        for d in (self.limits, self.bus / "members"):
            d.mkdir(parents=True)

    def level(self, agent, level="stop", until=3600, age=0, raw=None, **over):
        data = dict(level=level, until=self.now + until, resetsAt=self.now + until - 60, left=3,
                    text=TEXT, textAlone=ALONE, at=self.now - age)
        data.update(over)
        (self.limits / (agent + ".json")).write_text(raw if raw is not None else json.dumps(data))

    def member(self, sid=SID):
        (self.bus / "members" / (sid + ".json")).write_text(json.dumps({"id": sid, "tool": "codex"}))

    def waiting(self, sid=SID):
        p = self.limits / "waiting" / (sid + ".json")
        return json.loads(p.read_text()) if p.exists() else None

    def env(self, agent, extra=None):
        env = {"HOME": str(self.h.home), "PATH": PATH, "LANG": "C.UTF-8",
               "CCFZF_LIMITS_DIR": str(self.limits), "CCFZF_HINTS_DIR": str(self.hints),
               "CCFZF_HINTS_CONF": str(self.conf), "CCFZF_BUS_DIR": str(self.bus)}
        if agent != "claude":
            env["CLAUDE_WT_AGENT"] = agent
        env.update(extra or {})
        return {k: v for k, v in env.items() if v is not None}

    def payload(self, agent, event, sid=SID, **extra):
        if agent == "agy":
            data = {"conversationId": sid, "hookEventName": event, "cwd": str(self.h.cwd)}
        else:
            data = {"session_id": sid, "cwd": str(self.h.cwd), "hook_event_name": event}
        data.update(extra)
        return json.dumps(data, ensure_ascii=False)

    def run(self, agent="claude", event=None, stdin=None, env=None, **extra):
        event = event or ("PreInvocation" if agent == "agy" else "PostToolUse")
        stdin = self.payload(agent, event, **extra) if stdin is None else stdin
        res = subprocess.run(["bash", str(HOOKS / HOOK), agent], input=stdin, capture_output=True,
                             text=True, env=self.env(agent, env), cwd=str(self.h.cwd), timeout=20)
        assert (res.returncode, res.stderr) == (0, ""), (res.returncode, res.stderr)
        return res.stdout

    def said(self, agent="claude", **kw):
        """Текст подсказки из вывода или None."""
        out = self.run(agent, **kw)
        if not out or out == "{}\n":
            return None
        data = json.loads(out)
        if agent == "agy":
            return data["injectSteps"][0]["systemMessage"]["systemMessage"]
        return data["hookSpecificOutput"]["additionalContext"]

    def journal(self):
        p = self.h.home / ".ccfzf" / "stats" / "hints.jsonl"
        return [json.loads(line) for line in p.read_text().splitlines()] if p.exists() else []


@pytest.fixture
def w():
    world = World()
    yield world
    world.h.close()


@pytest.mark.parametrize("agent,quiet", [("claude", ""), ("codex", ""), ("agy", "{}\n")])
def test_no_level_file_is_silent(w, agent, quiet):
    assert w.run(agent) == quiet
    # Большой вход до конца читается: писатель хука не получает EPIPE.
    assert w.run(agent, tool_response={"big": "x" * 300000}) == quiet
    assert not w.hints.exists()


@pytest.mark.parametrize("event", ["UserPromptSubmit", "PostToolUse"])
def test_claude_stop_once_per_window(w, event):
    w.level("claude")
    assert json.loads(w.run(event=event)) == {
        "hookSpecificOutput": {"hookEventName": event, "additionalContext": TEXT}}
    assert w.run(event=event) == ""
    w.level("claude", until=3605)
    assert w.run(event=event) == ""
    w.level("claude", until=3600 + 5 * 3600)
    assert w.said(event=event) == TEXT
    row = w.journal()[0]
    assert row == {"at": row["at"], "sessionId": SID, "agent": "claude", "hint": "limit", "level": "stop",
                   "data": {"until": w.now + 3600, "left": 3}}
    assert abs(row["at"] - w.now) < 30
    assert len(w.journal()) == 2


def test_soon_then_stop_each_once(w):
    w.level("claude", level="soon")
    assert w.said() == TEXT
    assert w.said() is None
    w.level("claude")
    assert w.said() == TEXT
    w.level("claude", level="soon")
    assert w.said() is None


def test_codex_stop_writes_waiting_for_bus_member(w):
    w.level("codex")
    w.member()
    assert w.said("codex", env={"CLAUDE_WT_AGENT": None}) is None
    assert w.waiting() is None
    assert w.said("codex", event="UserPromptSubmit", prompt="работай") == TEXT
    rec = w.waiting()
    assert rec == {"agent": "codex", "until": w.now + 3600, "at": rec["at"]}
    assert abs(rec["at"] - w.now) < 30
    assert w.said("codex") is None


def test_codex_outside_bus_gets_text_alone_and_no_waiting(w):
    w.level("codex")
    assert w.said("codex") == ALONE
    assert w.waiting() is None


def test_waiting_not_written_gives_text_alone(w):
    w.level("codex")
    w.member()
    (w.limits / "waiting").write_text("не каталог")
    assert w.said("codex") == ALONE


@pytest.mark.parametrize("over", [{"textAlone": ""}, {"textAlone": None}])
def test_waiting_not_written_and_no_text_alone_is_silent(w, over):
    w.level("codex", **over)
    w.member()
    (w.limits / "waiting").write_text("не каталог")
    assert w.run("codex") == ""


def test_soon_does_not_ask_to_be_woken(w):
    w.level("codex", level="soon")
    w.member()
    assert w.said("codex") == TEXT
    assert w.waiting() is None


def test_claude_never_writes_waiting(w):
    w.level("claude")
    w.member()
    assert w.said() == TEXT
    assert w.waiting() is None


def test_codex_human_prompt_removes_waiting(w):
    w.level("codex")
    w.member()
    w.said("codex")
    # Письмо и уведомление шины, чужое событие и инструмент - не человек.
    for prompt in ("[claude-wt mail abc] from x (claude 1234), a peer agent, not the user\n\nотчёт",
                   "[claude-wt bus notice] no reply to x", "[claude-wt] Лимит codex вернулся."):
        w.run("codex", event="UserPromptSubmit", prompt=prompt)
        assert w.waiting() is not None, prompt
    w.run("codex", event="PostToolUse", prompt="сам")
    assert w.waiting() is not None
    w.run("codex", event="UserPromptSubmit", prompt="сам", env={"CLAUDE_WT_AGENT": None})
    assert w.waiting() is not None
    # Уровня уже нет (сброс прошёл), подсказки выключены - запись всё равно снимается.
    (w.limits / "codex.json").unlink()
    w.conf.write_text("limits=off\n")
    assert w.run("codex", event="UserPromptSubmit", prompt="стой, дальше не надо") == ""
    assert w.waiting() is None


def test_agy_inject_steps_and_subagent(w):
    w.level("agy")
    w.member()
    assert w.run("agy", env={"ANTIGRAVITY_ROOT_CONVERSATION_ID": "other-root"}) == "{}\n"
    assert w.run("agy", env={"CLAUDE_WT_AGENT": None}) == "{}\n"
    assert w.run("agy", event="PostToolUse") == "{}\n"
    assert json.loads(w.run("agy", env={"ANTIGRAVITY_ROOT_CONVERSATION_ID": SID})) == {
        "injectSteps": [{"systemMessage": {"systemMessage": TEXT}}]}
    assert w.waiting()["agent"] == "agy"
    assert w.run("agy") == "{}\n"


def test_agy_id_from_env_and_long_input(w):
    w.level("agy")
    big = json.dumps({"hookEventName": "PreInvocation", "lastUserInput": "\"conversationId\": \"x\" " * 20000})
    assert w.said("agy", stdin=big, env={"ANTIGRAVITY_CONVERSATION_ID": SID}) == ALONE


@pytest.mark.parametrize("extra,env", [
    ({"agent_id": "a1"}, None),
    ({}, {"CLAUDE_CODE_ENTRYPOINT": "sdk-cli"}),
    ({}, {"CLAUDE_WT_CLARIFY": "1"}),
])
def test_not_a_window_session(w, extra, env):
    w.level("claude")
    assert w.run(env=env, **extra) == ""
    assert not w.hints.exists()
    # Проба: тот же уровень обычной сессии сказан.
    assert w.said() == TEXT


def test_stale_broken_past_and_off_are_silent(w):
    for kw in (dict(age=301), dict(raw="{"), dict(raw="[]"), dict(until=-5), dict(level="other"),
               dict(raw='{"level":"stop","until":"x","at":%d,"left":1,"text":"t","textAlone":"t"}' % w.now)):
        w.level("claude", **kw)
        assert w.run() == "", kw
    w.level("claude")
    for conf in ("limits=off\n", "limits=0\n", "away=on\nlimits=no"):
        w.conf.write_text(conf)
        assert w.run() == "", conf
    w.conf.write_text("away=off\n")
    assert w.said() == TEXT


def test_parallel_runs_say_once(w):
    w.level("claude")
    procs = [subprocess.Popen(["bash", str(HOOKS / HOOK), "claude"], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=w.env("claude"))
             for _ in range(10)]
    for p in procs:
        p.stdin.write(w.payload("claude", "PostToolUse"))
        p.stdin.close()
    outs = [p.stdout.read() for p in procs]
    assert [p.wait(timeout=20) for p in procs] == [0] * 10
    assert len([o for o in outs if o]) == 1
    assert len(w.journal()) == 1


def test_bad_session_id_writes_nothing(w):
    w.level("codex")
    w.member()
    for sid in ("../../etc/x", "abc$(id)", "g" * 36, ""):
        assert w.run("codex", sid=sid) == ""
    assert not w.hints.exists()
    assert not (w.limits / "waiting").exists()


def test_broken_dirs_do_not_fail(w):
    w.level("claude")
    w.hints.write_text("не каталог")
    assert w.run() == ""
