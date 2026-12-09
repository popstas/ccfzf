"""wt-progress.sh: вопросы для доски (`choices`) переживают ход, начатый извне.

Уведомление харнесса, сосед или ребёнок будят сессию, она отвечает им, и раньше
этот ответ без вопросов стирал кнопки доски, хотя вопросы человеку остались
неотвеченными на экране. Теперь ход извне держит прежние `choices` (тот же
`id`, менеджер продолжает серию с того же шага), пока ответ не принесёт новые
вопросы. Человек и свой head сами отвечают на вопросы — после их хода старые
не держим. Ход извне по каждому происхождению — в test_choices_hook_external.py.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import SUPPORTED
from test_quiet_hook import CHILD_PID, HEAD_PID, IDLE_NOTICE, OTHER_PID, World, peer
from test_hooks import SID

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


# ---- <id>.asked.json: полные вопросы для журнала расхождений ----
#
# Живёт вместе с `choices`: есть файл — есть `choices` с тем же `id`.

def asked_file(w):
    return w.state_dir / ("%s.asked.json" % SID)


def read_asked(w):
    import json
    return json.loads(asked_file(w).read_text(encoding="utf-8"))


def assert_in_step(w, st):
    """Инвариант: файл есть тогда и только тогда, когда `choices` не null, id один."""
    if st["choices"] is None:
        assert not asked_file(w).exists(), st
    else:
        assert read_asked(w)["id"] == st["choices"]["id"], st


def test_stop_writes_asked_with_choices_id():
    w = World()
    try:
        choices = asked(w)
        got = read_asked(w)
        assert got["id"] == choices["id"]
        assert got["questions"] == [{"n": 1, "text": "Выкатываем сегодня или ждём завтра?",
                                     "options": {"a": "да", "b": "нет"}, "recommended": None}]
        assert not list(w.state_dir.glob("*.new")) and not list(w.state_dir.glob("*.tmp"))
    finally:
        w.close()


def test_stop_without_questions_removes_asked():
    for origin, (prompt, extra) in (("human", ("сделай X", {})), ("head", ANSWERERS["head"])):
        w = World()
        try:
            asked(w)
            w.start(prompt, **extra)
            st = stop(w, "Готово.")
            assert st["choices"] is None and not asked_file(w).exists(), origin
        finally:
            w.close()


def test_start_of_human_or_head_takes_asked():
    """Start человека или head стирает `choices` и забирает файл: человек — через
    журнал (test_divergence_hook.py), head и промпт не с цифры — без записи."""
    for origin, (prompt, extra) in (("human", ("что дальше?", {})), ("head", ANSWERERS["head"])):
        w = World()
        try:
            asked(w)
            st = w.start(prompt, **extra)
            assert st["turnFrom"] == origin and st["choices"] is None, origin
            assert not asked_file(w).exists(), origin
        finally:
            w.close()


def test_external_turn_keeps_asked():
    w = World()
    try:
        asked(w)
        want = asked_file(w).read_bytes()
        for origin, (prompt, extra) in EXTERNAL.items():
            st = w.start(prompt, **extra)
            assert asked_file(w).read_bytes() == want, origin
            st = stop(w, "Принял.")
            assert asked_file(w).read_bytes() == want, origin
            assert_in_step(w, st)
    finally:
        w.close()


def test_external_turn_with_new_questions_replaces_asked():
    w = World()
    try:
        asked(w)
        w.start(EXTERNAL["peer"][0])
        st = stop(w, ASK2)
        assert_in_step(w, st)
        assert [q["n"] for q in read_asked(w)["questions"]] == [2]
    finally:
        w.close()


FAKE_CHOICES = """import json, sys
args = sys.argv[1:]
full = {"id": "x", "questions": [{"n": 1, "text": "?", "options": {"a": "", "b": ""}, "recommended": None}]}
open(args[args.index("--asked") + 1], "w").write(json.dumps(full))
print(%s)
print("false")
"""


def test_choices_dropped_by_the_hook_drop_asked():
    """Хук сам обнулил вывод choices.py (кривой или длиннее 32768) — файла нет."""
    for name, out in (("long", 'json.dumps({"id": "x", "questions": [], "marks": ["m" * 40000]})'),
                      ("two values", '"{} {}"'), ("array", '"[1]"')):
        w = World()
        try:
            fake = w.root / "fake.py"
            fake.write_text(FAKE_CHOICES % out, encoding="utf-8")
            asked(w)
            w.start(IDLE_NOTICE)
            st = stop(w, "Ответ", env={"CHOICES_PY": str(fake)})
            assert st["choices"] is None, (name, st)
            assert_in_step(w, st)
            assert not list(w.state_dir.glob("*.new")), name
        finally:
            w.close()


def test_broken_parse_or_fail_drop_asked():
    """Разбор упал или ход оборвался — `choices` нет, и файла тоже."""
    w = World()
    try:
        broken = w.root / "broken.py"
        broken.write_text("raise SystemExit(1)", encoding="utf-8")
        asked(w)
        w.start(IDLE_NOTICE)
        st = stop(w, "Ок.", env={"CHOICES_PY": str(broken)})
        assert_in_step(w, st)
        assert not asked_file(w).exists()
        asked(w)
        w.start(IDLE_NOTICE)
        assert_in_step(w, w.hook("fail", hook_event_name="StopFailure"))
    finally:
        w.close()


def test_idle_and_tool_events_keep_asked():
    w = World()
    try:
        asked(w)
        want = asked_file(w).read_bytes()
        st = w.hook("attention", hook_event_name="Notification", message=IDLE)
        assert st["choices"] is not None and asked_file(w).read_bytes() == want
    finally:
        w.close()


def test_asked_carries_message_and_external_turn_keeps_it():
    w = World()
    try:
        w.start("что дальше?")
        stop(w, "Сделал первое.\n\n" + ASK)
        got = json.loads(asked_file(w).read_text(encoding="utf-8"))
        assert got["message"] == "Сделал первое.", got
        w.start(IDLE_NOTICE)
        stop(w, "Принял, жду ответы выше.")
        assert json.loads(asked_file(w).read_text(encoding="utf-8")) == got
    finally:
        w.close()


# ---- тихий ход извне (решение 09.12, меняет 02.12) ----
# Ход извне, кончившийся тихо (`wait set --kind external`), значит «от человека
# ничего не нужно»: вопросы прошлого хода стираются. Громкий ход извне и тихий с
# `--ask "-"` (notice от закрытой сессии, ход без действия) их переносят.

def quiet_external_stop(w, answer="Принял.", ask="x"):
    w.wait("external", ask=ask)
    w.start(IDLE_NOTICE)
    st = stop(w, answer)
    assert st["quiet"] is True, st
    return st


def test_quiet_external_turn_drops_questions():
    w = World()
    try:
        asked(w)
        st = quiet_external_stop(w)
        assert st["choices"] is None and st["freeQuestion"] is False, st
        assert not asked_file(w).exists()
    finally:
        w.close()


def test_quiet_external_turn_drops_free_question():
    w = World()
    try:
        w.start("что дальше?")
        assert stop(w, "Тесты зелёные, ветка запушена.\n\nМержим PR?")["freeQuestion"] is True
        assert quiet_external_stop(w)["freeQuestion"] is False
    finally:
        w.close()


def test_loud_external_turn_keeps_questions():
    w = World()
    try:
        want = asked(w)
        w.start(IDLE_NOTICE)
        st = stop(w, "Принял.")
        assert st["quiet"] is False and st["choices"] == want, st
        assert_in_step(w, st)
    finally:
        w.close()


def test_quiet_external_turn_with_dash_ask_keeps_questions():
    w = World()
    try:
        want = asked(w)
        st = quiet_external_stop(w, ask="-")
        assert st["choices"] == want, st
        assert_in_step(w, st)
    finally:
        w.close()


def test_quiet_external_turn_with_new_questions_keeps_them():
    w = World()
    try:
        asked(w)
        st = quiet_external_stop(w, ASK2)
        assert st["choices"]["questions"] == [{"n": 2, "options": ["a", "b", "c"]}], st
        assert_in_step(w, st)
    finally:
        w.close()


def test_quiet_by_an_active_child_without_wait_keeps_questions():
    """Тихо без `wait set` (работает потомок): агент не объявлял «от Стаса ничего не нужно» - перенос."""
    from test_quiet_hook import CHILD
    w = World()
    try:
        want = asked(w)
        w.set_state(CHILD, "active")
        w.start(IDLE_NOTICE)
        st = stop(w, "Принял.")
        assert st["quiet"] is True and st["choices"] == want, st
        assert_in_step(w, st)
    finally:
        w.close()
