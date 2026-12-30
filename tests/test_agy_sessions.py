"""Тесты сбора и возобновления сессий agy в ccfzf (--state, --dump, --session)."""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

CC = harness.load()
SRC = Path(__file__).resolve().parent.parent / "ccfzf"

SID_LIVE = "79f7a294-9a12-41cb-8a0c-cdf78582e273"
SID_CLOSED = "821d84c1-8794-4c6a-8ff5-bc1c7c9d154f"
SID_SUB = "11111111-2222-4333-8444-555555555555"
SID_TMP = "22222222-3333-4444-8555-666666666666"
SID_HIDDEN = "33333333-4444-4555-8666-777777777777"

STUB = """#!/usr/bin/env python3
import json, os, sys
with open(os.environ["STUB_LOG"], "a") as fh:
    fh.write(json.dumps({
        "bin": os.path.basename(sys.argv[0]),
        "args": sys.argv[1:],
        "cwd": os.getcwd(),
        "agy_name": os.environ.get("CCFZF_AGY_NAME", ""),
    }) + "\\n")
"""


def setup_world(tmp: Path, rows, *, live_locks=None, pbtxt=None, state_files=None, transcripts=None,
                children=None, proc_children=None, proc_ttys=None, corrupt_db=False):
    home = tmp / "home"
    proj = tmp / "proj"
    agy_dir = tmp / "agy"
    proc_dir = tmp / "proc"
    children_dir = tmp / "children"
    state_dir = home / ".claude" / "claude-wt"
    bin_dir = tmp / "bin"
    log = tmp / "stub.log"
    for d in (home, proj, agy_dir / "annotations", agy_dir / "presence", agy_dir / "brain", proc_dir, children_dir, state_dir, bin_dir):
        d.mkdir(parents=True, exist_ok=True)
    for name in ("agy", "fzf", "claude", "claude-wt"):
        p = bin_dir / name
        p.write_text(STUB, encoding="utf-8")
        p.chmod(0o755)
    log.write_text("", encoding="utf-8")

    db = agy_dir / "conversation_summaries.db"
    if corrupt_db:
        db.write_bytes(b"not a sqlite database")
    else:
        conn = sqlite3.connect(db)
        conn.execute(
            "CREATE TABLE conversation_summaries ("
            "conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', "
            "preview TEXT NOT NULL DEFAULT '', step_count INTEGER NOT NULL DEFAULT 0, "
            "last_modified_time DATETIME NOT NULL, workspace_uris TEXT NOT NULL, "
            "status TEXT NOT NULL DEFAULT '', parent_conversation_id TEXT NOT NULL DEFAULT '')"
        )
        for r in rows:
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    r["id"], r.get("title", ""), r.get("preview", ""), r.get("steps", 1),
                    r.get("mtime", "2026-12-13 16:00:00+00:00"),
                    json.dumps(r.get("uris", [f"file://{proj}"])),
                    r.get("status", "CASCADE_RUN_STATUS_IDLE"),
                    r.get("parent", ""),
                ),
            )
        conn.commit()
        conn.close()

    for sid, txt in (pbtxt or {}).items():
        (agy_dir / "annotations" / f"{sid}.pbtxt").write_text(txt, encoding="utf-8")

    for pid, sid in (live_locks or {}).items():
        fd_dir = proc_dir / str(pid) / "fd"
        fd_dir.mkdir(parents=True, exist_ok=True)
        (proc_dir / str(pid) / "comm").write_text("agy\n", encoding="utf-8")
        (proc_dir / str(pid) / "cmdline").write_bytes(b"agy\x00")
        (proc_dir / str(pid) / "stat").write_text(f"{pid} (agy) S 1{' 0' * 17} 100\n", encoding="utf-8")
        lock = agy_dir / "presence" / f"{sid}.lock"
        lock.write_text("", encoding="utf-8")
        os.symlink(lock, fd_dir / "19")

    for pid, tty_nr in (proc_ttys or {}).items():
        pdir = proc_dir / str(pid)
        pdir.mkdir(parents=True, exist_ok=True)
        (pdir / "stat").write_text(f"{pid} (agy) S 1 {pid} {pid} {tty_nr} 0{' 0' * 14} 100\n", encoding="utf-8")

    for pid, kids in (proc_children or {}).items():
        tdir = proc_dir / str(pid) / "task" / str(pid)
        tdir.mkdir(parents=True, exist_ok=True)
        kid_ids = []
        for entry in kids:
            if len(entry) == 3:
                kid, argv, kid_tty = entry
            else:
                kid, argv = entry
                kid_tty = None
            kid_ids.append(str(kid))
            kdir = proc_dir / str(kid)
            kdir.mkdir(parents=True, exist_ok=True)
            (kdir / "cmdline").write_bytes(("\x00".join(argv) + "\x00").encode("utf-8"))
            if kid_tty is not None:
                (kdir / "stat").write_text(f"{kid} (cmd) S {pid} {kid} {kid} {kid_tty} 0\n", encoding="utf-8")
        (tdir / "children").write_text(" ".join(kid_ids) + "\n", encoding="utf-8")

    for sid, obj in (state_files or {}).items():
        (state_dir / f"{sid}.state.json").write_text(json.dumps(obj), encoding="utf-8")

    for sid, lines in (transcripts or {}).items():
        lp = agy_dir / "brain" / sid / ".system_generated" / "logs"
        lp.mkdir(parents=True, exist_ok=True)
        (lp / "transcript.jsonl").write_text("\n".join(json.dumps(x) for x in lines) + "\n", encoding="utf-8")

    for sid, rec in (children or {}).items():
        (children_dir / f"{sid}.json").write_text(json.dumps(rec), encoding="utf-8")

    marks = tmp / "marks"
    marks.write_text(f"proj\t{proj}\n", encoding="utf-8")
    sessions_dump = tmp / "sessions.json"
    projects_dump = tmp / "projects.json"

    env = {
        **{k: v for k, v in os.environ.items() if not k.startswith("CCFZF_AGY")},
        "HOME": str(home),
        "SHELL": "/bin/bash",
        "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
        "STUB_LOG": str(log),
        "FZF_MARKS_FILE": str(marks),
        "CCFZF_AGY_DIR": str(agy_dir),
        "CCFZF_PROC_DIR": str(proc_dir),
        "CCFZF_CHILDREN_DIR": str(children_dir),
        "CLAUDE_WT_STATE_DIR": str(state_dir),
        "CCFZF_SESSIONS_FILE": str(sessions_dump),
        "CCFZF_PROJECTS_FILE": str(projects_dump),
        "CCFZF_WINDOWS_FILE": "",
        "CCFZF_WINDOWS_DIR": "",
        "CCFZF_FACTS_FILE": "",
        "CCFZF_AGY_LIVE_WAIT": "0.05",
    }

    def run(*args, **extra):
        return subprocess.run([str(SRC), *args], env={**env, **extra}, text=True, capture_output=True)

    def calls():
        return [json.loads(line) for line in log.read_text().splitlines() if line.strip()]

    return {"proj": proj, "run": run, "calls": calls, "dump": sessions_dump, "agy_dir": agy_dir}


