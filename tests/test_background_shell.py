"""Фоновая команда при законченном ходе — статус `shell` агента.
"""
import fcntl
import os
import pty
import subprocess
import sys
import tempfile
import termios
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

CC = harness.load()

# Ровно такой argv был у typesafe-categories 2026-11-16, без простыни export.
WRAPPED = [
    "/bin/zsh", "-c",
    "source /home/u/.claude/shell-snapshots/snapshot-zsh-1794850592144-ajywui.sh "
    "2>/dev/null || true && export X='1'\n: && \\builtin setopt NO_EXTENDED_GLOB "
    "2>/dev/null || true && { \\builtin unalias -- 'which'; } >/dev/null 2>&1 || true "
    "&& eval 'until ! pgrep -f \"telegram-download-chat \" >/dev/null; do sleep 5; done; "
    "echo done' < /dev/null",
]


# ── Текст команды из argv ──────────────────────────────────────────────────


def test_the_command_is_the_last_eval():
    got = CC["shell_command"](WRAPPED)
    assert got.startswith('until ! pgrep -f "telegram-download-chat " >/dev/null;'), got
    assert len(got) == CC["SHELL_CMD_MAX"] and got.endswith("…"), got


def test_a_quote_inside_the_command_is_unescaped():
    args = ["/bin/bash", "-c", "source ~/.claude/shell-snapshots/snapshot-bash-1.sh && "
            "eval 'echo '\\''hi'\\''   there' < /dev/null"]
    assert CC["shell_command"](args) == "echo 'hi' there"


def test_a_process_without_the_snapshot_is_not_ours():
    assert CC["shell_command"](["/bin/zsh", "-c", "eval 'sleep 5'"]) is None
    assert CC["shell_command"](["npm", "exec", "chrome-devtools-mcp"]) is None


def test_ours_without_eval_reads_as_unknown_text():
    args = ["/bin/zsh", "-c", "source ~/.claude/shell-snapshots/snapshot-zsh-1.sh"]
    assert CC["shell_command"](args) == ""


# ── Решение ────────────────────────────────────────────────────────────────


def _shells(*cmds):
    calls = []

    def ask(pid):
        calls.append(pid)
        return list(cmds)
    return ask, calls


def test_the_registry_says_shell():
    ask, _ = _shells("sleep 300")
    got = CC["background_shell"]({"pid": 5, "status": "shell"}, "idle", ask)
    assert got == (True, "sleep 300"), got


def test_shell_from_the_registry_needs_no_child_to_be_seen():
    # Windows: детей спросить нечем, а реестр отвечает и без них.
    ask, _ = _shells()
    assert CC["background_shell"]({"pid": 5, "status": "shell"}, "", ask) == (True, "")


def test_any_other_status_is_a_no_without_asking_children():
    # `busy` — посреди хода у обычного Bash такой же ребёнок; `idle` при живом
    # ребёнке — команда уже кончилась и процесс доживает.
    for status in ("busy", "idle", "waiting"):
        ask, calls = _shells("sleep 300")
        assert CC["background_shell"]({"pid": 5, "status": status}, "idle", ask) == (False, "")
        assert calls == [], (status, calls)


def test_without_a_status_a_child_counts_only_when_the_turn_is_over():
    for state in ("idle", "review"):
        ask, _ = _shells("sleep 300")
        assert CC["background_shell"]({"pid": 5, "status": None}, state, ask) == (True, "sleep 300")
    for state in ("active", "question", "unknown", ""):
        ask, calls = _shells("sleep 300")
        assert CC["background_shell"]({"pid": 5, "status": None}, state, ask) == (False, "")
        assert calls == [], (state, calls)


def test_without_a_status_and_without_a_child_it_is_a_no():
    ask, _ = _shells()
    assert CC["background_shell"]({"pid": 5, "status": None}, "idle", ask) == (False, "")


def test_a_session_without_a_process_is_a_no():
    ask, calls = _shells("sleep 300")
    assert CC["background_shell"](None, "idle", ask) == (False, "")
    assert CC["background_shell"]({"pid": 0, "status": "shell"}, "idle", ask) == (False, "")
    assert calls == []


# ── Дети процесса ─────────────────────────────────────────────────────────


def test_children_are_found_on_this_machine():
    if sys.platform != "linux":
        return
    child = subprocess.Popen(
        ["sh", "-c", ": /x/.claude/shell-snapshots/snapshot-sh-1.sh && eval 'sleep 30' ; sleep 30"])
    try:
        for _ in range(50):
            got = CC["agent_shells"](os.getpid())
            if got:
                break
            time.sleep(0.02)
        assert got == ["sleep 30"], got
    finally:
        child.kill()
        child.wait()


