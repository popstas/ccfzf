"""wt-progress.sh: `<id>.dialog.json` на tool-start AskUserQuestion и его догон.

Текст хода в транскрипте на PreToolUse ещё не лежит (замер 2026-12-09), поэтому
файл сначала без `message`, а фоновый догон дописывает его, когда транскрипт
догнал. Интервалы догона в тестах короткие (DIALOG_WAIT_MS, DIALOG_POLL_MS).
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_dialog import CALL, QUESTIONS, TOOL_INPUT, ask, human, say, use, result, write_rows
from test_hook_contract import KEYS, keys
from test_hooks import SID, SUPPORTED, Home, transcript

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

FASTCHASE = {"DIALOG_WAIT_MS": "2000", "DIALOG_POLL_MS": "20"}
QUESTION = "Какую ветку взять?"


class Dialog(Home):
    def __init__(self):
        super().__init__()
        transcript(self.transcript, "q", "Ответ агента")
        self.file = self.state_dir / (SID + ".dialog.json")

    def fire(self, event, env=None, **stdin):
        res = self.run("wt-progress.sh", event, stdin=self.stdin(**stdin), env=env)
        assert res.returncode == 0 and res.stderr == "", res.stderr
        return res

    def start(self):
        return self.fire("start", hook_event_name="UserPromptSubmit", prompt="спроси")

    def ask(self, env=None, tool_input=TOOL_INPUT, **extra):
        return self.fire("tool-start", env=env, hook_event_name="PreToolUse", tool_name="AskUserQuestion",
                         tool_use_id=CALL, tool_input=tool_input, **extra)

    def done(self, tool="AskUserQuestion"):
        return self.fire("tool-done", hook_event_name="PostToolUse", tool_name=tool, tool_use_id=CALL)

    def data(self):
        return json.loads(self.file.read_text(encoding="utf-8"))

    def wait_message(self, timeout=3):
        end = time.time() + timeout
        while time.time() < end:
            if self.file.exists() and "message" in self.data():
                return True
            time.sleep(0.02)
        return False


def with_dialog(fn):
    def run():
        d = Dialog()
        try:
            fn(d)
        finally:
            d.close()
    run.__name__ = fn.__name__
    run.__doc__ = fn.__doc__
    return run


@with_dialog
def test_tool_start_writes_questions_at_once_without_message(d):
    d.start()
    d.ask()
    assert d.data() == {"question": QUESTION, "toolUseId": CALL, "questions": QUESTIONS}
    assert d.data()["question"] == d.state()["question"]


@with_dialog
def test_chase_appends_the_turn_text_when_the_transcript_catches_up(d):
    d.start()
    d.ask(env=FASTCHASE)
    assert "message" not in d.data()
    write_rows(d.transcript, [human(), say("Сначала отчёт."), use("t0"), result("t0"), say("Потом вопрос."), ask()])
    assert d.wait_message()
    assert d.data() == {"question": QUESTION, "toolUseId": CALL,
                        "message": "Сначала отчёт.\n\nПотом вопрос.", "questions": QUESTIONS}


@with_dialog
def test_hook_does_not_wait_for_the_chase(d):
    d.start()
    t0 = time.time()
    res = d.ask(env={"DIALOG_WAIT_MS": "3000", "DIALOG_POLL_MS": "20"})
    assert time.time() - t0 < 2.0, "хук ждёт догон"
    assert res.stdout.count("\n") <= 1 and "message" not in res.stdout


@with_dialog
def test_chase_gives_up_at_the_ceiling(d):
    d.start()
    d.ask(env={"DIALOG_WAIT_MS": "200", "DIALOG_POLL_MS": "20"})
    time.sleep(0.6)
    write_rows(d.transcript, [human(), say("Слишком поздно"), ask()])
    time.sleep(0.4)
    assert d.data() == {"question": QUESTION, "toolUseId": CALL, "questions": QUESTIONS}


@with_dialog
def test_erased_file_is_not_resurrected_by_the_chase(d):
    d.start()
    d.ask(env=FASTCHASE)
    d.done()
    assert not d.file.exists()
    write_rows(d.transcript, [human(), say("Текст"), ask()])
    time.sleep(0.5)
    assert not d.file.exists()


@with_dialog
def test_start_stop_fail_and_tool_done_erase_the_file(d):
    for event, kwargs in [("start", dict(hook_event_name="UserPromptSubmit", prompt="дальше")),
                          ("stop", dict(hook_event_name="Stop")),
                          ("fail", dict(hook_event_name="StopFailure"))]:
        d.ask()
        assert d.file.exists(), event
        d.fire(event, **kwargs)
        assert not d.file.exists(), event
    d.ask()
    d.done()
    assert not d.file.exists()


@with_dialog
def test_other_tools_neither_write_nor_erase(d):
    d.fire("tool-start", hook_event_name="PreToolUse", tool_name="Bash", tool_input={"command": "ls"})
    assert not d.file.exists()
    d.ask()
    d.fire("tool-start", hook_event_name="PreToolUse", tool_name="Bash", tool_input={"command": "ls"})
    d.done("Bash")
    assert d.file.exists()


@with_dialog
def test_new_call_overwrites_an_orphan(d):
    d.ask()
    other = {"questions": [{"question": "Другой вопрос?", "header": "H", "options": [{"label": "x"}]}]}
    d.ask(tool_input=other)
    assert d.data()["question"] == "Другой вопрос?" == d.state()["question"]
    assert d.data()["questions"] == [{"header": "H", "question": "Другой вопрос?", "multiSelect": False,
                                      "options": [{"label": "x", "description": ""}]}]


@with_dialog
def test_odd_tool_input_writes_nothing_and_drops_the_old_file(d):
    d.ask()
    for tool_input in ["строка", {"questions": "?"}, {"questions": [{"question": None}]}]:
        d.ask(tool_input=tool_input)
        assert not d.file.exists(), tool_input
        assert keys(d) == KEYS
    d.ask()
    assert d.file.exists()


@with_dialog
def test_state_json_does_not_grow(d):
    d.ask()
    write_rows(d.transcript, [human(), say("Большой текст " * 500), ask()])
    st = d.state()
    assert keys(d) == KEYS
    assert st["message"] == "" and "questions" not in st and "dialog" not in st
    assert len((d.state_dir / (SID + ".state.json")).read_bytes()) < 4000


@with_dialog
def test_dialog_never_creates_asked_json(d):
    """Инвариант asked.json «файл есть ⇔ choices» держит только stop."""
    d.ask()
    write_rows(d.transcript, [human(), say("Текст"), ask()])
    d.done()
    assert not (d.state_dir / (SID + ".asked.json")).exists()
