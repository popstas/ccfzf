"""Переписка сессий: письма из транскриптов (messages.db) и `ccfzf --messages`."""
import datetime
import json
import os
import sqlite3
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


@pytest.fixture(autouse=True)
def now(monkeypatch):
    """NOW - начало теста, а не загрузки файла: полный прогон идёт минуты, и «20 секунд назад» устаревает."""
    monkeypatch.setitem(globals(), "NOW", int(time.time()))


def stamp(at=None):
    return datetime.datetime.fromtimestamp(NOW if at is None else at, datetime.timezone.utc).isoformat()


def sent(mid, at=None):
    """Запись отправителя: результат SendMessage."""
    return {"type": "user", "timestamp": stamp(at),
            "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t-" + mid}]},
            "toolUseResult": {"success": True, "message": "delivered", "msg_id": mid}}


def origin(mid, body, name):
    return {"kind": "peer", "from": "uds:/tmp/x.sock", "name": name, "body": body, "msg_id": mid}


def got(mid, body="hello", at=None, name="sender"):
    """Запись получателя: письмо стало ходом."""
    return {"type": "user", "timestamp": stamp(at), "isMeta": True,
            "origin": origin(mid, body, name), "message": {"role": "user", "content": body}}


def absorbed(mid, body="hello", at=None, name="sender"):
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

    def sync(self, related=lambda a, b: False, now=None, bus_files=()):
        CC["messages_sync"](self.db, CC["transcript_stats"](str(self.projects)), related,
                            NOW if now is None else now, bus_files=bus_files)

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


def test_related_is_kept_when_it_disappears(store):
    write(store.projects, sid(1), sent("m1"))
    write(store.projects, sid(2), got("m1"))
    store.sync(related=lambda a, b: True)
    store.sync()
    assert store.db.execute("select a, b from kin").fetchall() == [(sid(1), sid(2))]


