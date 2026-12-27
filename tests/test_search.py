"""Поиск по репликам транскриптов: `ccfzf --search` и его индекс."""
import datetime
import json
import os
import sqlite3
import stat
import subprocess
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

CC = harness.load()
SRC = str(harness.SRC)


def sid(n):
    return "aaaaaaaa-1111-2222-3333-%012d" % n


def iso(at):
    return datetime.datetime.fromtimestamp(at, datetime.timezone.utc).isoformat()


def user(content, at=1000, **extra):
    return {"type": "user", "timestamp": iso(at),
            "message": {"role": "user", "content": content}, **extra}


def agent(text, at=1000, **extra):
    return {"type": "assistant", "timestamp": iso(at),
            "message": {"role": "assistant", "content": [{"type": "text", "text": text}]}, **extra}


def line(record):
    # Claude Code пишет JSON без пробелов, и отсев строк по байтам на это опирается.
    return json.dumps(record, separators=(",", ":")) + "\n"


def write(projects, session, *records, proj="-p", raw=""):
    d = os.path.join(str(projects), proj)
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, session + ".jsonl")
    with open(path, "a", encoding="utf-8") as fh:
        fh.write("".join(line(r) for r in records) + raw)
    return path


# --- что считается репликой ---

def test_a_human_message_and_an_agent_answer_are_replies():
    assert CC["search_text"](user("почему падает парсер")) == ("user", "почему падает парсер")
    assert CC["search_text"](user([{"type": "text", "text": "раз"}, {"type": "image"},
                                   {"type": "text", "text": "два"}])) == ("user", "раз\nдва")
    assert CC["search_text"](agent("нашёл причину")) == ("agent", "нашёл причину")


def test_system_reminders_are_cut_out_of_a_human_message():
    got = CC["search_text"](user("<system-reminder>\nсекрет\n</system-reminder>\nпривет"))
    assert got == ("user", "привет")
    assert CC["search_text"](user("<system-reminder>только это</system-reminder>")) is None


def test_a_slash_command_keeps_its_name_and_arguments():
    role, text = CC["search_text"](user(
        "<command-message>do</command-message>\n<command-name>/do</command-name>\n"
        "<command-args>почини прайс</command-args>"))
    assert role == "user"
    assert text.split() == ["/do", "почини", "прайс"]


def test_a_bang_command_keeps_the_command_and_drops_its_output():
    # `!ls` человек набрал сам, а вывод — это вывод инструмента, его не ищут.
    assert CC["search_text"](user("<bash-input>ls -la</bash-input>")) == ("user", "ls -la")
    assert CC["search_text"](user("<bash-stdout>итого 0</bash-stdout><bash-stderr></bash-stderr>")) is None
    assert CC["search_text"](user("<bash-stderr>нет файла</bash-stderr>")) is None


@pytest.mark.parametrize("record", [
    user([{"type": "tool_result", "content": "вывод"}]),
    user("вывод", toolUseResult={"stdout": "вывод"}),
    {"type": "assistant", "message": {"content": [{"type": "thinking", "thinking": "мысли"}]}},
    {"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Bash"}]}},
    user("вставка", isMeta=True), agent("вставка", isMeta=True),
    user("субагент", isSidechain=True), agent("субагент", isSidechain=True),
    user("сводка", isCompactSummary=True), agent("сводка", isCompactSummary=True),
    user("из claude -p", entrypoint="sdk-cli"), agent("из sdk", entrypoint="sdk-py"),
    {"type": "system", "content": "служебное"},
    ["не словарь"],
])
def test_everything_else_is_not_a_reply(record):
    assert CC["search_text"](record) is None


def test_marks_and_broken_surrogates_are_scrubbed_from_a_reply():
    # \x02 и \x03 — метки совпадения во фрагменте, а одинокий суррогат sqlite не
    # принимает вовсе и ронял бы догон на каждом запросе.
    role, text = CC["search_text"](user("а\x02б\x03в \ud800"))
    assert text == "а б в ?"


# --- догон индекса ---

def index(tmp_path):
    tmp_path.mkdir(exist_ok=True)
    db = CC["search_open"](str(tmp_path / "s.db"))
    projects = tmp_path / "projects"
    projects.mkdir(exist_ok=True)

    def sync():
        CC["search_sync"](db, str(projects))
        return sorted(t for (t,) in db.execute("select text from msgs"))

    return projects, sync


