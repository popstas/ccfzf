"""hooks/divergence.py: ответ человека вида `1a 2c+` против рекомендации.

Вопросы берутся из `<id>.asked.json` (choices.py --asked), строки — в журнал
JSONL, одна на вопрос; совпадения тоже. Текст здесь придуман.
"""
import json
import os
import pathlib
import subprocess
import sys

HOOKS = pathlib.Path(__file__).resolve().parent.parent / "hooks"
SCRIPT = HOOKS / "divergence.py"
sys.path.insert(0, str(HOOKS))
sys.dont_write_bytecode = True
from divergence import parse_answer  # noqa: E402

ASKED = {"id": "q1", "questions": [
    {"n": 1, "text": "Как строим?", "options": {"a": "A, потом B (рекомендую)", "b": "Сразу B"},
     "recommended": "a"},
    {"n": 2, "text": "Куда кладём?", "options": {"a": "сюда (рекомендую)", "b": "туда", "c": "никуда"},
     "recommended": "a"},
]}


def run(tmp, prompt, asked=ASKED, asked_mtime=None, snoozed=None):
    """Запуск как из хука; возвращает строки журнала."""
    asked_path, log = tmp / "s.asked.json", tmp / "d" / "divergence.jsonl"
    if asked is not None:
        asked_path.write_text(json.dumps(asked, ensure_ascii=False), encoding="utf-8")
        if asked_mtime is not None:
            os.utime(asked_path, (asked_mtime, asked_mtime))
    if snoozed is not None:
        (tmp / "snoozed.json").write_text(snoozed if isinstance(snoozed, str) else json.dumps(snoozed))
    res = subprocess.run(
        [sys.executable, "-I", str(SCRIPT), "--prompt-file", "-", "--asked", str(asked_path),
         "--session", "sid", "--cwd", "/w", "--log", str(log)],
        input=prompt.encode("utf-8"), capture_output=True,
        env={"LANG": "C", "PATH": "/usr/bin:/bin", "HOME": str(tmp), "CCFZF_HINTS_DIR": str(tmp)}, timeout=10)
    assert res.returncode == 0 and not res.stdout, res
    if not log.exists():
        return []
    return [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]


def test_letters_and_comment(tmp_path):
    lines = run(tmp_path, "1a 2c+\n\nДобавлю, что B потом.")
    assert [(l["n"], l["kind"], l["chosen"], l["plus"]) for l in lines] == [
        (1, "match", "a", False), (2, "diverge", "c", True)], lines
    assert all(l["comment"] == "Добавлю, что B потом." for l in lines)
    first = lines[0]
    assert first["session"] == "sid" and first["cwd"] == "/w" and first["askedId"] == "q1"
    assert first["question"] == "Как строим?" and first["recommended"] == "a"
    assert first["options"] == ASKED["questions"][0]["options"]
    assert first["ts"][:2] == "20" and first["ts"][-6] in "+-", first["ts"]


def test_number_without_letter_is_free(tmp_path):
    lines = run(tmp_path, "1 - при первом вето автопилот выключается")
    assert len(lines) == 1
    assert (lines[0]["kind"], lines[0]["chosen"], lines[0]["plus"]) == ("free", None, False)
    assert lines[0]["comment"] == "при первом вето автопилот выключается"
    lines = run(tmp_path, "2: никуда не кладём")
    assert (lines[-1]["n"], lines[-1]["kind"], lines[-1]["comment"]) == (2, "free", "никуда не кладём")


def test_unknown_number_skipped(tmp_path):
    lines = run(tmp_path, "3b 1b")
    assert [(l["n"], l["kind"], l["chosen"]) for l in lines] == [(1, "diverge", "b")], lines


def test_numbered_instruction_is_not_answer(tmp_path):
    assert run(tmp_path, "1. сделай X") == []
    assert run(tmp_path, "10 минут подожди") == []
    assert run(tmp_path, "1abc") == []


def test_no_recommendation_is_norec(tmp_path):
    asked = {"id": "q2", "questions": [
        {"n": 1, "text": "Как?", "options": {"a": "так", "b": "иначе"}, "recommended": None}]}
    lines = run(tmp_path, "1b", asked)
    assert [(l["kind"], l["chosen"], l["recommended"], l["comment"]) for l in lines] == [
        ("norec", "b", None, None)]


def test_asked_removed_after_write(tmp_path):
    assert len(run(tmp_path, "1a 2b")) == 2
    assert not (tmp_path / "s.asked.json").exists()


def test_second_answer_writes_nothing(tmp_path):
    assert len(run(tmp_path, "1a")) == 1
    assert len(run(tmp_path, "1b", asked=None)) == 1, "второй ответ без asked.json ничего не дописал"


def test_broken_asked_writes_nothing(tmp_path):
    for bad in ("{broken", "[]", '{"questions": 5}', '{"questions": [{"n": "x"}]}'):
        (tmp_path / "s.asked.json").write_text(bad, encoding="utf-8")
        assert run(tmp_path, "1a", asked=None) == [], bad


