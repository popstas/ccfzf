"""createdAt - когда сессию создали: время первой записи транскрипта."""
import json
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from test_agy_sessions import SID_CLOSED, setup_world
from test_codex_sessions import X, World, started_ev
from test_state_mode import A, C, build_home, fresh_session, run_dump, run_state

CC = harness.load()

T0 = "2026-12-23T10:00:00.500Z"
T0_EPOCH = 1798020000


def write(path, records, tail=""):
    with open(path, "w", encoding="utf-8") as fh:
        for r in records:
            fh.write(json.dumps(r) + "\n")
        fh.write(tail)
    return str(path)


def test_created_of_takes_the_first_timed_record(tmp_path):
    records = [{"type": "mode"}] * 9 + [{"timestamp": T0}, {"timestamp": "2026-12-26T10:00:00Z"}]
    assert CC["created_of"](write(tmp_path / "a", records)) == T0_EPOCH


def test_created_of_reads_the_agy_key(tmp_path):
    assert CC["created_of"](write(tmp_path / "a", [{"created_at": T0}])) == T0_EPOCH


def test_created_of_without_a_time_is_zero(tmp_path):
    assert CC["created_of"](write(tmp_path / "a", [{"type": "mode"}, [1]])) == 0
    assert CC["created_of"](str(tmp_path / "missing")) == 0


def test_created_of_skips_an_unfinished_line(tmp_path):
    path = write(tmp_path / "a", [{"type": "mode"}], tail=json.dumps({"timestamp": T0}))
    assert CC["created_of"](path) == 0


def test_facts_keep_a_found_value_and_reread_a_replaced_file(tmp_path):
    path = write(tmp_path / "a", [{"timestamp": T0}])
    first = CC["facts_for"](path, 1.0, {}, size_of=lambda p: 100)
    write(tmp_path / "a", [{"timestamp": "2026-12-26T10:00:00Z"}])
    grown = CC["facts_for"](path, 2.0, {path: first}, size_of=lambda p: 200)
    assert grown["createdAt"] == T0_EPOCH, grown
    # Файл стал меньше - под тем же путём другая сессия.
    replaced = CC["facts_for"](path, 3.0, {path: first}, size_of=lambda p: 10)
    assert replaced["createdAt"] != T0_EPOCH and replaced["createdAt"] > 0, replaced


def transcript_of(tmp):
    return next(Path(tmp, ".claude", "projects").glob("*/%s.jsonl" % A))


def test_state_claude_row_takes_the_transcript_not_the_hook(tmp_path):
    tmp = str(tmp_path)
    cwd = build_home(tmp, [A])
    path = transcript_of(tmp)
    write(path, [{"cwd": cwd, "type": "user", "timestamp": T0,
                  "message": {"role": "user", "content": "hi"}}])
    # Хук переписывает started при /compact и resume.
    meta = tmp_path / ".claude" / "claude-wt"
    meta.mkdir(parents=True)
    (meta / (A + ".meta.json")).write_text(json.dumps({"started": T0_EPOCH + 3 * 86400}))
    (meta / (A + ".state.json")).write_text(json.dumps({"state": "idle", "updated": T0_EPOCH}))
    dump = os.path.join(tmp, "dump.json")

    row = run_state(tmp, dump)["sessions"][0]
    assert row["createdAt"] == T0_EPOCH, row
    assert row["agent"]["started"] == T0_EPOCH + 3 * 86400, row

    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps({"type": "assistant", "timestamp": "2026-12-26T10:00:00Z",
                             "message": {"role": "assistant", "content": "ok"}}) + "\n")
    assert run_state(tmp, dump)["sessions"][0]["createdAt"] == T0_EPOCH

    run_dump(tmp, dump)
    with open(dump, encoding="utf-8") as fh:
        assert "createdAt" not in json.load(fh)["sessions"][0]


def test_state_codex_row_takes_the_first_rollout_record(tmp_path):
    w = World(str(tmp_path))
    try:
        w.journal(X)
        w.member(X)
        path = w.rollout(X, [started_ev()])
        with open(path, encoding="utf-8") as fh:
            meta, rest = fh.read().split("\n", 1)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(json.dumps({**json.loads(meta), "timestamp": T0}) + "\n" + rest)
        assert w.state()[X]["createdAt"] == T0_EPOCH
        assert w.state()[X]["createdAt"] == T0_EPOCH  # из памятки фактов
    finally:
        w.close()


def test_state_agy_row_takes_the_first_transcript_record(tmp_path):
    w = setup_world(
        tmp_path,
        rows=[{"id": SID_CLOSED, "title": "agy"}],
        transcripts={SID_CLOSED: [
            {"type": "USER_INPUT", "created_at": T0, "content": "hi"},
            {"type": "PLANNER_RESPONSE", "created_at": "2026-12-26T10:00:00Z", "content": "ok"},
        ]},
    )
    r = w["run"]("--state")
    assert r.returncode == 0, r.stderr
    assert json.loads(r.stdout)["sessions"][0]["createdAt"] == T0_EPOCH


def test_state_row_without_a_timed_record_has_no_key(tmp_path):
    tmp = str(tmp_path)
    build_home(tmp, [A])
    assert "createdAt" not in run_state(tmp, os.path.join(tmp, "dump.json"))["sessions"][0]


def test_state_fileless_session_has_no_key(tmp_path):
    tmp = str(tmp_path)
    build_home(tmp, [A])
    with fresh_session(tmp):
        rows = run_state(tmp, os.path.join(tmp, "dump.json"))["sessions"]
    assert "createdAt" not in next(r for r in rows if r["id"] == C)