def test_a_second_sync_adds_only_what_was_appended(tmp_path):
    projects, sync = index(tmp_path)
    write(projects, sid(1), user("первая"), agent("вторая"))
    assert sync() == ["вторая", "первая"]
    assert sync() == ["вторая", "первая"]
    write(projects, sid(1), user("третья"))
    assert sync() == ["вторая", "первая", "третья"]


def test_an_unfinished_last_line_is_indexed_once_when_finished(tmp_path):
    projects, sync = index(tmp_path)
    tail = line(user("хвост"))
    write(projects, sid(1), user("целая"), raw=tail[:20])
    assert sync() == ["целая"]
    write(projects, sid(1), raw=tail[20:-1])   # всё, кроме перевода строки
    assert sync() == ["целая"]
    write(projects, sid(1), raw="\n")
    assert sync() == ["хвост", "целая"]
    assert sync() == ["хвост", "целая"]


def test_a_shrunk_file_is_reread_and_a_removed_one_is_forgotten(tmp_path):
    projects, sync = index(tmp_path)
    path = write(projects, sid(1), user("длинная старая реплика"), user("ещё одна"))
    write(projects, sid(2), user("соседняя"))
    sync()
    os.remove(path)
    write(projects, sid(1), user("новая"))
    assert sync() == ["новая", "соседняя"]
    os.remove(path)
    assert sync() == ["соседняя"]


def test_the_same_session_in_two_project_dirs_survives_losing_one(tmp_path):
    projects, sync = index(tmp_path)
    write(projects, sid(1), user("из первой"), proj="-a")
    other = write(projects, sid(1), user("из второй"), proj="-b")
    sync()
    os.remove(other)
    assert sync() == ["из первой"]


def test_a_broken_line_is_skipped_and_subagents_are_not_read(tmp_path):
    projects, sync = index(tmp_path)
    write(projects, sid(1), user("до"), raw='{"type":"user",битая\n')
    write(projects, sid(1), user("после \udc80"))
    write(projects, "agent-1", user("субагент"), proj=os.path.join("-p", sid(1), "subagents"))
    assert sync() == ["до", "после ?"]


# --- запрос ---

def test_every_word_is_a_quoted_prefix():
    assert CC["search_query"]("выкатк claude-wt", "") == '("выкатк"*) AND ("claude-wt"*)'


def test_the_other_layout_is_an_alternative_for_the_same_word():
    assert CC["search_query"]("rjl", "код") == '("rjl"* OR "код"*)'
    assert CC["search_query"]("12 rjl", "12 код") == '("12"*) AND ("rjl"* OR "код"*)'


def test_a_second_line_with_another_word_count_is_ignored():
    assert CC["search_query"]("rjl gfhcth", "код") == '("rjl"*) AND ("gfhcth"*)'


def test_word_counts_are_compared_before_wordless_words_are_dropped():
    # Пикер шлёт вторую строку в другой раскладке: там «ж» становится «;», а
    # отдельный знак едет одинаковым в обеих. Выбрось их до сверки числа слов —
    # и пары разъедутся или строка 2 пропадёт целиком.
    assert CC["search_query"]("ж код", "; rjl") == '("ж"*) AND ("код"* OR "rjl"*)'
    assert CC["search_query"]("; rjl", "ж код") == '("ж"*) AND ("rjl"* OR "код"*)'
    assert CC["search_query"]("- rjl", "- код") == '("rjl"* OR "код"*)'


def test_quotes_are_doubled_and_wordless_words_are_dropped():
    assert CC["search_query"]('a"b', "") == '("a""b"*)'
    assert CC["search_query"]("*** - код", "") == '("код"*)'
    assert CC["search_query"]("*** -", "*** -") == ""
    assert CC["search_query"]("", "") == ""


def test_e_and_yo_are_spellings_of_one_word():
    assert CC["search_query"]("отчет", "") == '("отчет"* OR "отчёт"*)'
    assert CC["search_query"]("Отчёт", "") == '("отчёт"* OR "отчет"*)'
    assert CC["search_query"]("Claude код", "") == '("Claude"*) AND ("код"*)'


# --- команда ---

