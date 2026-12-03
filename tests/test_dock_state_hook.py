"""wt-progress.sh: поля для доски StreamDock — `freeQuestion`, `apiError`, `fresh`.

`freeQuestion` — ответ спрашивает без вариантов (free_question в choices.py),
живёт по правилам `choices`. `apiError` — ход оборвался ошибкой API
(StopFailure), снимает новый промпт. `fresh` — после старта, /clear или
ручного /compact не было хода человека или своего head; новую сессию пишет
SessionStart через claude-wt-agent-state.sh.
"""
import json
import os
import shutil
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import HOOKS, SID, SUPPORTED
from test_autocompact_hook import CompactWorld, finished
from test_quiet_hook import HEAD_PID, IDLE_NOTICE, World, peer

sys.path.insert(0, str(HOOKS))
import choices as C  # noqa: E402

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

ASK = "1. Выкатываем сегодня или ждём завтра?\n- a) да\n- b) нет"
FREE = "Тесты зелёные, ветка запушена.\n\nМержим PR?"


def stop(w, answer):
    return w.hook("stop", hook_event_name="Stop", last_assistant_message=answer)


def fail(w):
    return w.hook("fail", hook_event_name="StopFailure", error="server_error")


# ---- free_question (choices.py) ----

def test_free_question_rule():
    yes = [
        "Готово.\n\nМержим PR?",
        "Готово.\n\n**Одобряете — начинаю?**",
        "Сделал.\n\nГодится — или что-то поправить?",
        "Ок?  \n",
        "Список:\n- раз\n- два\n\nЗакрыть задачу через `/close-task`?",
    ]
    no = [
        "Готово, ветка запушена.",
        "Какой вариант берём?",
        "Готово.\n\nЧто здесь неверно или упущено?",
        "Where should it go?",
        "Годится? Если да — пишу спеку.",
        "Сообщение для Бояны:\n\n**Dobar dan. Koja je tačna adresa?**",
        "Текст письма:\n\n«Можно прийти завтра?»",
        "> Можно прийти завтра?",
        "Запусти так?\n\n```\nmake test\n```",
        "",
    ]
    for t in yes:
        assert C.free_question(t), t
    for t in no:
        assert not C.free_question(t), t


def test_choices_py_free_flag_prints_two_lines():
    import subprocess
    run = lambda text, *a: subprocess.run(
        [sys.executable, "-I", str(HOOKS / "choices.py"), *a], input=text,
        capture_output=True, text=True).stdout.splitlines()
    assert run(FREE) == ["null"], "без --free — одна строка, как раньше"
    assert run(FREE, "--free") == ["null", "true"]
    assert run(ASK, "--free")[1] == "false", "при вопросах с вариантами — их кнопки"


# ---- freeQuestion в state.json ----

def test_free_question_on_stop_and_cleared_by_human_prompt():
    w = World()
    try:
        w.start("что дальше?")
        st = stop(w, FREE)
        assert st["freeQuestion"] is True and st["choices"] is None, st
        assert w.hook("attention", hook_event_name="Notification",
                      message="Claude is waiting for your input")["freeQuestion"] is True
        assert w.start("да")["freeQuestion"] is False
        assert stop(w, "Смержил.")["freeQuestion"] is False
    finally:
        w.close()


def test_free_question_false_with_choices_and_on_plain_answer():
    w = World()
    try:
        w.start("что дальше?")
        assert stop(w, ASK)["freeQuestion"] is False
        w.start("1a")
        assert stop(w, "Выкатил.")["freeQuestion"] is False
    finally:
        w.close()


def test_free_question_survives_external_turn_like_choices():
    w = World()
    try:
        w.start("что дальше?")
        stop(w, FREE)
        assert w.start(IDLE_NOTICE)["freeQuestion"] is True
        assert stop(w, "Принял.")["freeQuestion"] is True
        # Ход своего head — ответ: вопрос снят.
        assert w.start(peer(HEAD_PID))["freeQuestion"] is False
    finally:
        w.close()


def test_fail_clears_free_question():
    w = World()
    try:
        w.start("что дальше?")
        stop(w, FREE)
        w.start(IDLE_NOTICE)
        assert fail(w)["freeQuestion"] is False
    finally:
        w.close()


# ---- apiError ----

def test_api_error_set_by_fail_and_cleared_by_next_prompt():
    w = World()
    try:
        w.start("сделай X")
        assert w.hook("tool-start", hook_event_name="PreToolUse", tool_name="Bash")["apiError"] is False
        st = fail(w)
        assert st["apiError"] is True and st["state"] == "review", st
        assert w.hook("attention", hook_event_name="Notification",
                      message="Claude is waiting for your input")["apiError"] is True
        # «continue» после лимита — обычный промпт человека, и он снимает.
        assert w.start("continue")["apiError"] is False
    finally:
        w.close()


def test_api_error_cleared_by_any_prompt_and_by_stop():
    w = World()
    try:
        w.start("сделай X")
        fail(w)
        assert w.start(IDLE_NOTICE)["apiError"] is False
        fail(w)
        assert stop(w, "Готово.")["apiError"] is False
    finally:
        w.close()


