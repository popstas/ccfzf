"""wt-progress.sh + answers.py: `<id>.answers.json` - значимые ответы сессии.

Пишет stop: вопросы из любого текста хода и помеченный `claude-wt mark
important` итог. Читает кадр пикера в windows11-manager (docs/hooks.md
«Answers history»). Тексты и времена в транскриптах придуманы.
"""
import itertools
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from harness import stamp, write_jsonl
from test_hooks import SID, SUPPORTED, Home

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

ASK = "1. Выкатываем сегодня или ждём завтра?\n- a) да\n- b) нет"
ASK2 = "2. Мержим PR или ещё одно ревью?\n- a) мержим\n- b) ревью"
TAIL = "Жду ответа."
REPORT = "Итог: всё сделано.\n\n" + "Подробная строка отчёта о проделанной работе.\n" * 5


def user(at, text="сделай", pid="p1"):
    row = {"type": "user", "timestamp": stamp(at), "message": {"role": "user", "content": text}}
    if pid:
        row["promptId"] = pid
    return row


def tool(at, pid="p1"):
    return user(at, [{"type": "tool_result", "tool_use_id": "t", "content": "ok"}], pid)


MESSAGES = itertools.count()


def said(at, text, stop_reason="tool_use", **extra):
    return dict({"type": "assistant", "timestamp": stamp(at), "message": {
        "id": "m%d" % next(MESSAGES), "role": "assistant", "stop_reason": stop_reason,
        "content": [{"type": "text", "text": text}]}}, **extra)


class Turn(Home):
    """Сессия: `start` настоящим хуком, записи транскрипта - от `self.now`."""

    def __init__(self):
        super().__init__()
        self.file = self.state_dir / (SID + ".answers.json")
        self.mark_file = self.state_dir / (SID + ".mark.json")
        self.rows = []
        self.now = time.time()

    def fire(self, event, env=None, **stdin):
        res = self.run("wt-progress.sh", event, stdin=self.stdin(**stdin), env=env)
        assert res.returncode == 0 and res.stderr == "", res.stderr

    def start(self, prompt="дальше"):
        self.fire("start", hook_event_name="UserPromptSubmit", prompt=prompt)

    def add(self, *rows):
        self.rows += rows
        write_jsonl(self.transcript, self.rows)

    def stop(self, answer, env=None):
        self.add(said(self.now, answer, stop_reason="end_turn"))
        self.fire("stop", env=env, hook_event_name="Stop", last_assistant_message=answer)

    def mark(self, at=None):
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.mark_file.write_text(json.dumps({"at": int(self.now if at is None else at)}))

    def items(self):
        return json.loads(self.file.read_text(encoding="utf-8"))["items"]


def with_turn(fn):
    def run():
        t = Turn()
        try:
            fn(t)
        finally:
            t.close()
    run.__name__ = fn.__name__
    run.__doc__ = fn.__doc__
    return run


@with_turn
def test_questions_in_last_text_keep_choices_id(t):
    t.start()
    t.add(user(t.now))
    t.stop("Два вопроса.\n\n" + ASK)
    [item] = t.items()
    assert item["kind"] == "questions" and item["id"] == t.state()["choices"]["id"]
    assert item["message"] == "Два вопроса."
    assert item["questions"][0]["n"] == 1 and item["questions"][0]["options"] == {"a": "да", "b": "нет"}
    assert abs(item["at"] - time.time()) < 5 and item["at"] >= t.state()["humanAt"]


@with_turn
def test_questions_before_short_tail_are_saved(t):
    t.start()
    t.add(user(t.now), said(t.now - 0, ASK), tool(t.now))
    t.now += 30
    t.stop(TAIL)
    [item] = t.items()
    assert item["kind"] == "questions" and item["at"] == int(t.now - 30)
    assert t.state()["choices"] is None


@with_turn
def test_only_last_text_with_questions_per_turn(t):
    t.start()
    t.add(user(t.now), said(t.now, ASK), tool(t.now), said(t.now, ASK2), tool(t.now))
    t.stop(TAIL)
    [item] = t.items()
    assert [q["n"] for q in item["questions"]] == [2]


@with_turn
def test_mark_saves_longest_text_of_turn(t):
    t.start()
    t.add(user(t.now), said(t.now, REPORT), tool(t.now))
    t.mark()
    t.stop("Сессия закроется сама.")
    [item] = t.items()
    assert item["kind"] == "marked" and item["text"] == REPORT.strip()
    assert set(item) == {"id", "at", "kind", "text"}
    assert not t.mark_file.exists()


@with_turn
def test_mark_of_text_with_questions_adds_no_duplicate(t):
    t.start()
    t.add(user(t.now))
    t.mark()
    t.stop(REPORT + "\n" + ASK)
    assert [i["kind"] for i in t.items()] == ["questions"]
    assert not t.mark_file.exists()


@with_turn
def test_mark_before_a_mid_turn_insert_still_makes_the_end_loud(t):
    """Вставка посреди хода сдвигает `turnAt`, но не начало хода в транскрипте."""
    t.start()
    t.add(user(t.now - 100))
    t.mark(t.now - 50)
    t.start("вставка")
    (t.state_dir / (SID + ".wait.json")).write_text(json.dumps({"kind": "external", "ask": "x", "setAt": 1}))
    t.stop(REPORT)
    assert t.state()["quiet"] is False


