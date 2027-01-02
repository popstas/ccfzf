"""Движок службы состояния (serve/engine.py): ответ равен свежему `ccfzf --state`,
а смена входов замечается без ручного списка путей."""
import ast
import builtins
import gc
import glob  # noqa: F401 - нужен eval в сторожевом тесте
import io
import json
import os
import pathlib
import re
import stat
import subprocess
import sys
import time

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "serve"))
import harness
from test_state_mode import A, B, _facts_env, build_home, build_reply_session

if not sys.platform.startswith("linux"):
    pytest.skip("inotify есть только на Linux", allow_module_level=True)
from engine import FULL_EVERY, SWEEP_EVERY, Engine, Files

C = "cccccccc-1111-2222-3333-444444444444"
D = "dddddddd-1111-2222-3333-444444444444"


@pytest.fixture(autouse=True)
def pids(monkeypatch):
    """Номера процессов, которые видны тесту в /proc; остальных нет. Без этого в ответ попадают
    процессы машины и поддельные агенты соседнего воркера xdist, да ещё успевают смениться между
    ответом движка и свежим."""
    shown, real = set(), os.listdir
    monkeypatch.setattr(os, "listdir", lambda d=".": sorted(shown) if d == "/proc" else real(d))
    # Обратное верно тоже: argv подделки начинается с fake-, без него его видит только этот тест.
    # Иначе настоящий ccfzf соседнего теста берёт её за живую сессию.
    real_open = builtins.open

    def unmasked(path, mode="r", *a, **k):
        fh = real_open(path, mode, *a, **k)
        if mode != "rb" or not re.fullmatch(r"/proc/\d+/cmdline", str(path)):
            return fh
        with fh:
            return io.BytesIO(fh.read().removeprefix(b"fake-"))

    monkeypatch.setattr(builtins, "open", unmasked)
    return shown


@pytest.fixture
def home(tmp_path, monkeypatch):
    tmp = str(tmp_path)
    build_home(tmp, [A, B])
    status = tmp_path / ".claude" / "claude-wt"
    status.mkdir(parents=True)
    (tmp_path / "windows").mkdir()
    for k in [k for k in os.environ if k.startswith("CCFZF_")]:
        monkeypatch.delenv(k)
    for k, v in _facts_env(tmp, "").items():
        monkeypatch.setenv(k, v)
    return tmp_path


def argv(home, if_changed=""):
    h = str(home)
    return ["state", h + "/marks", h + "/w.json", "", "500", h + "/windows", h + "/comments.json",
            h + "/children", if_changed, h + "/vaults.md", h + "/ac.json"]


def engine(home):
    env = {k: v for k, v in os.environ.items() if k.startswith("CCFZF_")}
    h = str(home)
    dump = ["dump", h + "/marks", h + "/dump.json", h + "/projects.json", h + "/w.json", "500",
            h + "/windows", h + "/children", h + "/vaults.md"]
    return Engine(harness.SRC, argv(home), dump, env)


def fresh(home, if_changed=""):
    return harness.run(argv(home, if_changed))[0]


def plain(text):
    o = json.loads(text)
    o.pop("generated")
    return o


def same(eng, home):
    got, want = eng.state(), fresh(home)
    assert plain(got) == plain(want)
    # Порядок ключей и форма записи тоже те же: клиент отдаёт текст как есть.
    assert got.split(",", 1)[1] == want.split(",", 1)[1]
    return plain(got)


def set_state(home, sid, **fields):
    p = home / ".claude" / "claude-wt" / (sid + ".state.json")
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps({"state": "active", "updated": int(time.time()), **fields}))
    os.replace(tmp, p)


def row(doc, sid):
    return next(s for s in doc["sessions"] if s["id"] == sid)


def test_the_answer_equals_a_fresh_one_after_1_2_and_5_calls(home):
    set_state(home, A, summary="стрелка →", turnAt=5)
    (home / "marks").write_text("p : %s\n" % (home / "proj"))
    eng = engine(home)
    for _ in range(5):
        same(eng, home)


def test_a_quiet_engine_does_not_recount(home):
    eng = engine(home)
    eng.state()
    eng.state()  # первый проход пишет памятку фактов: она вход и выход сразу
    n = eng.passes
    assert not eng.dirty()
    first = json.loads(eng.state())["generated"]
    assert json.loads(eng.state())["generated"] > first
    assert eng.passes == n