# ---- fresh ----

def session_start(w, source="startup", env=None, script_dir=None):
    script = (script_dir or HOOKS) / "claude-wt-agent-state.sh"
    res = w.run_script(script, "session",
                       stdin=w.stdin(hook_event_name="SessionStart", source=source), env=env)
    assert res.returncode == 0, res.stderr
    assert res.stdout == "", "SessionStart этого хука молчит"
    return res


def _run_script(self, path, *args, stdin="", env=None, timeout=15):
    import subprocess
    from test_hooks import PATH
    full = {"HOME": str(self.home), "PATH": PATH, "LANG": "C.UTF-8"}
    full.update(env or {})
    return subprocess.run(["bash", str(path)] + list(args), input=stdin,
                          capture_output=True, text=True, env=full,
                          cwd=str(self.cwd), timeout=timeout)


World.run_script = _run_script


def state_file(w):
    return w.state_dir / (SID + ".state.json")


def test_new_session_is_fresh_idle_and_not_unseen():
    for source in ("startup", "clear"):
        w = World()
        try:
            session_start(w, source)
            st = w.state()
            assert st["fresh"] is True and st["state"] == "idle", (source, st)
            assert st["event"] == "session" and st["updated"] == 0, st
            assert st["loudAt"] == 0 and st["quiet"] is False, st
            assert (w.state_dir / (SID + ".meta.json")).exists(), "meta — как раньше"
        finally:
            w.close()


def test_resume_and_compact_session_start_write_nothing():
    for source in ("resume", "compact"):
        w = World()
        try:
            session_start(w, source)
            assert not state_file(w).exists(), source
        finally:
            w.close()


def test_session_start_does_not_overwrite_existing_state():
    w = World()
    try:
        w.start("сделай X")
        before = w.state()
        session_start(w, "startup")
        assert w.state() == before
    finally:
        w.close()


def test_human_or_head_prompt_ends_freshness_external_does_not():
    w = World()
    try:
        session_start(w)
        assert w.start(IDLE_NOTICE)["fresh"] is True
        assert w.hook("tool-start", hook_event_name="PreToolUse", tool_name="Bash")["fresh"] is True
        assert stop(w, "Принял.")["fresh"] is True
        assert w.start(peer(HEAD_PID))["fresh"] is False, "ход своего head — тоже ход"
    finally:
        w.close()
    w = World()
    try:
        session_start(w)
        assert w.start("сделай X")["fresh"] is False
        assert stop(w, "Готово.")["fresh"] is False
    finally:
        w.close()


def test_manual_compact_after_work_makes_session_fresh():
    w = CompactWorld()
    try:
        finished(w)
        st = w.compact()
        assert st["fresh"] is True and st["state"] == "idle", st
        assert w.start("новая задача")["fresh"] is False
    finally:
        w.close()


def test_auto_compact_mid_turn_is_not_fresh():
    w = CompactWorld()
    try:
        w.start("сделай X")
        w.hook("compact", hook_event_name="PreCompact", trigger="auto")
        st = w.hook("compact", hook_event_name="PostCompact", trigger="auto")
        assert st["fresh"] is False, st
        assert stop(w, "Готово.")["fresh"] is False
    finally:
        w.close()


def test_auto_compact_after_turn_is_not_fresh():
    w = CompactWorld()
    try:
        finished(w)
        w.hook("compact", hook_event_name="PreCompact", trigger="auto")
        assert w.hook("compact", hook_event_name="PostCompact", trigger="auto")["fresh"] is False
    finally:
        w.close()


def test_picker_autocompact_is_not_fresh():
    w = CompactWorld()
    try:
        finished(w)
        w.journal()
        assert w.compact()["fresh"] is False
    finally:
        w.close()


def test_agent_state_without_wt_progress_works_as_before():
    w = World()
    try:
        alone = w.root / "alone"
        alone.mkdir()
        shutil.copy(str(HOOKS / "claude-wt-agent-state.sh"), str(alone))
        session_start(w, script_dir=alone)
        assert (w.state_dir / (SID + ".meta.json")).exists()
        assert not state_file(w).exists()
    finally:
        w.close()


def test_hanging_or_failing_wt_progress_does_not_break_agent_state():
    for body in ("sleep 30", "echo boom >&2; exit 7"):
        w = World()
        try:
            d = w.root / "stub"
            d.mkdir()
            shutil.copy(str(HOOKS / "claude-wt-agent-state.sh"), str(d))
            (d / "wt-progress.sh").write_text("cat >/dev/null\n%s\n" % body)
            t0 = time.time()
            session_start(w, script_dir=d)
            assert time.time() - t0 < 6, body
            assert (w.state_dir / (SID + ".meta.json")).exists(), body
        finally:
            w.close()


def test_old_record_without_fields_reads_as_false():
    w = World()
    try:
        state_file(w).write_text(json.dumps({"sessionId": SID, "state": "review"}))
        st = w.hook("attention", hook_event_name="Notification",
                    message="Claude is waiting for your input")
        assert (st["fresh"], st["apiError"], st["freeQuestion"]) == (False, False, False), st
    finally:
        w.close()
