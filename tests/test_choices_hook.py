"""wt-progress.sh: вопросы для доски (`choices`) переживают ход, начатый извне.

Уведомление харнесса, сосед или ребёнок будят сессию, она отвечает им, и раньше
этот ответ без вопросов стирал кнопки доски, хотя вопросы человеку остались
неотвеченными на экране. Теперь ход извне держит прежние `choices` (тот же
`id`, менеджер продолжает серию с того же шага), пока ответ не принесёт новые
вопросы. Человек и свой head сами отвечают на вопросы — после их хода старые
не держим. Запуск: python3 tests/test_choices_hook.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import SUPPORTED
from test_quiet_hook import CHILD_PID, HEAD_PID, IDLE_NOTICE, OTHER_PID, World, peer

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

ASK = "1. Выкатываем сегодня или ждём завтра?\n- a) да\n- b) нет"
ASK2 = "2. Мержим PR или ещё ревью?\n- a) мержим\n- b) ревью\n- c) отложить"
IDLE = "Claude is waiting for your input"

# Происхождение хода → (промпт, лишние поля stdin).
EXTERNAL = {
    "notice": (IDLE_NOTICE, {}),
    "peer": (peer(OTHER_PID), {}),
    "child": (peer(CHILD_PID), {}),
    "wrapper": ("<task-notification>готово</task-notification>", {}),
    "subagent": ("сделай X", {"agent_id": "a1b2"}),
}
ANSWERERS = {
    "human": ("1a", {}),
    "head": (peer(HEAD_PID), {}),
}


def stop(w, answer, env=None):
    return w.hook("stop", env=env, hook_event_name="Stop", last_assistant_message=answer)


def asked(w):
    """Ход человека, кончившийся вопросами; возвращает их `choices`."""
    w.start("что дальше?")
    choices = stop(w, ASK)["choices"]
    assert choices and choices["questions"] == [{"n": 1, "options": ["a", "b"]}], choices
    return choices


def test_external_turn_keeps_choices():
    """Длина ответа не важна: важно, кто начал ход."""
    for origin, (prompt, extra) in EXTERNAL.items():
        for answer in ("Жду ответ на два вопроса выше.", "Отчёт соседа учёл. " * 100):
            w = World()
            try:
                want = asked(w)
                st = w.start(prompt, **extra)
                assert st["turnFrom"] == origin and st["choices"] == want, (origin, st)
                st = stop(w, answer)
                assert st["choices"] == want, (origin, answer[:20], st)
                st = w.hook("attention", hook_event_name="Notification", message=IDLE)
                assert st["state"] == "idle" and st["choices"] == want, (origin, st)
            finally:
                w.close()


def test_several_external_turns_in_a_row_keep_choices():
    w = World()
    try:
        want = asked(w)
        for origin, (prompt, extra) in EXTERNAL.items():
            w.start(prompt, **extra)
            assert stop(w, "Принял.")["choices"] == want, origin
    finally:
        w.close()


def test_external_turn_with_new_questions_replaces_choices():
    w = World()
    try:
        old = asked(w)
        w.start(*EXTERNAL["peer"][:1])
        st = stop(w, ASK2)
        assert st["choices"]["questions"] == [{"n": 2, "options": ["a", "b", "c"]}], st
        assert st["choices"]["id"] != old["id"], st
    finally:
        w.close()


def test_human_and_head_turn_drop_old_choices():
    for origin, (prompt, extra) in ANSWERERS.items():
        w = World()
        try:
            asked(w)
            st = w.start(prompt, **extra)
            assert st["turnFrom"] == origin and st["choices"] is None, (origin, st)
            assert stop(w, "Готово.")["choices"] is None, origin
        finally:
            w.close()


def test_external_turn_after_an_answered_series_brings_nothing_back():
    """Человек ответил, вопросов больше нет; следующий ход извне их не воскрешает."""
    w = World()
    try:
        asked(w)
        w.start("1a")
        assert stop(w, "Выкатил.")["choices"] is None
        w.start(IDLE_NOTICE)
        assert stop(w, "Принял.")["choices"] is None
    finally:
        w.close()


def test_external_turn_without_answer_or_parse_drops_choices():
    """Нет текста или разбор упал — неизвестно, были ли новые вопросы: кнопок нет."""
    w = World()
    try:
        broken = w.root / "broken.py"
        broken.write_text("raise SystemExit(1)", encoding="utf-8")
        for env, message in ((None, {}), (None, {"last_assistant_message": ""}),
                             ({"CHOICES_PY": str(broken)}, {"last_assistant_message": "Ок."})):
            asked(w)
            w.start(IDLE_NOTICE)
            st = w.hook("stop", env=env, hook_event_name="Stop", **message)
            assert st["choices"] is None, (env, message, st)
    finally:
        w.close()


def test_fail_drops_choices_in_external_turn():
    w = World()
    try:
        asked(w)
        w.start(IDLE_NOTICE)
        assert w.hook("fail", hook_event_name="StopFailure")["choices"] is None
    finally:
        w.close()


if __name__ == "__main__":
    if not SUPPORTED:
        print("skip: hooks need Linux with jq in /usr/bin")
        sys.exit(0)
    for name, fn in sorted(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