def write_bus_history(bus_dir, day, *records, raw=""):
    d = os.path.join(str(bus_dir), "history")
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, day + ".jsonl")
    with open(path, "a", encoding="utf-8") as fh:
        fh.write("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in records) + raw)
    return path


def bus_rec(mid, src, dst, body="hello", at=None, src_name="alpha", dst_name="beta"):
    return {"id": mid, "src": src, "dst": dst, "at": NOW if at is None else at,
            "srcName": src_name, "dstName": dst_name, "body": body}


def test_bus_history_letters_are_synced_incrementally(store, tmp_path):
    bus = tmp_path / "bus"
    path = write_bus_history(
        bus, "2027-01-02",
        bus_rec("b1", sid(1), sid(2), "раз", NOW - 20, "s1", "d2"),
        bus_rec("b2", sid(2), sid(1), "два", NOW - 10, "s2", "d1"),
    )
    store.sync(bus_files=CC["bus_history_stats"](str(bus)))
    assert store.letters() == [
        ("bus:b1:" + sid(2), sid(1), sid(2), NOW - 20, "раз"),
        ("bus:b2:" + sid(1), sid(2), sid(1), NOW - 10, "два"),
    ]
    peer_names = dict(store.db.execute("select sid, name from peer_names"))
    assert peer_names == {sid(1): "d1", sid(2): "s2"}
    offset = lambda: store.db.execute("select offset from files where path = ?", (path,)).fetchone()[0]
    assert offset() == os.path.getsize(path)

    # Переписываем начало тем же числом байт и дописываем третью строку: читаются только новые байты.
    with open(path, "r+b") as fh:
        data = fh.read().replace(b'"b1"', b'"x9"')
        fh.seek(0)
        fh.write(data)
    write_bus_history(bus, "2027-01-02", bus_rec("b3", sid(1), sid(2), "три", NOW - 5, "s1-new", "d2-new"))
    store.sync(bus_files=CC["bus_history_stats"](str(bus)))
    assert offset() == os.path.getsize(path)
    assert [r[0] for r in store.letters()] == ["bus:b1:" + sid(2), "bus:b2:" + sid(1), "bus:b3:" + sid(2)]
    assert dict(store.db.execute("select sid, name from peer_names")) == {sid(1): "s1-new", sid(2): "d2-new"}


def test_bus_history_multi_recipient_same_id_keeps_both(store, tmp_path):
    bus = tmp_path / "bus"
    write_bus_history(
        bus, "2027-01-02",
        bus_rec("same", sid(1), sid(2), "обоим", NOW - 10, "head", "exec-a"),
        bus_rec("same", sid(1), sid(3), "обоим", NOW - 10, "head", "exec-b"),
    )
    store.sync(bus_files=CC["bus_history_stats"](str(bus)))
    assert [(r[0], r[2]) for r in store.letters()] == [
        ("bus:same:" + sid(2), sid(2)),
        ("bus:same:" + sid(3), sid(3)),
    ]


def test_bus_history_incomplete_bad_old_and_surrogates(store, tmp_path):
    bus = tmp_path / "bus"
    old_rec = bus_rec("old", sid(1), sid(2), "старое", NOW - 15 * DAY, "old-s", "old-d")
    bad_shape = {"id": "no-body", "src": sid(1), "dst": sid(2), "at": NOW - 5}
    bad_at = {"id": "bool-at", "src": sid(1), "dst": sid(2), "at": True, "body": "x"}
    surrogate_raw = (
        '{"id":"surr","src":"%s","dst":"%s","at":%d,"srcName":"a\\ud800","dstName":"b\\ud800","body":"hi\\ud800"}\n'
        % (sid(1), sid(2), NOW - 5)
    )
    partial = json.dumps(bus_rec("part", sid(1), sid(2), "ждать", NOW - 2), ensure_ascii=False) + "\n"
    path = write_bus_history(
        bus, "2027-01-02",
        old_rec, bad_shape, bad_at,
        raw="{broken json\n" + surrogate_raw + partial[:25],
    )
    # Протухшие записи в letters и peer_names должны удалиться при sync.
    store.db.execute("insert into peer_names values (?, ?, ?)", (sid(9), NOW - 15 * DAY, "expired"))
    store.db.commit()

    store.sync(bus_files=CC["bus_history_stats"](str(bus)))
    rows = store.letters()
    assert len(rows) == 1
    assert rows[0][0] == "bus:surr:" + sid(2)
    assert rows[0][4] == "hi?"
    peer_names = dict(store.db.execute("select sid, name from peer_names"))
    assert peer_names == {sid(1): "a?", sid(2): "b?"}

    # Дописываем хвост недописанной строки — подхватывается на следующем sync.
    write_bus_history(bus, "2027-01-02", raw=partial[25:])
    store.sync(bus_files=CC["bus_history_stats"](str(bus)))
    assert [r[0] for r in store.letters()] == ["bus:surr:" + sid(2), "bus:part:" + sid(2)]

    # Чужая форма id и время вне диапазона пропускаются, чтение идёт дальше.
    write_bus_history(
        bus, "2027-01-02",
        bus_rec("nul", sid(1) + "\x00", sid(2)), bus_rec("abs", sid(1), "/etc/passwd"),
        bus_rec("huge", sid(1), sid(2), at=10 ** 400), bus_rec("inf", sid(1), sid(2), at=float("inf")),
        bus_rec("next", sid(1), sid(2), "дальше", NOW - 1),
    )
    store.sync(bus_files=CC["bus_history_stats"](str(bus)))
    assert [r[0] for r in store.letters()] == ["bus:surr:" + sid(2), "bus:part:" + sid(2), "bus:next:" + sid(2)]

    # Удалённый файл истории чистится из таблицы files.
    os.unlink(path)
    store.sync(bus_files=CC["bus_history_stats"](str(bus)))
    assert store.db.execute("select count(*) from files where path = ?", (path,)).fetchone() == (0,)


def test_messages_open_upgrades_existing_db_with_peer_names(tmp_path):
    db_path = str(tmp_path / "old.db")
    conn = sqlite3.connect(db_path)
    conn.executescript(
        "create table files(path text primary key, offset integer);"
        "create table letters(id text primary key, src text, dst text, sent real, at real, name text, body text);"
        "create table kin(a text, b text, primary key(a, b));"
        "create table tasks(sid text primary key, task text);"
        "create table titles(path text primary key, mtime real, title text);"
    )
    conn.execute("insert into letters values (?,?,?,?,?,?,?)", ("old1", sid(1), sid(2), NOW, NOW, "n", "старое"))
    conn.commit()
    conn.close()

    upgraded = CC["messages_open"](db_path)
    assert upgraded.execute("select name from sqlite_master where type='table' and name='peer_names'").fetchone() == ("peer_names",)
    assert upgraded.execute("select id, body from letters").fetchall() == [("old1", "старое")]
    upgraded.close()


def test_db_file_is_private(store):
    assert stat.S_IMODE(os.stat(store.path).st_mode) == 0o600


# --- команда ---

class Box:
    """Выдуманная домашняя папка: транскрипты, дети, вольт, метки."""

    def __init__(self, tmp_path):
        self.home = tmp_path
        self.projects = tmp_path / ".claude" / "projects"
        self.projects.mkdir(parents=True)
        self.db = tmp_path / "idx" / "messages.db"
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("CCFZF_", "CLAUDE_WT_"))}
        self.env.update(HOME=str(tmp_path), CCFZF_MESSAGES_DB=str(self.db),
                        CCFZF_FACTS_FILE=str(tmp_path / "facts.json"))
        self.letters = 0

    def put(self, path, data):
        path = self.home / path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(data if isinstance(data, str) else json.dumps(data), encoding="utf-8")

    def session(self, n, name):
        write(self.projects, sid(n), title(name))

    def send(self, a, b, body="hello", at=None):
        self.letters += 1
        mid = "m%04d" % self.letters
        at = NOW - 1000 + self.letters if at is None else at
        write(self.projects, sid(a), sent(mid, at))
        write(self.projects, sid(b), got(mid, body, at, name="from-%d" % a))
        return mid

    def child(self, n, head, **extra):
        self.put(".ccfzf/children/%s.json" % sid(n), {"sessionId": sid(n), "headId": sid(head), **extra})

    def bus_send(self, src, dst, body="hello", at=None, src_name="src", dst_name="dst", day="2027-01-02", mid=None):
        self.letters += 1
        mid = mid or ("bm%04d" % self.letters)
        at = NOW - 1000 + self.letters if at is None else at
        write_bus_history(self.home / ".ccfzf" / "bus", day,
                          bus_rec(mid, src, dst, body, at, src_name, dst_name))
        return mid

    def bus_member(self, member_id, tool="agy", name="", **extra):
        rec = {"id": member_id, "tool": tool, "name": name, "pid": 0, "pidStarted": 0, "boot": "b", **extra}
        self.put(".ccfzf/bus/members/%s.json" % member_id, rec)

    def agy_title(self, member_id, text):
        self.put(".gemini/antigravity-cli/annotations/%s.pbtxt" % member_id, 'title: "%s"\n' % text)

    def codex_entry(self, member_id, name="", moved_from=(), **extra):
        path = self.home / ".ccfzf" / "codex-sessions.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        rec = {"id": member_id, "name": name, **extra}
        if moved_from:
            rec["movedFrom"] = list(moved_from)
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")

    def vault(self, text):
        self.put("vault/tasks.md", text)
        self.put(".claude/vaults-config.md", "## tasks\n- `vault`: `%s`\n- `tasks`: `tasks.md`\n"
                 % (self.home / "vault"))

    def run(self, stdin="", *args):
        return subprocess.run(["bash", SRC, "--messages", *args], env=self.env, input=stdin,
                              capture_output=True, encoding="utf-8", timeout=60)

    def ask(self, **request):
        p = self.run(json.dumps(request) if request else "")
        assert p.returncode == 0, p.stderr
        return json.loads(p.stdout)


