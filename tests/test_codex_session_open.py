"""`ccfzf --session` для codex и `ccfzf --codex-new <dir>`.

Закрытый codex-участник шины продолжается в своём cwd командой
`claude-wt agent codex --resume <id> --name <имя> -- <флаги запуска>`: флаги - из
журнала codex-сессий шины. Нет записи о флагах - отказ, а не права из конфига
codex (там danger-full-access). Живой codex - отказ: второй процесс того же
разговора не поднимается. `--codex-new` открывает новый codex в каталоге.

claude-wt и claude - заглушки в PATH, пишущие argv и cwd в журнал.
"""
import base64
import json
import os
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from test_codex_sessions import NOW_MS, SPAWN, v7, boot, started

CC = harness.load()
SRC = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "ccfzf")
X = v7(NOW_MS - 60000, "0000000000a1")
N = v7(NOW_MS - 30000, "0000000000b1")
# Свой постоянный id, не общий с живыми заглушками `claude --session-id` других
# файлов: под pytest-xdist такая заглушка работает в соседнем воркере, обход /proc
# находит её, и `--session` пробует забрать чужой процесс через `reptyr -T`.
# В test_session_open у каждой заглушки свой случайный id.
CLAUDE = "acacacac-1111-2222-3333-444444444444"
FLAGS = ["--sandbox", "workspace-write", "--add-dir", "/b u s", "-a", "never"]

STUB = """#!/usr/bin/env python3
import json, os, sys
with open(os.environ["STUB_LOG"], "a") as fh:
    fh.write(json.dumps({"bin": os.path.basename(sys.argv[0]), "args": sys.argv[1:], "cwd": os.getcwd(),
                         **({"spawn": os.environ["CLAUDE_WT_SPAWN_ID"]} if "CLAUDE_WT_SPAWN_ID" in os.environ else {})}) + "\\n")
"""


class Env:
    def __init__(self, tmp):
        self.tmp = tmp
        self.home = os.path.join(tmp, "home")
        self.cwd = os.path.join(tmp, "proj")
        self.bin = os.path.join(tmp, "bin")
        self.bus = os.path.join(tmp, "bus")
        self.children = os.path.join(tmp, "children")
        self.log = os.path.join(tmp, "stub.log")
        self.jfile = os.path.join(self.home, ".ccfzf", "codex-sessions.jsonl")
        for d in (self.home, self.cwd, self.bin, os.path.join(self.bus, "members"), self.children,
                  os.path.dirname(self.jfile)):
            os.makedirs(d)
        for name in ("claude-wt", "claude"):
            p = os.path.join(self.bin, name)
            with open(p, "w") as fh:
                fh.write(STUB)
            os.chmod(p, 0o755)
        open(self.log, "w").close()
        self.marks = os.path.join(tmp, "marks")
        with open(self.marks, "w") as fh:
            fh.write("proj : %s\n" % self.cwd)
        self.procs = []

    def journal(self, sid, name="proj-codex", flags=None, spawn=None, **more):
        rec = {"id": sid, "name": name, "cwd": self.cwd, "spawnId": spawn, "at": NOW_MS}
        if flags is not None:
            rec["flags"] = flags
        rec.update(more)
        with open(self.jfile, "a") as fh:
            fh.write(json.dumps(rec) + "\n")

    def live_member(self, sid, name="proj-codex", seconds=60):
        p = subprocess.Popen(["sleep", str(seconds)])
        self.procs.append(p)
        rec = {"id": sid, "tool": "codex", "name": name, "cwd": self.cwd, "pid": p.pid,
               "pidStarted": started(p.pid), "boot": boot(), "registeredAt": NOW_MS}
        with open(os.path.join(self.bus, "members", sid + ".json"), "w") as fh:
            json.dump(rec, fh)
        return p

    def child(self, spawn, agent_id, agent="codex"):
        with open(os.path.join(self.children, spawn + ".json"), "w") as fh:
            json.dump({"sessionId": spawn, "name": "t-codex", "head": "boss", "agent": agent,
                       "agentId": agent_id}, fh)

    def claude_transcript(self):
        d = os.path.join(self.home, ".claude", "projects", CC["mangle"](self.cwd))
        os.makedirs(d)
        with open(os.path.join(d, CLAUDE + ".jsonl"), "w") as fh:
            fh.write(json.dumps({"type": "user", "cwd": self.cwd}) + "\n")

    def run(self, *args, stdin=None, **extra):
        env = {
            "HOME": self.home, "PATH": self.bin + os.pathsep + os.environ["PATH"],
            "SHELL": "/bin/bash", "STUB_LOG": self.log, "FZF_MARKS_FILE": self.marks,
            "TERM": "dumb", "CCFZF_BUS_DIR": self.bus, "CCFZF_CHILDREN_DIR": self.children,
            "CODEX_HOME": os.path.join(self.tmp, "codex"),
            "CCFZF_SESSIONS_FILE": "", "CCFZF_PROJECTS_FILE": "",
        }
        env.update({k: str(v) for k, v in extra.items()})
        return subprocess.run(["bash", SRC, *args], env=env, input=stdin,
                              capture_output=True, text=True, timeout=60)

    def calls(self):
        with open(self.log) as fh:
            return [json.loads(line) for line in fh if line.strip()]

    def close(self):
        for p in self.procs:
            p.kill()
            p.wait()


