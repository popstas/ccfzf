"""hooks/dialog.py: файл вопросов AskUserQuestion и текст хода из хвоста транскрипта."""
import importlib.util
import json
import os
import pathlib
import sys
import tempfile
import threading
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("dialog", ROOT / "hooks" / "dialog.py")
dialog = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dialog)

CALL = "toolu_01"
QUESTIONS = [{"header": "Ветка", "question": "Какую ветку взять?", "multiSelect": False,
              "options": [{"label": "main", "description": "основная"}, {"label": "dev", "description": ""}]},
             {"header": "Зачем", "question": "Второй вопрос?", "multiSelect": True, "options": []}]
TOOL_INPUT = {"questions": QUESTIONS}


def human(text="спроси"):
    return {"type": "user", "message": {"role": "user", "content": text}}


def say(text):
    return {"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": text}]}}


def use(call_id, name="Bash", tool_input=None):
    return {"type": "assistant", "message": {"role": "assistant", "content": [
        {"type": "tool_use", "id": call_id, "name": name, "input": tool_input or {}}]}}


def result(call_id):
    return {"type": "user", "toolUseResult": {}, "message": {"role": "user", "content": [
        {"type": "tool_result", "tool_use_id": call_id, "content": "ok"}]}}


def ask(call_id=CALL):
    return use(call_id, "AskUserQuestion", TOOL_INPUT)


def text_of(rows, call_id=CALL, questions=None):
    got = dialog.turn_text(rows, call_id, questions or dialog.questions_of(TOOL_INPUT))
    return got and got[0]


def test_build_keeps_order_and_fields():
    out = dialog.build({"tool_use_id": CALL, "tool_input": TOOL_INPUT}, "Какую ветку взять?")
    assert list(out) == ["question", "toolUseId", "questions"]
    assert out["toolUseId"] == CALL and out["questions"] == QUESTIONS


def test_build_without_tool_use_id_omits_it():
    assert "toolUseId" not in dialog.build({"tool_input": TOOL_INPUT}, "q")


def test_build_caps_fields_options_and_questions():
    big = {"questions": [{"question": "я" * 5000, "header": "h", "multiSelect": "да",
                          "options": [{"label": "o%d" % i, "description": "d" * 3000} for i in range(30)]}
                         for _ in range(15)]}
    out = dialog.build({"tool_input": big}, "q")["questions"]
    assert len(out) == dialog.QUESTIONS_MAX
    assert len(out[0]["question"]) == dialog.FIELD_MAX and out[0]["multiSelect"] is False
    assert len(out[0]["options"]) == dialog.OPTIONS_MAX
    assert len(out[0]["options"][0]["description"]) == dialog.FIELD_MAX


def test_build_odd_tool_input_writes_nothing():
    for tool_input in ["строка", None, {}, {"questions": "?"}, {"questions": []}, {"questions": [7, None]}]:
        assert dialog.build({"tool_input": tool_input}, "q") is None, tool_input
    assert dialog.build({"tool_input": TOOL_INPUT}, "") is None


def test_turn_text_joins_text_blocks_around_tool_use():
    rows = [human(), say("Первый абзац."), use("t0"), result("t0"), say("Второй абзац."), ask()]
    assert text_of(rows) == "Первый абзац.\n\nВторой абзац."


def test_turn_text_stops_at_human_prompt_not_at_tool_result():
    rows = [say("прошлый ход"), human("новый запрос"), say("до"), use("t0"), result("t0"),
            {"type": "user", "isMeta": True, "message": {"role": "user", "content": "вставка"}},
            say("после"), ask()]
    assert text_of(rows) == "до\n\nпосле"


def peer(text="задание от head"):
    """Сообщение другой сессии: isMeta и promptSource system, но ход начинает оно."""
    return {"type": "user", "isMeta": True, "promptSource": "system",
            "origin": {"kind": "peer", "from": "uds:/run/user/1000/cc-socks/1.sock", "name": "head", "body": text},
            "message": {"role": "user", "content": "Another Claude session sent a message:\n<cross-session-message>" + text}}


def test_turn_text_peer_message_is_the_turn_boundary():
    rows = [human(), say("прошлый ход"), use("t0"), result("t0"), peer(), say("настоящий текст"), ask()]
    assert text_of(rows) == "настоящий текст"
    # Тот же ход без peer-границы дотянулся бы до промпта человека.
    assert text_of([human(), say("прошлый ход"), use("t0"), result("t0"), say("настоящий текст"), ask()]) \
        == "прошлый ход\n\nнастоящий текст"


def test_turn_text_peer_boundary_keeps_the_other_rules():
    side = {**peer(), "isSidechain": True}
    assert text_of([human(), say("до"), side, say("после"), ask()]) == "до\n\nпосле", "субагент ход не начинает"
    notice = {**peer(), "origin": {"kind": "task-notification"}}
    assert text_of([human(), say("до"), notice, say("после"), ask()]) == "до\n\nпосле"
    assert text_of([peer(), say("а"), use("t0"), result("t0"), say("б"), ask()]) == "а\n\nб", "tool_result не граница"


def test_turn_text_ignores_text_after_the_call_and_other_calls():
    rows = [human(), say("до"), ask(), say("позже"), ask("toolu_02")]
    assert text_of(rows) == "до"
    assert text_of(rows, "toolu_02") == "до\n\nпозже"