@pytest.fixture
def box(tmp_path):
    box = Box(tmp_path)
    for n, name in enumerate(("alpha", "beta", "gamma", "delta"), 1):
        box.session(n, name)
    return box


def ends(answer):
    return [(p["a"]["name"], p["b"]["name"]) for p in answer["pairs"]]


def test_pairs_newest_first_with_count_and_snippet(box):
    box.send(1, 2, "первое")
    box.send(3, 4, "в другой паре")
    box.send(2, 1, "второе\n\n  с   пробелами " + "х" * 200)
    box.put(".ccfzf.sessions.claude-wt.json", {"generated": NOW, "host": "pc", "windows": {sid(2): {}}})
    answer = box.ask()
    assert ends(answer) == [("alpha", "beta"), ("gamma", "delta")]
    first = answer["pairs"][0]
    assert (first["a"]["id"], first["a"]["live"], first["b"]["live"]) == (sid(1), False, True)
    assert (first["count"], first["at"], first["related"]) == (2, NOW - 997, False)
    assert first["snippet"] == ("второе с пробелами " + "х" * 200)[:160]
    assert first["a"]["task"] is None
    assert answer["messages"] == [] and answer["more"] is False


def test_related_pairs_are_hidden_by_default(box):
    box.child(2, 1)
    box.child(3, 2)
    box.send(1, 2)
    box.send(3, 1)          # дед и внук
    box.send(1, 4)
    assert ends(box.ask()) == [("alpha", "delta")]
    everything = box.ask(related=True)
    assert [p["related"] for p in everything["pairs"]] == [False, True, True]