def test_state_and_dump_include_agy_sessions_and_filter_noise():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        proj = tmp / "proj"
        proj.mkdir()
        w = setup_world(
            tmp,
            rows=[
                {"id": SID_LIVE, "title": "db-live", "status": "CASCADE_RUN_STATUS_RUNNING", "uris": [f"file://{proj}"]},
                {"id": SID_CLOSED, "title": "", "steps": 3, "status": "CASCADE_RUN_STATUS_IDLE", "uris": [f"file://{proj}"]},
                {"id": SID_SUB, "title": "sub", "parent": SID_LIVE, "uris": [f"file://{proj}"]},
                {"id": SID_TMP, "title": "tmp-chat", "uris": ["file:///tmp/scratch"]},
                {"id": SID_HIDDEN, "title": "morning-time-1", "uris": [f"file://{proj}"]},
            ],
            live_locks={4242: SID_LIVE},
            pbtxt={SID_LIVE: 'title:"agy-adopt"\n', SID_CLOSED: "plan_execute:true"},
            state_files={SID_LIVE: {
                "sessionId": SID_LIVE, "source": "agy", "state": "active",
                "prompt": "Сделай план", "updated": int(__import__("time").time()),
                "turnAt": int(__import__("time").time()) - 5, "contextPct": 12,
            }},
            transcripts={SID_CLOSED: [
                {"source": "MODEL", "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high",
                 "input_tokens": 50000, "cache_read_tokens": 150000, "output_tokens": 1000,
                 "content": "Итог закрытой сессии"},
                {"source": "MODEL", "type": "GENERIC",
                 "content": "Created At: 2026-12-13T17:40:00+01:00\nCommand exited with code 0."},
            ]},
        )

        r = w["run"]("--state")
        assert r.returncode == 0, r.stderr
        data = json.loads(r.stdout)
        by_id = {s["id"]: s for s in data["sessions"]}

        assert SID_LIVE in by_id and SID_CLOSED in by_id
        assert SID_SUB not in by_id and SID_TMP not in by_id and SID_HIDDEN not in by_id

        live_row = by_id[SID_LIVE]
        assert live_row["vendor"] == "agy"
        assert live_row["title"] == "agy-adopt"
        assert live_row["live"] is True and live_row["pid"] == 4242
        assert live_row["agent"]["state"] == "active" and live_row["agent"]["contextPct"] == 12

        closed_row = by_id[SID_CLOSED]
        assert closed_row["vendor"] == "agy"
        assert closed_row["title"] == "proj"
        assert closed_row["live"] is False
        assert closed_row["agent"]["state"] == "review"
        assert closed_row["agent"]["summary"] == "Итог закрытой сессии"
        assert 18 <= closed_row["agent"]["contextPct"] <= 20

        # --dump также включает vendor: agy и agent
        members = tmp / "bus" / "members"
        members.mkdir(parents=True)
        (members / f"{SID_LIVE}.json").write_text(json.dumps({
            "id": SID_LIVE, "tool": "agy", "spawnId": SID_TMP,
        }))
        rd = w["run"]("--dump", CCFZF_BUS_DIR=str(members.parent))
        assert rd.returncode == 0, rd.stderr
        dumped = {s["id"]: s for s in json.loads(w["dump"].read_text())["sessions"]}
        assert dumped[SID_LIVE]["spawnId"] == SID_TMP
        assert "spawnId" not in dumped[SID_CLOSED]
        assert dumped[SID_LIVE]["vendor"] == "agy" and dumped[SID_LIVE]["title"] == "agy-adopt"
        assert dumped[SID_CLOSED]["vendor"] == "agy" and dumped[SID_CLOSED]["agent"]["state"] == "review"