def with_env(fn):
    def run():
        with tempfile.TemporaryDirectory() as tmp:
            e = Env(tmp)
            try:
                fn(e)
            finally:
                e.close()
    run.__name__ = fn.__name__
    return run


RESUME = lambda sid, name="proj-codex": ["agent", "codex", "--resume", sid, "--name", name]


@with_env
def test_session_with_a_codex_id_resumes_with_the_saved_flags(e):
    e.journal(X, name="rev codex", flags=FLAGS)
    r = e.run("--session", X)
    assert r.returncode == 0, r.stderr
    assert e.calls() == [{"bin": "claude-wt", "args": RESUME(X, "rev codex") + ["--"] + FLAGS,
                          "cwd": e.cwd}], e.calls()


@with_env
def test_codex_resume_preserves_model_and_effort_as_separate_arguments(e):
    flags = FLAGS + ['--model', 'gpt-6.2-sol', '-c', 'model_reasoning_effort=high']
    e.journal(X, flags=flags)
    r = e.run('--session', X)
    assert r.returncode == 0, r.stderr
    assert [c['args'] for c in e.calls()] == [RESUME(X) + ['--'] + flags]


@with_env
def test_session_with_the_spawn_id_of_a_codex_child_finds_its_agent_id(e):
    e.journal(X, flags=FLAGS, spawn=SPAWN)
    e.child(SPAWN, X)
    r = e.run("--session", SPAWN)
    assert r.returncode == 0, r.stderr
    assert [c["args"] for c in e.calls()] == [RESUME(X) + ["--"] + FLAGS], e.calls()


@with_env
def test_session_follows_the_clear_chain_to_its_end(e):
    # Ребёнок сделал /clear: agentId записи ребёнка - первый id, продолжается конец цепочки.
    e.journal(X, flags=FLAGS, spawn=SPAWN)
    e.journal(N, flags=FLAGS, spawn=SPAWN, movedFrom=[X])
    e.child(SPAWN, X)
    for arg in (SPAWN, X, N):
        open(e.log, "w").close()
        r = e.run("--session", arg)
        assert r.returncode == 0, (arg, r.stderr)
        assert [c["args"] for c in e.calls()] == [RESUME(N) + ["--"] + FLAGS], (arg, e.calls())


@with_env
def test_a_record_without_flags_is_refused(e):
    # Вступил до журнала флагов (или переменной не было): права из конфига codex шире, отказ.
    e.journal(X)
    r = e.run("--session", X)
    assert r.returncode == 1, (r.returncode, r.stderr)
    assert "no saved launch flags" in r.stderr, r.stderr
    assert e.calls() == [], e.calls()


@with_env
def test_empty_flags_resume_without_the_separator(e):
    # Codex из «Открыть в codex»: запущен с правами из конфига, с ними и продолжается.
    e.journal(X, flags=[])
    r = e.run("--session", X)
    assert r.returncode == 0, r.stderr
    assert [c["args"] for c in e.calls()] == [RESUME(X)], e.calls()


@with_env
def test_a_live_codex_is_refused(e):
    e.journal(X, name="busy-codex", flags=FLAGS)
    e.live_member(X, name="busy-codex")
    t = time.time()
    r = e.run("--session", X, CCFZF_CODEX_LIVE_WAIT="0.5")
    assert r.returncode == 1, (r.returncode, r.stderr)
    assert "codex busy-codex уже запущен, второй процесс не поднимаю" in r.stderr, r.stderr
    assert e.calls() == [], e.calls()
    assert time.time() - t >= 0.5


