"""claude-wt-new: разбор аргументов, проверка головы, запись о дочерней сессии.

Сам claude не запускается: его место занимает подставной скрипт
(`CCFZF_CLAUDE_COMMAND`). На `agents --json` он отвечает списком живых сессий
из файла, на всё прочее пишет в файл свой argv, каталог и окружение. Каталоги
записей и меток — временные, шелл — bash без чужого rc, чтобы тест не зависел
от машины.
"""
import json
import os
import pathlib
import pty
import select
import subprocess
import sys
import tempfile
import time

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

WRAPPER = pathlib.Path(__file__).resolve().parent.parent / "claude-wt-new"
SID = "11111111-2222-4333-8444-555555555555"
HEAD_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
OTHER = "99999999-bbbb-4ccc-8ddd-eeeeeeeeeeee"
LETTERS = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff"

FAKE = """#!/usr/bin/env python3
import json, os, sys, time
if sys.argv[1:] == ["agents", "--json"]:
    path = os.environ.get("FAKE_AGENTS", "")
    if not path:
        sys.exit(1)
    sys.stdout.write(open(path, encoding="utf-8").read())
    sys.exit(0)
# Лежит ли запись о ребёнке уже сейчас, на старте claude.
args = sys.argv[1:]
sid = args[args.index("--session-id") + 1] if "--session-id" in args else ""
record = bool(sid) and os.path.isfile(
    os.path.join(os.environ.get("CCFZF_CHILDREN_DIR", ""), sid + ".json"))
with open(os.environ["FAKE_OUT"], "w", encoding="utf-8") as fh:
    json.dump({"argv": sys.argv[1:], "cwd": os.getcwd(), "record": record,
               "noAdvisor": os.environ.get("CLAUDE_CODE_DISABLE_ADVISOR_TOOL"),
               "codeMode": os.environ.get("CLAUDE_CODE_EXPERIMENTAL_CODE_MODE"),
               "env": sorted(k for k in os.environ
                             if "CLAUDE" in k or k == "CCFZF_CHILD_CWD_ROOT")}, fh)
if os.environ.get("FAKE_SLEEP"):
    time.sleep(float(os.environ["FAKE_SLEEP"]))
if os.environ.get("FAKE_SIGNAL"):
    import signal
    os.kill(os.getpid(), getattr(signal, os.environ["FAKE_SIGNAL"]))
    time.sleep(5)
sys.exit(int(os.environ.get("FAKE_EXIT", "0")))
"""


class Env:
    """Подставной HOME, где голова HEAD_ID жива и помечена."""

    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = pathlib.Path(self.tmp.name)
        self.root = root
        self.children = root / "children"
        self.heads = root / "heads"
        self.heads.mkdir()
        self.agents = root / "agents.json"
        self.out = root / "fake.json"
        self.fake = root / "fake-claude"
        self.fake.write_text(FAKE, encoding="utf-8")
        self.fake.chmod(0o755)
        self.proj = root / "my project"
        self.proj.mkdir()
        self.prompt = root / "prompt.txt"
        self.prompt.write_text("скажи ок", encoding="utf-8")
        self.mark(HEAD_ID, name="head-x")
        self.alive(HEAD_ID)

    def mark(self, sid, **rec):
        body = dict({"sessionId": sid, "name": "h", "cwd": "/", "createdAt": 1}, **rec)
        (self.heads / (sid + ".json")).write_text(json.dumps(body), encoding="utf-8")

    def alive(self, *sids):
        self.agents.write_text(json.dumps(
            [{"pid": 1, "kind": "interactive", "sessionId": s, "name": "x",
              "status": "idle"} for s in sids]), encoding="utf-8")

    def env(self, extra_env=None):
        # Без переменных той сессии, что гоняет тест: иначе ответ зависел бы
        # от того, кто его запустил.
        env = {k: v for k, v in os.environ.items()
               if "CLAUDE" not in k and k != "CCFZF_CHILD_CWD_ROOT"}
        env.update(extra_env or {})
        env.update(CCFZF_CLAUDE_COMMAND=str(self.fake),
                   CCFZF_CHILDREN_DIR=str(self.children),
                   CCFZF_HEADS_DIR=str(self.heads),
                   FAKE_OUT=str(self.out),
                   FAKE_AGENTS=str(self.agents),
                   HOME=str(self.root),
                   SHELL="/bin/bash")
        return env

    def run(self, *args, extra_env=None):
        return subprocess.run([str(WRAPPER), *map(str, args)], env=self.env(extra_env),
                              capture_output=True, text=True, timeout=30,
                              stdin=subprocess.DEVNULL)

    def good(self, **over):
        a = {"cwd": self.proj, "name": "t", "sid": SID, "prompt": self.prompt,
             "mode": "-", "head": "head-x", "head_id": HEAD_ID}
        a.update(over)
        return [a[k] for k in ("cwd", "name", "sid", "prompt", "mode", "head", "head_id")]

    def called(self):
        if not self.out.exists():
            return None
        return json.loads(self.out.read_text(encoding="utf-8"))

    def record(self, sid=SID):
        p = self.children / (sid + ".json")
        return json.loads(p.read_text(encoding="utf-8")) if p.exists() else None

    def nothing_happened(self, label):
        assert self.called() is None, label
        assert self.record() is None, label
        left = [p.name for p in self.children.iterdir()] if self.children.exists() else []
        assert not [n for n in left if SID in n], (label, left)


def test_full_contract():
    e = Env()
    r = e.run(*e.good(name="t-child", mode="plan"))
    assert r.returncode == 0, r.stderr
    c = e.called()
    assert c["argv"] == ["-n", "t-child", "--session-id", SID,
                         "--permission-mode", "plan", "--", "скажи ок"], c
    assert c["cwd"] == str(e.proj.resolve()), c
    rec = e.record()
    created = rec.pop("createdAt")
    assert isinstance(created, int) and created > 1_700_000_000, created
    assert rec == {"sessionId": SID, "name": "t-child", "head": "head-x",
                   "headId": HEAD_ID, "cwd": str(e.proj.resolve())}, rec


def test_the_record_exists_before_claude_starts():
    """Хук SessionStart нового ребёнка сразу зовёт `ccfzf --dump`: к этому
    времени запись обязана лежать, иначе `headId` в дамп не попадёт."""
    e = Env()
    r = e.run(*e.good())
    assert r.returncode == 0, r.stderr
    assert e.called()["record"] is True, e.called()


def test_head_name_comes_from_the_mark_when_not_given():
    e = Env()
    r = e.run(*e.good(head="-"))
    assert r.returncode == 0, r.stderr
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID, "--", "скажи ок"]
    assert e.record()["head"] == "head-x", e.record()


def test_prompt_verbatim():
    e = Env()
    text = "-не флаг\n'кавычки' \"двойные\" $(echo no) `echo no` $HOME\n"
    e.prompt.write_text(text, encoding="utf-8")
    r = e.run(*e.good())
    assert r.returncode == 0, r.stderr
    # $(cat) срезает хвостовые переводы строк — как и обещано контрактом.
    assert e.called()["argv"][-1] == text.rstrip("\n")


def test_no_prompt():
    for make in ("empty", "dash"):
        e = Env()
        if make == "empty":
            e.prompt.write_text("\n", encoding="utf-8")
            arg = e.prompt
        else:
            arg = "-"
        r = e.run(*e.good(prompt=arg))
        assert r.returncode == 0, r.stderr
        assert e.called()["argv"] == ["-n", "t", "--session-id", SID], make


def test_the_parent_session_does_not_leak_in():
    """Запуск из шелла другой сессии Claude Code передал бы ей своё окружение,
    и новая сессия не зарегистрировалась бы вовсе: нет её ни в
    ~/.claude/sessions, ни в ListAgents."""
    e = Env()
    leaked = {"CLAUDE_CODE_SESSION_ID": SID, "CLAUDE_CODE_CHILD_SESSION": "1",
              "CLAUDE_CODE_MESSAGING_SOCKET": "/run/x.sock", "CLAUDECODE": "1",
              "CLAUDE_PID": "123", "CLAUDE_EFFORT": "high",
              "CLAUDE_PLUGIN_DATA": "/x", "CLAUDE_PROJECT_DIR": "/y",
              "MY_CLAUDE_NOTE": "keep"}
    r = e.run(*e.good(), extra_env=leaked)
    assert r.returncode == 0, r.stderr
    assert e.called()["env"] == ["CCFZF_CLAUDE_COMMAND", "MY_CLAUDE_NOTE"], e.called()