def test_an_agy_row_carries_its_vault_task(tmp_path):
    w = setup_world(tmp_path, rows=[{"id": SID_CLOSED, "title": "agy-done"}])
    (tmp_path / "vault").mkdir()
    (tmp_path / "vault" / "tasks.md").write_text("- [ ] Открытая задача\n\t- Сессия agy-done\n", encoding="utf-8")
    config = tmp_path / "vaults-config.md"
    config.write_text(f"## x\n\n- `vault`: `{tmp_path / 'vault'}`\n- `tasks`: `tasks.md`\n", encoding="utf-8")
    task = {"text": "Открытая задача", "done": False, "vault": "vault"}
    r = w["run"]("--state", CCFZF_VAULTS_CONFIG=str(config))
    assert r.returncode == 0, r.stderr
    assert json.loads(r.stdout)["sessions"][0].get("task") == task, r.stdout
    w["dump"].unlink(missing_ok=True)
    r = w["run"]("--dump", CCFZF_VAULTS_CONFIG=str(config))
    assert r.returncode == 0, r.stderr
    assert json.loads(w["dump"].read_text())["sessions"][0].get("task") == task


def test_the_dump_written_by_state_counts_agy_rows_in_total(tmp_path):
    w = setup_world(tmp_path, rows=[{"id": SID_CLOSED, "title": "done"}])
    for mode in ("--state", "--dump"):
        w["dump"].unlink(missing_ok=True)
        r = w["run"](mode)
        assert r.returncode == 0, r.stderr
        dump = json.loads(w["dump"].read_text())
        assert (dump["total"], [s["id"] for s in dump["sessions"]]) == (1, [SID_CLOSED]), (mode, dump)