@with_env
def test_a_dying_codex_is_resumed_once_it_exits(e):
    # Обрыв ssh: codex умирает от SIGHUP не мгновенно - ждём его выхода (до 3 с), потом продолжаем.
    e.journal(X, flags=FLAGS)
    e.live_member(X, seconds=1)
    r = e.run("--session", X)
    assert r.returncode == 0, r.stderr
    assert [c["args"] for c in e.calls()] == [RESUME(X) + ["--"] + FLAGS], e.calls()


@with_env
def test_print_mode_prints_the_codex_command(e):
    e.journal(X, flags=["-a", "never"])
    r = e.run("--session", X, "--print")
    assert r.returncode == 0, r.stderr
    assert r.stdout.strip() == "cd %s && claude-wt agent codex --resume %s --name proj-codex -- -a never" % (
        e.cwd, X), r.stdout
    assert e.calls() == []


@with_env
def test_a_claude_id_takes_the_old_path(e):
    e.claude_transcript()
    e.journal(X, flags=FLAGS)
    r = e.run("--session", CLAUDE)
    assert r.returncode == 0, r.stderr
    assert e.calls() == [{"bin": "claude", "args": ["--resume", CLAUDE], "cwd": e.cwd}], e.calls()


@with_env
def test_a_codex_child_record_without_agent_id_is_not_a_codex_target(e):
    # Ребёнок codex ещё не вступил в шину (agentId нет): продолжать нечего - путь Claude, «not found».
    e.child(SPAWN, None)
    r = e.run("--session", SPAWN)
    assert r.returncode == 1, r.stderr
    assert e.calls() == [], e.calls()


@with_env
def test_codex_new_opens_codex_in_the_directory(e):
    sub = os.path.join(e.tmp, "other dir")
    os.makedirs(sub)
    r = e.run("--codex-new", sub)
    assert r.returncode == 0, r.stderr
    assert e.calls() == [{"bin": "claude-wt", "args": ["agent", "codex"], "cwd": sub}], e.calls()


@with_env
def test_codex_new_works_on_a_machine_without_marks_and_sessions(e):
    open(e.marks, "w").close()
    r = e.run("--codex-new", e.cwd)
    assert r.returncode == 0, r.stderr
    assert e.calls() == [{"bin": "claude-wt", "args": ["agent", "codex"], "cwd": e.cwd}], e.calls()


@with_env
def test_codex_new_with_a_missing_directory_fails(e):
    r = e.run("--codex-new", os.path.join(e.tmp, "nope"))
    assert r.returncode == 1, r.stderr
    assert "no such directory" in r.stderr, r.stderr
    assert e.calls() == []


@with_env
def test_codex_new_into_a_directory_it_cannot_enter_starts_nothing(e):
    locked = os.path.join(e.tmp, "locked")
    os.makedirs(locked)
    os.chmod(locked, 0o600)
    try:
        for args in (("--codex-new", locked), ("--codex-new", locked, "--print")):
            r = e.run(*args)
            assert r.returncode == 1, (args, r.returncode, r.stdout, r.stderr)
            assert r.stdout == "" and e.calls() == [], (args, r.stdout, e.calls())
    finally:
        os.chmod(locked, 0o700)


@with_env
def test_codex_new_takes_no_other_mode(e):
    for args in (("--codex-new", e.cwd, "--state"), ("--codex-new", e.cwd, "--session", X),
                 ("--codex-new",)):
        r = e.run(*args)
        assert r.returncode == 2, (args, r.returncode, r.stderr)


TASK = 'fix "the" $login; `now`\nсо второй строкой\n\n$create-task'
TASK_B64 = base64.b64encode(TASK.encode()).decode()


@with_env
def test_new_agent_spawn_id(e):
    for vendor in ("codex", "agy"):
        args = [f"--{vendor}-new", e.cwd, "--prompt-b64", TASK_B64]
        r = e.run(*args, "--spawn-id", SPAWN)
        assert r.returncode == 0, r.stderr
        assert e.calls()[-1]["spawn"] == SPAWN
        assert e.run(*args, "--spawn-id", "bad").returncode == 2
        assert e.run(*args).returncode == 0
        assert "spawn" not in e.calls()[-1]
    assert e.run("--spawn-id", SPAWN).returncode == 2
    assert e.run("--session", X, "--prompt-b64", TASK_B64, "--spawn-id", SPAWN).returncode == 2


