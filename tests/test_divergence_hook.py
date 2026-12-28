"""wt-progress.sh: журнал расхождений на start хода человека (divergence.py).

`<id>.asked.json` кладёт stop (test_choices_hook.py), забирает start человека
или своего head: человек с промптом от цифры пишет журнал, остальные просто
удаляют файл. Ход извне файл не трогает. На прочих промптах python не
запускается вовсе: хук и так стоит на каждом submit.
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_choices_hook import ANSWERERS, EXTERNAL, asked_file, stop
from test_hooks import SID, SUPPORTED
from test_quiet_hook import IDLE_NOTICE, World

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

ASK = ("Вступление ответа, по нему видно экран.\n\n"
       "**1.** Как строим?\n- a) A, потом B (рекомендую)\n- b) Сразу B\n\n"
       "**2.** Куда кладём?\n- a) сюда\n- b) туда")


def log_of(w):
    return w.home / ".ccfzf" / "decisions" / "divergence.jsonl"


def journal(w):
    p = log_of(w)
    return [json.loads(l) for l in p.read_text(encoding="utf-8").splitlines()] if p.exists() else []


def ask(w):
    w.start("что дальше?")
    st = stop(w, ASK)
    assert st["choices"] and asked_file(w).exists(), st
    return st["choices"]


def spy(w):
    """DIVERGENCE_PY, который только оставляет метку запуска."""
    mark = w.root / "ran"
    script = w.root / "spy.py"
    script.write_text("open(%r, 'a').write('x')\n" % str(mark), encoding="utf-8")
    return {"DIVERGENCE_PY": str(script)}, mark


def pasted(text, pid="0de7"):
    """Как Claude Code оборачивает длинную вставку: id есть и в закрывающем теге."""
    return '\n\n<pasted_content id="%s">\n%s\n</pasted_content id="%s">\n' % (pid, text, pid)


def test_pasted_answer_is_logged_without_tags():
    w = World()
    try:
        ask(w)
        w.start(pasted("1b 2a\n\nB сразу проще") + "и ещё")
        lines = journal(w)
        assert [(l["n"], l["chosen"]) for l in lines] == [(1, "b"), (2, "a")], lines
        assert lines[0]["comment"] == "B сразу проще\n\nи ещё"
    finally:
        w.close()


def test_huge_paste_is_unwrapped_fast():
    """`%%`/`#*` в bash квадратичны: на такой вставке они заняли бы десятки секунд."""
    w = World()
    try:
        ask(w)
        started = time.monotonic()
        w.start(pasted("1a\n" + "строка лога " * 20000))
        assert time.monotonic() - started < 15
        assert [l["chosen"] for l in journal(w)] == ["a"]
    finally:
        w.close()


def test_paste_in_the_middle_is_a_quote():
    w = World()
    try:
        env, mark = spy(w)
        ask(w)
        w.hook("start", env=env, hook_event_name="UserPromptSubmit",
               prompt="вот что он ответил:" + pasted("1a 2b"))
        assert not mark.exists() and journal(w) == [] and not asked_file(w).exists()
    finally:
        w.close()


def test_human_answer_appends_lines():
    w = World()
    try:
        choices = ask(w)
        st = w.start("1b 2a+\n\nB сразу проще")
        assert st["turnFrom"] == "human" and st["choices"] is None
        lines = journal(w)
        assert [(l["n"], l["kind"], l["chosen"], l["plus"]) for l in lines] == [
            (1, "diverge", "b", False), (2, "norec", "a", True)], lines
        first = lines[0]
        assert first["session"] == SID and first["askedId"] == choices["id"]
        assert first["question"] == "Как строим?" and first["recommended"] == "a"
        assert first["options"] == {"a": "A, потом B (рекомендую)", "b": "Сразу B"}
        assert first["comment"] == "B сразу проще" and first["cwd"] == str(w.cwd)
        assert not asked_file(w).exists()
    finally:
        w.close()


def test_log_path_from_env():
    w = World()
    try:
        ask(w)
        other = w.root / "x" / "d.jsonl"
        w.hook("start", env={"CCFZF_DIVERGENCE_LOG": str(other)},
               hook_event_name="UserPromptSubmit", prompt="1a")
        assert [l["kind"] for l in map(json.loads, other.read_text().splitlines())] == ["match"]
        assert journal(w) == [] and not asked_file(w).exists()
    finally:
        w.close()


def test_head_turn_does_not_log():
    w = World()
    try:
        ask(w)
        env, mark = spy(w)
        prompt, extra = ANSWERERS["head"]
        st = w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt=prompt, **extra)
        assert st["turnFrom"] == "head"
        assert journal(w) == [] and not mark.exists()
        assert not asked_file(w).exists(), "head ответил за человека — вопросы забраны"
    finally:
        w.close()


def test_free_text_consumes_asked():
    """Review Focus 1: «начинаем» забирает вопросы, следующий `1a` их не находит."""
    w = World()
    try:
        ask(w)
        env, mark = spy(w)
        w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt="начинаем")
        assert not asked_file(w).exists() and not mark.exists()
        stop(w, "Начал и закончил.")
        w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt="1a")
        assert journal(w) == [] and not mark.exists(), "asked.json нет — python не нужен"
    finally:
        w.close()


def test_plain_prompt_no_python():
    w = World()
    try:
        env, mark = spy(w)
        for prompt in ("привет", "1a", "1. сделай X"):
            w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt=prompt)
            stop(w, "Готово.")
        assert not mark.exists(), "без asked.json python не запускается"
        ask(w)
        w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt="привет")
        assert not mark.exists(), "промпт не с цифры — python не запускается"
        assert not asked_file(w).exists()
        ask(w)
        w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt=" 1a")
        assert mark.exists(), "asked.json и цифра в начале — запуск"
    finally:
        w.close()


def test_external_turns_keep_asked_until_the_answer():
    """Review Focus 4: idle notice и письмо ребёнка между вопросом и ответом."""
    w = World()
    try:
        ask(w)
        for origin, (prompt, extra) in EXTERNAL.items():
            w.start(prompt, **extra)
            stop(w, "Принял, жду ответа на вопросы выше.")
            assert asked_file(w).exists(), origin
        w.start("1a 2b")
        assert [l["kind"] for l in journal(w)] == ["match", "norec"]
    finally:
        w.close()


def test_second_answer_in_a_row_writes_nothing():
    """Review Focus 3: поправленный ответ не пишет те же вопросы второй раз."""
    w = World()
    try:
        ask(w)
        w.start("1a")
        w.start("1b")  # вставка в идущий ход человека
        stop(w, "Понял, делаю B.")
        w.start("1b")
        assert [l["chosen"] for l in journal(w)] == ["a"]
    finally:
        w.close()


def test_broken_asked_keeps_hook_alive():
    w = World()
    try:
        ask(w)
        asked_file(w).write_text("{broken", encoding="utf-8")
        st = w.start("1a")  # World.hook проверяет код 0
        assert st["turnFrom"] == "human" and st["prompt"] == "1a" and st["state"] == "active"
        assert journal(w) == [] and not asked_file(w).exists()
        ask(w)
        st = w.hook("start", env={"DIVERGENCE_PY": str(w.root / "missing.py")},
                    hook_event_name="UserPromptSubmit", prompt="1a")
        assert st["state"] == "active" and not asked_file(w).exists()
    finally:
        w.close()


def test_start_lifted_to_human_takes_asked_without_log():
    """Notice посреди хода человека засчитан ходом человека (turnFrom не
    понижается): `choices` стёрт — и файл забран, но без строки журнала."""
    w = World()
    try:
        ask(w)
        w.hook("tool-start", hook_event_name="PreToolUse", tool_name="Bash")  # снова active
        env, mark = spy(w)
        st = w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt=IDLE_NOTICE)
        assert st["turnFrom"] == "human" and st["choices"] is None, st
        assert not asked_file(w).exists() and not mark.exists()
    finally:
        w.close()


# Свой ответ из окна Answer пикера: строки `N - текст` после строки вариантов.
ASK_THREE = "Вступление ответа, по нему видно экран.\n\n" + "\n\n".join(
    "**%d.** Вопрос %d?\n- a) да (рекомендую)\n- b) нет" % (n, n) for n in (121, 122, 123))


def answered(prompt):
    """Строки журнала на ответ `prompt` к вопросам 121-123."""
    w = World()
    try:
        w.start("что дальше?")
        assert stop(w, ASK_THREE)["choices"]
        w.start(prompt)
        return [(l["n"], l["chosen"], l["plus"], l["kind"], l["comment"]) for l in journal(w)]
    finally:
        w.close()


def test_option_with_own_text():
    assert answered("121a 123b\n\n123 - но без иконки") == [
        (121, "a", False, "match", None),
        (123, "b", True, "diverge", "но без иконки")]


def test_multiline_own_answers():
    assert answered("121 - один\nвторая строка\n\n123 - два\n\nи ещё общее") == [
        (121, None, False, "free", "один\nвторая строка"),
        (123, None, False, "free", "два")]


def test_own_text_ends_at_next_asked_number_only():
    """`5 - ` не спрашивали: это строка своего текста, а не ответ."""
    assert answered("121 - шаги:\n5 - пять\n122 - два") == [
        (121, None, False, "free", "шаги:\n5 - пять"),
        (122, None, False, "free", "два")]


def test_typed_letter_line_after_own_text():
    """Набранное руками `121 - своё` и строкой ниже `122b` — два ответа, как раньше."""
    assert answered("121 - своё\n122b 123a") == [
        (121, None, False, "free", "своё"),
        (122, "b", False, "diverge", None),
        (123, "a", False, "match", None)]


def test_typed_letter_line_with_a_comment_after_own_text():
    assert answered("121 - своё\n122b, 123a и ещё комментарий") == [
        (121, None, False, "free", "своё"),
        (122, "b", False, "diverge", "и ещё комментарий"),
        (123, "a", False, "match", "и ещё комментарий")]


def test_auto_mark_is_logged():
    """`1a!` проходит проверку «начинается с цифры» и доезжает до журнала с `auto`."""
    w = World()
    try:
        ask(w)
        w.start("1a! 2b")
        lines = journal(w)
        assert [(l["n"], l["chosen"], l.get("auto")) for l in lines] == [(1, "a", True), (2, "b", None)], lines
        assert not asked_file(w).exists()
    finally:
        w.close()