def test_corrupt_agy_db_does_not_break_state():
    with tempfile.TemporaryDirectory() as td:
        w = setup_world(Path(td), rows=[], corrupt_db=True)
        r = w["run"]("--state")
        assert r.returncode == 0, r.stderr
        assert isinstance(json.loads(r.stdout)["sessions"], list)


def test_session_resume_for_closed_agy_by_id_and_name_and_refuse_live():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        proj = tmp / "proj"
        proj.mkdir()
        w = setup_world(
            tmp,
            rows=[
                {"id": SID_LIVE, "title": "live-agy", "uris": [f"file://{proj}"]},
                {"id": SID_CLOSED, "title": "closed-agy", "uris": [f"file://{proj}"]},
            ],
            live_locks={5555: SID_LIVE},
        )

        # Закрытая по UUID -> claude-wt agent agy --resume <id> --name <title> в cwd
        r = w["run"]("--session", SID_CLOSED)
        assert r.returncode == 0, r.stderr
        assert w["calls"]() == [{
            "bin": "claude-wt",
            "args": ["agent", "agy", "--resume", SID_CLOSED, "--name", "closed-agy"],
            "cwd": os.path.realpath(proj),
            "agy_name": "",
        }]

        # Закрытая по имени с --print
        rp = w["run"]("--session", "closed-agy", "--print")
        assert rp.returncode == 0, rp.stderr
        assert f"claude-wt agent agy --resume {SID_CLOSED} --name closed-agy" in rp.stdout and os.path.realpath(proj) in rp.stdout

        # Живая -> отказ (второй процесс не поднимаем)
        rl = w["run"]("--session", SID_LIVE)
        assert rl.returncode == 1
        assert "уже запущен" in rl.stderr, rl.stderr
        assert len(w["calls"]()) == 1


def test_agy_child_has_head_and_resumes_by_spawn_id():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        proj = tmp / "proj"
        proj.mkdir()
        spawn_id = "44444444-5555-4666-8777-888888888888"
        w = setup_world(
            tmp,
            rows=[
                {"id": SID_LIVE, "title": "agy-head", "uris": [f"file://{proj}"]},
                {"id": SID_CLOSED, "title": "co-child", "uris": [f"file://{proj}"]},
            ],
            live_locks={5555: SID_LIVE},
            children={
                spawn_id: {
                    "sessionId": spawn_id,
                    "agent": "agy",
                    "agentId": SID_CLOSED,
                    "name": "co-child",
                    "head": "agy-head",
                    "headId": SID_LIVE,
                    "cwd": str(proj),
                },
            },
        )

        # --state прикрепляет head и headId из children/<spawnId>.json
        rs = w["run"]("--state")
        assert rs.returncode == 0, rs.stderr
        by_id = {s["id"]: s for s in json.loads(rs.stdout)["sessions"]}
        assert by_id[SID_CLOSED]["head"] == "agy-head"
        assert by_id[SID_CLOSED]["headId"] == SID_LIVE

        # --session <spawnId> --print резолвит spawnId -> agentId и запускает claude-wt agent agy --resume
        rp = w["run"]("--session", spawn_id, "--print")
        assert rp.returncode == 0, rp.stderr
        assert f"claude-wt agent agy --resume {SID_CLOSED} --name co-child" in rp.stdout


def test_state_attaches_wait_json_to_agy_sessions():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        proj = tmp / "proj"
        proj.mkdir()
        w = setup_world(
            tmp,
            rows=[{"id": SID_LIVE, "title": "agy-wait", "uris": [f"file://{proj}"]}],
            live_locks={5555: SID_LIVE},
        )
        wait_file = tmp / "home" / ".claude" / "claude-wt" / f"{SID_LIVE}.wait.json"
        wait_file.write_text(
            json.dumps({"sessionId": SID_LIVE, "kind": "external", "ask": "жду отчёт co-x", "setAt": 1700000000}),
            encoding="utf-8",
        )
        rs = w["run"]("--state")
        assert rs.returncode == 0, rs.stderr
        by_id = {s["id"]: s for s in json.loads(rs.stdout)["sessions"]}
        assert by_id[SID_LIVE].get("wait") == {
            "kind": "external", "ask": "жду отчёт co-x", "setAt": 1700000000,
        }