def test_siblings_are_shown(box):
    box.child(2, 1)
    box.child(3, 1)
    box.send(2, 3)
    assert ends(box.ask()) == [("beta", "gamma")]


def test_adopted_child_stays_related_to_its_previous_head(box):
    box.child(2, 3, prevHeadId=sid(1))
    box.child(1, 2)         # и цикл в записях не вешает обход
    box.send(2, 1)
    assert ends(box.ask()) == []


def tasks_of(box):
    return {p[k]["name"]: p[k]["task"] for p in box.ask()["pairs"] for k in "ab"}


def labels(box, by_number):
    box.put(".ccfzf/stats/task-labels.json",
            {sid(n): {"label": text, "source": "tasks.md"} for n, text in by_number.items()})


def test_task_falls_back_to_ancestor_then_shared_store(box):
    box.child(2, 1)
    box.send(2, 3)
    box.send(2, 4)
    labels(box, {4: "из меток"})
    box.vault("- [ ] задача головы\n\t- Сессия alpha\n- [ ] своя задача\n\t- Сессия gamma\n")
    assert tasks_of(box) == {"beta": "задача головы", "gamma": "своя задача", "delta": "из меток"}
    box.vault("")           # недельный отчёт убрал задачи: остаётся то, что в общем хранилище
    assert tasks_of(box) == {"beta": None, "gamma": None, "delta": "из меток"}
    labels(box, {1: "[[нота|задача головы]]", 3: "своя задача", 4: "из меток"})
    assert tasks_of(box) == {"beta": "задача головы", "gamma": "своя задача", "delta": "из меток"}
    box.put(".ccfzf/stats/task-labels.json", "{битый")
    assert tasks_of(box)["delta"] is None


def test_old_tasks_table_is_only_a_fallback_and_is_not_written(box):
    box.send(1, 2)
    box.vault("- [ ] из вольта\n\t- Сессия alpha\n")
    assert tasks_of(box) == {"alpha": "из вольта", "beta": None}
    db = sqlite3.connect(box.db)
    assert db.execute("select count(*) from tasks").fetchone() == (0,)
    rows = [(sid(1), "старая"), (sid(2), "только в старой")]
    with db:
        db.executemany("insert into tasks values (?,?)", rows)
    box.vault("")
    labels(box, {1: "из общего"})
    assert tasks_of(box) == {"alpha": "из общего", "beta": "только в старой"}
    assert sorted(db.execute("select sid, task from tasks")) == rows
    db.close()


def test_messages_of_a_pair_oldest_first_last_500(box):
    path_a, path_b, out, back = sid(1), sid(2), [], []
    for i in range(502):
        out.append(sent("p%03d" % i, NOW - 600 + i))
        back.append(got("p%03d" % i, "письмо %d" % i, NOW - 600 + i))
    write(box.projects, path_a, *out)
    write(box.projects, path_b, *back)
    box.send(1, 3, "чужая пара")
    messages = box.ask(pair=[sid(2), sid(1)])["messages"]
    assert len(messages) == 500
    assert messages[0] == {"id": "p002", "at": NOW - 598, "from": sid(1), "text": "письмо 2", "hit": False}
    assert messages[-1]["id"] == "p501"