def test_parse_answer():
    assert parse_answer("1a 2c+") == ([(1, "a", False, None, False), (2, "c", True, None, False)], None)
    assert parse_answer("1a, 2B") == ([(1, "a", False, None, False), (2, "b", False, None, False)], None)
    assert parse_answer(" 1a\n\nещё") == ([(1, "a", False, None, False)], "ещё")
    assert parse_answer("1a 2 — своё\n3b ок") == (
        [(1, "a", False, None, False), (2, None, False, "своё", False), (3, "b", False, None, False)], "ок")
    assert parse_answer("1. сделай X") == ([], None)
    assert parse_answer("1 сделай") == ([], None)
    assert parse_answer("1a" + " x" * 400)[1] == ("x " * 250)[:500].strip()


def test_ok_question_is_marked(tmp_path):
    """Вопрос-ок (метка в choices.py) пишется с `ok: true`, прочие — без ключа."""
    asked = {"id": "q2", "questions": [
        {"n": 1, "text": "Мержим? (ок)", "options": {"a": "да", "b": "нет"}, "recommended": None, "ok": True},
        {"n": 2, "text": "Как?", "options": {"a": "так", "b": "иначе"}, "recommended": "a"}]}
    rows = run(tmp_path, "1a 2b", asked)
    assert [r.get("ok") for r in rows] == [True, None]
    assert "ok" not in rows[1]


def test_three_digit_numbers(tmp_path):
    asked = {"id": "q3", "questions": [{**q, "n": n} for n, q in zip((101, 102), ASKED["questions"])]}
    lines = run(tmp_path, "101a 102b", asked)
    assert [(l["n"], l["kind"], l["chosen"]) for l in lines] == [
        (101, "match", "a"), (102, "diverge", "b")], lines
    lines = run(tmp_path, "102 - своё", asked)
    assert (lines[-1]["n"], lines[-1]["kind"]) == (102, "free"), lines


def test_auto_mark(tmp_path):
    """`1a!` - «этот вопрос агент должен был решить сам»: `auto` только у помеченных."""
    lines = run(tmp_path, "1a! 2c\n\nтак и делай")
    assert [(l["n"], l["chosen"], l["plus"], l.get("auto")) for l in lines] == [
        (1, "a", False, True), (2, "c", False, None)], lines
    assert "auto" not in lines[1]
    assert all(l["comment"] == "так и делай" for l in lines)


def test_auto_mark_and_plus_in_any_order():
    for token in ("1a!+", "1a+!"):
        answers, comment = parse_answer(token + " 2b!, 3c.")
        assert answers == [(1, "a", True, None, True), (2, "b", False, None, True),
                           (3, "c", False, None, False)], token
        assert comment == ".", token


def test_doubled_mark_is_not_answer():
    for token in ("1a!!", "1a++", "1a!+!", "1!", "1!a"):
        assert parse_answer(token) == ([], None), token


def test_auto_mark_kept_with_own_text(tmp_path):
    lines = run(tmp_path, "1a!\n1 - но без кеша")
    assert [(l["chosen"], l["plus"], l["auto"], l["comment"]) for l in lines] == [
        ("a", True, True, "но без кеша")], lines


def test_auto_mark_dropped_by_last_answer(tmp_path):
    lines = run(tmp_path, "1a! 1b")
    assert [(l["chosen"], "auto" in l) for l in lines] == [("b", False)], lines


def test_own_answer_has_no_auto_mark(tmp_path):
    lines = run(tmp_path, "1 - сам! решай")
    assert [(l["kind"], "auto" in l) for l in lines] == [("free", False)], lines


def test_marked_line_ends_own_text(tmp_path):
    """`2b!` кончает свой текст первого вопроса, как `2b`."""
    lines = run(tmp_path, "1 - своё\nв две строки\n2b!")
    assert [(l["n"], l["chosen"], l.get("auto"), l["comment"]) for l in lines] == [
        (1, None, None, "своё\nв две строки"), (2, "b", True, None)], lines


def test_row_carries_the_time_of_the_question(tmp_path):
    lines = run(tmp_path, "1a", asked_mtime=1_800_000_123.9)
    assert lines[0]["askedAt"] == 1_800_000_123
    assert "snoozed" not in lines[0]


def test_snoozed_only_when_seen_after_the_question(tmp_path):
    asked = 1_800_000_000
    for seen, expected in ((asked - 1, False), (asked, True), (asked + 500, True)):
        (tmp_path / "d" / "divergence.jsonl").unlink(missing_ok=True)
        [line] = run(tmp_path, "1a", asked_mtime=asked, snoozed={"sid": {"until": asked + 60, "seen": seen}})
        assert line.get("snoozed", False) is expected, seen
        assert line["kind"] == "match" and line["chosen"] == "a"


def test_broken_snoozed_file_changes_nothing(tmp_path):
    for bad in ("{", "[1]", '{"sid": 5}', '{"sid": {"seen": "x"}}', '{"other": {"seen": 9999999999}}'):
        (tmp_path / "d" / "divergence.jsonl").unlink(missing_ok=True)
        [line] = run(tmp_path, "1a", snoozed=bad)
        assert "snoozed" not in line, bad