def test_session_refuses_agy_cwd_with_newline():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        bad = tmp / "a\nb"
        bad.mkdir()
        w = setup_world(tmp, rows=[{"id": SID_CLOSED, "title": "bad", "uris": [f"file://{bad}"]}])
        r = w["run"]("--session", SID_CLOSED, "--print")
        assert r.returncode == 1
        assert w["calls"]() == []


def test_agy_row_carries_context_tokens_from_hook_state_and_transcript():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        proj = tmp / "proj"
        proj.mkdir()
        now = int(__import__("time").time())
        w = setup_world(
            tmp,
            rows=[
                {"id": SID_LIVE, "title": "db-live", "status": "CASCADE_RUN_STATUS_RUNNING", "uris": [f"file://{proj}"]},
                {"id": SID_CLOSED, "title": "", "steps": 3, "uris": [f"file://{proj}"]},
            ],
            live_locks={4242: SID_LIVE},
            state_files={SID_LIVE: {
                "sessionId": SID_LIVE, "source": "agy", "state": "active", "updated": now,
                "turnAt": now - 5, "contextPct": 12, "contextTokens": 242661, "compactPct": 52,
            }},
            transcripts={SID_CLOSED: [
                {"source": "MODEL", "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high",
                 "input_tokens": 50000, "cache_read_tokens": 150000, "output_tokens": 1000, "content": "Итог"},
            ]},
        )
        r = w["run"]("--state")
        assert r.returncode == 0, r.stderr
        by_id = {s["id"]: s for s in json.loads(r.stdout)["sessions"]}
        assert by_id[SID_LIVE]["agent"]["contextTokens"] == 242661
        assert by_id[SID_LIVE]["agent"]["compactPct"] == 52
        assert by_id[SID_CLOSED]["agent"]["contextTokens"] == 201000
        assert "compactPct" not in by_id[SID_CLOSED]["agent"]
        rd = w["run"]("--dump")
        assert rd.returncode == 0, rd.stderr
        dumped = {s["id"]: s for s in json.loads(w["dump"].read_text())["sessions"]}
        assert dumped[SID_LIVE]["agent"]["contextTokens"] == 242661
        assert dumped[SID_CLOSED]["agent"]["contextTokens"] == 201000


def test_agy_transcript_facts_of_the_previous_cache_version_are_reread():
    import harness
    mod = harness.load()
    with tempfile.TemporaryDirectory() as td:
        tr = Path(td) / "transcript.jsonl"
        tr.write_text(json.dumps({"type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high",
                                  "input_tokens": 1000, "cache_read_tokens": 2000, "output_tokens": 30,
                                  "content": "x"}) + "\n", encoding="utf-8")
        mtime = tr.stat().st_mtime
        old = {str(tr): {"mtime": mtime, "v": 2, "agy": {"summary": "x", "model": "m", "contextPct": 1}}}
        got = mod["agy_transcript_facts"](str(tr), mtime, old)
        assert got["agy"]["contextTokens"] == 3030, got


def test_agy_state_sets_agent_asks_when_choices_present():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        proj = tmp / "proj"
        proj.mkdir()
        now = int(__import__("time").time())
        w = setup_world(
            tmp,
            rows=[{"id": SID_LIVE, "title": "agy-asks", "uris": [f"file://{proj}"]}],
            live_locks={4242: SID_LIVE},
            state_files={SID_LIVE: {
                "sessionId": SID_LIVE, "source": "agy", "state": "review", "updated": now,
                "turnAt": now - 5, "turnId": "a" * 32,
                "choices": {
                    "id": "a" * 32,
                    "questions": [{"n": 1, "options": ["a", "b"]}],
                    "marks": ["Сделалразборзадачииподготовилдваварианта"],
                },
            }},
        )
        r = w["run"]("--state")
        assert r.returncode == 0, r.stderr
        by_id = {s["id"]: s for s in json.loads(r.stdout)["sessions"]}
        assert by_id[SID_LIVE]["agent"]["asks"] is True