def test_turn_text_without_call_is_none_and_without_text_is_empty():
    assert dialog.turn_text([human(), say("текст")], CALL, dialog.questions_of(TOOL_INPUT)) is None
    assert text_of([human(), ask()]) == ""


def test_turn_text_reads_blocks_before_the_call_in_one_row():
    row = {"type": "assistant", "message": {"content": [
        {"type": "text", "text": "в одной записи"},
        {"type": "tool_use", "id": CALL, "name": "AskUserQuestion", "input": TOOL_INPUT},
        {"type": "text", "text": "после вызова"}]}}
    assert text_of([human(), row]) == "в одной записи"


def test_turn_text_without_id_matches_questions_and_skips_answered_calls():
    qs = dialog.questions_of(TOOL_INPUT)
    rows = [human("1"), say("старый ход"), ask("old"), result("old"), human("2"), say("новый ход")]
    assert dialog.turn_text(rows, "", qs) is None, "тот же вопрос, но на него уже ответили"
    got = dialog.turn_text(rows + [ask("new")], "", qs)
    assert got == ("новый ход", True)
    assert dialog.turn_text(rows + [use("x", "AskUserQuestion", {"questions": [{"question": "иной"}]})], "", qs) is None


def test_turn_text_limit_is_in_bytes():
    rows = [human(), say("я" * 20000), ask()]
    text = text_of(rows)
    assert len(text.encode()) <= dialog.MESSAGE_MAX and text.endswith("…")


def write_rows(path, rows):
    path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows), encoding="utf-8")


class Chase:
    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)
        self.file = self.dir / "s.dialog.json"
        self.transcript = self.dir / "s.jsonl"
        self.stdin = {"tool_use_id": CALL, "tool_input": TOOL_INPUT}
        self.expected = dialog.build(self.stdin, "Какую ветку взять?")
        self.file.write_text(json.dumps(self.expected), encoding="utf-8")

    def run(self, wait_ms=300):
        return dialog.chase(str(self.file), str(self.transcript), self.expected, wait_ms, 10)

    def data(self):
        return json.loads(self.file.read_text(encoding="utf-8"))


def test_chase_appends_message_in_place():
    c = Chase()
    write_rows(c.transcript, [human(), say("Текст хода"), ask()])
    assert c.run() is True
    assert c.data() == {**c.expected, "message": "Текст хода"} and list(c.data()) == [
        "question", "toolUseId", "message", "questions"]
    assert not list(c.dir.glob("*.new"))


def test_chase_waits_for_the_transcript_to_catch_up():
    c = Chase()
    write_rows(c.transcript, [human()])
    late = threading.Timer(0.1, lambda: write_rows(c.transcript, [human(), say("Позже"), ask()]))
    late.start()
    assert c.run(wait_ms=2000) is True
    assert c.data()["message"] == "Позже"


def test_chase_does_not_resurrect_an_erased_file():
    c = Chase()
    write_rows(c.transcript, [human(), say("Текст"), ask()])
    c.file.unlink()
    assert c.run() is False
    assert not c.file.exists()


def test_chase_leaves_another_call_alone():
    c = Chase()
    write_rows(c.transcript, [human(), say("Текст"), ask()])
    other = dialog.build({"tool_use_id": "toolu_99", "tool_input": TOOL_INPUT}, "Какую ветку взять?")
    c.file.write_text(json.dumps(other), encoding="utf-8")
    assert c.run() is False
    assert c.data() == other


def test_chase_gives_up_at_the_ceiling_and_keeps_the_file():
    c = Chase()
    write_rows(c.transcript, [human(), say("Текст без вызова")])
    t0 = time.monotonic()
    assert c.run(wait_ms=200) is False
    assert time.monotonic() - t0 < 1.5
    assert c.data() == c.expected


def test_chase_without_text_adds_no_message():
    c = Chase()
    write_rows(c.transcript, [human(), ask()])
    assert c.run() is False
    assert "message" not in c.data()


def test_chase_reads_a_tail_window_of_a_big_transcript():
    c = Chase()
    filler = [say("н" * 1000) for _ in range(200)]  # ~200 КБ: больше окна в 64 КБ
    write_rows(c.transcript, [human("старый")] + filler + [human("свежий"), say("Нужный текст"), ask()])
    assert c.run() is True and c.data()["message"] == "Нужный текст"
    # Промпт человека дальше окна: догон растит окно, и в начале текста - самый первый блок хода.
    write_rows(c.transcript, [human("старый"), say("ПЕРВЫЙ")] + [say("а" * 1000) for _ in range(200)] + [ask()])
    c.file.write_text(json.dumps(c.expected), encoding="utf-8")
    assert c.run() is True and c.data()["message"].startswith("ПЕРВЫЙ")


def test_main_write_and_chase_cli(monkeypatch=None):
    """CLI: write кладёт файл, на кривом входе стирает прежний."""
    import io
    c = Chase()
    c.file.unlink()
    old_stdin = sys.stdin
    try:
        sys.stdin = io.StringIO(json.dumps(c.stdin))
        assert dialog.main(["dialog.py", "write", str(c.file), "Какую ветку взять?"]) == 0
        assert c.data() == c.expected
        sys.stdin = io.StringIO(json.dumps({"tool_input": "строка"}))
        assert dialog.main(["dialog.py", "write", str(c.file), "q"]) == 0
        assert not c.file.exists()
        sys.stdin = io.StringIO("не json")
        assert dialog.main(["dialog.py", "write", str(c.file), "q"]) == 0
    finally:
        sys.stdin = old_stdin