def test_bad_arguments_start_nothing():
    e = Env()
    good = e.good()
    cases = {
        "too few": good[:6],
        "too many": good + ["x"],
        "no cwd": e.good(cwd=e.root / "nope"),
        "empty name": e.good(name=""),
        "dash name": e.good(name="-"),
        "newline name": e.good(name="a\nb"),
        "bad sid": e.good(sid="123"),
        "no prompt file": e.good(prompt=e.root / "nope.txt"),
        "bad mode": e.good(mode="plan; rm -rf"),
        "bypass mode": e.good(mode="bypassPermissions"),
        "bypass mode, other case": e.good(mode="BYPASSPERMISSIONS"),
        "bad head id": e.good(head_id="xyz"),
    }
    for label, args in cases.items():
        r = e.run(*args)
        assert r.returncode == 2, (label, r.returncode, r.stderr)
        assert "claude-wt-new:" in r.stderr, (label, r.stderr)
        e.nothing_happened(label)


def test_only_a_live_marked_head_may_open_one():
    def no_head_id(e):
        return e.good(head_id="-")

    def no_mark(e):
        (e.heads / (HEAD_ID + ".json")).unlink()
        return e.good()

    def mark_of_another(e):
        e.mark(HEAD_ID, sessionId=OTHER)
        return e.good()

    def broken_mark(e):
        (e.heads / (HEAD_ID + ".json")).write_text("{not json", encoding="utf-8")
        return e.good()

    def dead_head(e):
        e.alive(OTHER)
        return e.good()

    def sid_is_running(e):
        e.alive(HEAD_ID, SID)
        return e.good()

    def sid_is_the_head(e):
        return e.good(sid=HEAD_ID)

    def sid_is_running_in_other_case(e):
        # Не SID: в нём одни цифры, и upper() его не меняет.
        e.alive(HEAD_ID, LETTERS)
        return e.good(sid=LETTERS.upper())

    def agents_unavailable(e):
        e.agents.write_text("not json", encoding="utf-8")
        return e.good()

    for case in (no_head_id, no_mark, mark_of_another, broken_mark, dead_head,
                 sid_is_running, sid_is_the_head, sid_is_running_in_other_case,
                 agents_unavailable):
        e = Env()
        r = e.run(*case(e))
        assert r.returncode == 3, (case.__name__, r.returncode, r.stderr)
        assert "claude-wt-new:" in r.stderr, (case.__name__, r.stderr)
        e.nothing_happened(case.__name__)
        # nothing_happened смотрит только на SID, а здесь id ребёнка — сам head.
        assert e.record(HEAD_ID) is None, case.__name__
        assert e.record(LETTERS.upper()) is None, case.__name__


def test_a_child_that_is_a_head_opens_a_grandchild():
    """Иерархия head разрешена (Стас, 12.11): ребёнок со своей меткой head
    открывает внука, а его собственная запись о родителе остаётся как была."""
    e = Env()
    e.children.mkdir()
    own = {"sessionId": HEAD_ID, "name": "h", "head": "top", "headId": OTHER}
    (e.children / (HEAD_ID + ".json")).write_text(json.dumps(own), encoding="utf-8")
    r = e.run(*e.good())
    assert r.returncode == 0, r.stderr
    rec = e.record()
    assert rec["headId"] == HEAD_ID and rec["head"] == "head-x", rec
    assert e.record(HEAD_ID) == own, e.record(HEAD_ID)


def test_child_cwd_root():
    """Менеджер на Windows сравнивает строки и симлинков не видит, поэтому
    корень, если он передан, проверяется здесь по разрешённому пути."""
    def mk(e, *parts):
        d = e.root.joinpath(*parts)
        d.mkdir(parents=True, exist_ok=True)
        return d

    def link(e, name, target):
        (e.root / name).symlink_to(target)
        return e.root / name

    cases = [
        # (метка, корень, cwd, код)
        ("empty", lambda e: "", lambda e: e.proj, 0),
        ("inside", lambda e: e.root, lambda e: e.proj, 0),
        ("trailing slash", lambda e: str(e.root) + "/", lambda e: e.proj, 0),
        ("root is a symlink", lambda e: link(e, "link", e.root), lambda e: e.proj, 0),
        ("root is /", lambda e: "/", lambda e: e.proj, 0),
        ("the root itself", lambda e: e.root, lambda e: e.root, 3),
        ("sibling prefix", lambda e: mk(e, "my"), lambda e: e.proj, 3),
        ("glob in root", lambda e: mk(e, "r*"), lambda e: mk(e, "rz", "a"), 3),
        ("symlink out", lambda e: mk(e, "in"),
         lambda e: (mk(e, "outside"), mk(e, "in"),
                    (e.root / "in" / "out").symlink_to(e.root / "outside"),
                    e.root / "in" / "out")[-1], 3),
        ("outside", lambda e: mk(e, "in"), lambda e: e.proj, 3),
        ("relative root", lambda e: "in", lambda e: e.proj, 2),
        ("no such root", lambda e: e.root / "nope", lambda e: e.proj, 2),
    ]
    for label, root, cwd, code in cases:
        e = Env()
        r = e.run(*e.good(cwd=cwd(e)), extra_env={"CCFZF_CHILD_CWD_ROOT": str(root(e))})
        assert r.returncode == code, (label, r.returncode, r.stderr)
        if code:
            assert "claude-wt-new:" in r.stderr, (label, r.stderr)
            e.nothing_happened(label)
        elif label == "inside":
            assert e.record()["cwd"] == str(e.proj.resolve()), e.record()


def test_no_record_closes_the_chain_of_heads():
    """Живых сессий проверка «already running» не пропустит, а мёртвого предка
    пропустила бы: запись ребёнка с его id замкнула бы цепочку headId."""
    mid = "77777777-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    for label, chain, sid in (
            ("parent", {HEAD_ID: OTHER}, OTHER),
            ("grandparent", {HEAD_ID: mid, mid: OTHER}, OTHER),
            ("other case", {HEAD_ID: OTHER}, OTHER.upper())):
        e = Env()
        e.children.mkdir()
        before = {}
        for child, parent in chain.items():
            rec = {"sessionId": child, "name": "c", "headId": parent}
            (e.children / (child + ".json")).write_text(json.dumps(rec), encoding="utf-8")
            before[child] = rec
        r = e.run(*e.good(sid=sid))
        assert r.returncode == 3, (label, r.returncode, r.stderr)
        assert "loop" in r.stderr, (label, r.stderr)
        assert e.called() is None, label
        assert e.record(sid) is None, label
        for child, rec in before.items():
            assert e.record(child) == rec, (label, child)


def test_a_loop_already_in_the_records_does_not_hang():
    """Записи правят руками: цикл, который уже есть, не должен ни вешать
    обёртку, ни мешать ребёнку с новым id."""
    mid = "77777777-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    e = Env()
    e.children.mkdir()
    for child, parent in ((HEAD_ID, mid), (mid, HEAD_ID)):
        (e.children / (child + ".json")).write_text(
            json.dumps({"sessionId": child, "name": "c", "headId": parent}), encoding="utf-8")
    r = e.run(*e.good())
    assert r.returncode == 0, r.stderr
    assert e.record()["headId"] == HEAD_ID


def test_a_directory_that_cannot_be_entered_is_a_wrong_argument():
    """-d такой каталог пропускает, а cd в него — нет. Отказ должен быть тем
    же, что у прочих: код 2, префикс и ожидание Enter, а не код 1 от set -e."""
    for label in ("cwd", "root"):
        e = Env()
        shut = e.root / "shut"
        shut.mkdir()
        shut.chmod(0)
        try:
            if label == "cwd":
                r = e.run(*e.good(cwd=shut))
            else:
                r = e.run(*e.good(), extra_env={"CCFZF_CHILD_CWD_ROOT": str(shut)})
        finally:
            shut.chmod(0o755)
        assert r.returncode == 2, (label, r.returncode, r.stderr)
        assert "claude-wt-new:" in r.stderr, (label, r.stderr)
        e.nothing_happened(label)


