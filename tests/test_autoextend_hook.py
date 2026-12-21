"""wt-progress.sh: ход от точки `claude-wt session extend` тихий.

Пикер шлёт ребёнку живого проекта `.` вместо `/compact` (решения Стаса
19.12): кеш продлевается, а запись хука не меняется — ни состояние, ни
`updated`, ни `loudAt`, ни wait.json, ни вопросы, сводка, промпт, начало хода.
Единственное поле, которое ход ставит, — `quiet: true`: звонит сам Claude Code
после хода, и менеджер глушит его только по `quiet` (требование head 19.12:
ни звонка, ни новой вспышки). Ставится, только если от этого не меняется
расчёт «просмотрено» — `quiet` уже `true` или `loudAt >= updated`.

Признак — промпт ровно `.` и строка-намерение Enter (`command: "extend"`,
`result: "sending"`, `step: "enter"`, свой id, `atSec` не старше 120 с) в
~/.ccfzf/typed.jsonl. Точка, набранная человеком, — обычный ход.
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import SID, SUPPORTED
from test_quiet_hook import World

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

OTHER_SID = "12121212-2222-4333-8444-555555555555"
IDLE = "Claude is waiting for your input"
PERMISSION = "Claude needs your permission to use Bash"
MARK = SID + ".autoextend"


class ExtendWorld(World):
    def journal(self, sid=SID, age=5, **extra):
        """Строка журнала session extend; по умолчанию — намерение Enter."""
        rec = {"at": "2026-12-19T10:00:00.123Z", "command": "extend", "id": sid,
               "text": ".", "result": "sending", "step": "enter",
               "atSec": int(time.time()) - age}
        rec.update(extra)
        p = self.home / ".ccfzf" / "typed.jsonl"
        p.parent.mkdir(parents=True, exist_ok=True)
        with p.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec) + "\n")

    def raw_hook(self, event, **stdin):
        """Прогон хука: stdout (последовательности бара) без чтения записи."""
        res = self.run("wt-progress.sh", event, stdin=self.stdin(**stdin))
        assert res.returncode == 0, res.stderr
        return res.stdout

    def dot(self, prompt="."):
        return self.raw_hook("start", hook_event_name="UserPromptSubmit", prompt=prompt)

    def end(self):
        return self.raw_hook("stop", hook_event_name="Stop")

    def tool(self, event, name="Bash", **extra):
        return self.raw_hook(event, hook_event_name="PreToolUse" if event == "tool-start" else "PostToolUse",
                             tool_name=name, tool_input=extra.pop("tool_input", {"command": "ls"}), **extra)

    def notice(self, message=IDLE):
        return self.raw_hook("attention", hook_event_name="Notification", message=message)

    def record(self):
        return json.loads((self.state_dir / (SID + ".state.json")).read_text(encoding="utf-8"))

    def write(self, o):
        (self.state_dir / (SID + ".state.json")).write_text(json.dumps(o))

    def mark(self):
        return self.state_dir / MARK


def finished(w):
    """Ход человека закончен: review, громкий; updated и loudAt в прошлом."""
    s = w.turn("сделай X")
    assert s["state"] == "review" and s["quiet"] is False, s
    o = w.record()
    o["updated"] = o["loudAt"] = o["updated"] - 3500
    o["turnAt"] = o["humanAt"] = o["turnAt"] - 3500
    w.write(o)
    return o


def extend_turn(w):
    """Полный ход продления: точка, ответ, idle-уведомление; вывод хуков."""
    w.journal()
    out = w.dot() + w.end()
    assert w.mark().exists()
    return out + w.notice()


def with_world(fn):
    w = ExtendWorld()
    try:
        return fn(w)
    finally:
        w.close()


def test_extend_turn_only_sets_quiet():
    def check(w):
        before = finished(w)
        out = extend_turn(w)
        assert w.record() == {**before, "quiet": True}
        assert not w.mark().exists()
        assert out == "", out  # ни бара, ни звонка
    with_world(check)


def test_extend_mutes_bell_of_an_unseen_loud_result():
    # Громкий review, окно не смотрели: loudAt == updated — quiet ставится,
    # просмотренность не меняется ни у пикера, ни у менеджера.
    def check(w):
        before = finished(w)
        assert before["loudAt"] == before["updated"]
        extend_turn(w)
        after = w.record()
        assert after["quiet"] is True
        for k in ("state", "updated", "loudAt", "summary", "prompt", "turnAt", "humanAt", "turnFrom"):
            assert after.get(k) == before.get(k), k
    with_world(check)


def test_extend_does_not_set_quiet_when_it_would_change_seen():
    def check(w):
        before = finished(w)
        before["loudAt"] = before["updated"] - 100
        w.write(before)
        raw = (w.state_dir / (SID + ".state.json")).read_text(encoding="utf-8")
        extend_turn(w)
        assert (w.state_dir / (SID + ".state.json")).read_text(encoding="utf-8") == raw
    with_world(check)


def test_extend_keeps_external_and_question_waits():
    for kind in ("external", "question"):
        def check(w):
            finished(w)
            w.wait(kind, "жду head")
            p = w.state_dir / (SID + ".wait.json")
            raw = p.read_text(encoding="utf-8")
            extend_turn(w)
            assert p.read_text(encoding="utf-8") == raw, kind
        with_world(check)


def test_extend_from_idle_stays_idle():
    def check(w):
        finished(w)
        w.notice()  # review → idle, как после взгляда
        before = w.record()
        assert before["state"] == "idle"
        extend_turn(w)
        assert w.record() == {**before, "quiet": True}
    with_world(check)


def test_extend_turn_with_tools_is_still_quiet():
    def check(w):
        before = finished(w)
        w.journal()
        out = w.dot() + w.tool("tool-start") + w.tool("tool-done", tool_response={"stdout": ""}) + w.end() + w.notice()
        assert w.record() == {**before, "quiet": True}
        assert out == ""
    with_world(check)


def test_subagent_prompt_during_extend_is_quiet():
    # Ребёнок ответил на точку вызовом Agent: промпт субагента (stdin с
    # agent_id) тишину не снимает.
    def check(w):
        before = finished(w)
        w.journal()
        w.dot()
        w.raw_hook("start", hook_event_name="UserPromptSubmit", prompt="найди X", agent_id="sub-1")
        w.end()
        w.notice()
        assert w.record() == {**before, "quiet": True}
    with_world(check)


def test_quiet_keeps_the_one_line_format():
    def check(w):
        finished(w)
        extend_turn(w)
        raw = (w.state_dir / (SID + ".state.json")).read_text(encoding="utf-8")
        assert raw.count("\n") <= 1, raw
    with_world(check)


def test_a_question_during_extend_is_loud():
    def ask(w):
        finished(w)
        w.journal()
        w.dot()
        w.tool("tool-start", name="AskUserQuestion",
               tool_input={"questions": [{"question": "Какой вариант?", "options": [{"label": "a"}, {"label": "b"}]}]})
        s = w.record()
        # Вопрос виден: хук пишет его как обычно (active + текст вопроса,
        # звонок — Notification, что придёт следом).
        assert s["state"] == "active" and s["question"] == "Какой вариант?", s
        assert not w.mark().exists()
    with_world(ask)

    def permission(w):
        finished(w)
        w.journal()
        w.dot()
        out = w.notice(PERMISSION)
        s = w.record()
        assert s["state"] == "question" and s["quiet"] is False, s
        assert "\\u0007" in out  # звонок вопроса
        assert not w.mark().exists()
    with_world(permission)


def test_continuation_after_extend_stop_is_written():
    # Письмо шины продолжает ход после stop без UserPromptSubmit — это новость.
    def check(w):
        before = finished(w)
        w.journal()
        w.dot()
        w.end()
        w.tool("tool-start")
        w.end()
        s = w.record()
        assert s["state"] == "review" and s["updated"] > before["updated"], s
        assert not w.mark().exists()
    with_world(check)


def test_next_real_prompt_ends_extend_mode():
    def check(w):
        finished(w)
        w.journal()
        w.dot()
        w.end()
        s = w.turn("сделай Y")
        assert s["state"] == "review" and s["turnFrom"] == "human", s
        assert s["prompt"] == "сделай Y", s
        assert s["quiet"] is False
        assert not w.mark().exists()
    with_world(check)


def test_dot_without_journal_is_a_human_turn():
    cases = [
        None,                                   # журнала нет
        {"sid": OTHER_SID},                     # чужая сессия
        {"age": 200},                           # старше 120 с
        {"command": "compact", "text": "/compact"},
        {"result": "ok"},                       # итог без намерения
        {"step": "text"},                       # намерение текста, не Enter
    ]
    for extra in cases:
        def check(w):
            before = finished(w)
            w.wait("external")
            if extra is not None:
                w.journal(**extra)
            w.dot()
            s = w.stop()
            assert s["updated"] > before["updated"], extra
            assert s["turnAt"] != before.get("turnAt"), extra
            assert not (w.state_dir / (SID + ".wait.json")).exists(), extra
            assert not w.mark().exists(), extra
        with_world(check)


def test_dot_with_surrounding_whitespace_is_still_extend():
    # Агрегатор сравнивает текст без пробелов по краям (`clean`) — хук так же.
    def check(w):
        before = finished(w)
        w.journal()
        w.dot(" .\n")
        w.end()
        w.notice()
        assert w.record() == {**before, "quiet": True}
    with_world(check)


def test_extend_prompt_must_be_exactly_a_dot():
    for prompt in ("..", ". ок", "точка."):
        def check(w):
            before = finished(w)
            w.journal()
            w.dot(prompt)
            s = w.stop()
            assert s["updated"] > before["updated"], prompt
            assert not w.mark().exists(), prompt
        with_world(check)


def test_compact_still_uses_its_own_journal_line():
    # Строка extend не делает ручной /compact автокомпактом: review → idle.
    def check(w):
        finished(w)
        w.journal()
        w.hook("compact", hook_event_name="PreCompact", trigger="manual")
        s = w.hook("compact", hook_event_name="PostCompact", trigger="manual")
        assert s["state"] == "idle", s
    with_world(check)