@with_turn
def test_stale_mark_is_ignored(t):
    t.start()
    t.mark(t.now - 100)
    t.add(user(t.now))
    t.stop(REPORT)
    assert not t.file.exists() and not t.mark_file.exists()


@with_turn
def test_previous_turn_text_is_not_taken(t):
    """Без promptId границу даёт turnAt."""
    t.start()
    t.add(user(t.now - 600, pid=None), said(t.now - 590, ASK, stop_reason="end_turn"), user(t.now, pid=None))
    t.stop(TAIL)
    assert not t.file.exists()


@with_turn
def test_task_notification_turn_keeps_to_itself(t):
    """turnAt на таком ходе не двигается: тексты и пометка прошлого хода - мимо."""
    t.start()
    t.add(user(t.now - 60, pid="old"), said(t.now - 50, ASK), tool(t.now - 50, "old"),
          said(t.now - 40, REPORT, stop_reason="end_turn"))
    state = t.state_dir / (SID + ".state.json")
    data = json.loads(state.read_text())
    data["turnAt"] = int(t.now - 60)
    state.write_text(json.dumps(data))
    t.mark(t.now - 45)  # прерванный или прошлый ход
    t.start("<task-notification>готово</task-notification>")
    assert t.state()["turnAt"] == int(t.now - 60)
    t.add(user(t.now - 5, "<task-notification>готово</task-notification>", "new"))
    t.stop(TAIL)
    assert not t.file.exists() and not t.mark_file.exists()


@with_turn
def test_mid_turn_insertion_keeps_texts(t):
    """Вставка посреди хода двигает turnAt вперёд: вопросы и пометка этого хода остаются."""
    t.start()
    t.add(user(t.now - 60), said(t.now - 50, ASK), tool(t.now - 50), said(t.now - 40, REPORT), tool(t.now - 40),
          {"type": "attachment", "timestamp": stamp(t.now - 10), "attachment": {"type": "queued_command"}})
    t.mark(t.now - 45)
    t.start("сообщение посреди хода")  # turnAt = сейчас
    t.stop(TAIL)
    assert [(i["kind"], i["at"]) for i in t.items()] == [
        ("questions", int(t.now - 50)), ("marked", int(t.now - 40))]


@with_turn
def test_turn_at_later_than_records_does_not_cut_turn(t):
    """turnAt - секунды хука: записи хода бывают раньше него, границу даёт promptId."""
    t.start()
    t.now -= 5
    t.add(user(t.now))
    t.mark()
    t.stop(REPORT)
    assert [i["kind"] for i in t.items()] == ["marked"]


@with_turn
def test_sidechain_text_is_not_taken(t):
    t.start()
    t.add(user(t.now), said(t.now, ASK, isSidechain=True), tool(t.now))
    t.stop(TAIL)
    assert not t.file.exists()


@with_turn
def test_keeps_ten_items(t):
    for n in range(12):
        t.now = time.time()  # ход позже пунктов прошлых ходов
        t.start()
        t.add(user(t.now, pid="p%d" % n))
        t.mark()
        t.stop("итог %d" % n)
    assert [i["text"] for i in t.items()] == ["итог %d" % n for n in range(2, 12)]


@with_turn
def test_next_start_keeps_file(t):
    t.start()
    t.add(user(t.now))
    t.stop(ASK)
    before = t.file.read_text()
    t.start()
    assert t.file.read_text() == before


@with_turn
def test_plain_turn_does_not_touch_file(t):
    t.start()
    t.add(user(t.now))
    t.stop("Готово.")
    assert not t.file.exists()
    t.state_dir.mkdir(parents=True, exist_ok=True)
    t.file.write_text("что было")
    t.stop("Готово.")
    assert t.file.read_text() == "что было"


@with_turn
def test_broken_file_is_replaced(t):
    t.state_dir.mkdir(parents=True, exist_ok=True)
    for broken in ("{", "[]", '{"items": 5}'):
        t.file.write_text(broken)
        t.start()
        t.add(user(t.now))
        t.stop(ASK)
        assert [i["kind"] for i in t.items()] == ["questions"], broken


@with_turn
def test_repeated_stop_replaces_turn_item(t):
    """Stop-хук, вернувший ход в работу, даёт второй stop того же хода."""
    t.start()
    t.add(user(t.now - 5))
    t.stop(ASK)
    t.stop(TAIL)
    assert [i["kind"] for i in t.items()] == ["questions"]


@with_turn
def test_long_marked_text_is_cut(t):
    t.start()
    t.add(user(t.now))
    t.mark()
    t.stop("я" * 20000)
    text = t.items()[0]["text"]
    assert len(text.encode("utf-8")) <= 16 * 1024 and text.endswith("…")


@with_turn
def test_answers_are_in_place_before_review(t):
    """Кто увидел review в state.json, историю уже находит."""
    seen = t.root / "seen"
    probe = t.root / "probe.py"
    probe.write_text(
        "import json, subprocess, sys\n"
        "d = sys.argv[sys.argv.index('--dir') + 1]\n"
        "state = json.load(open(d + '/%s.state.json'))['state']\n"
        "open(%r, 'w').write(state)\n" % (SID, str(seen)))
    t.start()
    t.add(user(t.now))
    t.stop(ASK, env={"ANSWERS_PY": str(probe)})
    assert seen.read_text() == "active" and t.state()["state"] == "review"


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
