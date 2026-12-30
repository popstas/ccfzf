"""wt-progress.sh и просьба отложить сессию (`claude-wt session snooze`, `<id>.snooze.json`).

Ход, в котором сессия себя отложила, кончается тихо: громкий конец (`loudAt`) разбудил бы её в пикере
тут же. Новый вопрос ответа оставляет ход громким. Файл стирает только промпт человека.
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_autoextend_hook import ExtendWorld
from test_hooks import SID, SUPPORTED
from test_quiet_hook import CHILD_PID, HEAD_PID, IDLE_NOTICE, OTHER_PID, World, peer

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

ANSWER = "Отложил сессию, напомню в срок."
CHOICES = "Отложил сессию до срока, но сначала один вопрос по выкатке.\n\n**1.** Мержить?\n- a) Да (рекомендую)\n- b) Нет"
FREE = "Отложил. Напомнить ещё и про отчёт?"
NOTIFICATION = "<task-notification>\n<task-id>x</task-id>\n</task-notification>"


def path(w):
    return w.state_dir / (SID + ".snooze.json")


def snooze(w, until=2400, at=None):
    """Просьба, как её пишет CLI: `until` - секунд от сейчас, `None` - снята."""
    now = int(time.time())
    path(w).write_text(json.dumps({"sessionId": SID, "until": 0 if until is None else now + until,
                                   "at": now if at is None else at, "setBy": SID}))


def stop(w, answer=ANSWER, env=None):
    return w.hook("stop", env=env, hook_event_name="Stop", last_assistant_message=answer)


def idle(w):
    return w.hook("attention", hook_event_name="Notification", message="Claude is waiting for your input")


def turn(w, prompt="напомни через 40 минут", answer=ANSWER, request=2400, at=None):
    w.start(prompt)
    if request != "none":
        snooze(w, request, at=at)
    return stop(w, answer)


def check(fn):
    w = World()
    try:
        fn(w)
    finally:
        w.close()


def test_the_turn_that_snoozed_ends_quiet_and_so_does_the_idle_notice():
    def body(w):
        s = turn(w)
        assert s["quiet"] is True and s.get("loudAt", 0) == 0, s
        i = idle(w)
        assert i["quiet"] is True and i.get("loudAt", 0) == 0, i
    check(body)


def test_a_snoozed_turn_is_quiet_despite_mark_important():
    def body(w):
        w.start("сделай X")
        (w.state_dir / (SID + ".mark.json")).write_text(json.dumps({"at": int(time.time())}))
        snooze(w)
        s = stop(w)
        assert s["quiet"] is True and s.get("loudAt", 0) == 0, s
        assert not (w.state_dir / (SID + ".mark.json")).exists(), "answers.py забрал"
        assert idle(w)["quiet"] is True
    check(body)


def test_a_new_question_keeps_the_turn_loud():
    for answer in (CHOICES, FREE):
        def body(w):
            s = turn(w, answer=answer)
            assert s["quiet"] is False and s["loudAt"] == s["updated"], (answer, s)
            assert idle(w)["quiet"] is False, answer
        check(body)


def test_an_unparsed_answer_is_loud():
    """Есть ли в ответе вопрос, неизвестно - зовём."""
    def body(w):
        w.start("сделай X")
        snooze(w)
        assert stop(w, env={"CHOICES_PY": "/nonexistent/choices.py"})["quiet"] is False
    check(body)


def test_no_request_cleared_expired_stale_or_broken_stays_loud():
    for request, at in (("none", None), (None, None), (-1, None), (2400, 1)):
        def body(w):
            assert turn(w, request=request, at=at)["quiet"] is False, (request, at)
        check(body)

    def broken(w):
        w.start("сделай X")
        path(w).write_text("{broken")
        assert stop(w)["quiet"] is False
    check(broken)


def test_a_failed_turn_and_a_permission_request_stay_loud():
    def body(w):
        w.start("сделай X")
        snooze(w)
        asked = w.hook("attention", hook_event_name="Notification", message="Claude needs your permission")
        assert asked["state"] == "question" and asked["quiet"] is False, asked
        s = w.hook("fail", hook_event_name="StopFailure")
        assert s["quiet"] is False and s["loudAt"] == s["updated"], s
    check(body)


def test_a_background_report_after_the_snoozed_turn_is_loud():
    """`<task-notification>` не двигает turnAt, а просьба принадлежит прошлому ходу."""
    def body(w):
        assert turn(w)["quiet"] is True
        w.start(NOTIFICATION)
        assert stop(w, "CI зелёный.")["quiet"] is False
        assert path(w).exists(), "просьбу стирает только человек"
    check(body)


def test_a_background_report_in_the_middle_of_the_turn_keeps_it_quiet():
    def body(w):
        w.start("напомни через 40 минут")
        snooze(w)
        w.start(NOTIFICATION)
        assert stop(w)["quiet"] is True
    check(body)


def test_a_later_turn_of_another_origin_is_not_quieted_by_the_old_request():
    def body(w):
        assert turn(w)["quiet"] is True
        snooze(w, at=int(time.time()) - 5)
        w.start(peer(OTHER_PID))
        assert stop(w, "Принял.")["quiet"] is False
    check(body)


def test_only_a_human_prompt_removes_the_request():
    def body(w):
        for prompt in (peer(HEAD_PID), peer(CHILD_PID), peer(OTHER_PID), IDLE_NOTICE, NOTIFICATION,
                       "[Subagent hand-back] готово",
                       'Another Claude session sent a message:\n<agent-message from="a">\nx\n</agent-message>'):
            snooze(w)
            w.start(prompt)
            assert path(w).exists(), prompt
            stop(w)
        w.start("привет")
        assert not path(w).exists()
    check(body)


def test_the_cache_extension_dot_keeps_the_request_and_does_not_ring():
    """Точка `claude-wt session extend` поглощается целиком: ни стирания просьбы, ни громкого хода."""
    w = ExtendWorld()
    try:
        assert turn(w)["quiet"] is True
        before, request = w.record(), path(w).read_text()
        w.journal()
        w.dot()
        w.end()
        w.notice()
        assert w.record() == before, w.record()
        assert path(w).read_text() == request
    finally:
        w.close()


def test_a_background_report_without_a_request_creates_no_file():
    def body(w):
        turn(w, request="none")
        w.start(NOTIFICATION)
        assert not path(w).exists()
        assert not list(w.state_dir.glob(SID + ".snooze*"))
    check(body)


def test_a_turn_started_without_a_prompt_after_the_snoozed_one_is_loud():
    """Пробуждение письмом (asyncRewake) не шлёт UserPromptSubmit: turnAt остаётся от отложенного хода."""
    for tools in (False, True):
        def body(w):
            assert turn(w)["quiet"] is True
            if tools:
                w.hook("tool-start", hook_event_name="PreToolUse", tool_name="Bash")
                w.hook("tool-done", hook_event_name="PostToolUse", tool_name="Bash")
            s = stop(w, "PR смержен, выкатка прошла.")
            assert s["quiet"] is False and s["loudAt"] == s["updated"], (tools, s)
            assert idle(w)["quiet"] is False, tools
        check(body)


def test_a_second_request_in_a_turn_woken_by_mail_quiets_it():
    def body(w):
        turn(w)
        w.hook("tool-start", hook_event_name="PreToolUse", tool_name="Bash")
        snooze(w)
        assert stop(w)["quiet"] is True
    check(body)


def test_tools_of_the_turn_and_of_a_background_subagent_keep_it_quiet():
    def body(w):
        w.start("напомни через 40 минут")
        w.hook("tool-start", hook_event_name="PreToolUse", tool_name="Bash")
        snooze(w)
        w.hook("tool-done", hook_event_name="PostToolUse", tool_name="Bash")
        assert stop(w)["quiet"] is True
        w.hook("tool-start", hook_event_name="PreToolUse", tool_name="Bash", agent_id="a1")
        assert "turnOver" not in json.loads(path(w).read_text())
    check(body)
