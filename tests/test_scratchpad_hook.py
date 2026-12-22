"""wt-progress.sh stop: файл для человека, названный путём в scratchpad, возвращает ход.

Только сессии без head и один раз на ход (docs/hooks.md «Scratchpad files»).
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import SID, SUPPORTED, Home, transcript

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

SHOT = "/tmp/claude-1000/s/123/scratchpad/shots/before-after.png"


class Stop(Home):
    def __init__(self):
        super().__init__()
        transcript(self.transcript, "q", "a")

    def stop(self, answer, **extra):
        res = self.run("wt-progress.sh", "stop", stdin=self.stdin(
            hook_event_name="Stop", last_assistant_message=answer, **extra))
        assert res.returncode == 0 and res.stderr == "", res.stderr
        return json.loads(res.stdout)

    def child_of(self, head):
        children = self.home / ".ccfzf" / "children"
        children.mkdir(parents=True, exist_ok=True)
        (children / (SID + ".json")).write_text(json.dumps({"sessionId": SID, "headId": head}))

    def recorded(self):
        return (self.state_dir / (SID + ".state.json")).exists()


def with_stop(fn):
    def run():
        s = Stop()
        try:
            fn(s)
        finally:
            s.close()
    run.__name__ = fn.__name__
    return run


@with_stop
def test_blocks_and_records_nothing(s):
    got = s.stop(f"Снимок: `{SHOT}`")
    assert got["decision"] == "block" and SHOT in got["reason"], got
    assert "~/tmp/claude/" in got["reason"]
    assert set(got) == {"decision", "reason"}
    assert not s.recorded()
    assert not (s.state_dir / (SID + ".answer.json")).exists()


@with_stop
def test_returned_turn_still_drops_the_notice_marker(s):
    s.state_dir.mkdir(parents=True, exist_ok=True)
    marker = s.state_dir / (SID + ".notice")
    marker.write_text("")
    assert s.stop(f"Снимок: {SHOT}")["decision"] == "block"
    assert not marker.exists()


@with_stop
def test_second_stop_of_the_turn_ends_it(s):
    assert "terminalSequence" in s.stop(f"Снимок: {SHOT}", stop_hook_active=True)
    assert s.recorded()


@with_stop
def test_child_of_a_head_is_left_alone(s):
    s.child_of("head-id")
    assert "terminalSequence" in s.stop(f"Снимок: {SHOT}")


@with_stop
def test_child_record_without_head_is_a_stas_session(s):
    s.child_of("")
    assert s.stop(f"Снимок: {SHOT}")["decision"] == "block"


@with_stop
def test_every_listed_extension_blocks(s):
    for ext in ("jpg", "JPEG", "svg", "html", "pdf", "csv", "xlsx", "mp4"):
        path = f"/tmp/claude-1000/-home-x/abc/scratchpad/отчёт.{ext}"
        assert s.stop(f"Отчёт: **{path}**.").get("decision") == "block", ext


@with_stop
def test_other_texts_end_the_turn(s):
    for answer in (
        "Лог: /tmp/claude-1000/s/1/scratchpad/import.log",
        "Бэкап: /tmp/claude-1000/s/1/scratchpad/a.html.bak",
        "Скрипт /tmp/claude-1000/s/1/scratchpad/scan.py, картинка в ~/tmp/claude/x.png",
        "Снимок: /home/u/tmp/claude/x.png",
        f"Скопировал {SHOT} в ~/tmp/claude/before-after.png",
    ):
        assert "terminalSequence" in s.stop(answer), answer


@with_stop
def test_copy_of_another_file_does_not_excuse(s):
    got = s.stop(f"{SHOT}, а ещё ~/tmp/claude/old-before-after.png")
    assert got["decision"] == "block", got


@with_stop
def test_broken_check_ends_the_turn(s):
    python = s.root / "bin" / "python3"
    python.parent.mkdir(exist_ok=True)
    python.write_text("#!/bin/sh\necho '{\"decision\":\"block\"}'\nexit 1\n")
    python.chmod(0o755)
    res = s.run("wt-progress.sh", "stop", stdin=s.stdin(
        hook_event_name="Stop", last_assistant_message=f"Снимок: {SHOT}"),
        env={"PATH": f"{python.parent}:{os.environ['PATH']}"})
    assert res.returncode == 0 and "terminalSequence" in res.stdout, res.stdout
    assert s.recorded()
