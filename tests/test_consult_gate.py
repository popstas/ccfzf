"""wt-progress.sh stop: head на автопилоте спрашивает Стаса мимо консультанта — ход возвращается.

Один раз на ход, по умолчанию только журнал (docs/hooks.md «Consultant gate»).
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import SID, SUPPORTED
from test_scratchpad_hook import SHOT, Stop

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

ASK = "Готово.\n\n**1.** Какой вид карточки сделать?\n- a) Узкая (рекомендую)\n- b) Широкая\n"
OK = "Готово.\n\n**2.** Мержить #100? (ок)\n- a) Да (рекомендую)\n- b) Нет\n"


class Gate(Stop):
    def __init__(self):
        super().__init__()
        self.log = self.home / ".ccfzf" / "stats" / "consult-gate.jsonl"
        self.mode("on")
        self.mark(autopilot=True)

    def mode(self, word):
        path = self.home / ".ccfzf" / "consult-gate"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(word + "\n")

    def mark(self, **fields):
        heads = self.home / ".ccfzf" / "heads"
        heads.mkdir(parents=True, exist_ok=True)
        (heads / (SID + ".json")).write_text(json.dumps({"sessionId": SID, "name": "x-head"} | fields))

    def rows(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []


def with_gate(fn):
    def run():
        g = Gate()
        try:
            fn(g)
        finally:
            g.close()
    run.__name__ = fn.__name__
    return run


def ended(got):
    return "terminalSequence" in got and "decision" not in got


@with_gate
def test_question_past_the_consultant_returns_the_turn(g):
    got = g.stop(ASK)
    assert set(got) == {"decision", "reason"} and got["decision"] == "block", got
    assert "вопрос 1 " in got["reason"] and "Консультант:" in got["reason"], got
    # Строка - только о консультанте, который запускался: иначе человек читает её как его ответ.
    assert "Не запускался" in got["reason"] and "без этой строки" in got["reason"], got
    assert not g.recorded()
    assert not (g.state_dir / (SID + ".asked.json")).exists()
    [row] = g.rows()
    assert (row["sessionId"], row["verdict"], row["mode"]) == (SID, "gate", "on"), row
    assert row["questions"] == [{"n": 1, "text": "Какой вид карточки сделать?"}], row


@with_gate
def test_only_unmarked_questions_are_named(g):
    got = g.stop(OK + "\n**3.** Какой цвет?\n- a) Синий\n- b) Серый\n")
    assert "вопрос 3 " in got["reason"], got


@with_gate
def test_oks_and_plain_answers_end_the_turn(g):
    for answer in (OK, "Готово, вопросов нет."):
        assert ended(g.stop(answer)), answer
    assert g.rows() == []


@with_gate
def test_consultant_line_lets_the_question_through(g):
    for line in ("Консультант: вернул Стасу, опоры нет.", "**Консультант:** не ответил.", "- консультант: факт знает только Стас"):
        assert ended(g.stop(ASK + "\n" + line)), line
    assert [r["verdict"] for r in g.rows()] == ["pass"] * 3


@with_gate
def test_report_of_a_past_answer_is_not_that_line(g):
    assert g.stop("Консультант K1: карточка узкая.\n\n" + ASK)["decision"] == "block"


@with_gate
def test_second_stop_of_the_turn_ends_it(g):
    assert g.stop(ASK)["decision"] == "block"
    assert ended(g.stop(ASK, stop_hook_active=True))
    assert g.recorded()
    assert [r["verdict"] for r in g.rows()] == ["gate", "repeat"]


@with_gate
def test_turn_woken_by_a_bus_letter_is_checked(g):
    # asyncRewake: stop_hook_active стоит, хотя вопрос ещё никто не возвращал.
    assert g.stop(ASK, stop_hook_active=True)["decision"] == "block"
    assert ended(g.stop("Жду консультанта.", stop_hook_active=True))
    assert g.stop(ASK, stop_hook_active=True)["decision"] == "block"


@with_gate
def test_new_turn_after_an_abandoned_return(g):
    assert g.stop(ASK)["decision"] == "block"
    assert g.stop(ASK)["decision"] == "block"


@with_gate
def test_returned_question_stays_out_of_the_history(g):
    def says(text):
        rows = [json.loads(line) for line in g.transcript.read_text().splitlines()]
        rows.append({"type": "assistant", "timestamp": "2026-12-28T10:00:00.000Z",
                     "message": {"role": "assistant", "id": text[:9], "content": [{"type": "text", "text": text}]}})
        g.transcript.write_text("".join(json.dumps(r) + "\n" for r in rows))
    history = g.state_dir / (SID + ".answers.json")
    g.mode("off")
    says(ASK)
    g.stop("Жду консультанта.")
    assert "Какой вид" in json.dumps(json.loads(history.read_text()), ensure_ascii=False)
    history.unlink()
    g.mode("on")
    assert g.stop(ASK)["decision"] == "block"
    g.stop("Жду консультанта.", stop_hook_active=True)
    assert not history.exists()


@with_gate
def test_report_with_lettered_items_is_not_a_question(g):
    assert ended(g.stop("1. Сделал:\n   a) одно\n   b) другое\n"))
    assert g.rows() == []


@with_gate
def test_mark_of_another_session(g):
    g.mark(autopilot=True, sessionId="other")
    assert ended(g.stop(ASK))


@with_gate
def test_only_a_top_head_on_autopilot(g):
    g.mark(autopilot=False)
    assert ended(g.stop(ASK))
    g.mark()
    assert ended(g.stop(ASK))
    g.mark(autopilot=True)
    g.child_of("head-id")
    assert ended(g.stop(ASK))
    assert g.rows() == []


@with_gate
def test_session_without_a_mark(g):
    (g.home / ".ccfzf" / "heads" / (SID + ".json")).unlink()
    assert ended(g.stop(ASK))


@with_gate
def test_shadow_only_logs_and_is_the_default(g):
    g.mode("shadow")
    assert ended(g.stop(ASK))
    (g.home / ".ccfzf" / "consult-gate").unlink()
    assert ended(g.stop(ASK))
    assert [(r["verdict"], r["mode"]) for r in g.rows()] == [("gate", "shadow")] * 2
    assert g.recorded()


@with_gate
def test_off_does_nothing(g):
    for word in ("off", "junk"):
        g.mode(word)
        assert ended(g.stop(ASK)), word
    assert g.rows() == []


@with_gate
def test_scratchpad_goes_first(g):
    got = g.stop(f"Снимок: {SHOT}\n\n" + ASK)
    assert "~/tmp/claude/" in got["reason"], got
    assert g.rows() == []


@with_gate
def test_broken_journal_does_not_stop_the_turn(g):
    g.log.parent.mkdir(parents=True, exist_ok=True)
    g.log.mkdir()
    assert ended(g.stop(ASK))