def test_messages_of_a_hidden_related_pair_still_come(box):
    box.child(2, 1)
    box.send(1, 2, "от головы")
    answer = box.ask(pair=[sid(1), sid(2)])
    assert answer["pairs"] == [] and [m["text"] for m in answer["messages"]] == ["от головы"]


def test_query_matches_text_or_names_and_marks_hits(box):
    box.send(1, 2, "Отчёт готов, смотри парсер")
    box.send(2, 1, "принято")
    box.send(3, 4, "ничего про это")
    found = box.ask(query="ОТЧЕТ парсер", pair=[sid(1), sid(2)])
    assert ends(found) == [("alpha", "beta")]
    assert (found["pairs"][0]["count"], found["pairs"][0]["snippet"]) == (1, "Отчёт готов, смотри парсер")
    assert [m["hit"] for m in found["messages"]] == [True, False]
    # Слова из разных писем пару не находят, из имён — находят, не сужая count.
    assert ends(box.ask(query="отчет принято")) == []
    by_name = box.ask(query="gamma delta")
    assert ends(by_name) == [("gamma", "delta")] and by_name["pairs"][0]["count"] == 1


def test_limit_and_more(box):
    box.send(1, 2)
    box.send(3, 4)
    answer = box.ask(limit=1)
    assert ends(answer) == [("gamma", "delta")] and answer["more"] is True
    assert box.ask(limit=0)["more"] is True          # границы 1-2000
    assert box.ask(limit=999999)["more"] is False


def test_recent_keeps_only_pairs_with_a_fresh_last_letter(box):
    box.send(1, 2, at=NOW - 7200)
    box.send(3, 4, at=NOW - 7200)
    box.send(4, 3, at=NOW - 30)     # пара свежая по последнему письму
    assert ends(box.ask()) == [("gamma", "delta"), ("alpha", "beta")]
    answer = box.ask(recent=3600, limit=1)
    assert ends(answer) == [("gamma", "delta")] and answer["more"] is False
    assert answer["pairs"][0]["count"] == 2


def test_recent_adds_the_last_three_letters_oldest_first(box):
    box.send(1, 2, "самое старое", at=NOW - 9000)
    box.send(2, 1, "за сроком, но в тройке", at=NOW - 8000)
    box.send(1, 2, "второе", at=NOW - 20)
    box.send(2, 1, "третье", at=NOW - 10)
    letters = box.ask(recent=60)["pairs"][0]["letters"]
    assert letters == [{"at": NOW - 8000, "from": sid(2), "text": "за сроком, но в тройке"},
                       {"at": NOW - 20, "from": sid(1), "text": "второе"},
                       {"at": NOW - 10, "from": sid(2), "text": "третье"}]


def test_letters_text_is_collapsed_and_cut_to_200(box):
    box.send(1, 2, "  раз\n\n\tдва  " + "х" * 300)
    text = box.ask(recent=3600)["pairs"][0]["letters"][0]["text"]
    assert text == ("раз два " + "х" * 300)[:200]


def test_without_recent_the_answer_has_no_letters(box):
    box.send(1, 2)
    assert "letters" not in box.ask()["pairs"][0]


@pytest.mark.parametrize("recent", ["60", 0, True, 1209601])
def test_recent_must_be_an_integer_in_range(box, recent):
    p = box.run(json.dumps({"recent": recent}))
    assert (p.returncode, p.stdout) == (2, ""), p.stderr
    assert "recent" in p.stderr


def test_renamed_session_is_one_pair_with_the_new_name(box):
    box.send(1, 2)
    assert ends(box.ask()) == [("alpha", "beta")]
    box.session(1, "omega")
    box.send(2, 1)
    answer = box.ask()
    assert ends(answer) == [("omega", "beta")] and answer["pairs"][0]["count"] == 2


def test_a_session_without_a_title_is_named_by_its_letter(box):
    box.send(7, 1)
    assert ends(box.ask()) == [("alpha", "from-7")]


def test_hidden_sessions_are_left_out(box):
    box.put(".ccfzf/hide-config.json", {"names": ["beta"]})
    box.send(1, 2)
    box.send(3, 4)
    assert ends(box.ask()) == [("gamma", "delta")]


