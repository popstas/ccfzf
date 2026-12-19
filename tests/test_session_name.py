"""Свободное имя новой сессии."""
import json
import os
import sqlite3
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness

CC = harness.load()


def test_free_name_is_taken_as_is():
    assert CC["free_session_name"]("api", set()) == "api"
    assert CC["free_session_name"]("api", {"other"}) == "api"


def test_taken_name_gets_a_suffix():
    assert CC["free_session_name"]("api", {"api"}) == "api-2"
    assert CC["free_session_name"]("api", {"api", "api-2"}) == "api-3"


def test_the_gap_is_filled_not_skipped():
    # Номер — это первое свободное имя, а не счётчик сессий.
    assert CC["free_session_name"]("api", {"api", "api-3"}) == "api-2"


def _run_newname(tmp: Path, base: str, *, bus_dir: Path, agy_dir: Path, proc_dir: Path) -> str:
    index_path = tmp / "index.json"
    index_path.write_text(json.dumps({"live": [], "dirs": []}), encoding="utf-8")
    keys = ("CCFZF_BUS_DIR", "CCFZF_AGY_DIR", "CCFZF_PROC_DIR")
    saved = {k: os.environ.get(k) for k in keys}
    try:
        os.environ["CCFZF_BUS_DIR"] = str(bus_dir)
        os.environ["CCFZF_AGY_DIR"] = str(agy_dir)
        os.environ["CCFZF_PROC_DIR"] = str(proc_dir)
        out, err = harness.run(["newname", str(index_path), base])
        assert err == "", err
        return out.strip()
    finally:
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v


def test_newname_avoids_live_codex_and_agy_bus_members():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        bus = tmp / "bus"
        members = bus / "members"
        members.mkdir(parents=True)
        agy_dir = tmp / "agy"
        proc_dir = tmp / "proc"
        agy_dir.mkdir()
        proc_dir.mkdir()

        pid = os.getpid()
        started = CC["proc_started"](pid)
        boot = CC["boot_id"]()

        codex_id = "019abb00-1000-7000-8000-123456789001"
        agy_id = "11111111-2222-4333-8444-555555555551"
        (members / f"{codex_id}.json").write_text(json.dumps({
            "id": codex_id, "tool": "codex", "name": "api",
            "pid": pid, "pidStarted": started, "boot": boot,
        }), encoding="utf-8")
        assert _run_newname(tmp, "api", bus_dir=bus, agy_dir=agy_dir, proc_dir=proc_dir) == "api-2"

        (members / f"{agy_id}.json").write_text(json.dumps({
            "id": agy_id, "tool": "agy", "name": "api-2",
            "pid": pid, "pidStarted": started, "boot": boot,
        }), encoding="utf-8")
        assert _run_newname(tmp, "api", bus_dir=bus, agy_dir=agy_dir, proc_dir=proc_dir) == "api-3"

        # Мёртвый участник шины (чужой pidStarted) имя не занимает.
        (members / f"{codex_id}.json").write_text(json.dumps({
            "id": codex_id, "tool": "codex", "name": "api",
            "pid": pid, "pidStarted": 1, "boot": boot,
        }), encoding="utf-8")
        assert _run_newname(tmp, "api", bus_dir=bus, agy_dir=agy_dir, proc_dir=proc_dir) == "api"


def test_newname_avoids_live_agy_process_outside_bus():
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        bus = tmp / "bus"
        bus.mkdir()
        agy_dir = tmp / "agy"
        (agy_dir / "annotations").mkdir(parents=True)
        (agy_dir / "presence").mkdir(parents=True)
        proc_dir = tmp / "proc"
        fd_dir = proc_dir / "4242" / "fd"
        fd_dir.mkdir(parents=True)

        sid = "79f7a294-9a12-41cb-8a0c-cdf78582e273"
        (proc_dir / "4242" / "comm").write_text("agy\n", encoding="utf-8")
        (proc_dir / "4242" / "cmdline").write_bytes(b"agy\x00")
        (proc_dir / "4242" / "stat").write_text("4242 (agy) S 1%s 100\n" % (" 0" * 17), encoding="utf-8")
        lock = agy_dir / "presence" / f"{sid}.lock"
        lock.write_text("", encoding="utf-8")
        os.symlink(lock, fd_dir / "19")

        db = agy_dir / "conversation_summaries.db"
        conn = sqlite3.connect(db)
        conn.execute(
            "CREATE TABLE conversation_summaries ("
            "conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', "
            "preview TEXT NOT NULL DEFAULT '', step_count INTEGER NOT NULL DEFAULT 0, "
            "last_modified_time DATETIME NOT NULL, workspace_uris TEXT NOT NULL, "
            "status TEXT NOT NULL DEFAULT '', parent_conversation_id TEXT NOT NULL DEFAULT '')"
        )
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?, '', '', 1, '2026-12-16 06:00:00+00:00', ?, 'CASCADE_RUN_STATUS_IDLE', '')",
            (sid, json.dumps(["file:///work/api"])),
        )
        conn.commit()
        conn.close()

        assert _run_newname(tmp, "api", bus_dir=bus, agy_dir=agy_dir, proc_dir=proc_dir) == "api-2"