def test_agy_background_shell_in_state_and_dump():
    sid_exec = "99999999-aaaa-4bbb-8ccc-dddddddddddd"
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        proj = tmp / "proj"
        proj.mkdir()
        now = int(__import__("time").time())
        w = setup_world(
            tmp,
            rows=[
                {"id": SID_LIVE, "title": "agy-bg-sh", "uris": [f"file://{proj}"]},
                {"id": sid_exec, "title": "agy-bg-exec", "uris": [f"file://{proj}"]},
            ],
            live_locks={4242: SID_LIVE, 4243: sid_exec},
            state_files={
                SID_LIVE: {"sessionId": SID_LIVE, "source": "agy", "state": "review", "updated": now},
                sid_exec: {"sessionId": sid_exec, "source": "agy", "state": "review", "updated": now},
            },
            proc_ttys={4242: 34840, 4243: 34841},
            proc_children={
                4242: [(5001, ["bash", "-c", "# выкатить пикер:\nBRANCH=feat ./deploy-win.sh"])],
                4243: [(5002, ["sleep", "25"], 34845)],
            },
        )
        r = w["run"]("--state")
        assert r.returncode == 0, r.stderr
        state_data = json.loads(r.stdout)
        by_id = {s["id"]: s for s in state_data["sessions"]}
        assert by_id[SID_LIVE].get("shell") is True, by_id[SID_LIVE]
        assert by_id[SID_LIVE].get("shellCmd") == "# выкатить пикер: BRANCH=feat ./deploy-win.sh", by_id[SID_LIVE]
        assert by_id[sid_exec].get("shell") is True, by_id[sid_exec]
        assert by_id[sid_exec].get("shellCmd") == "sleep 25", by_id[sid_exec]

        # Дамп, записанный самим --state, несёт shell: true, но никогда shellCmd.
        dumped_from_state = {s["id"]: s for s in json.loads(w["dump"].read_text())["sessions"]}
        for sid in (SID_LIVE, sid_exec):
            assert dumped_from_state[sid]["shell"] is True, dumped_from_state[sid]
            assert "shellCmd" not in dumped_from_state[sid], dumped_from_state[sid]

        # Отдельный --dump — то же самое.
        rd = w["run"]("--dump")
        assert rd.returncode == 0, rd.stderr
        dumped = {s["id"]: s for s in json.loads(w["dump"].read_text())["sessions"]}
        for sid in (SID_LIVE, sid_exec):
            assert dumped[sid]["shell"] is True, dumped[sid]
            assert "shellCmd" not in dumped[sid], dumped[sid]

        # Изменение фонового шелла меняет отпечаток --if-changed.
        fp_with_shell = state_data["fingerprint"]
        (tmp / "proc" / "4242" / "task" / "4242" / "children").write_text("", encoding="utf-8")
        r2 = w["run"]("--state", "--if-changed", fp_with_shell)
        assert r2.returncode == 0, r2.stderr
        state2 = json.loads(r2.stdout)
        assert "unchanged" not in state2 and state2["fingerprint"] != fp_with_shell