def test_a_leading_double_slash_is_one_slash():
    """bash pwd -P оставляет ведущий // как есть, а на Linux это тот же /.
    Без нормализации корень //x отказал бы всем, а cwd //x/y — любому корню."""
    for label, root, cwd in (("root", lambda e: "/" + str(e.root), lambda e: e.proj),
                             ("cwd", lambda e: e.root, lambda e: "/" + str(e.proj))):
        e = Env()
        r = e.run(*e.good(cwd=cwd(e)), extra_env={"CCFZF_CHILD_CWD_ROOT": str(root(e))})
        assert r.returncode == 0, (label, r.stderr)
        assert e.record()["cwd"] == str(e.proj.resolve()), (label, e.record())


def test_the_root_does_not_reach_the_child():
    """Корень — условие этого запуска, а не окружение ребёнка: иначе его тесты
    и его собственные вызовы обёртки держались бы корня, которого им никто
    не давал."""
    e = Env()
    r = e.run(*e.good(), extra_env={"CCFZF_CHILD_CWD_ROOT": str(e.root)})
    assert r.returncode == 0, r.stderr
    assert "CCFZF_CHILD_CWD_ROOT" not in e.called()["env"], e.called()


def test_closing_claude_is_not_an_error():
    """Окно терминала (closeOnExit graceful) остаётся открытым на ненулевом
    коде. Сессию, закрытую сигналом, оно должно закрыть, а настоящую ошибку
    claude — показать."""
    cases = [({"FAKE_SIGNAL": "SIGTERM"}, 0), ({"FAKE_SIGNAL": "SIGHUP"}, 0),
             ({"FAKE_SIGNAL": "SIGINT"}, 0), ({"FAKE_EXIT": "143"}, 0),
             ({"FAKE_EXIT": "129"}, 0), ({"FAKE_EXIT": "130"}, 0),
             ({"FAKE_EXIT": "0"}, 0), ({"FAKE_EXIT": "1"}, 1),
             ({"FAKE_EXIT": "2"}, 2), ({"FAKE_EXIT": "137"}, 137)]
    for extra, want in cases:
        e = Env()
        r = e.run(*e.good(), extra_env=extra)
        assert r.returncode == want, (extra, r.returncode, r.stderr)
        assert e.called() is not None, extra


def test_a_hangup_of_the_whole_window_is_a_clean_exit():
    """Закрытое окно или оборванный ssh бьют сигналом всю группу процессов —
    и обёртку тоже, а не только claude."""
    import signal
    e = Env()
    p = subprocess.Popen([str(WRAPPER), *map(str, e.good())],
                         env=e.env({"FAKE_SLEEP": "20"}), start_new_session=True,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL)
    deadline = time.time() + 10
    while e.called() is None and time.time() < deadline:
        time.sleep(0.1)
    assert e.called() is not None
    os.killpg(p.pid, signal.SIGTERM)
    assert p.wait(timeout=10) == 0


def test_a_refusal_stays_on_screen_in_a_terminal():
    """В окне WT отказ должен остаться видимым: без паузы окно закрылось бы
    раньше, чем человек прочтёт причину."""
    e = Env()
    master, slave = pty.openpty()
    p = subprocess.Popen([str(WRAPPER), *map(str, e.good(head_id="-"))],
                         env=e.env(), stdin=slave, stdout=slave, stderr=slave)
    os.close(slave)
    seen = b""
    deadline = time.time() + 10
    while b"Enter" not in seen and time.time() < deadline:
        if select.select([master], [], [], 0.5)[0]:
            seen += os.read(master, 4096)
    assert b"claude-wt-new:" in seen and b"Enter" in seen, seen
    time.sleep(0.5)
    assert p.poll() is None, "closed without waiting"
    os.write(master, b"\n")
    assert p.wait(timeout=10) == 3
    os.close(master)
    e.nothing_happened("pty")



# --- файлы рядом с заданием: MCP-конфиг и каналы разработки -------------------

CHANNELS = "--dangerously-load-development-channels"


CODE_MODE = "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1\n"


def side(e, sid=SID, mcp=None, channels=None, fork=None, model=None, effort=None,
         no_advisor=None, where=None, env=None, sandbox=None):
    d = pathlib.Path(where or e.prompt.parent)
    d.mkdir(parents=True, exist_ok=True)
    paths = {}
    if sandbox is not None:
        paths["sandbox"] = d / (sid + ".sandbox")
        paths["sandbox"].write_text(sandbox, encoding="utf-8")
    if env is not None:
        paths["env"] = d / (sid + ".env")
        paths["env"].write_text(env, encoding="utf-8")
    if no_advisor is not None:
        paths["no_advisor"] = d / (sid + ".no-advisor")
        paths["no_advisor"].write_text(no_advisor, encoding="utf-8")
    if model is not None:
        paths["model"] = d / (sid + ".model")
        paths["model"].write_text(model, encoding="utf-8")
    if effort is not None:
        paths["effort"] = d / (sid + ".effort")
        paths["effort"].write_text(effort, encoding="utf-8")
    if fork is not None:
        paths["fork"] = d / (sid + ".fork")
        paths["fork"].write_text(fork, encoding="utf-8")
    if mcp is not None:
        paths["mcp"] = d / (sid + ".mcp.json")
        paths["mcp"].write_text(mcp, encoding="utf-8")
    if channels is not None:
        paths["channels"] = d / (sid + ".channels")
        paths["channels"].write_text(channels, encoding="utf-8")
    return paths


def test_mcp_config_and_channels_are_passed():
    e = Env()
    f = side(e, mcp='{"mcpServers": {}}\n',
             channels="server:telegram-delegate\n\nserver:x-1\n")
    r = e.run(*e.good(mode="plan"))
    assert r.returncode == 0, r.stderr
    assert e.called()["argv"] == [
        "-n", "t", "--session-id", SID, "--permission-mode", "plan",
        "--mcp-config", str(f["mcp"].resolve()),
        CHANNELS, "server:telegram-delegate", "server:x-1",
        "--", "скажи ок"], e.called()


def test_each_side_file_works_alone():
    e = Env()
    f = side(e, mcp="{}")
    r = e.run(*e.good())
    assert r.returncode == 0, r.stderr
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID,
                                  "--mcp-config", str(f["mcp"].resolve()),
                                  "--", "скажи ок"], e.called()
    e = Env()
    side(e, channels="server:telegram-delegate")  # без перевода строки в конце
    r = e.run(*e.good())
    assert r.returncode == 0, r.stderr
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID,
                                  CHANNELS, "server:telegram-delegate",
                                  "--", "скажи ок"], e.called()


def test_without_a_prompt_side_files_come_from_the_prompts_dir():
    e = Env()
    f = side(e, mcp="{}", channels="server:telegram-delegate\n",
             where=e.root / ".ccfzf" / "prompts")
    r = e.run(*e.good(prompt="-"))
    assert r.returncode == 0, r.stderr
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID,
                                  "--mcp-config", str(f["mcp"].resolve()),
                                  CHANNELS, "server:telegram-delegate"], e.called()


def test_a_relative_prompt_path_gives_an_absolute_mcp_path():
    """claude стартует после cd в cwd ребёнка: относительный путь к конфигу
    указал бы уже не туда."""
    e = Env()
    f = side(e, mcp="{}")
    r = subprocess.run([str(WRAPPER), *map(str, e.good(prompt="prompt.txt"))],
                       env=e.env(), cwd=e.root, capture_output=True, text=True,
                       timeout=30, stdin=subprocess.DEVNULL)
    assert r.returncode == 0, r.stderr
    argv = e.called()["argv"]
    assert argv[argv.index("--mcp-config") + 1] == str(f["mcp"].resolve()), argv


def test_an_empty_channels_file_adds_no_flag():
    e = Env()
    side(e, channels="\n\n")
    r = e.run(*e.good())
    assert r.returncode == 0, r.stderr
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID, "--", "скажи ок"]


def test_bad_channel_line_starts_nothing():
    bad = {
        "injection": "server:x; rm -rf ~",
        "not a server": "plugin:telegram@claude-plugins-official",
        "no name": "server:",
        "dash first": "server:-x",
        "upper case": "server:Telegram",
        "underscore": "server:a_b",
        "cyrillic": "server:тест",
        "space": "server:a b",
        "leading space": " server:a",
        "carriage return": "server:a\r",
        "option": "--dangerously-skip-permissions",
        "too long": "server:" + "a" * 42,
        "good then bad": "server:telegram-delegate\nserver:$(id)",
    }
    for label, text in bad.items():
        e = Env()
        side(e, mcp="{}", channels=text + "\n")
        r = e.run(*e.good())
        assert r.returncode == 2, (label, r.returncode, r.stderr)
        assert "claude-wt-new:" in r.stderr, (label, r.stderr)
        e.nothing_happened(label)
    e = Env()
    side(e, channels="server:" + "a" * 41 + "\n")
    r = e.run(*e.good())
    assert r.returncode == 0, ("41 is the limit", r.stderr)