@pytest.mark.parametrize("request_text", [
    "{", "[]", '{"related": 1}', '{"query": 5}', '{"pair": ["x"]}', '{"limit": "5"}'])
def test_bad_json_exits_2(box, request_text):
    p = box.run(request_text)
    assert (p.returncode, p.stdout) == (2, ""), p.stderr
    assert p.stderr.startswith("ccfzf: --messages:")


def test_a_broken_database_exits_1(box):
    box.put("idx/messages.db", "это не sqlite, а просто текст подлиннее заголовка базы данных " * 9)
    p = box.run()
    assert (p.returncode, p.stdout) == (1, ""), p.stderr
    assert "messages failed" in p.stderr


@pytest.mark.parametrize("flag", ["--state", "--dump", "--search", "--print"])
def test_messages_takes_no_other_mode(box, flag):
    p = box.run("", flag)
    assert p.returncode == 2 and "other mode flags" in p.stderr, (p.stdout, p.stderr)


# --- шина agy/codex в --messages ---

def test_bus_agy_codex_pair_names_and_fallback(box):
    agy_id, codex_id, renamed_id, gone_id = sid(10), sid(11), sid(12), sid(13)
    box.agy_title(agy_id, "agy-pbtxt")
    box.codex_entry(codex_id, name="codex-journal")
    box.agy_title(renamed_id, "stale-pbtxt")
    box.bus_member(renamed_id, tool="agy", name="fresh-bus-name")
    # gone_id не отвечает, его нет ни в members, ни в children, ни в pbtxt/journal — имя только из dstName.
    box.bus_send(agy_id, codex_id, "agy->codex", src_name="old-agy", dst_name="old-codex")
    box.bus_send(renamed_id, gone_id, "rename->gone", src_name="old-ren", dst_name="saved-dst-name")
    box.bus_send(agy_id, sid(1), "agy->claude", src_name="old-agy", dst_name="stale-claude")
    box.bus_member(sid(1), tool="claude", name="bus-claude-name")

    answer = box.ask()
    by_pair = {tuple(sorted((p["a"]["id"], p["b"]["id"]))): (p["a"]["name"], p["b"]["name"])
               for p in answer["pairs"]}
    assert by_pair[tuple(sorted((agy_id, codex_id)))] == ("agy-pbtxt", "codex-journal")
    assert by_pair[tuple(sorted((renamed_id, gone_id)))] == ("fresh-bus-name", "saved-dst-name")
    # У Claude приоритет custom-title из транскрипта выше bus_members.name.
    assert by_pair[tuple(sorted((sid(1), agy_id)))] == ("alpha", "agy-pbtxt")


def test_bus_related_uses_agent_id_and_three_level_chain(box):
    head_id = sid(20)
    coord_spawn, coord_agent = sid(21), sid(22)
    exec1_spawn, exec1_agent = sid(23), sid(24)
    exec2_spawn, exec2_agent = sid(25), sid(26)

    box.agy_title(head_id, "proj-head")
    box.bus_member(coord_agent, tool="agy", name="proj-coord")
    box.bus_member(exec1_agent, tool="codex", name="exec-one")
    box.bus_member(exec2_agent, tool="codex", name="exec-two")
    box.put(".ccfzf/children/%s.json" % coord_spawn,
            {"sessionId": coord_spawn, "agentId": coord_agent, "headId": head_id, "name": "proj-coord"})
    box.put(".ccfzf/children/%s.json" % exec1_spawn,
            {"sessionId": exec1_spawn, "agentId": exec1_agent, "headId": coord_agent, "name": "exec-one"})
    box.put(".ccfzf/children/%s.json" % exec2_spawn,
            {"sessionId": exec2_spawn, "agentId": exec2_agent, "headId": coord_agent, "name": "exec-two"})
    box.vault("- [ ] главная задача\n\t- Сессия proj-head\n")

    box.bus_send(head_id, coord_agent, "h->c")
    box.bus_send(coord_agent, exec1_agent, "c->e1")
    box.bus_send(head_id, exec1_agent, "h->e1")
    box.bus_send(exec1_agent, exec2_agent, "e1->e2")

    # По умолчанию (related=False) видны только братья exec-one <-> exec-two, задача наследуется от proj-head.
    only_unrelated = box.ask()
    assert ends(only_unrelated) == [("exec-one", "exec-two")]
    pair = only_unrelated["pairs"][0]
    assert pair["a"]["task"] == "главная задача" and pair["b"]["task"] == "главная задача"
    assert pair["related"] is False

    # При related=True все 4 пары на месте, предки/потомки помечены related=True.
    all_pairs = box.ask(related=True)["pairs"]
    rel_map = {tuple(sorted((p["a"]["id"], p["b"]["id"]))): p["related"] for p in all_pairs}
    assert rel_map == {
        tuple(sorted((head_id, coord_agent))): True,
        tuple(sorted((coord_agent, exec1_agent))): True,
        tuple(sorted((head_id, exec1_agent))): True,
        tuple(sorted((exec1_agent, exec2_agent))): False,
    }


