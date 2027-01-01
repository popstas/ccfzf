"""Транскрипт 0 байт без окна и процесса не попадает в `--state` и в дамп."""
import json
import os
import pathlib
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_lost import rows, write_windows
from test_state_mode import A, B, build_home, fresh_session, run_dump, run_state


def build(tmp):
    """Непустой A (cwd каталога берётся из него) и пустой B, свежее него."""
    cwd = build_home(tmp, [A])
    d = next(pathlib.Path(tmp, ".claude", "projects").iterdir())
    (d / (B + ".jsonl")).touch()
    return cwd


def listed(tmp, env=None):
    """Строки `--state`, дампа от `--state` и дампа от `--dump`."""
    dump = os.path.join(tmp, "dump.json")
    got = []
    for run in (run_state, run_dump):
        if os.path.exists(dump):
            os.unlink(dump)
        answer = run(tmp, dump, env_extra=env)
        if answer:
            got.append(set(rows(answer)))
        with open(dump, encoding="utf-8") as fh:
            written = json.load(fh)
        assert written["total"] == written["shown"] == len(written["sessions"]), written
        got.append(set(rows(written)))
    return got


def test_an_empty_transcript_without_window_and_process_is_not_listed():
    with tempfile.TemporaryDirectory() as tmp:
        build(tmp)
        assert listed(tmp) == [{A}] * 3


def test_an_empty_transcript_with_a_process_is_listed():
    with tempfile.TemporaryDirectory() as tmp:
        cwd = build(tmp)
        with fresh_session(tmp, sid=B, cwd=cwd):
            assert listed(tmp) == [{A, B}] * 3


def test_an_empty_transcript_with_a_window_and_no_process_is_listed():
    with tempfile.TemporaryDirectory() as tmp:
        build(tmp)
        assert listed(tmp, write_windows(tmp, "windows", B)) == [{A, B}] * 3


def test_an_empty_transcript_does_not_take_a_place_in_the_limit():
    with tempfile.TemporaryDirectory() as tmp:
        build(tmp)
        out = run_state(tmp, os.path.join(tmp, "dump.json"), "--limit", "1")
        assert set(rows(out)) == {A}, out["sessions"]