def test_a_side_file_that_is_not_a_file_starts_nothing():
    for which in ("mcp.json", "channels", "fork", "effort", "no-advisor", "env"):
        e = Env()
        (e.prompt.parent / (SID + "." + which)).mkdir()
        r = e.run(*e.good())
        assert r.returncode == 2, (which, r.returncode, r.stderr)
        e.nothing_happened(which)


def test_no_side_files_no_flags():
    """Регрессия: обёртка боевая (~/bin/claude-wt-new), и запуск без файлов
    рядом с заданием должен остаться прежним. Файлы другой сессии не в счёт."""
    e = Env()
    head_transcript(e)
    side(e, sid=OTHER, mcp="{}", channels="server:telegram-delegate\n", fork="",
         model="sonnet\n", effort="medium\n", no_advisor="", env=CODE_MODE)
    side(e, sid=OTHER, mcp="{}", channels="server:telegram-delegate\n", fork="",
         model="sonnet\n", effort="medium\n", no_advisor="", env=CODE_MODE,
         where=e.root / ".ccfzf" / "prompts")
    for prompt, tail in ((e.prompt, ["--", "скажи ок"]), ("-", [])):
        r = e.run(*e.good(prompt=prompt, mode="plan"))
        assert r.returncode == 0, r.stderr
        assert e.called()["argv"] == ["-n", "t", "--session-id", SID,
                                      "--permission-mode", "plan", *tail], e.called()
        assert e.called()["noAdvisor"] is None, e.called()


# --- форк: ребёнок стартует копией разговора head --------------------------------

FORK = ["--resume", HEAD_ID, "--fork-session"]


def head_transcript(e, sid=HEAD_ID, project="-somewhere-else"):
    """Транскрипт head в каталоге чужого проекта: claude ищет его по id во всех
    каталогах проектов, cwd ребёнка тут ни при чём (сверено вживую, 2.1.330)."""
    d = e.root / ".claude" / "projects" / project
    d.mkdir(parents=True, exist_ok=True)
    (d / (sid + ".jsonl")).write_text("{}\n", encoding="utf-8")


def test_a_fork_file_resumes_the_head_under_the_child_id():
    e = Env()
    head_transcript(e)
    f = side(e, mcp="{}", channels="server:telegram-delegate\n", fork="")
    r = e.run(*e.good(mode="plan"))
    assert r.returncode == 0, r.stderr
    assert e.called()["argv"] == [
        "-n", "t", "--session-id", SID, *FORK, "--permission-mode", "plan",
        "--mcp-config", str(f["mcp"].resolve()),
        CHANNELS, "server:telegram-delegate",
        "--", "скажи ок"], e.called()
    rec = e.record()
    assert rec["headId"] == HEAD_ID and rec["sessionId"] == SID, rec


def test_the_fork_file_content_is_not_read():
    """Источник форка — headId, прошедший проверку head, а не текст файла:
    в argv из файла не попадает ничего."""
    e = Env()
    head_transcript(e)
    side(e, fork=OTHER + "\n--dangerously-skip-permissions\n")
    r = e.run(*e.good())
    assert r.returncode == 0, r.stderr
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID, *FORK,
                                  "--", "скажи ок"], e.called()


def test_without_a_prompt_the_fork_file_comes_from_the_prompts_dir():
    e = Env()
    head_transcript(e)
    side(e, fork="", where=e.root / ".ccfzf" / "prompts")
    r = e.run(*e.good(prompt="-"))
    assert r.returncode == 0, r.stderr
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID, *FORK], e.called()


def test_a_fork_without_the_head_transcript_starts_nothing():
    """claude на `--resume` неизвестного id пишет «No conversation found» и
    выходит с 1 — окно закрылось бы, а запись о ребёнке осталась бы."""
    e = Env()
    head_transcript(e, sid=OTHER)
    side(e, fork="")
    r = e.run(*e.good())
    assert r.returncode == 3, (r.returncode, r.stderr)
    assert "transcript" in r.stderr, r.stderr
    e.nothing_happened("no transcript")


def test_the_head_transcript_follows_claude_config_dir():
    e = Env()
    conf = e.root / "conf"
    d = conf / "projects" / "-p"
    d.mkdir(parents=True)
    (d / (HEAD_ID + ".jsonl")).write_text("{}\n", encoding="utf-8")
    side(e, fork="")
    r = e.run(*e.good(), extra_env={"CLAUDE_CONFIG_DIR": str(conf)})
    assert r.returncode == 0, r.stderr
    assert e.called()["argv"][4:7] == FORK, e.called()


# --- модель ребёнка: <sid>.model ------------------------------------------------


def test_a_model_file_is_passed_as_model():
    for text, want in (("sonnet\n", "sonnet"), ("opus[1m]", "opus[1m]"),
                       ("claude-sonnet-5-5\n\n", "claude-sonnet-5-5"),
                       ("a" + "b" * 60 + "\n", "a" + "b" * 60)):
        e = Env()
        f = side(e, mcp="{}", channels="server:telegram-delegate\n", model=text)
        r = e.run(*e.good(mode="plan"))
        assert r.returncode == 0, (text, r.stderr)
        assert "default model" not in r.stderr, (text, r.stderr)
        assert e.called()["argv"] == [
            "-n", "t", "--session-id", SID, "--permission-mode", "plan",
            "--model", want,
            "--mcp-config", str(f["mcp"].resolve()),
            CHANNELS, "server:telegram-delegate",
            "--", "скажи ок"], (text, e.called())


def test_without_a_prompt_the_model_file_comes_from_the_prompts_dir():
    e = Env()
    side(e, model="sonnet\n", where=e.root / ".ccfzf" / "prompts")
    r = e.run(*e.good(prompt="-"))
    assert r.returncode == 0, r.stderr
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID,
                                  "--model", "sonnet"], e.called()


def test_model_with_a_fork():
    e = Env()
    head_transcript(e)
    side(e, fork="", model="sonnet\n")
    r = e.run(*e.good())
    assert r.returncode == 0, r.stderr
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID, *FORK,
                                  "--model", "sonnet", "--", "скажи ок"], e.called()


def test_a_bad_model_is_not_passed_and_the_child_still_starts():
    """Модель - пожелание, а не условие запуска: кривое имя в argv не идёт,
    ребёнок стартует на модели по умолчанию, причина - в stderr."""
    bad = {
        "empty": "",
        "only newlines": "\n\n",
        "upper case": "Sonnet\n",
        "option": "--dangerously-skip-permissions\n",
        "dash first": "-sonnet\n",
        "dot first": ".x\n",
        "injection": "sonnet; rm -rf ~\n",
        "substitution": "$(id)\n",
        "space": "son net\n",
        "leading space": " sonnet\n",
        "slash": "a/b\n",
        "cyrillic": "сонет\n",
        "carriage return": "sonnet\r\n",
        "two lines": "sonnet\nopus\n",
        "too long": "a" + "b" * 61 + "\n",
    }
    for label, text in bad.items():
        e = Env()
        side(e, model=text)
        r = e.run(*e.good())
        assert r.returncode == 0, (label, r.returncode, r.stderr)
        assert "claude-wt-new:" in r.stderr and "default model" in r.stderr, (label, r.stderr)
        assert "--model" not in e.called()["argv"], (label, e.called())
        assert e.called()["argv"] == ["-n", "t", "--session-id", SID,
                                      "--", "скажи ок"], (label, e.called())


def test_a_model_file_that_is_not_a_file_is_not_passed():
    e = Env()
    (e.prompt.parent / (SID + ".model")).mkdir()
    r = e.run(*e.good())
    assert r.returncode == 0, (r.returncode, r.stderr)
    assert "default model" in r.stderr, r.stderr
    assert "--model" not in e.called()["argv"], e.called()


# --- effort ребёнка: <sid>.effort -----------------------------------------------