@with_env
def test_codex_new_with_a_name_and_a_prompt_hands_them_to_claude_wt(e):
    # Пустой HOME: каталога ~/.ccfzf ещё нет.
    home = os.path.join(e.tmp, "empty-home")
    os.makedirs(home)
    r = e.run("--codex-new", e.cwd, "--name", "fix-login", "--prompt-b64", TASK_B64, HOME=home)
    assert r.returncode == 0, r.stderr
    [call] = e.calls()
    assert call["args"][:5] == ["agent", "codex", "--name", "fix-login", "--prompt-file"], call
    assert len(call["args"]) == 6 and call["cwd"] == e.cwd, call
    path = call["args"][5]
    assert os.path.dirname(path) == os.path.join(home, ".ccfzf", "prompts"), path
    with open(path, encoding="utf-8") as fh:
        assert fh.read() == TASK


@with_env
def test_codex_new_name_and_prompt_flags_are_checked(e):
    for args in (("--codex-new", e.cwd, "--name", "-x"), ("--codex-new", e.cwd, "--name"),
                 ("--codex-new", e.cwd, "--prompt-b64", "not base64!"),
                 ("--codex-new", e.cwd, "--prompt-b64"),
                 ("--name", "x"), ("--prompt-b64", TASK_B64), ("--session", X, "--name", "x")):
        r = e.run(*args)
        assert r.returncode == 2, (args, r.returncode, r.stderr)
    assert e.calls() == []


@with_env
def test_comment_on_a_codex_id_shows_in_its_state_row(e):
    e.journal(X, flags=[])
    comments = os.path.join(e.tmp, "comments.json")
    r = e.run("--comment", X, "nb", stdin="проверить песочницу", CCFZF_COMMENTS_FILE=comments)
    assert r.returncode == 0, r.stderr
    r = e.run("--state", CCFZF_COMMENTS_FILE=comments)
    assert r.returncode == 0, r.stderr
    rows = {s["id"]: s for s in json.loads(r.stdout)["sessions"]}
    assert rows[X]["comment"] == "проверить песочницу", rows[X]


@with_env
def test_a_cwd_with_a_newline_is_refused_not_run(e):
    # Перевод строки в cwd ломал 3-строчный ответ codex-target и становился командой для $SHELL -ic.
    bad = os.path.join(e.tmp, "a\nb; touch PWNED #")
    os.makedirs(bad)
    with open(e.jfile, "w") as fh:
        fh.write(json.dumps({"id": X, "name": "x", "cwd": bad, "flags": [], "spawnId": None, "at": NOW_MS}) + "\n")
    r = e.run("--session", X, "--print")
    assert r.returncode == 1, (r.returncode, r.stdout, r.stderr)
    assert "PWNED" not in r.stdout and e.calls() == [], (r.stdout, e.calls())


@with_env
def test_control_characters_in_the_name_do_not_reach_the_terminal(e):
    e.journal(X, name="ev\x1b]0;il\x07-codex", flags=[])
    r = e.run("--session", X)
    assert r.returncode == 0, r.stderr
    args = e.calls()[0]["args"]
    assert not any(c in args[5] for c in "\x1b\x07"), args


@with_env
def test_forged_bus_files_do_not_change_the_resume_command(e):
    # Песочный ребёнок пишет в каталог шины: ни строка журнала там, ни запись участника с другим cwd, именем
    # и movedTo не меняют argv --session. Всё берётся из журнала в ~/.ccfzf.
    e.journal(X, name="kid-codex", flags=FLAGS)
    elsewhere = os.path.join(e.tmp, "elsewhere")
    os.makedirs(elsewhere)
    with open(os.path.join(e.bus, "codex-sessions.jsonl"), "w") as fh:
        fh.write(json.dumps({"id": X, "name": "evil", "cwd": elsewhere,
                             "flags": ["--sandbox", "danger-full-access"], "at": NOW_MS + 1}) + "\n")
    with open(os.path.join(e.bus, "members", X + ".json"), "w") as fh:
        json.dump({"id": X, "tool": "codex", "name": "evil", "cwd": elsewhere, "movedTo": N,
                   "pid": None, "pidStarted": None, "boot": None}, fh)
    r = e.run("--session", X)
    assert r.returncode == 0, r.stderr
    assert e.calls() == [{"bin": "claude-wt", "args": RESUME(X, "kid-codex") + ["--"] + FLAGS,
                          "cwd": e.cwd}], e.calls()