def test_a_new_session_and_a_new_project_directory_are_noticed(home):
    eng = engine(home)
    eng.state()
    assert not eng.dirty()
    build_home(str(home), [A, B, C])
    assert eng.dirty()
    assert row(same(eng, home), C)
    assert not eng.dirty()
    other = home / "other"
    other.mkdir()
    d = home / ".claude" / "projects" / "-other"
    d.mkdir()
    (d / (D + ".jsonl")).write_text(json.dumps({"cwd": str(other), "type": "user"}) + "\n")
    assert eng.dirty()
    assert row(same(eng, home), D)["cwd"] == str(other)


def test_files_that_did_not_exist_are_watched(home):
    """Каталог и файл, которых не было: метки, комментарии, записи детей."""
    eng = engine(home)
    eng.state()
    (home / "comments.json").write_text(json.dumps({"comments": {A: {"text": "привет", "at": 1}}}))
    assert eng.dirty()
    same(eng, home)
    (home / "children").mkdir()
    assert eng.dirty()
    same(eng, home)
    (home / "children" / (B + ".json")).write_text(
        json.dumps({"sessionId": B, "headId": A, "createdAt": 5, "name": "b"}))
    assert eng.dirty()
    assert row(same(eng, home), B)["headId"] == A


def test_a_letter_mark_alone_is_noticed(home):
    """Удержанное письмо не даёт ни одного события хука: меняется только `<id>.mail.json` шины."""
    set_state(home, A, state="review")
    eng = engine(home)
    assert "mailAt" not in row(same(eng, home), A)["agent"]
    mark = home / ".claude" / "claude-wt" / (A + ".mail.json")
    for at in (1_700_000_100, 1_700_000_200):  # файла не было; переписан поверх
        same(eng, home)
        tmp = mark.with_suffix(".tmp")
        tmp.write_text(json.dumps({"at": at}))
        os.replace(tmp, mark)
        assert row(json.loads(eng.state()), A)["agent"]["mailAt"] == at


def test_an_edited_head_mark_is_noticed(home):
    heads = home / ".ccfzf" / "heads"
    heads.mkdir(parents=True)

    def mark(autopilot):
        tmp = heads / ".tmp"
        tmp.write_text(json.dumps({"sessionId": A, "autopilot": autopilot}))
        os.replace(tmp, heads / (A + ".json"))

    mark(False)
    eng = engine(home)
    eng.state()
    for want in (True, False):
        mark(want)
        assert eng.dirty()
        assert row(same(eng, home), A)["autopilot"] is want


def test_an_edited_agy_head_mark_is_noticed(home, monkeypatch):
    import sqlite3

    agy_sid = "79f7a294-9a12-41cb-8a0c-cdf78582e273"
    agy_dir = home / "agy"
    for sub in ("annotations", "presence", "brain"):
        (agy_dir / sub).mkdir(parents=True)
    proj = home / "proj"
    proj.mkdir(exist_ok=True)
    conn = sqlite3.connect(agy_dir / "conversation_summaries.db")
    conn.execute(
        "CREATE TABLE conversation_summaries ("
        "conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', "
        "preview TEXT NOT NULL DEFAULT '', step_count INTEGER NOT NULL DEFAULT 0, "
        "last_modified_time DATETIME NOT NULL, workspace_uris TEXT NOT NULL, "
        "status TEXT NOT NULL DEFAULT '', parent_conversation_id TEXT NOT NULL DEFAULT '')"
    )
    conn.execute(
        "INSERT INTO conversation_summaries VALUES (?, ?, '', 1, "
        "'2026-12-13 16:00:00+00:00', ?, 'CASCADE_RUN_STATUS_IDLE', '')",
        (agy_sid, "agy-head", json.dumps(["file://" + str(proj)])),
    )
    conn.commit()
    conn.close()
    monkeypatch.setenv("CCFZF_AGY_DIR", str(agy_dir))
    monkeypatch.setenv("CCFZF_AGY_LIVE_WAIT", "0.05")
    heads = home / ".ccfzf" / "heads"
    heads.mkdir(parents=True)

    def mark(autopilot):
        tmp = heads / ".tmp"
        tmp.write_text(json.dumps({"sessionId": agy_sid, "autopilot": autopilot}))
        os.replace(tmp, heads / (agy_sid + ".json"))

    mark(False)
    eng = engine(home)
    eng.state()
    for want in (True, False):
        mark(want)
        assert eng.dirty()
        assert row(same(eng, home), agy_sid)["autopilot"] is want