def test_an_effort_file_is_passed_as_effort():
    for text, want in (("low\n", "low"), ("medium\n", "medium"), ("high", "high"),
                       ("xhigh\n", "xhigh"), ("max\n\n", "max")):
        e = Env()
        f = side(e, mcp="{}", model="sonnet\n", effort=text)
        r = e.run(*e.good(mode="plan"))
        assert r.returncode == 0, (text, r.stderr)
        assert e.called()["argv"] == [
            "-n", "t", "--session-id", SID, "--permission-mode", "plan",
            "--model", "sonnet", "--effort", want,
            "--mcp-config", str(f["mcp"].resolve()), "--", "скажи ок"], (text, e.called())


def test_effort_with_a_fork_and_without_a_prompt():
    e = Env()
    head_transcript(e)
    side(e, fork="", effort="medium\n")
    assert e.run(*e.good()).returncode == 0
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID, *FORK,
                                  "--effort", "medium", "--", "скажи ок"], e.called()
    e = Env()
    side(e, effort="medium\n", where=e.root / ".ccfzf" / "prompts")
    assert e.run(*e.good(prompt="-")).returncode == 0
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID,
                                  "--effort", "medium"], e.called()


def test_a_bad_effort_starts_nothing():
    """В отличие от модели effort - условие запуска: на другом уровне ребёнок не стартует."""
    bad = {"empty": "", "only newlines": "\n\n", "upper case": "Medium\n",
           "unknown": "ultra\n", "leading space": " medium\n", "trailing space": "medium \n",
           "carriage return": "medium\r\n", "two lines": "medium\nhigh\n",
           "option": "--dangerously-skip-permissions\n", "injection": "medium; id\n"}
    for label, text in bad.items():
        e = Env()
        side(e, effort=text)
        r = e.run(*e.good())
        assert r.returncode == 2, (label, r.returncode, r.stderr)
        assert "claude-wt-new:" in r.stderr and "effort" in r.stderr, (label, r.stderr)
        e.nothing_happened(label)


def test_an_effort_file_that_cannot_be_read_starts_nothing():
    e = Env()
    (e.prompt.parent / (SID + ".effort")).symlink_to(e.root / "missing")
    r = e.run(*e.good())
    assert r.returncode == 2, (r.returncode, r.stderr)
    e.nothing_happened("broken symlink")
    if os.geteuid() != 0:  # root читает и файл без прав
        e = Env()
        side(e, effort="medium\n")["effort"].chmod(0)
        r = e.run(*e.good())
        assert r.returncode == 2, (r.returncode, r.stderr)
        e.nothing_happened("no permission")


# --- переменные окружения ребёнка: <sid>.env ----------------------------------------


def test_an_env_file_reaches_claude_after_the_rc_file():
    """Переменная ставится после rc-файла и рядом с no-advisor; argv не меняется."""
    e = Env()
    (e.root / ".bashrc").write_text(
        "unset CLAUDE_CODE_EXPERIMENTAL_CODE_MODE\n", encoding="utf-8")
    side(e, env=CODE_MODE, no_advisor="")
    r = e.run(*e.good())
    assert r.returncode == 0, r.stderr
    c = e.called()
    assert c["codeMode"] == "1", c
    assert c["noAdvisor"] == "1", c
    assert c["argv"] == ["-n", "t", "--session-id", SID, "--", "скажи ок"], c


def test_the_longest_env_value_without_a_final_newline():
    value = "aZ0._-" + "x" * 58
    e = Env()
    side(e, env="CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=" + value)
    r = e.run(*e.good())
    assert r.returncode == 0, r.stderr
    assert e.called()["codeMode"] == value, e.called()


def test_a_parent_in_code_mode_does_not_pass_it_on():
    e = Env()
    r = e.run(*e.good(), extra_env={"CLAUDE_CODE_EXPERIMENTAL_CODE_MODE": "1"})
    assert r.returncode == 0, r.stderr
    assert e.called()["codeMode"] is None, e.called()


def test_a_bad_env_file_starts_nothing():
    """Условие запуска, как effort: ребёнок не стартует в другом рукаве A/B молча."""
    name = "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE"
    cases = ["", "\n", "PATH=/tmp\n", name + "\n", name + "=\n", name + "=a b\n",
             name + "=$(touch x)\n", name + "=1;id\n", name + "=" + "x" * 65 + "\n",
             "export " + name + "=1\n", name + "_X=1\n", name + "=1\r\n",
             name + "=ы\n", CODE_MODE + "LD_PRELOAD=x\n", "LD_PRELOAD=x\n" + CODE_MODE]
    for text in cases:
        e = Env()
        side(e, env=text)
        r = e.run(*e.good())
        assert r.returncode == 2, (text, r.returncode, r.stderr)
        assert "env file" in r.stderr, (text, r.stderr)
        e.nothing_happened(repr(text))


def test_an_env_file_that_cannot_be_read_starts_nothing():
    e = Env()
    (e.prompt.parent / (SID + ".env")).symlink_to(e.root / "missing")
    r = e.run(*e.good())
    assert r.returncode == 2, (r.returncode, r.stderr)
    e.nothing_happened("broken symlink")
    if os.geteuid() != 0:  # root читает и файл без прав
        e = Env()
        side(e, env=CODE_MODE)["env"].chmod(0)
        r = e.run(*e.good())
        assert r.returncode == 2, (r.returncode, r.stderr)
        e.nothing_happened("no permission")


# --- ребёнок без advisor: <sid>.no-advisor ------------------------------------------


def test_a_no_advisor_file_turns_the_advisor_off():
    """Только наличие: argv тот же, claude получает CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1."""
    for text in ("", "CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1\n", "anything\n"):
        e = Env()
        f = side(e, mcp="{}", model="sonnet\n", effort="medium\n", no_advisor=text)
        r = e.run(*e.good(mode="plan"))
        assert r.returncode == 0, (text, r.stderr)
        c = e.called()
        assert c["argv"] == [
            "-n", "t", "--session-id", SID, "--permission-mode", "plan",
            "--model", "sonnet", "--effort", "medium",
            "--mcp-config", str(f["mcp"].resolve()), "--", "скажи ок"], (text, c)
        assert c["noAdvisor"] == "1", (text, c)
        assert c["cwd"] == str(e.proj.resolve()), c


def test_no_advisor_with_a_fork_and_without_a_prompt():
    e = Env()
    head_transcript(e)
    side(e, fork="", no_advisor="")
    assert e.run(*e.good()).returncode == 0
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID, *FORK,
                                  "--", "скажи ок"], e.called()
    assert e.called()["noAdvisor"] == "1", e.called()
    e = Env()
    side(e, no_advisor="", where=e.root / ".ccfzf" / "prompts")
    assert e.run(*e.good(prompt="-")).returncode == 0
    assert e.called()["argv"] == ["-n", "t", "--session-id", SID], e.called()
    assert e.called()["noAdvisor"] == "1", e.called()


def test_no_advisor_survives_the_rc_file():
    """Переменная ставится после rc-файла: rc, который её снимает, ничего не меняет."""
    e = Env()
    # HOME подставной: интерактивный bash читает этот ~/.bashrc.
    (e.root / ".bashrc").write_text("unset CLAUDE_CODE_DISABLE_ADVISOR_TOOL\n", encoding="utf-8")
    side(e, no_advisor="")
    r = e.run(*e.good())
    assert r.returncode == 0, r.stderr
    assert e.called()["noAdvisor"] == "1", e.called()


def test_a_parent_without_advisor_does_not_pass_it_on():
    """Без файла ребёнок с advisor, даже если родитель его выключил."""
    e = Env()
    r = e.run(*e.good(), extra_env={"CLAUDE_CODE_DISABLE_ADVISOR_TOOL": "1"})
    assert r.returncode == 0, r.stderr
    assert e.called()["noAdvisor"] is None, e.called()
    assert e.called()["env"] == ["CCFZF_CLAUDE_COMMAND"], e.called()


def test_a_no_advisor_file_that_cannot_be_read_starts_nothing():
    """Условие запуска, как effort: ребёнок не стартует с advisor молча."""
    e = Env()
    (e.prompt.parent / (SID + ".no-advisor")).symlink_to(e.root / "missing")
    r = e.run(*e.good())
    assert r.returncode == 2, (r.returncode, r.stderr)
    assert "advisor" in r.stderr, r.stderr
    e.nothing_happened("broken symlink")
    if os.geteuid() != 0:  # root читает и файл без прав
        e = Env()
        side(e, no_advisor="")["no_advisor"].chmod(0)
        r = e.run(*e.good())
        assert r.returncode == 2, (r.returncode, r.stderr)
        e.nothing_happened("no permission")


