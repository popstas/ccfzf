"""Переписка сессий: письма из транскриптов (messages.db) и `ccfzf --messages`."""
import datetime
import json
import os
import stat
import subprocess
import sys
import time

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

CC = harness.load()
SRC = str(harness.SRC)
NOW = int(time.time())
DAY = 86400


def sid(n):
    return "aaaaaaaa-1111-2222-3333-%012d" % n


def stamp(at):
    return datetime.datetime.fromtimestamp(at, datetime.timezone.utc).isoformat()


def sent(mid, at=NOW):
    """Запись отправителя: результат SendMessage."""
    return {"type": "user", "timestamp": stamp(at),
            "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t-" + mid}]},
            "toolUseResult": {"success": True, "message": "delivered", "msg_id": mid}}


def origin(mid, body, name):
    return {"kind": "peer", "from": "uds:/tmp/x.sock", "name": name, "body": body, "msg_id": mid}


def got(mid, body="hello", at=NOW, name="sender"):
    """Запись получателя: письмо стало ходом."""
    return {"type": "user", "timestamp": stamp(at), "isMeta": True,
            "origin": origin(mid, body, name), "message": {"role": "user", "content": body}}


def absorbed(mid, body="hello", at=NOW, name="sender"):
    """Письмо, поглощённое посреди хода."""
    return {"type": "attachment", "timestamp": stamp(at),
            "attachment": {"type": "queued_command", "origin": origin(mid, body, name)}}


def title(name):
    return {"type": "custom-title", "customTitle": name}


def line(record):
    # Claude Code пишет JSON без пробелов, и отсев строк по байтам на это опирается.
    return json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n"


def write(projects, session, *records, raw=""):
    d = os.path.join(str(projects), "-p")
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, session + ".jsonl")
    with open(path, "a", encoding="utf-8") as fh:
        fh.write("".join(line(r) for r in records) + raw)
    return path


# --- сборка писем ---

class Store:
    def __init__(self, tmp_path):
        self.projects = tmp_path / "projects"
        self.path = str(tmp_path / "idx" / "messages.db")
        self.db = CC["messages_open"](self.path)

    def sync(self, related=lambda a, b: False, task_of=lambda s: None, now=NOW):
        CC["messages_sync"](self.db, str(self.projects), related, task_of, now)

    def letters(self):
        return self.db.execute("select id, src, dst, at, body from letters "
                               "where src is not null and dst is not null order by at, id").fetchall()


@pytest.fixture
def store(tmp_path):
    return Store(tmp_path)


def test_letter_is_joined_from_both_sides(store):
    write(store.projects, sid(1), sent("m1", NOW - 10))
    write(store.projects, sid(2), got("m1", "раз два", NOW - 5))
    store.sync()
    assert store.letters() == [("m1", sid(1), sid(2), NOW - 5, "раз два")]


def test_letter_absorbed_mid_turn_is_read_from_attachment(store):
    write(store.projects, sid(1), sent("m1"))
    write(store.projects, sid(2), absorbed("m1", "посреди хода"))
    store.sync()
    assert store.letters() == [("m1", sid(1), sid(2), NOW, "посреди хода")]


def test_same_msg_id_twice_is_one_letter(store):
    write(store.projects, sid(1), sent("m1", NOW - 20))
    write(store.projects, sid(2), got("m1", at=NOW - 5), absorbed("m1", at=NOW - 10))
    store.sync()
    assert store.letters() == [("m1", sid(1), sid(2), NOW - 10, "hello")]


def test_subagent_handback_without_msg_id_is_not_a_letter(store):
    handback = got("m1")
    del handback["origin"]["msg_id"]
    write(store.projects, sid(2), handback)
    store.sync()
    assert store.db.execute("select count(*) from letters").fetchone() == (0,)
    assert CC["message_side"](handback) == []