def test_a_telegram_chat_is_noticed(home, monkeypatch):
    """Настройка и файлы папки обмена - входы прохода: служба отдаёт чат без FULL_EVERY."""
    monkeypatch.delenv("CLAUDE_WT_TELEGRAM_CONFIG", raising=False)
    now = time.time()
    (home / "windows" / "host.json").write_text(json.dumps(
        {"generated": now, "host": "host", "pid": 1, "windows": {A: {"title": "t", "lastSeen": now}}}))
    eng = engine(home)
    eng.state()

    (home / ".config").mkdir()
    (home / ".config" / "claude-wt-telegram.env").write_text("CLAUDE_WT_TELEGRAM_DIR=%s\n" % (home / "tg"))
    assert eng.dirty()
    assert "telegram" not in row(same(eng, home), A)
    for part, body in (("subs", {"chat": "@anna_test", "requestId": "r1"}),
                       ("state", {"requestId": "r1", "ok": True, "title": "Анна Тестова"})):
        (home / "tg" / part).mkdir(parents=True)
        (home / "tg" / part / (A + ".json")).write_text(json.dumps(body))
    assert eng.dirty()
    assert row(same(eng, home), A)["telegram"]["title"] == "Анна Тестова"
    os.remove(home / "tg" / "subs" / (A + ".json"))
    assert eng.dirty()
    assert "telegram" not in row(same(eng, home), A)


def test_a_removed_and_renamed_directory_is_noticed(home):
    eng = engine(home)
    eng.state()
    d = next((home / ".claude" / "projects").iterdir())
    moved = home / "away"
    d.rename(moved)
    assert eng.dirty()
    assert same(eng, home)["sessions"] == []
    moved.rename(d)
    assert eng.dirty()
    assert len(same(eng, home)["sessions"]) == 2


@pytest.mark.parametrize("how", ["same size", "same mtime"])
def test_a_rewritten_file_is_read_again(home, how):
    path, _ = build_reply_session(str(home), C, "вопрос", "ответ один")
    p = pathlib.Path(path)
    text = p.read_text()
    p.write_text(text + '{"type": "custom-title", "customTitle": "aaa"}\n')
    os.utime(p, (3000, 3000))
    eng = engine(home)
    assert row(json.loads(eng.state()), C)["title"] == "aaa"
    status = home / ".claude" / "claude-wt" / (C + ".state.json")
    status.write_text('{"state":"review","updated":1,"summary":"aaa"}')
    os.utime(status, (3000, 3000))
    assert row(same(eng, home), C)["agent"]["summary"] == "aaa"
    new = "bbb" if how == "same size" else "bbbbbb"
    # Транскрипт: сменился только mtime при том же размере, статус - по параметру.
    p.write_text(text + '{"type": "custom-title", "customTitle": "bbb"}\n')
    os.utime(p, (4000, 4000))
    status.write_text('{"state":"review","updated":1,"summary":"%s"}' % new)
    at = 4000 if how == "same size" else 3000
    os.utime(status, (at, at))
    assert eng.dirty()
    got = row(same(eng, home), C)
    assert (got["title"], got["agent"]["summary"]) == ("bbb", new)


def test_a_symlinked_input_is_followed(home):
    """Меняется цель ссылки, а в каталоге ссылки inotify молчит."""
    far = home / "dotfiles"
    far.mkdir()
    (far / "marks").write_text("one : %s\n" % (home / "proj"))
    (home / "marks").symlink_to(far / "marks")
    eng = engine(home)
    assert json.loads(eng.state())["projects"][0]["name"] == "one"
    (far / "marks").write_text("three : %s\n" % (home / "proj"))
    assert eng.dirty()
    assert same(eng, home)["projects"][0]["name"] == "three"


def test_time_alone_puts_out_a_stale_active(home, monkeypatch):
    set_state(home, A, updated=int(time.time()) - 5)
    eng = engine(home)
    assert row(same(eng, home), A)["agent"]["state"] == "active"
    real = time.time
    monkeypatch.setattr(time, "time", lambda: real() + 1801)
    assert not eng.dirty()
    assert row(same(eng, home), A)["agent"]["state"] != "active"


