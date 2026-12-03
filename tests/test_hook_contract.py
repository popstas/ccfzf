"""wt-progress.sh: контракты, которые нельзя сдвинуть ни на байт.

Строку stdout хука читает Claude Code (terminalSequence уходит в терминал как
OSC 9;4), набор и порядок ключей state.json - пикер и windows11-manager. Текст
`prompt` и `last_assistant_message` доходит до состояния и до choices.py так,
как его отдаёт `$(jq -r ...)`: хвостовые переводы строк срезаны, нестроки
печатаются JSON-ом (`.prompt // empty`) или отсекаются (`| strings`). Кривой
вход и кривые файлы рядом хук не роняют и в stderr не пишут.

Запуск: python3 tests/test_hook_contract.py
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import SID, SUPPORTED, Home, transcript
from test_quiet_hook import World

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None


def line(seq):
    return '{"terminalSequence":"%s","suppressOutput":true}\n' % seq


ACTIVE = line(r"\u001b]9;4;1;100\u0007")
DONE = line(r"\u001b]9;4;0;0\u0007")
QUESTION = line(r"\u001b]9;4;4;22\u0007")
ATTENTION = line(r"\u001b]9;4;4;22\u0007\u0007")
FAIL = line(r"\u0007\u001b]9;4;0;0\u0007")
UNKNOWN = line(r"\u001b]9;4;3;0\u0007")
IDLE = "Claude is waiting for your input"

KEYS = ["sessionId", "state", "event", "message", "summary", "lastSummary", "summaryAt",
        "turnAt", "turnFrom", "quiet", "loudAt", "turnAsked", "prompt", "question",
        "choices", "branch", "pr_url", "costUsd", "contextPct", "transcript", "cwd",
        "updated"]


def keys(h):
    text = (h.state_dir / (SID + ".state.json")).read_text(encoding="utf-8")
    return [k for k, _ in json.loads(text, object_pairs_hook=lambda pairs: pairs)]


def fire(h, event, want, env=None, **stdin):
    """Событие: stdout побайтово `want`, stderr пуст, ключи state.json на месте."""
    res = h.run("wt-progress.sh", event, stdin=h.stdin(**stdin), env=env)
    assert res.returncode == 0, (event, res.stderr)
    assert res.stderr == "", (event, res.stderr)
    assert res.stdout == want, (event, stdin, res.stdout)
    return res


def test_every_emit_is_byte_exact_and_keys_keep_their_order():
    w = World()
    try:
        (w.state_dir / (SID + ".status.json")).write_text('{"costUsd": 3, "contextPct": 41}')
        fire(w, "start", ACTIVE, hook_event_name="UserPromptSubmit", prompt="сделай X")
        assert keys(w) == KEYS
        st = w.state()
        assert st["costUsd"] == 3 and st["contextPct"] == 41, st
        fire(w, "tool-start", ACTIVE, hook_event_name="PreToolUse", tool_name="Bash")
        assert keys(w) == KEYS
        fire(w, "tool-done", ACTIVE, hook_event_name="PostToolUse", tool_name="Bash")
        assert keys(w) == KEYS
        fire(w, "compact", ACTIVE, hook_event_name="PreCompact", trigger="auto")
        assert keys(w) == KEYS
        fire(w, "stop", DONE, hook_event_name="Stop", last_assistant_message="Готово")
        assert keys(w) == KEYS
        # PostCompact возвращает законченное состояние: review → 0;0.
        fire(w, "compact", ACTIVE, hook_event_name="PreCompact", trigger="auto")
        fire(w, "compact", DONE, hook_event_name="PostCompact", trigger="auto")
        assert w.state()["state"] == "review" and keys(w) == KEYS
        # Простой из review → idle, 0;0.
        fire(w, "attention", DONE, hook_event_name="Notification", message=IDLE)
        assert w.state()["state"] == "idle" and keys(w) == KEYS
        # Уже idle: запись не трогается, строка та же.
        fire(w, "attention", DONE, hook_event_name="Notification", message=IDLE)
        # Вопрос: жёлтый и два BEL.
        fire(w, "attention", ATTENTION, hook_event_name="Notification",
             message="Claude needs your permission")
        assert w.state()["state"] == "question" and keys(w) == KEYS
        # PostCompact из question → 4;22 с одним BEL.
        fire(w, "compact", ACTIVE, hook_event_name="PreCompact", trigger="auto")
        fire(w, "compact", QUESTION, hook_event_name="PostCompact", trigger="auto")
        assert w.state()["state"] == "question"
        # Первый простой после автокомпакта из review — мимо записи.
        fire(w, "stop", DONE, hook_event_name="Stop")
        (w.state_dir / (SID + ".autocompact")).write_text("")
        fire(w, "attention", DONE, hook_event_name="Notification", message=IDLE)
        assert w.state()["state"] == "review"
        assert not (w.state_dir / (SID + ".autocompact")).exists()
        fire(w, "fail", FAIL, hook_event_name="StopFailure")
        assert keys(w) == KEYS
        fire(w, "bogus", UNKNOWN, hook_event_name="Whatever")
        assert w.state()["state"] == "unknown" and keys(w) == KEYS
    finally:
        w.close()


# Значение `prompt` в stdin → (prompt в state.json, turnFrom). Пусто после
# среза хвостовых `\n` — запасной путь из транскрипта и вставка харнесса.
PROMPTS = [
    ("строка1\nстрока2\n\n", "строка1 строка2", "human"),
    ("a\n\nb\n\n", "a b", "human"),
    ('кавычки "x" и \'y\'', 'кавычки "x" и \'y\'', "human"),
    ("$HOME и `id` и $(id) и \\n", "$HOME и `id` и $(id) и \\n", "human"),
    ("<task-notification>x</task-notification>\n\n", "x", "wrapper"),
    ("\n\n", "из транскрипта", "wrapper"),
    ("", "из транскрипта", "wrapper"),
    (None, "из транскрипта", "wrapper"),
    (False, "из транскрипта", "wrapper"),
    (5, "5", "human"),
    (1.0, "1.0", "human"),
    (True, "true", "human"),
    (["ab", "cd"], '[ "ab", "cd" ]', "human"),
    ({"k": "v"}, '{ "k": "v" }', "human"),
]


def test_prompt_reads_like_dollar_paren_jq():
    for raw, want, origin in PROMPTS:
        h = Home()
        try:
            transcript(h.transcript, "из транскрипта", "Ответ агента целиком")
            fire(h, "start", ACTIVE, hook_event_name="UserPromptSubmit", prompt=raw)
            st = h.state()
            assert st["prompt"] == want, (raw, st["prompt"])
            assert st["turnFrom"] == origin, (raw, st["turnFrom"])
            assert (st["turnAt"] > 0) == (origin == "human"), (raw, st["turnAt"])
            assert keys(h) == KEYS
        finally:
            h.close()


# Значение `last_assistant_message` → что получает choices.py на stdin (None —
# не запускается вовсе).
MESSAGES = [
    ("1. Q?\n- a) x\n\n\n", "1. Q?\n- a) x"),
    ("a\n\nb\n\n", "a\n\nb"),
    ('$HOME `id` $(id) "q" \'s\'', '$HOME `id` $(id) "q" \'s\''),
    ("\n\n", None),
    ("", None),
    (5, None),
    (["1. Q?"], None),
    ({"t": "1. Q?"}, None),
    (None, None),
]


def test_answer_reaches_choices_like_dollar_paren_jq():
    for raw, want in MESSAGES:
        h = Home()
        try:
            transcript(h.transcript, "q", "Ответ агента целиком")
            got = h.root / "got"
            spy = h.root / "spy.py"
            spy.write_text("import sys\nopen(%r, 'w', encoding='utf-8', newline='')"
                           ".write(sys.stdin.read())\nprint('null')\n" % str(got),
                           encoding="utf-8")
            fire(h, "stop", DONE, env={"CHOICES_PY": str(spy)}, hook_event_name="Stop",
                 last_assistant_message=raw)
            if want is None:
                assert not got.exists(), raw
            else:
                assert got.read_text(encoding="utf-8") == want, (raw, got.read_text(encoding="utf-8"))
        finally:
            h.close()


def test_choices_limit_is_measured_on_compact_json():
    """Предел 32768 - на компактной записи jq, а не на выводе choices.py.

    json.dumps экранирует кириллицу как \\uXXXX: вывод в шесть раз длиннее
    того, что ляжет в state.json. Ответ на 9000 знаков кириллицы проходит.
    """
    h = Home()
    try:
        transcript(h.transcript, "q", "Ответ агента целиком")
        fake = h.root / "fake.py"
        fake.write_text("import json\nprint(json.dumps({'id': 'x', 'pad': 'я' * 9000}))\n",
                        encoding="utf-8")
        fire(h, "stop", DONE, env={"CHOICES_PY": str(fake)}, hook_event_name="Stop",
             last_assistant_message="1. Q?")
        assert h.state()["choices"] == {"id": "x", "pad": "я" * 9000}
        fire(h, "tool-start", ACTIVE, hook_event_name="PreToolUse", tool_name="Bash")
        assert h.state()["choices"] == {"id": "x", "pad": "я" * 9000}, "перенос прежних"
    finally:
        h.close()


def test_question_of_ask_user_question_survives_odd_tool_input():
    for tool_input, want in [
        ({"questions": [{"question": "Какую?\n\n"}, {"question": "Вторая"}]}, "Какую?"),
        ({"questions": [{"question": None}, {"question": "Вторая"}]}, "Вторая"),
        ({"questions": "строка"}, ""),
        ("строка", ""),
        ({"questions": [{"question": 7}]}, "7"),
    ]:
        h = Home()
        try:
            transcript(h.transcript, "q", "Ответ агента целиком")
            fire(h, "tool-start", ACTIVE, hook_event_name="PreToolUse",
                 tool_name="AskUserQuestion", tool_input=tool_input)
            st = h.state()
            assert st["question"] == want, (tool_input, st["question"])
            assert st["turnAsked"] is True and keys(h) == KEYS
        finally:
            h.close()


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print("ok", name)
