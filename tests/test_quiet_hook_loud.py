"""wt-progress.sh: окно перепроверки quiet, `loudAt` и `turnAsked`.

Вторая половина test_quiet_hook.py (там `turnFrom` и сам вердикт quiet).
Под `pytest -n auto --dist worksteal` тесты расходятся по воркерам по одному.
"""
import json
import os
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import SID, SUPPORTED
from test_quiet_hook import CHILD, CHILD_PID, IDLE_NOTICE, World, peer

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None


def test_race_a_child_that_starts_late_is_still_seen():
    """Head отправил задачу последним шагом хода: start ребёнка позже stop head."""
    w = World()
    try:
        w.set_state(CHILD, "idle")
        w.start(IDLE_NOTICE)
        t = threading.Timer(0.4, w.set_state, (CHILD, "active"))
        t.start()
        try:
            s = w.stop(env={"QUIET_RECHECK_MS": "3000", "QUIET_POLL_MS": "100"})
        finally:
            t.join()
        assert s["quiet"] is True, s
    finally:
        w.close()


def test_race_window_ends_with_a_call():
    w = World()
    try:
        w.set_state(CHILD, "idle")
        w.start(IDLE_NOTICE)
        t0 = time.monotonic()
        s = w.stop(env={"QUIET_RECHECK_MS": "600", "QUIET_POLL_MS": "100"})
        took = time.monotonic() - t0
        assert s["quiet"] is False and took >= 0.5, (s, took)
    finally:
        w.close()


def test_a_human_turn_does_not_wait_for_the_race_window():
    w = World()
    try:
        w.start("сделай X")
        t0 = time.monotonic()
        w.stop(env={"QUIET_RECHECK_MS": "5000"})
        assert time.monotonic() - t0 < 2.5
    finally:
        w.close()


def test_a_child_on_a_question_is_not_work():
    w = World()
    try:
        p = w.state_dir / (CHILD + ".state.json")
        p.write_text(json.dumps({"sessionId": CHILD, "state": "active", "question": "A или B?"}))
        assert w.turn(peer(CHILD_PID))["quiet"] is False
    finally:
        w.close()


def test_no_race_wait_without_live_descendants():
    """Отчёт фонового субагента у сессии без живых детей кончается сразу."""
    for alive in (True, False):
        w = World(child_alive=alive)
        try:
            if alive:  # живых потомков нет: записи children убраны
                for f in w.kids.glob("*.json"):
                    f.unlink()
            else:
                w.set_state(CHILD, "active")  # мёртвый и залипший
            w.start("<task-notification>\n<task-id>x</task-id>\n</task-notification>")
            t0 = time.monotonic()
            s = w.stop(env={"QUIET_RECHECK_MS": "5000"})
            assert s["quiet"] is False and time.monotonic() - t0 < 2.5, alive
        finally:
            w.close()


def age(w, seconds=2):
    """Сдвинуть `updated` и `loudAt` записи SID в прошлое.

    Хук ставит отметки с точностью до секунды (`date +%s`), и проверка «тихий
    конец не сдвинул loudAt» в ту же секунду ничего не ловит: сдвинутый loudAt
    равен прежнему. Вместо ожидания новой секунды прежние отметки уходят назад.
    """
    p = w.state_dir / (SID + ".state.json")
    st = json.loads(p.read_text(encoding="utf-8"))
    for key in ("updated", "loudAt"):
        st[key] -= seconds
    p.write_text(json.dumps(st, ensure_ascii=False), encoding="utf-8")
    return st


def test_loud_at_marks_the_last_loud_end_and_survives_quiet_ones():
    w = World()
    try:
        assert w.start("сделай X").get("loudAt", 0) == 0
        loud = w.stop()
        assert loud["quiet"] is False and loud["loudAt"] == loud["updated"], loud
        w.set_state(CHILD, "active")
        was = age(w)["loudAt"]  # тихий конец в новой секунде обязан не сдвинуть loudAt
        q = w.turn(peer(CHILD_PID))
        assert q["quiet"] is True and q["loudAt"] == was and q["updated"] > q["loudAt"], q
        idle = w.hook("attention", hook_event_name="Notification", message="Claude is waiting for your input")
        assert idle["quiet"] is True and idle["loudAt"] == was, idle
        w.hook("compact", hook_event_name="PreCompact", trigger="auto")
        c = w.hook("compact", hook_event_name="PostCompact", trigger="auto")
        assert c["loudAt"] == was, c
        w.set_state(CHILD, "idle")
        was = age(w)["loudAt"]
        final = w.turn(peer(CHILD_PID))
        assert final["quiet"] is False and final["loudAt"] == final["updated"] > was, final
    finally:
        w.close()