def test_a_broken_link_gets_its_second_probe(home, monkeypatch):
    """Признак разорванной сессии - две пробы очереди с промежутком от 8 с: файлы не меняются."""
    eng = engine(home)
    eng.state()
    eng.state()
    probes = []
    real = time.time
    shift = [0]
    monkeypatch.setattr(time, "time", lambda: real() + shift[0])
    # Без процессов самой машины: их смена добавила бы проходов.
    monkeypatch.setattr(eng, "_procs_changed", lambda: False)
    # Проба - любой проход: disconnected_ids зовётся в каждом.
    done = eng._pass
    monkeypatch.setattr(eng, "_pass", lambda *a: (probes.append(time.time()), done(*a))[1])
    for shift[0] in range(1, 41):
        eng.state()
    assert len(probes) >= 2
    gaps = [b - a for a, b in zip(probes, probes[1:])]
    assert all(8 <= g <= 60 for g in gaps), gaps


def test_time_alone_marks_a_window_without_a_process_lost(home, monkeypatch):
    """`lost` наступает через минуту без единой смены файлов: его приносит полный проход."""
    now = int(time.time())
    # generated впереди: сдвиг часов ниже не должен протушить файл трекера.
    (home / "windows" / "host.json").write_text(json.dumps(
        {"generated": now + 70, "host": "host", "pid": 1, "windows": {A: {"title": "t", "lastSeen": now}}}))
    eng = engine(home)
    assert "lost" not in row(same(eng, home), A)
    real = time.time
    monkeypatch.setattr(time, "time", lambda: real() + 61)
    monkeypatch.setattr(eng, "_procs_changed", lambda: False)
    assert row(same(eng, home), A)["lost"] is True


def test_a_stuck_socket_is_probed_again_at_once(home):
    """Очередь уже стоит - ждать FULL_EVERY нельзя: проба идёт с каждой проверкой процессов."""
    eng = engine(home)
    eng.state()
    head = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
    line = "   0: 0100007F:0016 0200007F:C350 01 %s:00000000 01:00000014 %s  1000        0 1 1\n"
    bad = (head + line % ("00000104", "00000003")).encode()
    assert not eng.stuck(bad)  # чужое соединение машины
    eng.files.live = {"/proc/7/environ": b"A=1\0SSH_CONNECTION=127.0.0.2 50000 127.0.0.1 22\0"}
    eng._learn()
    assert eng.stuck(bad)
    assert not eng.stuck((head + line % ("00000000", "00000000")).encode())


def test_a_new_agent_process_is_noticed_without_files(home, monkeypatch, pids):
    """Процесс, какого прошлый проход не видел, даёт новый проход; виденный - нет."""
    eng = engine(home)
    eng.state()
    eng.state()
    real = time.time
    shift = [3]
    monkeypatch.setattr(time, "time", lambda: real() + shift[0])
    # В argv - claude с id сессии: так её узнаёт running_sessions.
    q = subprocess.Popen(["bash", "-c", 'exec -a fake-claude python3 -c "import time; time.sleep(60)" --session-id ' + A])
    try:
        deadline = time.monotonic() + 10
        while not pathlib.Path("/proc/%d/cmdline" % q.pid).read_bytes().startswith(b"fake-claude\0"):
            assert time.monotonic() < deadline
        pids.add(str(q.pid))
        assert not eng.dirty()
        assert row(json.loads(eng.state()), A)["live"] is True
        q.kill()
        q.wait()
        pids.clear()
        shift[0] = 6
        assert row(json.loads(eng.state()), A)["live"] is False
    finally:
        q.kill()
        q.wait()


def test_a_closed_zellij_server_is_noticed(home, monkeypatch, pids):
    """У сервера zellij блок читает только cmdline и время каталога процесса."""
    q = subprocess.Popen(["bash", "-c", "exec -a fake-zellij python3 -c "
                          "'import time; time.sleep(60)' --server /x/test-engine"])
    try:
        deadline = time.monotonic() + 10
        while not pathlib.Path("/proc/%d/cmdline" % q.pid).read_bytes().startswith(b"fake-zellij\0"):
            assert time.monotonic() < deadline
        pids.add(str(q.pid))
        eng = engine(home)
        eng.state()
        assert "test-engine" in {z["name"] for z in json.loads(eng.state())["zellij"]}
        q.kill()
        q.wait()
        pids.clear()
        real = time.time
        monkeypatch.setattr(time, "time", lambda: real() + 3)
        assert "test-engine" not in {z["name"] for z in json.loads(eng.state())["zellij"]}
    finally:
        q.kill()
        q.wait()


