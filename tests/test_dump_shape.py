"""Форма дампа для оконного трекера."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

CC = harness.load()

FULL = {
    "id": "a1", "cwd": "/p", "file": "/d/a1.jsonl", "projects": ["p"],
    "title": "t", "gist": "g", "doing": "d", "mtime": 100.0, "age": "1m",
    "live": True, "frozen": False, "kind": "interactive", "parent": "",
    "activityAt": 99, "pid": 7, "tty": "pts/0", "tmux": None, "agent": {},
    "window": None, "shell": False, "shellCmd": "",
}


def test_dump_keeps_exactly_what_the_reader_uses():
    # Читателей у файла два, оба в windows11-manager/src/claude-wt/sessions.js.
    # Список сверен по ним; лишнее поле здесь — это байты, которые оба процесса
    # разбирают четырежды в минуту и выбрасывают.
    assert CC["DUMP_KEEP"] == (
        "id", "title", "cwd", "live", "mtime", "kind", "parent", "activityAt",
        "shell",
    ), CC["DUMP_KEEP"]


def test_the_command_text_stays_out_of_the_dump():
    # Дамп читает windows11-manager и везёт дальше, в MQTT и Home Assistant;
    # командная строка может нести токены — ей место только в --state.
    got = CC["dump_record"]({**FULL, "shell": True, "shellCmd": "curl -H 'Bearer x'"})
    assert got["shell"] is True and "shellCmd" not in got, got


def test_dump_record_drops_everything_else():
    got = CC["dump_record"](FULL)
    assert set(got) == set(CC["DUMP_KEEP"]), got
    assert got["id"] == "a1" and got["activityAt"] == 99, got


def test_dump_record_keeps_the_head_id_only_when_there_is_one():
    head_id = "cccccccc-1111-2222-3333-444444444444"
    got = CC["dump_record"]({**FULL, "head": "head-x", "headId": head_id})
    assert got.get("headId") == head_id, got
    # Имя головы читателю дампа не нужно.
    assert "head" not in got, got
    assert "headId" not in CC["dump_record"]({**FULL, "headId": ""})
    assert "headId" not in CC["dump_record"](FULL)


def test_dump_record_shouts_when_a_field_is_missing():
    # Проекция — единственное место, где сходятся два писателя одного файла.
    # Молча отдать читателю запись без title значило бы стереть ему индекс.
    try:
        CC["dump_record"]({"id": "a1"})
    except KeyError:
        return
    raise AssertionError("ожидался KeyError на неполной записи")


def test_dump_record_keeps_the_task_only_when_there_is_one():
    task = {"text": "Задача", "done": False, "vault": "v"}
    assert CC["dump_record"]({**FULL, "task": task})["task"] == task
    assert "task" not in CC["dump_record"]({**FULL, "task": None})
    assert "task" not in CC["dump_record"](FULL)


def test_a_row_of_an_unknown_vendor_keeps_it_and_the_full_agent():
    # Сегодня ccfzf таких строк не делает; если появятся, дамп не должен выдать
    # их за Claude: vendor копируется как есть, agent - полной проекцией.
    row = dict(FULL, vendor="gemini", live=False, agent={"state": "review", "summary": "s"})
    out = CC["dump_record"](row)
    assert out["vendor"] == "gemini", out
    assert out["agent"] == dict(CC["DUMP_CODEX_AGENT"], state="review", summary="s"), out