class Box:
    def __init__(self, tmp_path):
        self.home = tmp_path
        self.projects = tmp_path / ".claude" / "projects"
        self.projects.mkdir(parents=True)
        self.work = tmp_path / "work"
        self.work.mkdir()
        self.db = tmp_path / "idx" / "search.db"
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("CCFZF_")}
        self.env.update(HOME=str(tmp_path), CCFZF_SEARCH_DB=str(self.db),
                        CCFZF_FACTS_FILE=str(tmp_path / "facts.json"))

    def session(self, n, *records, cwd=None, title=None):
        head = [{"type": "system", "cwd": str(cwd or self.work)}]
        if title:
            head.append({"type": "custom-title", "customTitle": title})
        return write(self.projects, sid(n), *head, *records)

    def popen(self, *args):
        return subprocess.Popen(["bash", SRC, *args], env=self.env, stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding="utf-8")

    def search(self, query, alt=None):
        p = self.popen("--search")
        out, err = p.communicate(query + "\n" + (alt + "\n" if alt is not None else ""), timeout=60)
        assert p.returncode == 0, err
        return json.loads(out)


@pytest.fixture
def box(tmp_path):
    return Box(tmp_path)


def ids(answer):
    return [r["id"] for r in answer["results"]]


def test_all_words_must_be_in_one_reply(box):
    box.session(1, user("парсер упал"), agent("прайс пустой"))
    box.session(2, user("Парсер теряет прайсы"))
    assert ids(box.search("парсер прайс")) == [sid(2)]


@pytest.mark.parametrize("query, text", [
    ("отчет", "готов Отчёт"),
    ("отчёт", "готов отчет"),
    ("Ёлк", "елка"),
    ("перевел", "перевёл строки"),                  # «ё» на третьей «е» слова
    ("трехколесный", "трёхколёсный велосипед"),     # две «ё» в слове
    ("трёхколёсный", "трехколесный велосипед"),
])
def test_e_finds_yo_and_back(box, query, text):
    box.session(1, user(text))
    got = box.search(query)
    assert ids(got) == [sid(1)]
    # Фрагмент — исходный текст, с тем написанием, что в реплике.
    assert got["results"][0]["snippet"].replace("\x02", "").replace("\x03", "") == text


def test_a_result_describes_the_freshest_matching_reply(box):
    box.session(1, user("старый парсер", at=100), agent("новый парсер готов", at=300),
                user("о другом", at=400), title="price-import")
    box.session(2, user("парсер посередине", at=200))
    got = box.search("gfhcth", "парсер")
    assert ids(got) == [sid(1), sid(2)]
    assert got["more"] is False
    assert got["results"][0] == {
        "id": sid(1), "title": "price-import", "cwd": str(box.work), "at": 300,
        "role": "agent", "snippet": "новый \x02парсер\x03 готов"}


def test_no_more_than_fifty_sessions_newest_first(box):
    for n in range(51):
        box.session(n, user("парсер", at=1000 + n))
    got = box.search("парсер")
    assert ids(got) == [sid(n) for n in range(50, 0, -1)]
    assert got["more"] is True


def test_hidden_sessions_do_not_take_places_in_the_limit(box):
    for n in range(50):
        box.session(n, user("парсер", at=1000 + n))
    box.session(60, user("парсер", at=5000), title="morning-time-1")
    got = box.search("парсер")
    assert len(got["results"]) == 50 and sid(60) not in ids(got)
    assert got["more"] is False


def test_a_removed_directory_is_marked_missing(box):
    box.session(1, user("парсер"), cwd=box.home / "gone")
    box.session(2, user("парсер", at=900))
    first, second = box.search("парсер")["results"]
    assert first["missing"] is True and "missing" not in second


@pytest.mark.parametrize("query, found", [
    ("OR", True), ('a" OR "b', True), ('a" NOT "b', False), ("claude-wt", True), ("C:\\x", True), ('"a', True),
    ("NEAR(a b)", False), ("text:a", False), ('"', False), ("-", False), ("^a", True),
    ("*** -", False), ("", False)])
def test_fts5_operators_and_quotes_are_plain_text(box, query, found):
    box.session(1, user('OR claude-wt C:\\x "a b"'))
    assert ids(box.search(query)) == ([sid(1)] if found else [])


def test_an_operator_word_finds_itself(box):
    box.session(1, user("это OR то"))
    box.session(2, user("ни то ни это"))
    assert ids(box.search("OR")) == [sid(1)]


def test_a_junk_line_before_cwd_does_not_cost_the_answer(box):
    write(box.projects, sid(1), ["не словарь"], {"type": "system", "cwd": str(box.work)},
          user("парсер"))
    assert [r["cwd"] for r in box.search("парсер")["results"]] == [str(box.work)]