@pytest.fixture
def named(pids):
    """Процесс с заданным argv, видимый тесту в /proc; возвращает Popen."""
    started = []

    def start(*words, code="import time; time.sleep(60)"):
        # argv[0] подменяет exec -a; лишние слова python оставляет скрипту.
        p = subprocess.Popen(["bash", "-c", 'n=$1; shift; exec -a "fake-$n" python3 -c "$@"', "-",
                              words[0], code, *words[1:]], stdout=subprocess.PIPE)
        started.append(p)
        deadline = time.monotonic() + 10
        while not pathlib.Path("/proc/%d/cmdline" % p.pid).read_bytes().startswith(b"fake-" + words[0].encode() + b"\0"):
            assert time.monotonic() < deadline
        pids.add(str(p.pid))
        return p

    yield start
    for p in started:
        p.kill()
        p.communicate()


def wakes(eng):
    deadline = time.monotonic() + 10
    while not eng._procs_changed():
        assert time.monotonic() < deadline


def test_a_process_the_block_never_shows_does_not_wake_the_pass(home, named):
    eng = engine(home)
    eng.state()
    named("postgres: app app 172.30.0.2(49410) idle")
    named("bash", "--state", "claude")
    named("agy", "--model", "", "-p", "x")
    named("agy", "-p", "x")  # без окна, как и `agy usage` из cron раз в минуту
    assert not eng._procs_changed()


@pytest.mark.parametrize("argv", [("claude",), ("/x/.local/share/claude/versions/2.1", "--resume", D), ("agy",),
                                  ("zellij", "--server", "/x/s"), ("reptyr", "-T", "7")])
def test_a_process_the_block_looks_into_wakes_the_pass_when_it_comes_and_goes(home, named, argv):
    eng = engine(home)
    eng.state()
    p = named(*argv)
    assert eng._procs_changed()
    eng._pass("state")
    assert not eng._procs_changed()
    p.kill()
    p.wait()
    assert eng._procs_changed()


def test_threads_of_an_agent_do_not_wake_the_pass_but_its_commands_do(home, named, tmp_path):
    """Дети процесса читаются по потокам: новый поток - не новость, начало и конец команды - новость."""
    eng = engine(home)
    eng.state()
    p = named("claude", code="import threading, time, subprocess, os\n"
              "wait = lambda n: [time.sleep(0.01) for _ in iter(lambda: os.path.exists(%r + n), True)]\n"
              "wait('1'); threading.Thread(target=time.sleep, args=(60,), daemon=True).start(); print(1, flush=True)\n"
              "run = lambda c: subprocess.Popen(['bash', '-c', c], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL)\n"
              "wait('2'); s = run('read # claude-wt-statusline.sh'); print(2, flush=True)\n"
              "wait('3'); k = run(\"read # /.claude/shell-\" + \"snapshots/snapshot-1.sh && eval 'make'\"); print(3, flush=True)\n"
              "wait('4'); k.communicate(b'\\n')" % str(tmp_path / "go"))
    kids = [str(p.pid)]
    # Так смотрит блок, когда спрашивает фоновую команду агента (child_pids, shell_command).
    look = ("def look():\n    for pid in %r:\n        for kid in child_pids(pid): proc_args(kid)\nlook()" % kids)
    eng.code = compile(harness.block() + "\n" + look, "ccfzf", "exec")
    eng._pass("state")
    assert not eng._procs_changed()
    (tmp_path / "go1").touch()
    assert p.stdout.readline() == b"1\n"
    assert not eng._procs_changed()
    (tmp_path / "go2").touch()
    assert p.stdout.readline() == b"2\n"
    assert not eng._procs_changed()  # статуслайн и хуки в ответ не идут
    (tmp_path / "go3").touch()
    assert p.stdout.readline() == b"3\n"
    wakes(eng)
    eng._pass("state")
    assert not eng._procs_changed()
    (tmp_path / "go4").touch()
    wakes(eng)


def test_a_session_process_that_became_another_program_wakes_the_pass(home, named, tmp_path):
    eng = engine(home)
    eng.state()
    named("claude", "--session-id", A, code="import os, time\nwhile not os.path.exists(%r): time.sleep(0.01)\n"
          "os.execvp('sleep', ['sleep', '60'])" % str(tmp_path / "go"))
    eng._pass("state")
    assert not eng._procs_changed()
    (tmp_path / "go").touch()
    wakes(eng)


