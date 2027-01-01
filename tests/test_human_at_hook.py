"""wt-progress.sh: `humanAt` — время последнего промпта человека или своего head.

От него ccfzf считает «текущий ход» для строк субагентов. В отличие от
`turnAt`, его не двигают ответ субагента (`[Subagent hand-back]`), обёртки,
уведомления, письма соседей и детей. `turnFrom` при этом не меняется: ответ
субагента остаётся `human`, как был.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_quiet_hook import World, peer, HEAD_PID, OTHER_PID, CHILD_PID, IDLE_NOTICE  # noqa: F401
from test_hooks import SID, SUPPORTED

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

HANDBACK = ('Another Claude session sent a message:\n<agent-message from="a5210e11e47914834">\n'
            '[Subagent hand-back] The text below is the final report of a subagent\n</agent-message>')
BARE_HANDBACK = '[Subagent hand-back] The text below is the final report of a subagent'


def preset(w):
    """Прошлая запись: ход человека в момент 100."""
    p = w.state_dir / (SID + ".state.json")
    p.write_text(json.dumps({"sessionId": SID, "state": "idle", "turnFrom": "human",
                             "turnAt": 100, "humanAt": 100}))


def test_a_human_prompt_sets_human_at():
    w = World()
    try:
        preset(w)
        s = w.start("сделай X")
        assert s["humanAt"] > 100
        assert s["humanAt"] == s["turnAt"]
    finally:
        w.close()


def test_a_head_message_sets_human_at():
    # Сообщение head в сыром prompt начинается с <cross-session-message, а не
    # с «Another Claude session sent a message:» — его hand-back не ловит.
    w = World()
    try:
        preset(w)
        s = w.start(peer(HEAD_PID))
        assert s["humanAt"] > 100
        assert s["turnFrom"] == "head"
    finally:
        w.close()


def test_a_hand_back_keeps_human_at_and_stays_human():
    for prompt in (HANDBACK, BARE_HANDBACK, "  \n" + BARE_HANDBACK):
        w = World()
        try:
            preset(w)
            s = w.start(prompt)
            assert s["humanAt"] == 100, prompt
            assert s["turnFrom"] == "human", prompt
            assert s["turnAt"] > 100, "turnAt по-прежнему сдвигается"
        finally:
            w.close()


def test_a_bare_agent_message_keeps_human_at():
    # Из очереди ответ субагента приходит голым `<agent-message …>`: это
    # wrapper, humanAt он не двигает (вид замечен вживую 16.12).
    w = World()
    try:
        preset(w)
        s = w.start('<agent-message from="a1">\n' + BARE_HANDBACK + '\n</agent-message>')
        assert s["humanAt"] == 100
    finally:
        w.close()


def test_a_human_prompt_mentioning_another_session_still_counts():
    # «Another Claude session sent a message:» без <agent-message следом — это
    # текст человека, а не hand-back.
    w = World()
    try:
        preset(w)
        s = w.start("Another Claude session sent a message: глянь, что там")
        assert s["humanAt"] > 100
    finally:
        w.close()


def test_wrappers_notices_peers_and_children_keep_human_at():
    prompts = [
        ("<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n</task-notification>", {}),
        (IDLE_NOTICE, {}),
        (peer(OTHER_PID), {}),
        (peer(CHILD_PID), {}),
        ("отчёт", {"agent_id": "a1"}),
        ("", {}),
    ]
    for prompt, extra in prompts:
        w = World()
        try:
            preset(w)
            s = w.start(prompt, **extra)
            assert s["humanAt"] == 100, (prompt, extra)
        finally:
            w.close()


def test_human_at_survives_tool_events_and_stop():
    w = World()
    try:
        preset(w)
        at = w.start("сделай X")["humanAt"]
        assert at > 100
        assert w.hook("tool-start", hook_event_name="PreToolUse", tool_name="Bash")["humanAt"] == at
        assert w.hook("tool-done", hook_event_name="PostToolUse", tool_name="Bash")["humanAt"] == at
        assert w.stop()["humanAt"] == at
    finally:
        w.close()


def test_without_a_previous_record_human_at_is_zero():
    w = World()
    try:
        assert w.start(BARE_HANDBACK)["humanAt"] == 0
    finally:
        w.close()


def test_human_first_marks_only_the_first_prompt_of_the_session():
    w = World()
    try:
        first = w.start("сделай X")
        assert first["humanFirst"] is True
        # Прочие события переносят: конец хода, письмо соседа.
        assert w.stop()["humanFirst"] is True
        assert w.start(peer(OTHER_PID))["humanFirst"] is True
        second = w.start("ещё Y")
        assert second["humanFirst"] is False
        assert w.stop()["humanFirst"] is False
        assert w.start(peer(OTHER_PID))["humanFirst"] is False
    finally:
        w.close()


def test_human_first_stays_false_without_a_human_prompt():
    w = World()
    try:
        assert w.start(peer(OTHER_PID))["humanFirst"] is False
        preset(w)
        # Запись без поля: humanAt уже есть - следующий промпт не первый.
        assert w.start("сделай X")["humanFirst"] is False
    finally:
        w.close()


def test_user_input_at_only_moves_for_people():
    w = World()
    try:
        assert w.start(peer(HEAD_PID))["userInputAt"] == 0
        assert w.start("задача")["userInputAt"] > 0
        p = w.state_dir / (SID + ".state.json")
        p.write_text(json.dumps(dict(w.state(), userInputAt=100)))
        for prompt in (peer(HEAD_PID), peer(CHILD_PID), HANDBACK, BARE_HANDBACK,
                       IDLE_NOTICE, ".", "[claude-wt mail abc] текст", "/compact"):
            assert w.start(prompt)["userInputAt"] == 100, prompt
        for phase in ("PreCompact", "PostCompact"):
            assert w.hook("compact", hook_event_name=phase)["userInputAt"] == 100
        assert w.start("1a")["userInputAt"] > 100
    finally:
        w.close()
