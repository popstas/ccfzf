"""Поле `taskStatus` сессии в `--state`: статус из `<id>.task-status.json`
(пишет `claude-wt task status`), только пока он про последний ответ."""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_state_mode import A, B, build_home, run_dump, run_state

LIST = [{"id": "run", "name": "Можно запускать", "turn": "agent", "when": "a"},
        {"id": "done", "name": "Готово", "turn": "done", "when": "b"}]
SAVED = {"hash": "x", "answer": 100, "id": "run", "confidence": 0.9, "manual": False,
         "at": "2026-12-01T10:00:00.000Z", "top": [], "line": None, "previous": None}
FIELD = {"name": "Можно запускать", "turn": "agent", "confidence": 0.9, "manual": False,
         "at": "2026-12-01T10:00:00.000Z"}


def put(tmp, rel, data):
    path = os.path.join(tmp, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(data if isinstance(data, str) else json.dumps(data))


def side(tmp, sid, kind, data):
    put(tmp, ".claude/claude-wt/%s.%s.json" % (sid, kind), data)


def statuses(tmp, items=LIST, **settings):
    put(tmp, ".config/claude-wt-statuses.json", {"statuses": items, "settings": settings})


def world(tmp, state="review"):
    build_home(tmp, [A, B])
    statuses(tmp)
    side(tmp, A, "state", {"sessionId": A, "state": state, "updated": int(time.time())})
    side(tmp, A, "answer", {"text": "ok", "at": 100})
    side(tmp, A, "task-status", SAVED)


def field(tmp, sid=A):
    out = run_state(tmp, os.path.join(tmp, "dump.json"))
    return {s["id"]: s for s in out["sessions"]}[sid].get("taskStatus")


def test_the_field_is_the_saved_status_named_by_the_list(tmp_path):
    tmp = str(tmp_path)
    world(tmp)
    assert field(tmp) == FIELD
    assert field(tmp, B) is None
    statuses(tmp, [dict(LIST[0], name="Пуск", turn="you"), LIST[1]])
    assert field(tmp) == dict(FIELD, name="Пуск", turn="you")


def test_a_working_agent_and_a_newer_answer_hide_it(tmp_path):
    tmp = str(tmp_path)
    world(tmp, state="active")
    assert field(tmp) is None
    world(tmp)
    side(tmp, A, "answer", {"text": "новый", "at": 101})
    assert field(tmp) is None
    os.remove(os.path.join(tmp, ".claude/claude-wt/%s.answer.json" % A))
    assert field(tmp) is None
    side(tmp, A, "task-status", dict(SAVED, answer=None))
    assert field(tmp) is None


def test_codex_questions_are_identified_by_the_turn_of_asked(tmp_path):
    tmp = str(tmp_path)
    world(tmp)
    os.remove(os.path.join(tmp, ".claude/claude-wt/%s.answer.json" % A))
    side(tmp, A, "asked", {"turnId": "t1", "questions": []})
    side(tmp, A, "task-status", dict(SAVED, answer="t1"))
    assert field(tmp) == FIELD
    side(tmp, A, "asked", {"turnId": "t2", "questions": []})
    assert field(tmp) is None


def test_unknown_id_low_confidence_and_no_list(tmp_path):
    tmp = str(tmp_path)
    world(tmp)
    side(tmp, A, "task-status", dict(SAVED, id="gone"))
    assert field(tmp) is None
    side(tmp, A, "task-status", dict(SAVED, confidence=0.59))
    assert field(tmp) is None
    side(tmp, A, "task-status", dict(SAVED, confidence=0.59, manual=True))
    assert field(tmp) == dict(FIELD, confidence=0.59, manual=True)
    statuses(tmp, minConfidence=0.95)
    side(tmp, A, "task-status", SAVED)
    assert field(tmp) is None
    side(tmp, A, "task-status", dict(SAVED, confidence=None))  # вопросы -> decide
    assert field(tmp) == dict(FIELD, confidence=None)
    os.remove(os.path.join(tmp, ".config/claude-wt-statuses.json"))
    assert field(tmp) is None


def test_broken_files_do_not_break_state(tmp_path):
    tmp = str(tmp_path)
    world(tmp)
    for bad in ("{", "[]", json.dumps(dict(SAVED, id=["run"])), json.dumps(dict(SAVED, confidence="x")),
                json.dumps(dict(SAVED, at=1))):
        side(tmp, A, "task-status", bad)
        assert field(tmp) is None, bad
    side(tmp, A, "task-status", SAVED)
    for bad in ("{", "[]", '{"statuses": 1}', '{"statuses": ["x"]}',
                '{"statuses": [{"id": "run", "name": "\\ud800", "turn": "agent"}]}',
                '{"statuses": [{"id": "run", "name": "a", "turn": "agent"}], "settings": 1}'):
        put(tmp, ".config/claude-wt-statuses.json", bad)
        field(tmp)  # ответ есть, код 0
    statuses(tmp)
    side(tmp, A, "answer", "[]")
    assert field(tmp) is None


def turns(tmp, value, items=LIST):
    put(tmp, ".config/claude-wt-statuses.json", {"statuses": items, "turns": value})


def test_color_comes_from_turns_of_the_file(tmp_path):
    tmp = str(tmp_path)
    world(tmp)
    assert field(tmp) == FIELD  # файл без turns - ключа color нет
    mine = [{"id": "agent", "name": "Agent", "color": "red"}]
    turns(tmp, mine)
    assert field(tmp) == dict(FIELD, color="red")
    turns(tmp, mine, [dict(LIST[0], turn="done"), LIST[1]])
    assert field(tmp) == dict(FIELD, turn="done", color="green")


def test_broken_turns_drop_only_the_color(tmp_path):
    tmp = str(tmp_path)
    world(tmp)
    for bad in ("agent", 5, None, {"agent": "red"}, ["agent"], [{"name": "Agent", "color": "red"}],
                [{"id": ["agent"], "color": "red"}], [{"id": "agent"}], [{"id": "agent", "color": "pink"}],
                [{"id": "agent", "color": ["red"]}], [{"id": "agent", "color": {"a": 1}}],
                [{"id": "agent", "color": "\ud800"}]):
        turns(tmp, bad)
        assert field(tmp) == FIELD, bad


def test_the_dump_is_the_same(tmp_path):
    tmp = str(tmp_path)
    world(tmp)
    dump = os.path.join(tmp, "dump.json")

    def dumped():
        run_dump(tmp, dump)
        with open(dump, encoding="utf-8") as fh:
            return json.load(fh)["sessions"]

    with_status = dumped()
    os.remove(os.path.join(tmp, ".claude/claude-wt/%s.task-status.json" % A))
    assert dumped() == with_status