def test_children_on_a_mac_come_from_the_ps_table():
    saved = CC["DARWIN"], CC["ps_table"], CC["proc_args"]
    try:
        CC["DARWIN"] = True
        CC["ps_table"] = lambda: {"11": {"ppid": "7"}, "12": {"ppid": "8"}, "13": {"ppid": "7"}}
        argv = {"11": WRAPPED, "12": WRAPPED, "13": ["node", "mcp"]}
        CC["proc_args"] = lambda pid: argv[pid]
        got = CC["agent_shells"](7)
        assert len(got) == 1 and got[0].startswith("until ! pgrep"), got
    finally:
        CC["DARWIN"], CC["ps_table"], CC["proc_args"] = saved


# ── Фоновые шеллы codex и agy ─────────────────────────────────────────────


def test_vendor_shell_command_parses_agy_and_codex_shells():
    fn = CC["vendor_shell_command"]
    assert fn(["bash", "-c", "# выкатить:\nBRANCH=x ./deploy.sh"]) == "# выкатить: BRANCH=x ./deploy.sh"
    assert fn(["/bin/zsh", "-lc", "sleep 30 && echo done"]) == "sleep 30 && echo done"
    assert fn(["/bin/bash", "-l", "-c", "pytest -q"]) == "pytest -q"
    assert fn(["-zsh", "-c", "sleep 10"]) == "sleep 10"
    long_cmd = "echo " + "x" * 120
    got = fn(["bash", "-c", long_cmd])
    assert len(got) == CC["SHELL_CMD_MAX"] and got.endswith("…"), got
    assert fn(["/bin/bash", "-c"]) == ""
    assert fn([]) is None


def test_vendor_shell_command_unwraps_codex_sandbox():
    fn = CC["vendor_shell_command"]
    assert fn(["bwrap", "--ro-bind", "/", "/", "--", "/bin/zsh", "-lc", "pytest tests/"]) == "pytest tests/"
    assert fn(["/usr/local/bin/codex", "linux-sandbox", "--", "/bin/zsh", "-lc", "npm test"]) == "npm test"
    assert fn(["codex-linux-sandbox", "--", "/bin/sh", "-c", "make build"]) == "make build"
    assert fn(["/usr/local/bin/codex", "app-server-daemon"]) is None
    assert fn(["/usr/local/bin/codex", "app-server-daemon", "--", "/bin/zsh", "-lc", "echo hi"]) is None
    assert fn(["bwrap", "--ro-bind", "/", "/", "--"]) is None


def test_vendor_shell_command_ignores_mcp_and_hooks():
    fn = CC["vendor_shell_command"]
    ignored = [
        ["npm", "exec", "chrome-devtools-mcp@latest"],
        ["npm", "run", "mcp-server"],
        ["/home/u/.local/bin/uv", "tool", "uvx", "--from", "mysql-mcp-server", "mysql_mcp_server"],
        ["/usr/bin/node", "/home/u/.codex/plugins/demo/mcp/server.mjs", "--stdio"],
        ["/usr/local/bin/codex-code-mode-host", "--listen", "grpc+stdio://"],
        ["bash", "/home/u/.codex/herdr-agent-state.sh", "session"],
        ["sh", "-c", "python3 /home/u/projects/shell/ccfzf/hooks/agy-progress.py"],
        ["sh", "-c", "python3 /home/u/projects/shell/ccfzf/hooks/agy-title.py"],
        ["bash", "-c", "claude-wt msg hook agy"],
        ["sh", "-c", "/usr/bin/python3 -I -B /home/u/projects/shell/ccfzf/hooks/codex-choices.py"],
        ["sh", "-c", "rtk hook codex"],
    ]
    for args in ignored:
        assert fn(args) is None, args


def test_vendor_shell_command_darwin_joined_args():
    got = CC["vendor_shell_command"](["/bin/zsh", "-lc", "sleep", "30"], darwin=True)
    assert got == "sleep 30", got


def test_vendor_shells_finds_real_child_on_linux():
    if sys.platform != "linux":
        return
    # Составная команда: bash остаётся в cmdline.
    compound = subprocess.Popen(["bash", "-c", "sleep 30; :"])
    try:
        got = []
        for _ in range(50):
            got = CC["vendor_shells"](os.getpid())
            if "sleep 30; :" in got:
                break
            time.sleep(0.02)
        assert "sleep 30; :" in got, got
    finally:
        compound.kill()
        compound.wait()

    # Одиночная команда в отдельном PTY: bash exec-ает sleep, но новый tty_nr сохраняется.
    master, slave = pty.openpty()

    def _set_ctty():
        os.setsid()
        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)

    execed = subprocess.Popen(
        ["bash", "-c", "sleep 30"],
        stdin=slave, stdout=slave, stderr=slave,
        preexec_fn=_set_ctty,
    )
    os.close(slave)
    try:
        for _ in range(100):
            try:
                if CC["proc_args"](execed.pid) == ["sleep", "30"]:
                    break
            except OSError:
                pass
            time.sleep(0.02)
        assert CC["proc_args"](execed.pid) == ["sleep", "30"]
        got = CC["vendor_shells"](os.getpid())
        assert "sleep 30" in got, got
    finally:
        execed.kill()
        execed.wait()
        os.close(master)