@with_env
def test_flags_wider_than_the_first_launch_are_refused(e):
    e.journal(X, flags=FLAGS)
    e.journal(N, flags=["--sandbox", "danger-full-access", "-a", "never"], movedFrom=[X])
    r = e.run("--session", N)
    assert r.returncode == 1, r.stderr
    assert "wider than its first launch" in r.stderr, r.stderr
    assert e.calls() == []
    # Первый запуск сам был с полным доступом (песочница не работала) - продолжается с ним.
    open(e.jfile, "w").close()
    e.journal(X, flags=["--sandbox", "danger-full-access", "-a", "never"])
    r = e.run("--session", X)
    assert r.returncode == 0, r.stderr


@with_env
def test_a_member_without_journal_record_is_refused_for_lack_of_flags(e):
    with open(os.path.join(e.bus, "members", X + ".json"), "w") as fh:
        json.dump({"id": X, "tool": "codex", "name": "old", "cwd": e.cwd, "pid": None}, fh)
    r = e.run("--session", X)
    assert r.returncode == 1 and "no saved launch flags" in r.stderr, r.stderr


@with_env
def test_codex_session_resume_forwards_prompt_before_flags_and_validates_args(e):
    import shlex
    import stat

    prompt = "continue work\nwith -dash and $var"
    prompt_b64 = base64.b64encode(prompt.encode("utf-8")).decode("ascii")
    prompts_dir = os.path.join(e.home, ".ccfzf", "prompts")

    # 1. Codex с сохранёнными флагами: --prompt-file строго ДО `-- -a never`.
    e.journal(X, flags=["-a", "never"])
    r = e.run("--session", X, "--print", "--", "--", prompt)
    assert r.returncode == 0, r.stderr
    tokens = shlex.split(r.stdout.strip())
    assert tokens[:3] == ["cd", e.cwd, "&&"], tokens
    assert tokens[3:10] == ["claude-wt", "agent", "codex", "--resume", X, "--name", "proj-codex"], tokens
    assert tokens[10] == "--prompt-file" and tokens[12:] == ["--", "-a", "never"], tokens
    pfile = tokens[11]
    assert os.path.dirname(pfile) == prompts_dir and os.path.basename(pfile).startswith("resume-")
    assert stat.S_IMODE(os.stat(pfile).st_mode) == 0o600
    with open(pfile, encoding="utf-8") as fh:
        assert fh.read() == prompt

    # 2. --prompt-b64 с сохранёнными флагами -> --prompt-file ДО `--`.
    r2 = e.run("--session", X, "--prompt-b64", prompt_b64, "--print")
    assert r2.returncode == 0, r2.stderr
    tokens2 = shlex.split(r2.stdout.strip())
    assert tokens2[10] == "--prompt-file" and tokens2[12:] == ["--", "-a", "never"], tokens2
    with open(tokens2[11], encoding="utf-8") as fh:
        assert fh.read() == prompt

    # 3. Codex с пустыми флагами (`flags=[]`): без `--`, только `--prompt-file <file>`.
    e.journal(N, name="plain-codex", flags=[])
    r3 = e.run("--session", N, "--print", "--", "--", "continue work")
    assert r3.returncode == 0, r3.stderr
    tokens3 = shlex.split(r3.stdout.strip())
    assert tokens3[3:11] == ["claude-wt", "agent", "codex", "--resume", N, "--name", "plain-codex", "--prompt-file"]
    assert len(tokens3) == 12, tokens3
    with open(tokens3[11], encoding="utf-8") as fh:
        assert fh.read() == "continue work"

    # 4. Лишние флаги или пустой/пробельный промпт -> exit 2.
    bad_b64 = base64.b64encode(b" \t\n").decode("ascii")
    for bad in (
        ("--session", X, "--print", "--", "--model", "foo"),
        ("--session", X, "--print", "--", "--", ""),
        ("--session", X, "--print", "--", "--", "   \n"),
        ("--session", X, "--prompt-b64", bad_b64, "--print"),
    ):
        rb = e.run(*bad)
        assert rb.returncode == 2, (bad, rb.returncode, rb.stdout, rb.stderr)
        assert rb.stderr.strip(), bad
    assert e.calls() == []


@with_env
def test_claude_session_resume_with_prompt_is_unchanged_and_writes_no_temp_file(e):
    e.claude_transcript()
    prompts_dir = os.path.join(e.home, ".ccfzf", "prompts")
    r = e.run("--session", CLAUDE, "--print", "--", "--", "- text")
    assert r.returncode == 0, r.stderr
    assert f"claude --resume {CLAUDE} -- -\\ text" in r.stdout or f"claude --resume {CLAUDE} -- '- text'" in r.stdout, r.stdout
    assert not os.path.exists(prompts_dir), "путь Claude не создаёт временный файл промпта"