def test_a_query_that_is_not_utf8_still_searches_the_rest(box):
    box.session(1, user("парсер xyz"))
    p = subprocess.run(["bash", SRC, "--search"], env=box.env, capture_output=True, timeout=60,
                       input="парсер x".encode() + b"\xff\n")
    assert p.returncode == 0, p.stderr
    assert ids(json.loads(p.stdout)) == [sid(1)]


@pytest.mark.parametrize("flag", ["--state", "--dump"])
def test_state_and_dump_refuse_search(box, flag):
    p = subprocess.run(["bash", SRC, flag, "--search"], env=box.env, capture_output=True, timeout=60,
                       input=b"x\n")
    assert p.returncode == 2 and p.stdout == b"", (p.stdout, p.stderr)
    assert b"takes no other mode flags" in p.stderr


def bytes_read_by_search(tmp_path, monkeypatch, cache):
    """(ответ search_run, прочитано из транскрипта, его размер). Сессия без
    заголовка и втрое больше хвоста — на такой и видно чтение целиком."""
    projects, sync = index(tmp_path)
    path = write(projects, sid(1), {"type": "system", "cwd": str(tmp_path)}, user("парсер"),
                 *[{"type": "system", "content": "х" * 1000}] * 400)
    sync()
    read = []

    class Counted:
        def __init__(self, *args, **kw):
            self.fh = open(*args, **kw)
            self.counted = str(args[0]) == path

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            self.fh.close()

        def count(self, data):
            if self.counted:
                read.append(len(data))
            return data

        def read(self, *args):
            return self.count(self.fh.read(*args))

        def readline(self, *args):
            return self.count(self.fh.readline(*args))

        def __iter__(self):
            return (self.count(x) for x in self.fh)

        def seek(self, *args):
            return self.fh.seek(*args)

    monkeypatch.setitem(CC, "open", Counted)
    monkeypatch.setitem(CC, "load_facts", lambda _: cache(path))
    db = CC["search_open"](str(tmp_path / "s.db"))
    return CC["search_run"](db, '"парсер"*', ["скрытая*"]), sum(read), os.path.getsize(path)


def test_search_does_not_read_a_transcript_whole(tmp_path, monkeypatch):
    got, read, size = bytes_read_by_search(tmp_path, monkeypatch, lambda path: {})
    assert ids(got) == [sid(1)] and got["results"][0]["title"] == ""
    # Хвост ради заголовка и начало ради cwd.
    assert read < CC["TAIL"] + 4096 < size


def test_the_title_comes_from_the_memo_while_the_file_is_unchanged(tmp_path, monkeypatch):
    def memo(title):
        return lambda path: {path: {"mtime": os.path.getmtime(path), "title": title}}

    got, read, _ = bytes_read_by_search(tmp_path, monkeypatch, memo("из памятки"))
    assert got["results"][0]["title"] == "из памятки" and read < 4096
    got, _, _ = bytes_read_by_search(tmp_path / "2", monkeypatch, memo("скрытая-1"))
    assert got["results"] == []


def test_two_searches_at_once_do_not_duplicate_replies(box):
    for n in range(30):
        box.session(n, *[user("парсер %d %s" % (i, "слово " * 30)) for i in range(400)])
    procs = [box.popen("--search") for _ in range(2)]
    for p in procs:
        p.stdin.write("парсер\n")
        p.stdin.close()
        p.stdin = None
    for p in procs:
        out, err = p.communicate(timeout=60)
        assert p.returncode == 0, err
        assert len(json.loads(out)["results"]) == 30
    with sqlite3.connect(box.db) as db:
        assert db.execute("select count(*) from msgs").fetchone()[0] == 30 * 400


def test_the_index_is_readable_only_by_its_owner(box):
    old = os.umask(0o022)
    try:
        box.session(1, user("парсер"))
        box.search("парсер")
    finally:
        os.umask(old)
    for f in box.db.parent.iterdir():
        assert stat.S_IMODE(f.stat().st_mode) == 0o600, f.name


def test_a_broken_index_fails_with_a_reason(box):
    box.db.parent.mkdir()
    box.db.write_bytes(b"not a database" * 200)
    p = box.popen("--search")
    out, err = p.communicate("парсер\n", timeout=60)
    assert p.returncode == 1 and out == ""
    assert err.startswith("ccfzf: search failed:") and str(box.db) in err


def test_state_does_not_create_the_index(box):
    box.session(1, user("парсер"))
    p = box.popen("--state")
    out, err = p.communicate("", timeout=60)
    assert p.returncode == 0, err
    assert [r["id"] for r in json.loads(out)["sessions"]] == [sid(1)]
    assert not box.db.parent.exists()