# --- codex-ребёнок: <sid>.agent ---------------------------------------------------

FAKE_WT = """#!/usr/bin/env python3
import json, os, sys
if sys.argv[1:] == ["msg", "members", "--json"]:
    print(os.environ["FAKE_MEMBERS"])
    sys.exit(0)
with open(os.environ["FAKE_WT_OUT"], "w", encoding="utf-8") as fh:
    json.dump({"argv": sys.argv[1:], "cwd": os.getcwd(),
               "spawnId": os.environ.get("CLAUDE_WT_SPAWN_ID"),
               "env": sorted(k for k in os.environ if k.startswith("CLAUDE_CODE"))}, fh)
sys.exit(int(os.environ.get("FAKE_EXIT", "0")))
"""

def codex_argv(e, bus=None, prompt=True):
    """workspace-write и каталог шины: ответ codex - msg send, он пишет шину вне cwd.
    Файл промпта (вступление spawn) - первым промптом codex, физическим путём."""
    head = ["agent", "codex", "--name", "t-codex"]
    if prompt:
        head += ["--prompt-file", str(e.prompt.resolve())]
    return head + ["--", "--sandbox", "workspace-write",
                   "--add-dir", str(bus or e.root / ".ccfzf" / "bus"), "-a", "never"]


# codex для пробы песочницы (`codex sandbox -- true`): пишет argv и каталог, код - FAKE_SANDBOX_EXIT.
FAKE_CODEX = """#!/usr/bin/env python3
import json, os, sys
with open(os.environ["FAKE_CODEX_OUT"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"argv": sys.argv[1:], "cwd": os.getcwd()}) + "\\n")
sys.exit(int(os.environ.get("FAKE_SANDBOX_EXIT", "0")))
"""


def codex_env(e, sandbox_ok=True):
    fake = e.root / "fake-claude-wt"
    fake.write_text(FAKE_WT, encoding="utf-8")
    fake.chmod(0o755)
    codex = e.root / "fake-codex"
    codex.write_text(FAKE_CODEX, encoding="utf-8")
    codex.chmod(0o755)
    out = e.root / "fake-wt.json"
    return out, {"CCFZF_CLAUDE_WT_COMMAND": str(fake), "FAKE_WT_OUT": str(out),
                 "CODEX_BIN": str(codex), "FAKE_CODEX_OUT": str(e.root / "fake-codex.jsonl"),
                 "FAKE_SANDBOX_EXIT": "0" if sandbox_ok else "1"}


def codex_calls(e):
    f = e.root / "fake-codex.jsonl"
    return [json.loads(l) for l in f.read_text(encoding="utf-8").splitlines()] if f.exists() else []


def agent_file(e, text="codex\n", where=None):
    d = pathlib.Path(where or e.prompt.parent)
    d.mkdir(parents=True, exist_ok=True)
    f = d / (SID + ".agent")
    f.write_text(text, encoding="utf-8")
    return f


def wt_called(out):
    return json.loads(out.read_text(encoding="utf-8")) if out.exists() else None


def test_codex_head_self_parent():
    e = Env()
    e.mark(SID, tool="codex")
    e.alive()
    out, extra = codex_env(e)
    agent_file(e)
    extra["FAKE_MEMBERS"] = json.dumps(dict(members=[dict(id=SID, state="alive", tool="codex")]))
    r = e.run(*e.good(head_id=SID), extra_env=extra)
    assert r.returncode != 0 and not out.exists()


def test_codex_head_requires_live_bus_member_and_codex_child():
    # Живой codex/agy head может открывать и своих детей, и Claude-детей (без .agent),
    # но отказывает при неживом head, живом sid в claude agents или предке по agentId.
    for tool in ("codex", "agy"):
        e = Env()
        e.mark(HEAD_ID, tool=tool)
        e.alive()
        out, extra = codex_env(e)
        def launch(state, sid=SID):
            member = dict(id=HEAD_ID, state=state, tool=tool)
            return e.run(*e.good(sid=sid), extra_env=dict(extra, FAKE_MEMBERS=json.dumps(dict(members=[member]))))
        # Мёртвый head отказывает и для Claude, и для vendor-ребёнка.
        assert launch("gone").returncode == 3
        assert e.called() is None
        # Живой sid в claude agents отказывает.
        e.alive(SID)
        assert launch("alive").returncode == 3
        assert e.called() is None
        e.alive()
        # Предок по agentId (цепочка vendor-записей) отказывает.
        spawn_parent = "aaaaaaaa-0000-4000-8000-000000000099"
        e.children.mkdir(parents=True, exist_ok=True)
        (e.children / f"{spawn_parent}.json").write_text(json.dumps(
            dict(sessionId=spawn_parent, agent=tool, agentId=HEAD_ID, headId=OTHER)
        ), encoding="utf-8")
        assert launch("alive", sid=OTHER).returncode == 3
        # Живой head запускает Claude-ребёнка без .agent: запись без agent, запускается claude.
        r_claude = launch("alive")
        assert r_claude.returncode == 0, (tool, r_claude.stderr)
        rec = e.record()
        assert rec["headId"] == HEAD_ID and "agent" not in rec
        assert e.called() is not None and not out.exists()
        # И vendor-ребёнка с .agent без бинарника claude.
        agent_file(e, f"{tool}\n")
        assert launch("gone").returncode == 3
        assert not out.exists()
        e.fake.unlink()
        r_vendor = launch("alive")
        assert r_vendor.returncode == 0, (tool, r_vendor.stderr)
        assert e.record()["headId"] == HEAD_ID and e.record()["agent"] == tool


def test_agent_codex_runs_claude_wt_agent():
    e = Env()
    out, extra = codex_env(e)
    agent_file(e)
    r = e.run(*e.good(name="t-codex"), extra_env=dict(extra, CLAUDE_CODE_SESSION_ID=OTHER))
    assert r.returncode == 0, r.stderr
    c = wt_called(out)
    assert c["argv"] == codex_argv(e), c
    assert (e.root / ".ccfzf" / "bus").is_dir(), "каталог шины есть до старта codex"
    assert c["cwd"] == str(e.proj.resolve()), c
    assert c["spawnId"] == SID, c
    assert c["env"] == [], "переменные родительской сессии не протекают"
    assert e.called() is None, "claude не запускался"


def test_agent_codex_ignores_the_mode_and_without_a_prompt_passes_none():
    """Права codex - sandbox, не режим Claude. Без файла промпта первый промпт ставит claude-wt agent."""
    e = Env()
    out, extra = codex_env(e)
    agent_file(e, where=e.root / ".ccfzf" / "prompts")
    r = e.run(*e.good(name="t-codex", prompt="-", mode="plan"), extra_env=extra)
    assert r.returncode == 0, r.stderr
    assert wt_called(out)["argv"] == codex_argv(e, prompt=False)
    r = e.run(*e.good(name="t-codex", mode="bypassPermissions"), extra_env=extra)
    assert r.returncode == 2, "bypassPermissions по-прежнему ошибка аргумента"


def test_agent_codex_record_has_agent():
    e = Env()
    out, extra = codex_env(e)
    agent_file(e)
    r = e.run(*e.good(name="t-codex"), extra_env=extra)
    assert r.returncode == 0, r.stderr
    rec = e.record()
    rec.pop("createdAt")
    assert rec == {"sessionId": SID, "name": "t-codex", "head": "head-x",
                   "headId": HEAD_ID, "cwd": str(e.proj.resolve()), "agent": "codex"}, rec


def test_agent_codex_exit_code_and_signals_are_shared():
    e = Env()
    out, extra = codex_env(e)
    agent_file(e)
    assert e.run(*e.good(name="t-codex"), extra_env=dict(extra, FAKE_EXIT="7")).returncode == 7
    assert e.run(*e.good(name="t-codex"), extra_env=dict(extra, FAKE_EXIT="143")).returncode == 0


def test_agent_bad_value():
    for text in ("gemini\n", "Codex\n", "codex extra\n", "", "codex\nmore\n"):
        e = Env()
        out, extra = codex_env(e)
        agent_file(e, text)
        r = e.run(*e.good(name="t-codex"), extra_env=extra)
        assert r.returncode == 2, (text, r.stderr)
        assert "agent" in r.stderr, r.stderr
        assert wt_called(out) is None, text
        e.nothing_happened(repr(text))