def test_loud_at_on_failure_and_on_a_loud_idle_notice():
    w = World()
    try:
        w.start(IDLE_NOTICE)
        f = w.hook("fail", hook_event_name="StopFailure")
        assert f["loudAt"] == f["updated"] > 0, f
        w.set_state(f"{SID}", "review")  # сброс файла: без loudAt
        s = w.hook("attention", hook_event_name="Notification", message="Claude is waiting for your input")
        assert s["state"] == "idle" and s["quiet"] is False and s["loudAt"] == s["updated"] > 0, s
    finally:
        w.close()


def test_an_answered_permission_question_does_not_make_the_turn_loud():
    w = World()
    try:
        w.set_state(CHILD, "active")
        w.start(peer(CHILD_PID))
        q = w.hook("attention", hook_event_name="Notification", message="Claude needs your permission to use Bash")
        assert q["turnAsked"] is True, q
        w.hook("tool-done", hook_event_name="PostToolUse", tool_name="Bash")
        s = w.stop()
        assert s["quiet"] is True and s["turnAsked"] is True, s
        assert w.start(IDLE_NOTICE)["turnAsked"] is False, "start сбрасывает"
    finally:
        w.close()


def test_an_answered_ask_user_question_keeps_the_turn_quiet_across_compact():
    w = World()
    try:
        w.wait("external")
        w.start(IDLE_NOTICE)
        w.hook("tool-start", hook_event_name="PreToolUse", tool_name="AskUserQuestion",
               tool_input={"questions": [{"question": "A или B?"}]})
        w.hook("tool-done", hook_event_name="PostToolUse", tool_name="AskUserQuestion")
        w.hook("compact", hook_event_name="PreCompact", trigger="auto")
        c = w.hook("compact", hook_event_name="PostCompact", trigger="auto")
        assert c["turnAsked"] is True, c
        s = w.stop()
        assert s["quiet"] is True, s
    finally:
        w.close()


def mark(w, at=None):
    (w.state_dir / (SID + ".mark.json")).write_text(json.dumps({"at": int(time.time() if at is None else at)}))


def idle_notice(w):
    return w.hook("attention", hook_event_name="Notification", message="Claude is waiting for your input")


def test_a_marked_turn_is_loud_despite_an_external_wait_declared_after_the_mark():
    w = World()
    try:
        w.start("сделай X")
        w.stop()
        w.start(IDLE_NOTICE)
        mark(w)
        w.wait("external")
        was = age(w)["loudAt"]
        s = w.stop()
        assert s["quiet"] is False and s["loudAt"] == s["updated"] > was, s
        assert not (w.state_dir / (SID + ".mark.json")).exists(), "answers.py забрал"
        idle = idle_notice(w)
        assert idle["quiet"] is False and idle["loudAt"] >= s["loudAt"], idle
        # следующий ход без пометки - по прежним правилам
        was = age(w)["loudAt"]
        q = w.turn(IDLE_NOTICE)
        assert q["quiet"] is True and q["loudAt"] == was, q
        assert idle_notice(w)["quiet"] is True
    finally:
        w.close()


def test_a_marked_turn_from_a_child_is_loud_while_a_descendant_works():
    w = World()
    try:
        w.set_state(CHILD, "active")
        w.start(peer(CHILD_PID))
        mark(w)
        s = w.stop()
        assert s["quiet"] is False and s["loudAt"] == s["updated"], s
        assert idle_notice(w)["quiet"] is False
    finally:
        w.close()


def test_a_second_stop_of_a_marked_turn_stays_loud():
    w = World()
    try:
        w.wait("external")
        w.start(IDLE_NOTICE)
        mark(w)
        assert w.stop()["quiet"] is False
        s = w.hook("stop", hook_event_name="Stop", stop_hook_active=True)
        assert s["quiet"] is False, s
    finally:
        w.close()


def test_a_mark_older_than_the_turn_changes_nothing():
    w = World()
    try:
        w.wait("external")
        w.start(IDLE_NOTICE)
        mark(w, at=time.time() - 3600)
        s = w.stop()
        assert s["quiet"] is True and s.get("loudAt", 0) == 0, s
        assert idle_notice(w)["quiet"] is True
    finally:
        w.close()


def test_state_dir_override():
    w = World()
    try:
        alt = w.root / "alt"
        res = w.run("wt-progress.sh", "start", stdin=w.stdin(hook_event_name="UserPromptSubmit", prompt="hi"),
                    env={"CLAUDE_WT_STATE_DIR": str(alt)})
        assert res.returncode == 0, res.stderr
        assert json.loads((alt / (SID + ".state.json")).read_text())["turnFrom"] == "human"
        assert not (w.state_dir / (SID + ".state.json")).exists()
    finally:
        w.close()
