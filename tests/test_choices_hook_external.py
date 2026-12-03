"""wt-progress.sh: ход извне держит `choices` — по каждому происхождению хода.

Вынесено из test_choices_hook.py (там же константы и общий сценарий): прежний
единый тест перебирал 5 происхождений × 2 ответа подряд и шёл ~9 с, а под
`pytest -n auto --dist loadfile` самый долгий файл задаёт время всего прогона.
Теперь по тесту на происхождение, оба ответа в каждом.
Запуск: python3 tests/test_choices_hook_external.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_choices_hook import EXTERNAL, IDLE, asked, stop
from test_hooks import SUPPORTED
from test_quiet_hook import World

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None


def external_turn_keeps_choices(origin):
    """Длина ответа не важна: важно, кто начал ход."""
    prompt, extra = EXTERNAL[origin]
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


def test_a_notice_turn_keeps_choices():
    external_turn_keeps_choices("notice")


def test_a_peer_turn_keeps_choices():
    external_turn_keeps_choices("peer")


def test_a_child_turn_keeps_choices():
    external_turn_keeps_choices("child")


def test_a_wrapper_turn_keeps_choices():
    external_turn_keeps_choices("wrapper")


def test_a_subagent_turn_keeps_choices():
    external_turn_keeps_choices("subagent")


def test_every_external_origin_has_its_test():
    """Новое происхождение в EXTERNAL без своего теста здесь не пройдёт молча."""
    have = {name[len("test_a_"):-len("_turn_keeps_choices")] for name in globals()
            if name.startswith("test_a_") and name.endswith("_turn_keeps_choices")}
    assert have == set(EXTERNAL), (have, set(EXTERNAL))


if __name__ == "__main__":
    if not SUPPORTED:
        print("skip: hooks need Linux with jq in /usr/bin")
        sys.exit(0)
    for name, fn in sorted(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