def test_other_records_are_not_letters():
    side = CC["message_side"]
    failed = sent("m1")
    failed["toolUseResult"]["success"] = False
    for record in (None, [], failed, {"type": "user", "origin": {"kind": "human", "msg_id": "m"}},
                   {"type": "attachment", "attachment": "x"}, {"toolUseResult": "msg_id"}):
        assert side(record) == []


def test_one_side_only_is_hidden_until_the_other_is_read(store):
    write(store.projects, sid(1), sent("m1"))
    store.sync()
    assert store.letters() == []
    write(store.projects, sid(2), got("m1"))
    store.sync()
    assert [r[:3] for r in store.letters()] == [("m1", sid(1), sid(2))]


def test_unfinished_last_line_waits_for_the_next_read(store):
    write(store.projects, sid(1), sent("m1"))
    whole = line(got("m1"))
    write(store.projects, sid(2), raw=whole[:40])
    store.sync()
    assert store.letters() == []
    write(store.projects, sid(2), raw=whole[40:])
    store.sync()
    assert len(store.letters()) == 1


def test_second_sync_reads_only_appended_bytes(store):
    path = write(store.projects, sid(1), sent("m1"))
    store.sync()
    offset = lambda: store.db.execute("select offset from files where path = ?", (path,)).fetchone()[0]
    assert offset() == os.path.getsize(path)
    # Начало переписано тем же числом байт: прочитанное второй раз не читается.
    with open(path, "r+b") as fh:
        data = fh.read().replace(b'"m1"', b'"m9"')
        fh.seek(0)
        fh.write(data)
    write(store.projects, sid(1), sent("m2"))
    store.sync()
    assert offset() == os.path.getsize(path)
    assert sorted(r[0] for r in store.db.execute("select id from letters")) == ["m1", "m2"]


def test_letters_older_than_14_days_are_dropped(store):
    write(store.projects, sid(1), sent("old", NOW - 15 * DAY), sent("new"), sent("half", NOW - 15 * DAY))
    write(store.projects, sid(2), got("old", at=NOW - 15 * DAY), got("new"))
    store.sync()
    assert [r[0] for r in store.db.execute("select id from letters")] == ["new"]


def test_files_untouched_for_14_days_are_not_opened(store):
    path = write(store.projects, sid(1), sent("m1"))
    os.utime(path, (NOW - 15 * DAY, NOW - 15 * DAY))
    store.sync()
    assert store.db.execute("select count(*) from files").fetchone() == (0,)


def test_shortened_transcript_does_not_duplicate_letters(store):
    path = write(store.projects, sid(1), sent("m1"), sent("m2"))
    write(store.projects, sid(2), got("m1"), got("m2"))
    store.sync()
    os.unlink(path)
    write(store.projects, sid(1), sent("m1"))
    store.sync()
    assert [r[0] for r in store.letters()] == ["m1", "m2"]


def test_related_and_task_are_kept_when_they_disappear(store):
    write(store.projects, sid(1), sent("m1"))
    write(store.projects, sid(2), got("m1"))
    store.sync(related=lambda a, b: True, task_of=lambda s: "задача " + s[-1])
    store.sync()
    assert store.db.execute("select a, b from kin").fetchall() == [(sid(1), sid(2))]
    assert sorted(store.db.execute("select sid, task from tasks")) == [
        (sid(1), "задача 1"), (sid(2), "задача 2")]


def test_task_found_later_is_filled_in(store):
    write(store.projects, sid(1), sent("m1"))
    write(store.projects, sid(2), got("m1"))
    store.sync()
    assert store.db.execute("select count(*) from tasks").fetchone() == (0,)
    store.sync(task_of=lambda s: "позже" if s == sid(2) else None)
    assert store.db.execute("select sid, task from tasks").fetchall() == [(sid(2), "позже")]


def test_db_file_is_private(store):
    assert stat.S_IMODE(os.stat(store.path).st_mode) == 0o600