def _write_fake_proc(root, pid, *, comm="agent", tty_nr=0, cmdline=None, children=()):
    pdir = os.path.join(root, str(pid))
    os.makedirs(pdir, exist_ok=True)
    with open(os.path.join(pdir, "stat"), "w", encoding="utf-8") as fh:
        fh.write(f"{pid} ({comm}) S 1 {pid} {pid} {tty_nr} 0\n")
    if cmdline is not None:
        with open(os.path.join(pdir, "cmdline"), "wb") as fh:
            fh.write(("\x00".join(cmdline) + "\x00").encode("utf-8"))
    if children:
        tdir = os.path.join(pdir, "task", str(pid))
        os.makedirs(tdir, exist_ok=True)
        with open(os.path.join(tdir, "children"), "w", encoding="utf-8") as fh:
            fh.write(" ".join(str(c) for c in children) + "\n")


def test_vendor_shells_reads_custom_proc_dir():
    with tempfile.TemporaryDirectory() as tmp:
        pid, kid = 4242, 5001
        tdir = os.path.join(tmp, str(pid), "task", str(pid))
        kdir = os.path.join(tmp, str(kid))
        os.makedirs(tdir)
        os.makedirs(kdir)
        with open(os.path.join(tdir, "children"), "w", encoding="utf-8") as fh:
            fh.write(f"{kid}\n")
        with open(os.path.join(kdir, "cmdline"), "wb") as fh:
            fh.write("bash\x00-c\x00# deploy:\n./deploy.sh\x00".encode("utf-8"))
        assert CC["vendor_shells"](pid, proc_dir=tmp) == ["# deploy: ./deploy.sh"]


def test_vendor_shells_pty_fallback_in_custom_proc_dir():
    with tempfile.TemporaryDirectory() as tmp:
        pid = 4242
        # (a) exec-нутая одиночная команда с отдельным tty_nr -> детектируется.
        _write_fake_proc(tmp, pid, comm="codex", tty_nr=34823, children=(5001, 5002, 5003, 5004, 5005))
        _write_fake_proc(tmp, 5001, comm="sleep", tty_nr=34845, cmdline=["sleep", "60"])
        # (b) MCP-дети с тем же tty_nr -> игнорируются.
        _write_fake_proc(tmp, 5002, comm="npm", tty_nr=34823, cmdline=["npm", "run", "mcp-server"])
        _write_fake_proc(tmp, 5003, comm="node", tty_nr=34823, cmdline=["/usr/bin/node", "/x/mcp/server.mjs"])
        # (c) не-шелл без PTY (tty_nr == 0) -> игнорируется.
        _write_fake_proc(tmp, 5004, comm="python3", tty_nr=0, cmdline=["python3", "worker.py"])
        # (d) хук из VENDOR_SHELL_IGNORE даже в отдельном PTY -> игнорируется.
        _write_fake_proc(tmp, 5005, comm="python3", tty_nr=34846,
                         cmdline=["python3", "/home/u/projects/shell/ccfzf/hooks/agy-progress.py"])
        assert CC["vendor_shells"](pid, proc_dir=tmp) == ["sleep 60"]


def test_vendor_shells_pty_fallback_respects_empty_dash_c():
    with tempfile.TemporaryDirectory() as tmp:
        pid = 4242
        _write_fake_proc(tmp, pid, comm="agy", tty_nr=34840, children=(5001,))
        _write_fake_proc(tmp, 5001, comm="bash", tty_nr=34845, cmdline=["/bin/bash", "-c"])
        assert CC["vendor_shells"](pid, proc_dir=tmp) == [""]


def test_proc_tty_nr_on_darwin():
    saved = CC["DARWIN"], CC["ps_table"]
    try:
        CC["DARWIN"] = True
        CC["ps_table"] = lambda: {
            "1": {"tty": "ttys005"},
            "2": {"tty": "??"},
            "3": {"tty": "-"},
            "4": {"tty": "?"},
            "5": {"tty": ""},
        }
        assert CC["proc_tty_nr"](1) == "ttys005"
        for p in (2, 3, 4, 5, 6):
            assert CC["proc_tty_nr"](p) == "", p
    finally:
        CC["DARWIN"], CC["ps_table"] = saved