def test_bus_related_and_task_survive_codex_moved_id(box):
    h1, h2 = sid(30), sid(31)
    c_spawn, c1, c2 = sid(32), sid(33), sid(34)

    box.agy_title(h1, "head-old")
    box.agy_title(h2, "head-new")
    box.bus_member(h1, tool="agy", name="head-old", movedTo=h2)
    box.bus_member(h2, tool="agy", name="head-new")
    box.put(".ccfzf/children/%s.json" % c_spawn,
            {"sessionId": c_spawn, "agentId": c1, "headId": h1, "name": "codex-exec"})
    box.codex_entry(c2, name="codex-exec", moved_from=[c1])
    box.bus_member(c1, tool="codex", name="codex-exec", movedTo=c2)
    box.bus_member(c2, tool="codex", name="codex-exec")
    box.vault("- [ ] задача переехавшей головы\n\t- Сессия head-old\n")

    box.bus_send(c2, h2, "после переезда обоих")
    box.bus_send(c2, sid(1), "постороннему")

    assert ends(box.ask()) == [("alpha", "codex-exec")]
    pair_unrel = box.ask()["pairs"][0]
    assert pair_unrel["b"]["task"] == "задача переехавшей головы"

    rel_map = {tuple(sorted((p["a"]["id"], p["b"]["id"]))): p["related"]
               for p in box.ask(related=True)["pairs"]}
    assert rel_map[tuple(sorted((c2, h2)))] is True
    assert rel_map[tuple(sorted((c2, sid(1))))] is False


def test_bus_live_member_without_window_is_live(box):
    alive_id, dead_id, moved_id = sid(40), sid(41), sid(42)
    started = CC["live_proc_started"](os.getpid())
    boot = CC["boot_id"]()
    box.bus_member(alive_id, tool="agy", name="live-agy", pid=os.getpid(), pidStarted=started, boot=boot)
    box.bus_member(dead_id, tool="codex", name="dead-codex", pid=999999, pidStarted=1, boot=boot)
    box.bus_member(moved_id, tool="agy", name="moved-agy", pid=os.getpid(), pidStarted=started, boot=boot,
                   movedTo=alive_id)

    box.bus_send(alive_id, dead_id, "one")
    box.bus_send(alive_id, moved_id, "two")
    live_map = {p[k]["id"]: p[k]["live"] for p in box.ask(related=True)["pairs"] for k in "ab"}
    assert live_map == {alive_id: True, dead_id: False, moved_id: False}


def test_bus_letters_work_with_recent_query_and_hide(box):
    a_id, b_id, c_id = sid(50), sid(51), sid(52)
    box.bus_member(a_id, tool="agy", name="агент-йод")
    box.bus_member(b_id, tool="codex", name="скрытый-тест")
    box.bus_member(c_id, tool="codex", name="публичный-воркер")
    box.put(".ccfzf/hide-config.json", {"names": ["скрытый-*"]})

    box.bus_send(a_id, b_id, "секретная Ёлка", at=NOW - 10)
    box.bus_send(a_id, c_id, "обычная ёлка готова", at=NOW - 5)

    answer = box.ask(recent=3600, query="елка готова")
    assert ends(answer) == [("агент-йод", "публичный-воркер")]
    pair = answer["pairs"][0]
    assert pair["letters"] == [{"at": NOW - 5, "from": a_id, "text": "обычная ёлка готова"}]
