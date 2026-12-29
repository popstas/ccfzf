"""`ccfzf --agy-new <dir>` — открыть новый Antigravity CLI (`agy`) в каталоге.

Работает с `--print` и `--kiosk` (сигналы HUP/INT/TERM превращаются в код 0,
как у `--codex-new` и `--session`).
"""
import base64
import json
import os
import subprocess
import tempfile

SRC = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "ccfzf")

STUB = """#!/usr/bin/env python3
import json, os, sys
with open(os.environ["STUB_LOG"], "a") as fh:
    fh.write(json.dumps({
        "bin": os.path.basename(sys.argv[0]),
        "args": sys.argv[1:],
        "cwd": os.getcwd(),
        "agy_name": os.environ.get("CCFZF_AGY_NAME", ""),
    }) + "\\n")
rc = int(os.environ.get("AGY_STUB_RC", "0"))
sys.exit(rc)
"""


def run_ccfzf(tmp, *args, **extra_env):
    home = os.path.join(tmp, "home")
    bin_dir = os.path.join(tmp, "bin")
    log = os.path.join(tmp, "stub.log")
    os.makedirs(home, exist_ok=True)
    os.makedirs(bin_dir, exist_ok=True)
    for name in ("agy", "custom-agy", "claude-wt", "custom-wt", "fzf"):
        p = os.path.join(bin_dir, name)
        if not os.path.exists(p):
            with open(p, "w") as fh:
                fh.write(STUB)
            os.chmod(p, 0o755)
    if not os.path.exists(log):
        open(log, "w").close()
    env = {
        **os.environ,
        "HOME": home,
        "SHELL": "/bin/bash",
        "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
        "STUB_LOG": log,
        "CCFZF_SESSIONS_FILE": "",
        "CCFZF_PROJECTS_FILE": "",
        "CCFZF_WINDOWS_FILE": "",
        "CCFZF_FACTS_FILE": "",
        **extra_env,
    }
    res = subprocess.run([SRC, *args], env=env, text=True, capture_output=True)
    calls = [json.loads(line) for line in open(log) if line.strip()]
    return res, calls


def test_agy_new_opens_agy_in_the_directory():
    with tempfile.TemporaryDirectory() as tmp:
        sub = os.path.join(tmp, "other dir")
        os.makedirs(sub)
        r, calls = run_ccfzf(tmp, "--agy-new", sub)
        assert r.returncode == 0, r.stderr
        assert calls == [{"bin": "claude-wt", "args": ["agent", "agy"], "cwd": os.path.realpath(sub), "agy_name": "other dir"}], calls


def test_agy_new_with_a_name_and_a_prompt_hands_them_to_claude_wt():
    with tempfile.TemporaryDirectory() as tmp:
        sub = os.path.join(tmp, "proj")
        os.makedirs(sub)
        task = '- fix "it"\nвторая строка\n\n/create-task'
        r, calls = run_ccfzf(tmp, "--agy-new", sub, "--name", "My-task",
                             "--prompt-b64", base64.b64encode(task.encode()).decode())
        assert r.returncode == 0, r.stderr
        [call] = calls
        assert call["args"][:5] == ["agent", "agy", "--name", "My-task", "--prompt-file"], call
        assert call["agy_name"] == "My-task", call
        with open(call["args"][5], encoding="utf-8") as fh:
            assert fh.read() == task


def test_agy_new_respects_custom_command_and_print():
    with tempfile.TemporaryDirectory() as tmp:
        sub = os.path.join(tmp, "my proj")
        os.makedirs(sub)
        r, calls = run_ccfzf(tmp, "--agy-new", sub, "--print", CCFZF_CLAUDE_WT_COMMAND="custom-wt")
        assert r.returncode == 0, r.stderr
        assert "custom-wt agent agy" in r.stdout and os.path.realpath(sub).replace(" ", "\\ ") in r.stdout, r.stdout
        assert calls == [], calls


def test_agy_new_kiosk_maps_signal_exits_to_zero():
    with tempfile.TemporaryDirectory() as tmp:
        sub = os.path.join(tmp, "proj")
        os.makedirs(sub)
        for rc in (129, 130, 143):
            r, calls = run_ccfzf(tmp, "--agy-new", sub, "--kiosk", AGY_STUB_RC=str(rc))
            assert r.returncode == 0, (rc, r.returncode, r.stderr)
        r, _ = run_ccfzf(tmp, "--agy-new", sub, "--kiosk", AGY_STUB_RC="7")
        assert r.returncode == 7, (r.returncode, r.stderr)


def test_agy_new_with_a_missing_directory_fails():
    with tempfile.TemporaryDirectory() as tmp:
        r, calls = run_ccfzf(tmp, "--agy-new", os.path.join(tmp, "nope"))
        assert r.returncode == 1, r.stderr
        assert "no such directory" in r.stderr, r.stderr
        assert calls == []


def test_agy_new_takes_no_other_mode():
    with tempfile.TemporaryDirectory() as tmp:
        sub = os.path.join(tmp, "proj")
        os.makedirs(sub)
        for args in (
            ("--agy-new", sub, "--state"),
            ("--agy-new", sub, "--dump"),
            ("--agy-new", sub, "--session", "11111111-1111-1111-1111-111111111111"),
            ("--agy-new", sub, "--codex-new", sub),
            ("--agy-new",),
        ):
            r, _ = run_ccfzf(tmp, *args)
            assert r.returncode == 2, (args, r.returncode, r.stderr)