def test_agent_file_that_cannot_be_read():
    e = Env()
    out, extra = codex_env(e)
    (e.prompt.parent / (SID + ".agent")).symlink_to(e.root / "missing")
    r = e.run(*e.good(name="t-codex"), extra_env=extra)
    assert r.returncode == 2, r.stderr
    e.nothing_happened("dangling .agent")


def test_agent_with_claude_sidecars():
    """Флаги Claude codex не поймёт: и плохой .model (его Claude-ветка пропускает) - тоже отказ."""
    cases = {"fork": dict(fork=""),
             "no-advisor": dict(no_advisor=""), "env": dict(env=CODE_MODE),
             "mcp": dict(mcp="{}"), "channels": dict(channels="server:x\n")}
    for label, kw in cases.items():
        e = Env()
        out, extra = codex_env(e)
        agent_file(e)
        side(e, **kw)
        r = e.run(*e.good(name="t-codex"), extra_env=extra)
        assert r.returncode == 2, (label, r.stderr)
        assert "agent" in r.stderr, (label, r.stderr)
        assert wt_called(out) is None, label
        e.nothing_happened(label)


@pytest.mark.parametrize('sandbox_ok', [True, False])
@pytest.mark.parametrize('model,effort', [
    ('gpt-6.1-terra', None), (None, 'high'), ('gpt-6.2-sol', 'high'),
])
def test_codex_model_effort_are_independent_argv(sandbox_ok, model, effort):
    e = Env()
    out, extra = codex_env(e, sandbox_ok=sandbox_ok)
    agent_file(e)
    side(e, model=model, effort=effort)
    r = e.run(*e.good(name='t-codex'), extra_env=extra)
    assert r.returncode == 0, r.stderr
    expected = codex_argv(e) if sandbox_ok else [
        'agent', 'codex', '--name', 't-codex', '--prompt-file', str(e.prompt.resolve()),
        '--', '--sandbox', 'danger-full-access', '-a', 'never']
    if model:
        expected += ['--model', model]
    if effort:
        expected += ['-c', 'model_reasoning_effort=' + effort]
    assert wt_called(out)['argv'] == expected
    assert e.called() is None