def test_the_name_of_a_process_counts_not_only_its_argv(home, named, tmp_path):
    """У agy под чужим argv[0] блок смотрит на comm: такой же argv без него - не ответ за него."""
    code = ("import os, time\nif os.path.exists(%r): open('/proc/self/comm', 'w').write('agy')\n"
            "print(1, flush=True); time.sleep(60)" % str(tmp_path / "agy"))
    eng = engine(home)
    eng.state()
    named("worker", code=code).stdout.readline()
    assert not eng._procs_changed()
    (tmp_path / "agy").touch()
    named("worker", code=code).stdout.readline()
    assert eng._procs_changed()


def test_a_new_file_in_a_working_directory_is_not_an_input(home):
    """Блок спрашивает у cwd сессии только, есть ли он: $HOME меняется каждые несколько секунд."""
    (home / "marks").write_text("p : %s\n" % (home / "proj"))
    eng = engine(home)
    eng.state()
    (home / "proj" / "x").write_text("")
    assert not eng.dirty()
    (home / "proj" / "x").unlink()
    (home / "proj").rmdir()
    assert eng.dirty()
    same(eng, home)


def test_a_directory_becomes_an_input_when_its_mtime_is_asked(tmp_path):
    files = Files()
    st = files.os.stat(str(tmp_path))
    assert stat.S_ISDIR(st.st_mode)
    files.refresh()
    before = files.version
    (tmp_path / "a").write_text("")
    files.refresh()
    assert files.version == before
    assert files.os.stat(str(tmp_path)).st_mtime == os.stat(tmp_path).st_mtime
    time.sleep(0.02)  # в тот же тик файловой системы mtime остался бы прежним
    (tmp_path / "b").write_text("")
    files.refresh()
    assert files.version > before


def test_a_changed_step_types_file_reaches_a_running_engine(home):
    default = str(harness.SRC.parent / "cli" / "lib" / "step-types.json")
    (home / ".claude" / "claude-wt" / (A + ".steps.json")).write_text(
        json.dumps({"steps": [{"name": "Стенд", "percent": 100, "done": False}]}))
    eng = engine(home)
    eng.argv["state"].append(default)

    def shown():
        rows = plain(eng.state())["sessions"]
        return next((s.get("type"), s.get("color")) for r in rows for s in r.get("steps", []))

    assert shown() == ("check", "amber")
    conf = home / ".config" / "claude-wt-step-types.json"
    conf.parent.mkdir(exist_ok=True)  # файла и каталога при первом проходе не было
    conf.write_text('{"types":[{"id":"other","name":"-","color":"red"}]}')
    assert shown() == ("other", "red")
    conf.write_text("{broken")
    assert shown() == (None, None)
    conf.unlink()
    assert shown() == ("check", "amber")


def test_if_changed_gives_the_same_short_line(home):
    eng = engine(home)
    fp = json.loads(eng.state())["fingerprint"]
    got, want = eng.state(fp), fresh(home, fp)
    assert plain(got) == plain(want) == {"unchanged": True, "fingerprint": fp}
    assert got.split('"generated"')[0] == want.split('"generated"')[0]
    assert "sessions" in json.loads(eng.state("0123456789abcdef"))


def test_dump_writes_both_files_and_has_its_own_dirt(home):
    (home / "marks").write_text("p : %s\n" % (home / "proj"))
    eng = engine(home)
    eng.dump()
    got = [(home / n).read_text() for n in ("dump.json", "projects.json")]
    harness.run(eng.argv["dump"])
    for text, name in zip(got, ("dump.json", "projects.json")):
        assert plain(text) == plain((home / name).read_text())
    assert {s["id"] for s in json.loads(got[0])["sessions"]} == {A, B}
    assert json.loads(got[1])["projects"][0]["name"] == "p"
    eng.dump()
    assert not eng.dirty("dump")
    build_home(str(home), [A, B, C])
    eng.state()  # проход state не должен съесть смену у дампа
    assert not eng.dirty()
    assert eng.dirty("dump")