def test_agy_background_shell_suppressed_while_active_or_hook_or_closed():
    sid_hook = "55555555-6666-4777-8888-999999999999"
    sid_fallback = "66666666-7777-4888-8999-aaaaaaaaaaaa"
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        proj = tmp / "proj"
        proj.mkdir()
        now = int(__import__("time").time())
        w = setup_world(
            tmp,
            rows=[
                {"id": SID_LIVE, "title": "agy-active", "uris": [f"file://{proj}"]},
                {"id": sid_hook, "title": "agy-hook", "uris": [f"file://{proj}"]},
                {"id": SID_CLOSED, "title": "agy-closed", "steps": 3, "status": "CASCADE_RUN_STATUS_IDLE", "uris": [f"file://{proj}"]},
                {"id": sid_fallback, "title": "agy-sqlite", "steps": 3, "status": "CASCADE_RUN_STATUS_IDLE", "uris": [f"file://{proj}"]},
            ],
            live_locks={4242: SID_LIVE, 4243: sid_hook, 4244: sid_fallback},
            state_files={
                SID_LIVE: {"sessionId": SID_LIVE, "source": "agy", "state": "active", "updated": now},
                sid_hook: {"sessionId": sid_hook, "source": "agy", "state": "review", "updated": now},
            },
            proc_ttys={4242: 34840, 4243: 34841, 4244: 34842},
            proc_children={
                4242: [(5001, ["bash", "-c", "sleep 60"], 34845)],
                4243: [(5002, ["sh", "-c", "python3 /home/u/projects/shell/ccfzf/hooks/agy-progress.py"], 34846)],
                4244: [(5003, ["bash", "-c", "sleep 60"])],
            },
        )
        r = w["run"]("--state")
        assert r.returncode == 0, r.stderr
        by_id = {s["id"]: s for s in json.loads(r.stdout)["sessions"]}

        # active, hook и closed не дают shell.
        for sid in (SID_LIVE, sid_hook, SID_CLOSED):
            assert "shell" not in by_id[sid] and "shellCmd" not in by_id[sid], (sid, by_id[sid])

        # Fallback без .state.json (SQLite IDLE, steps=3 -> review) детектирует фоновый шелл.
        assert by_id[sid_fallback].get("shell") is True, by_id[sid_fallback]
        assert by_id[sid_fallback].get("shellCmd") == "sleep 60", by_id[sid_fallback]

        rd = w["run"]("--dump")
        assert rd.returncode == 0, rd.stderr
        dumped = {s["id"]: s for s in json.loads(w["dump"].read_text())["sessions"]}
        for sid in (SID_LIVE, sid_hook, SID_CLOSED):
            assert dumped[sid]["shell"] is False and "shellCmd" not in dumped[sid], (sid, dumped[sid])
        assert dumped[sid_fallback]["shell"] is True and "shellCmd" not in dumped[sid_fallback], dumped[sid_fallback]


# --- детектор живого agy: те же правила, что у agyPresencePid в cli/ ---------


def agy_proc(root, pid, argv, lock="presence/%s.lock" % SID_LIVE, started=100, comm="agy", stat=True):
    """Процесс в поддельном /proc с открытым замком присутствия."""
    pdir = Path(root) / str(pid)
    (pdir / "fd").mkdir(parents=True)
    (pdir / "comm").write_text(comm + "\n", encoding="utf-8")
    (pdir / "cmdline").write_bytes(("\x00".join(argv) + "\x00").encode("utf-8"))
    if stat:
        rest = ["S", "1"] + ["0"] * 17 + [str(started)]
        (pdir / "stat").write_text("%d (%s) %s\n" % (pid, comm, " ".join(rest)), encoding="utf-8")
    os.symlink("/home/u/.gemini/" + lock, pdir / "fd" / "19")


def test_agy_live_pids_counts_an_interactive_agy_whatever_the_case(tmp_path):
    agy_proc(tmp_path, 4242, ["/usr/bin/agy", "--model", "x"], lock="Presence/%s.LOCK" % SID_LIVE.upper(),
             comm="node")
    agy_proc(tmp_path, 4300, ["agy", "--resume", "abc"], lock="presence/%s.lock" % SID_CLOSED)
    assert CC["agy_live_pids"](str(tmp_path)) == {SID_LIVE: 4242, SID_CLOSED: 4300}


def test_agy_live_pids_skips_print_mode_and_subcommands(tmp_path):
    for pid, argv in enumerate((["agy", "-p", "hi"], ["agy", "--print=hi"], ["agy", "--prompt", "hi"],
                                ["agy", "--model", "m", "models"]), 500):
        agy_proc(tmp_path, pid, argv)
    assert CC["agy_live_pids"](str(tmp_path)) == {}
    # Значение флага и слово после `--` подкомандой не считаются.
    agy_proc(tmp_path, 600, ["agy", "--model", "models", "--", "-p"])
    assert CC["agy_live_pids"](str(tmp_path)) == {SID_LIVE: 600}


def test_agy_live_pids_picks_the_smallest_pid_of_a_lock(tmp_path, monkeypatch):
    agy_proc(tmp_path, 900, ["agy"])
    agy_proc(tmp_path, 10000, ["agy"])
    real = os.listdir
    monkeypatch.setattr(os, "listdir",
                        lambda p: ["900", "10000"] if str(p) == str(tmp_path) else real(p))
    assert CC["agy_live_pids"](str(tmp_path)) == {SID_LIVE: 900}