@pytest.mark.parametrize('level', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
def test_codex_effort_levels(level):
    e = Env()
    out, extra = codex_env(e)
    agent_file(e)
    side(e, effort=level + '\n')
    r = e.run(*e.good(name='t-codex'), extra_env=extra)
    assert r.returncode == 0, r.stderr
    assert wt_called(out)['argv'] == codex_argv(e) + ['-c', 'model_reasoning_effort=' + level]


@pytest.mark.parametrize('ext,value', [
    ('model', ''), ('model', 'Bad Model'), ('model', 'sol[1m]'), ('model', '$(id)'),
    ('model', 'x;id'), ('model', 'sol\nx'), ('model', '-sol'), ('model', 'a/b'),
    ('model', 'sonnet'), ('model', 'opus'), ('model', 'haiku'),
    ('effort', ''), ('effort', 'ultra-high'), ('effort', 'High'), ('effort', 'high\nx'),
    ('effort', 'high;id'),
])
def test_codex_bad_model_effort_never_falls_back(ext, value):
    e = Env()
    out, extra = codex_env(e)
    agent_file(e)
    side(e, **{ext: value})
    r = e.run(*e.good(name='t-codex'), extra_env=extra)
    assert r.returncode == 2, r.stderr
    assert ext in r.stderr
    assert wt_called(out) is None
    e.nothing_happened(ext + ':' + value)


@pytest.mark.parametrize('ext', ['model', 'effort'])
def test_codex_unreadable_model_effort_never_falls_back(ext):
    e = Env()
    out, extra = codex_env(e)
    agent_file(e)
    (e.prompt.parent / (SID + '.' + ext)).symlink_to(e.root / 'missing')
    r = e.run(*e.good(name='t-codex'), extra_env=extra)
    assert r.returncode == 2, r.stderr
    assert wt_called(out) is None
    e.nothing_happened(ext)


def test_agent_head_check_still_applies():
    e = Env()
    out, extra = codex_env(e)
    agent_file(e)
    (e.heads / (HEAD_ID + ".json")).unlink()
    r = e.run(*e.good(name="t-codex"), extra_env=extra)
    assert r.returncode == 3, r.stderr
    assert wt_called(out) is None
    e.nothing_happened("no head mark")


def test_agent_codex_bus_dir_follows_ccfzf_bus_dir():
    e = Env()
    out, extra = codex_env(e)
    agent_file(e)
    bus = e.root / "other bus"
    r = e.run(*e.good(name="t-codex"), extra_env=dict(extra, CCFZF_BUS_DIR=str(bus)))
    assert r.returncode == 0, r.stderr
    assert wt_called(out)["argv"] == codex_argv(e, bus)
    assert bus.is_dir()


# --- песочница codex не работает (bwrap под AppArmor Ubuntu 24.04): danger-full-access ---------
# Решение Стаса 02.12: workspace-write, если песочница работает; иначе полный доступ, с предупреждением.

def test_agent_codex_probes_the_sandbox_in_the_cwd():
    e = Env()
    out, extra = codex_env(e)
    agent_file(e)
    r = e.run(*e.good(name="t-codex"), extra_env=extra)
    assert r.returncode == 0, r.stderr
    assert codex_calls(e) == [{"argv": ["sandbox", "--", "true"], "cwd": str(e.proj.resolve())}]
    assert wt_called(out)["argv"] == codex_argv(e)
    assert "danger-full-access" not in r.stderr


def test_agent_codex_without_a_working_sandbox_gets_full_access_with_a_warning():
    e = Env()
    out, extra = codex_env(e, sandbox_ok=False)
    agent_file(e)
    r = e.run(*e.good(name="t-codex"), extra_env=extra)
    assert r.returncode == 0, r.stderr
    assert codex_calls(e) == [{"argv": ["sandbox", "--", "true"], "cwd": str(e.proj.resolve())}]
    c = wt_called(out)
    assert c["argv"] == ["agent", "codex", "--name", "t-codex", "--prompt-file", str(e.prompt.resolve()),
                         "--", "--sandbox", "danger-full-access", "-a", "never"], c
    assert c["spawnId"] == SID
    assert "sandbox" in r.stderr and "danger-full-access" in r.stderr, r.stderr
    assert e.record()["agent"] == "codex"


@pytest.mark.parametrize("sandbox", ["workspace-write", "danger-full-access"])
@pytest.mark.parametrize("sandbox_ok", [True, False])
def test_explicit_codex_sandbox_uses_exact_argv_without_probing(sandbox, sandbox_ok):
    e = Env()
    out, extra = codex_env(e, sandbox_ok=sandbox_ok)
    agent_file(e)
    side(e, sandbox=sandbox + "\n")
    bus = e.root / "explicit bus"
    r = e.run(*e.good(name="t-codex"), extra_env=dict(extra, CCFZF_BUS_DIR=str(bus)))
    assert r.returncode == 0, r.stderr
    expected = codex_argv(e, bus) if sandbox == "workspace-write" else [
        "agent", "codex", "--name", "t-codex", "--prompt-file", str(e.prompt.resolve()),
        "--", "--sandbox", "danger-full-access", "-a", "never",
    ]
    assert wt_called(out)["argv"] == expected
    assert codex_calls(e) == []
    assert "sandbox -- true failed" not in r.stderr, r.stderr
    assert wt_called(out)["spawnId"] == SID
    assert e.record()["agent"] == "codex"


def test_explicit_codex_sandbox_without_prompt_uses_the_prompts_directory():
    e = Env()
    out, extra = codex_env(e, sandbox_ok=False)
    where = e.root / ".ccfzf" / "prompts"
    agent_file(e, where=where)
    side(e, sandbox="workspace-write\n", where=where)
    r = e.run(*e.good(name="t-codex", prompt="-"), extra_env=extra)
    assert r.returncode == 0, r.stderr
    assert wt_called(out)["argv"] == codex_argv(e, prompt=False)
    assert codex_calls(e) == []


@pytest.mark.parametrize("text", [
    "", "\n", "auto\n", "read-only\n", "Workspace-write\n", "workspace-write \n",
    " workspace-write\n", "workspace-write\ndanger-full-access\n", "workspace-write\n\n",
    "$(printf workspace-write)\n",
])
def test_invalid_codex_sandbox_file_prevents_start(text):
    e = Env()
    out, extra = codex_env(e, sandbox_ok=False)
    agent_file(e)
    side(e, sandbox=text)
    r = e.run(*e.good(name="t-codex"), extra_env=extra)
    assert r.returncode == 2, r.stderr
    assert "sandbox" in r.stderr, r.stderr
    assert wt_called(out) is None
    assert codex_calls(e) == []
    e.nothing_happened(repr(text))


@pytest.mark.parametrize("kind", ["directory", "dangling", "unreadable"])
def test_non_readable_codex_sandbox_file_prevents_start(kind):
    if kind == "unreadable" and os.geteuid() == 0:
        pytest.skip("root can read a file with no read bits")
    e = Env()
    out, extra = codex_env(e)
    agent_file(e)
    f = e.prompt.parent / (SID + ".sandbox")
    if kind == "directory":
        f.mkdir()
    elif kind == "dangling":
        f.symlink_to(e.root / "missing")
    else:
        f.write_text("workspace-write\n", encoding="utf-8")
        f.chmod(0)
    r = e.run(*e.good(name="t-codex"), extra_env=extra)
    assert r.returncode == 2, r.stderr
    assert "sandbox" in r.stderr, r.stderr
    assert wt_called(out) is None
    assert codex_calls(e) == []
    e.nothing_happened(kind)


@pytest.mark.parametrize("agent", [None, "agy"], ids=["claude", "agy"])
def test_sandbox_file_refuses_a_non_codex_child(agent):
    e = Env()
    out, extra = codex_env(e)
    if agent is not None:
        agent_file(e, agent + "\n")
    side(e, sandbox="workspace-write\n")
    r = e.run(*e.good(), extra_env=extra)
    assert r.returncode == 2, r.stderr
    assert "sandbox" in r.stderr, r.stderr
    assert wt_called(out) is None
    assert codex_calls(e) == []
    e.nothing_happened(agent or "claude")


def test_agent_codex_relative_prompt_path_becomes_physical():
    """claude-wt agent запускается после cd в cwd ребёнка: относительный путь вёл бы не туда."""
    e = Env()
    out, extra = codex_env(e)
    agent_file(e)
    r = subprocess.run([str(WRAPPER), *map(str, e.good(name="t-codex", prompt="prompt.txt"))],
                       env=e.env(extra), cwd=e.root, capture_output=True, text=True, timeout=30,
                       stdin=subprocess.DEVNULL)
    assert r.returncode == 0, r.stderr
    assert wt_called(out)["argv"] == codex_argv(e)


def test_agent_codex_unreadable_prompt_starts_nothing():
    e = Env()
    out, extra = codex_env(e)
    agent_file(e)
    e.prompt.chmod(0)
    try:
        r = e.run(*e.good(name="t-codex"), extra_env=extra)
    finally:
        e.prompt.chmod(0o644)
    if os.geteuid() != 0:
        assert r.returncode == 2, r.stderr
        assert wt_called(out) is None
        e.nothing_happened("unreadable prompt")


# функция -> (ответ для '', claude, codex, agy); None - код 1 без вывода.
TABLE = {
    "agent_known": ("", "", "", ""),
    "agent_label": ("Claude", "Claude", "Codex", "agy"),
    "agent_efforts": ("low medium high xhigh max", "low medium high xhigh max",
                      "none minimal low medium high xhigh max ultra", "none low medium high xhigh max"),
    "agent_model_strict": (None, None, "", ""),
    "agent_claude_side": ("", "", None, None),
    "agent_sandbox": (None, None, "", None),
    "agent_effort_suffix": (None, None, None, ""),
    "agent_launch": (None, None, "codex", "agy"),
}


@pytest.mark.parametrize("function", TABLE)
def test_agent_table_block(function):
    for word, out in zip(("", "claude", "codex", "agy"), TABLE[function]):
        assert harness.table_call(function, word) == ((1, "") if out is None else (0, out)), word
    for word in ("gemini", "unknown", "Codex", "codex agy"):
        assert harness.table_call(function, word) == (1, ""), word


# --- agy-ребёнок ------------------------------------------------------------------

def agy_launch(e, **files):
    out, extra = codex_env(e)
    agent_file(e, "agy\n")
    side(e, **files)
    return out, e.run(*e.good(name="t-agy"), extra_env=extra)


def agy_argv(e, *flags):
    settings = json.dumps({"trustedWorkspaces": [str(e.proj.resolve())]}, separators=(",", ":"))
    return ["agent", "agy", "--name", "t-agy", "--prompt-file", str(e.prompt.resolve()),
            "--", "--mode", "auto", "--settings", settings, *flags]


def test_agy_child_runs_claude_wt_agent():
    e = Env()
    out, r = agy_launch(e, model="gemini-4-neon-high\n", effort="high\n")
    assert r.returncode == 0, r.stderr
    c = wt_called(out)
    assert c["argv"] == agy_argv(e, "--model", "gemini-4-neon-high", "--effort", "high"), c
    assert c["spawnId"] == SID, c
    assert codex_calls(e) == [], "проба песочницы - только для codex"
    assert e.called() is None, "claude не запускался"
    assert e.record()["agent"] == "agy"


@pytest.mark.parametrize("files, words", [
    ({"model": "gemini-4-neon-high\n", "effort": "low\n"}, "conflicts with effort"),
    ({"effort": "ultra\n"}, "bad effort"),
    ({"effort": "minimal\n"}, "bad effort"),
    ({"model": "sonnet\n"}, "bad agy model"),
], ids=["suffix-conflict", "ultra", "minimal", "alias"])
def test_agy_refusals_start_nothing(files, words):
    e = Env()
    out, r = agy_launch(e, **files)
    assert r.returncode == 2, (r.returncode, r.stderr)
    assert words in r.stderr, r.stderr
    assert wt_called(out) is None
    e.nothing_happened(words)


@pytest.mark.parametrize("agent", [None, "codex", "agy"], ids=["claude", "codex", "agy"])
def test_two_effort_words_in_one_line_are_refused(agent):
    """Слова сверяются целиком: подстрока списка уровней - не уровень."""
    e = Env()
    out, extra = codex_env(e)
    if agent is not None:
        agent_file(e, agent + "\n")
    side(e, effort="low medium\n")
    r = e.run(*e.good(), extra_env=extra)
    assert r.returncode == 2, (r.returncode, r.stderr)
    assert "bad effort" in r.stderr, r.stderr
    assert wt_called(out) is None
    e.nothing_happened(agent or "claude")


def test_a_known_agent_without_a_launch_branch_starts_nothing():
    """Агент, добавленный в agent_known без своей ветки запуска, не уходит ни в codex, ни в claude."""
    e = Env()
    out, extra = codex_env(e)
    agent_file(e, "gemini\n")
    text = WRAPPER.read_text(encoding="utf-8")
    start = text.index("agent_known() {")
    patched = e.root / "claude-wt-new"
    patched.write_text(text[:start] + "agent_known() { :; }" + text[text.index("\n", start):],
                       encoding="utf-8")
    patched.chmod(0o755)
    r = subprocess.run([str(patched), *map(str, e.good())], env=e.env(extra),
                       capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL)
    assert r.returncode == 2, (r.returncode, r.stderr)
    assert "bad agent: 'gemini'" in r.stderr, r.stderr
    assert wt_called(out) is None and codex_calls(e) == [] and e.called() is None


@pytest.mark.parametrize("tool", ["gemini", "Codex", ["codex"], {"a": 1}, 0],
                         ids=["word", "case", "list", "object", "zero"])
def test_a_head_of_an_unknown_agent_is_refused(tool):
    """ADR 0006: незнакомый агент не считается Claude, даже когда такая сессия есть в claude agents."""
    e = Env()
    e.mark(HEAD_ID, tool=tool)
    r = e.run(*e.good())
    assert r.returncode == 3, (r.returncode, r.stderr)
    assert "unknown head agent %r" % (tool,) in r.stderr, r.stderr
    assert "Traceback" not in r.stderr, r.stderr
    e.nothing_happened(repr(tool))


@pytest.mark.parametrize("tool", [None, "", "claude"], ids=["null", "empty", "claude"])
def test_a_head_with_an_empty_or_claude_tool_is_a_claude_head(tool):
    """Отсутствующее поле проверяют остальные тесты: метки Env.mark его не пишут."""
    e = Env()
    e.mark(HEAD_ID, tool=tool)
    r = e.run(*e.good())
    assert r.returncode == 0, r.stderr
    assert e.called() is not None