def test_a_dump_that_was_not_written_stays_dirty(home):
    """Отказ записи блок глотает: дамп - побочное дело. Повторить его должен следующий срок."""
    eng = engine(home)
    (home / "dump.json").mkdir()
    eng.dump()
    assert eng.dirty("dump")
    (home / "dump.json").rmdir()
    eng.dump()
    assert not eng.dirty("dump")
    assert json.loads((home / "dump.json").read_text())["sessions"]


def test_every_file_the_pass_opens_goes_through_the_memory(home):
    """Чтение мимо памяти - вход, о смене которого служба не узнает никогда."""
    (home / "marks").write_text("p : %s\n" % (home / "proj"))
    set_state(home, A)
    eng = engine(home)
    seen, on = set(), [True]

    def hook(event, args):
        if on[0] and event in ("open", "os.listdir", "os.scandir") and isinstance(args[0], str):
            seen.add(args[0])

    sys.addaudithook(hook)
    try:
        eng.state()
    finally:
        on[0] = False
    ours = {p for p in seen if p.startswith(str(home)) and not p.endswith(".tmp")}
    assert ours
    assert ours <= set(eng.files.stats) | set(eng.files.names)


def test_a_new_kind_of_read_in_the_block_is_caught():
    """Сторож по тексту блока, а не по исполнению: чтение, которого `Files` не подменяет, служба не
    увидит. Краснеет - замени вызов на учтённый (docs/kb), а если режимы state и dump его не
    исполняют, впиши функцию в `outside`."""
    counted = {"os.stat", "os.listdir", "os.scandir", "os.readlink", "os.replace", "glob.glob"} | {
        "os.path." + n for n in ("exists", "isdir", "isfile", "getmtime", "getsize")}
    files = Files()
    assert all(eval(n, {"os": files.os, "glob": files.glob}) is not eval(n) for n in counted)
    no_reads = {"os.path." + n for n in ("join", "basename", "dirname", "expanduser", "normpath", "isabs", "abspath")} | {
        "os." + n for n in ("path", "environ", "name", "getpid", "makedirs", "unlink", "sysconf", "SEEK_END",
                            "O_CREAT", "O_RDWR", "chmod", "close")} | {"glob.escape"}
    outside = {"os.walk": {"_skill_files"}, "os.path.realpath": {"vault_task_items", "enabled_plugin_skills"},
               "os.fstat": {"session_by_name"}, "os.fdopen": {""},
               "os.open": {"search_lock", "private_db", "lost_lock"},  # замок: не читается
               # База agy: за файлом и его -wal движок следит по isfile рядом.
               "sqlite3.connect": {"private_db", "agy_read_db_rows"}, "io": set(), "pathlib": set(),
               "shutil": set(), "codecs": set(), "tomllib": set(), "configparser": set(), "mmap": set()}
    strange = set()

    def visit(node, where):
        if isinstance(node, ast.FunctionDef) and not where:
            where = node.name
        names = [a.name for a in node.names] if isinstance(node, ast.Import) else (
            [node.module] if isinstance(node, ast.ImportFrom) else
            [ast.unparse(node)] if isinstance(node, ast.Attribute) else [])
        for name in names:
            watched = name in outside or re.fullmatch(r"(os|os\.path|glob)\.\w+", name)
            if watched and name not in counted | no_reads and where not in outside.get(name, ()):
                strange.add((name, where))
        for child in ast.iter_child_nodes(node):
            visit(child, where)

    visit(ast.parse(harness.block()), "")
    assert not strange


def test_a_glob_with_a_literal_name_sees_the_file_appear(tmp_path):
    """glob спрашивает имя без маски через lexists, а не через список каталога."""
    (tmp_path / "a").mkdir()
    files = Files()
    pattern = str(tmp_path / "*" / "x.jsonl")
    assert files.glob.glob(pattern) == []
    version = files.version
    (tmp_path / "a" / "x.jsonl").write_text("")
    files.refresh()
    assert files.version > version
    assert files.glob.glob(pattern) == [str(tmp_path / "a" / "x.jsonl")]


def test_a_write_to_the_sqlite_journal_is_a_change(tmp_path):
    """В режиме WAL запись уходит в соседний файл, а сама база стоит."""
    (tmp_path / "s.db").write_text("base")
    (tmp_path / "s.db-wal").write_text("")
    files = Files()
    for text in ("row", "row two"):
        assert files.os.path.isfile(str(tmp_path / "s.db"))
        version = files.version
        (tmp_path / "s.db-wal").write_text(text)
        files.refresh()
        assert files.version > version