def test_agy_live_pids_drops_a_pid_it_cannot_confirm(tmp_path, monkeypatch):
    agy_proc(tmp_path, 700, ["agy"], stat=False)
    assert CC["agy_live_pids"](str(tmp_path)) == {}
    agy_proc(tmp_path, 701, ["agy"], started=5)
    assert CC["agy_live_pids"](str(tmp_path)) == {SID_LIVE: 701}
    # pid отдали другому процессу между чтениями: время запуска уже не то.
    seen = iter([5, 6])
    monkeypatch.setitem(CC, "agy_proc_started", lambda pdir: next(seen) if pdir.endswith("701") else None)
    assert CC["agy_live_pids"](str(tmp_path)) == {}


def test_session_resume_for_closed_agy_forwards_prompt_file_and_checks_args():
    import base64
    import shlex
    import stat

    prompt = "follow up\nwith -dash and $var"
    prompt_b64 = base64.b64encode(prompt.encode("utf-8")).decode("ascii")
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        proj = tmp / "proj"
        proj.mkdir()
        w = setup_world(tmp, rows=[{"id": SID_CLOSED, "title": "closed-agy", "uris": [f"file://{proj}"]}])
        prompts_dir = tmp / "home" / ".ccfzf" / "prompts"

        # 1. Формат windows11-manager resumePromptLaunch: -- -- "<prompt>"
        r = w["run"]("--session", SID_CLOSED, "--print", "--", "--", prompt)
        assert r.returncode == 0, r.stderr
        tokens = shlex.split(r.stdout.strip())
        assert tokens[:3] == ["cd", os.path.realpath(proj), "&&"]
        assert tokens[3:10] == [
            "claude-wt", "agent", "agy", "--resume", SID_CLOSED, "--name", "closed-agy",
        ]
        assert tokens[10] == "--prompt-file" and len(tokens) == 12
        pfile = Path(tokens[11])
        assert pfile.parent == prompts_dir and pfile.name.startswith("resume-")
        assert stat.S_IMODE(pfile.stat().st_mode) == 0o600
        assert pfile.read_text(encoding="utf-8") == prompt

        # 2. --prompt-b64 даёт такой же --prompt-file (0600, точное содержимое)
        r2 = w["run"]("--session", SID_CLOSED, "--prompt-b64", prompt_b64, "--print")
        assert r2.returncode == 0, r2.stderr
        tokens2 = shlex.split(r2.stdout.strip())
        assert tokens2[10] == "--prompt-file" and len(tokens2) == 12
        pfile2 = Path(tokens2[11])
        assert stat.S_IMODE(pfile2.stat().st_mode) == 0o600
        assert pfile2.read_text(encoding="utf-8") == prompt

        # 3. Одиночный не-флаг после -- тоже принимается
        r3 = w["run"]("--session", SID_CLOSED, "--print", "--", "plain follow up")
        assert r3.returncode == 0, r3.stderr
        tokens3 = shlex.split(r3.stdout.strip())
        assert Path(tokens3[11]).read_text(encoding="utf-8") == "plain follow up"

        # 4. Лишние флаги или пустой/пробельный промпт -> exit 2 без запуска
        bad_b64 = base64.b64encode(b"  \n\t ").decode("ascii")
        for bad_args in (
            ("--session", SID_CLOSED, "--print", "--", "--model", "foo"),
            ("--session", SID_CLOSED, "--print", "--", "-p"),
            ("--session", SID_CLOSED, "--print", "--", "--"),
            ("--session", SID_CLOSED, "--print", "--", "--", ""),
            ("--session", SID_CLOSED, "--print", "--", "--", "  \n\t "),
            ("--session", SID_CLOSED, "--prompt-b64", bad_b64, "--print"),
            ("--session", SID_CLOSED, "--prompt-b64", prompt_b64, "--print", "--", "extra"),
        ):
            rb = w["run"](*bad_args)
            assert rb.returncode == 2, (bad_args, rb.returncode, rb.stdout, rb.stderr)
            assert rb.stderr.strip(), bad_args
        assert w["calls"]() == []
