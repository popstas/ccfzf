"""wt-progress.sh: `<id>.answer.json` - полный текст последнего ответа.

Пишет stop любого хода с непустым ответом, стирают start и stop с пустым.
Читает кадр `review` менеджера (docs/hooks.md «Answer file»).
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import ASK, SID, SUPPORTED, Home, transcript

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

LIMIT = 16 * 1024


class Answer(Home):
    def __init__(self):
        super().__init__()
        transcript(self.transcript, "q", "Ответ агента")
        self.file = self.state_dir / (SID + ".answer.json")

    def fire(self, event, **stdin):
        res = self.run("wt-progress.sh", event, stdin=self.stdin(**stdin))
        assert res.returncode == 0 and res.stderr == "", res.stderr
        return res

    def start(self, prompt="дальше"):
        return self.fire("start", hook_event_name="UserPromptSubmit", prompt=prompt)

    def stop(self, answer=None):
        extra = {} if answer is None else {"last_assistant_message": answer}
        return self.fire("stop", hook_event_name="Stop", **extra)

    def data(self):
        return json.loads(self.file.read_text(encoding="utf-8"))


def with_answer(fn):
    def run():
        a = Answer()
        try:
            fn(a)
        finally:
            a.close()
    run.__name__ = fn.__name__
    run.__doc__ = fn.__doc__
    return run


@with_answer
def test_stop_writes_answer(a):
    a.start()
    a.stop("Готово.\n\nСделал «X»")
    got = a.data()
    assert got["text"] == "Готово.\n\nСделал «X»"
    assert isinstance(got["at"], int) and got["at"] >= a.state()["turnAt"]
    assert abs(got["at"] - time.time()) < 5
    assert set(got) == {"text", "at"}


@with_answer
def test_start_removes_answer(a):
    a.stop("Готово")
    assert a.file.exists()
    a.start()
    assert not a.file.exists()


@with_answer
def test_empty_stop_removes_answer(a):
    for empty in ("", "  \n\t", None):
        a.stop("прошлый ответ")
        assert a.file.exists()
        a.stop(empty)
        assert not a.file.exists(), repr(empty)
        assert not (a.state_dir / (SID + ".answer.json.new")).exists()


@with_answer
def test_second_stop_replaces(a):
    a.stop("первый")
    a.stop("второй")
    assert a.data()["text"] == "второй"


@with_answer
def test_answer_mode_matches_state(a):
    a.stop("Готово")
    mode = lambda p: p.stat().st_mode & 0o777
    assert mode(a.file) == mode(a.state_dir / (SID + ".state.json"))
    assert not (a.state_dir / (SID + ".answer.json.new")).exists()


@with_answer
def test_long_answer_is_cut(a):
    a.stop("я" * 20000)
    text = a.data()["text"]
    assert len(text.encode("utf-8")) <= LIMIT and text.endswith("…")
    assert set(text[:-1]) == {"я"}
    whole = "я" * (LIMIT // 2)
    a.stop(whole)
    assert a.data()["text"] == whole


@with_answer
def test_awkward_text_roundtrips(a):
    text = 'кавычка " слеш \\ таб\t\nстрока 😀 конец'
    a.stop(text)
    assert a.data()["text"] == text


@with_answer
def test_answer_with_questions_keeps_asked(a):
    asked = a.state_dir / (SID + ".asked.json")
    a.start()
    a.stop(ASK)
    assert a.file.exists() and asked.exists()
    assert a.data()["text"] == ASK
    a.start("1a")
    assert not a.file.exists() and not asked.exists(), "asked.json забирает divergence_log"