def test_a_dangling_link_in_place_of_a_missing_file_is_followed(tmp_path):
    """Файла нет и после появления ссылки, а событие о её цели придёт в другой каталог."""
    (tmp_path / "far").mkdir()
    path = str(tmp_path / "marks")
    files = Files()
    assert not files.exists(path)
    os.symlink(tmp_path / "far" / "marks", path)
    files.refresh()
    (tmp_path / "far" / "marks").write_text("x")
    files.refresh()
    assert files.exists(path)


def test_a_change_through_a_hard_link_elsewhere_is_noticed(tmp_path):
    (tmp_path / "far").mkdir()
    near, far = tmp_path / "a", tmp_path / "far" / "a"
    near.write_text("one")
    os.link(near, far)
    files = Files()
    assert files.open(str(near)).read() == "one"
    far.write_text("other")
    files.refresh()
    assert files.open(str(near)).read() == "other"


@pytest.mark.parametrize("linked", [True, False])
def test_a_second_write_in_the_same_tick_is_noticed(tmp_path, monkeypatch, linked):
    """Две записи одного размера за один тик часов файловой системы: stat у них одинаковый.
    Между stat и часами процесс вытеснен на 50 мс - под нагрузкой это обычное дело."""
    far, near = tmp_path / "far", tmp_path / "near"
    far.write_text("one")
    if linked:
        near.symlink_to(far)
    path = str(near if linked else far)
    same = os.stat(path)
    now = [same.st_ctime_ns]

    def slow_stat(p, *a, **k):
        now[0] += 50_000_000
        return same

    files = Files()
    monkeypatch.setattr(time, "time_ns", lambda: now[0])
    monkeypatch.setattr(os, "stat", slow_stat)
    assert files.open(path).read() == "one"
    far.write_text("two")
    files.refresh()
    assert files.open(path).read() == "two"


def test_the_sweep_finds_what_inotify_kept_silent_about(tmp_path):
    """Жёсткая ссылка на уже прочитанный файл: о ней ядро каталогу не говорит, ловит сверка."""
    (tmp_path / "far").mkdir()
    near, far = tmp_path / "a", tmp_path / "far" / "a"
    near.write_text("one")
    files = Files()
    files.open(str(near))
    os.link(near, far)
    far.write_text("other")
    files.swept -= SWEEP_EVERY + 1
    files.refresh()
    assert files.open(str(near)).read() == "other"


def test_only_real_live_trees_bypass_the_memory():
    files = Files()
    assert not files._ours("/proc") and not files._ours("/proc/1/stat")
    # /dev/shm - обычная tmpfs: там живут временные каталоги тестов на popstas-pc.
    assert files._ours("/dev/shm/a") and files._ours("/process")


def test_a_rewrite_that_keeps_size_and_mtime_is_noticed(tmp_path):
    p = tmp_path / "a.json"
    p.write_text("[1]")
    os.utime(p, (3000, 3000))
    files = Files()
    assert files.load(files.open(str(p))) == [1]
    time.sleep(0.03)
    p.write_text("[2]")
    os.utime(p, (3000, 3000))
    files.refresh()
    assert files.load(files.open(str(p))) == [2]


@pytest.mark.skipif(os.geteuid() == 0, reason="root читает и закрытый каталог")
def test_a_directory_that_lost_its_permissions_is_noticed(home):
    eng = engine(home)
    eng.state()
    projects = home / ".claude" / "projects"
    projects.chmod(0)
    try:
        assert eng.dirty()
        assert same(eng, home)["sessions"] == []
    finally:
        projects.chmod(0o755)
    assert eng.dirty()
    assert len(same(eng, home)["sessions"]) == 2


def test_a_dropped_memory_closes_its_descriptor():
    files = Files()
    fd = files.fd
    del files
    gc.collect()
    with pytest.raises(OSError):
        os.fstat(fd)


def test_script_mtime_is_the_loaded_one(home, tmp_path):
    copy = tmp_path / "ccfzf"
    copy.write_text(harness.SRC.read_text(encoding="utf-8"), encoding="utf-8")
    eng = Engine(copy, argv(home), [], {})
    was = eng.script_mtime()
    assert was == copy.stat().st_mtime
    os.utime(copy, (was + 5, was + 5))
    assert eng.script_mtime() == was


def test_the_full_recheck_keeps_the_two_probe_gap():
    assert 8 <= FULL_EVERY <= 60
