"""hooks/claude-wt-neighbors.sh — обёртка: кого и как часто пускать к `claude-wt neighbors --hook`."""
import fcntl
import json
import os
import shutil
import sys
import threading
import time

import pytest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import PATH, SID, Home

pytestmark = pytest.mark.skipif(sys.platform != "linux", reason="хуки линуксовые: flock, readlink -f")

HOOK = "claude-wt-neighbors.sh"


@pytest.fixture
def h():
    home = Home()
    # Подставной node: что ему передали, видно по файлу called.
    fake = home.root / "bin"
    fake.mkdir()
    node = fake / "node"
    node.write_text('#!/bin/sh\necho "$@" >> "$HOME/called"\ncat >> "$HOME/called"\necho >> "$HOME/called"\n'
                    '[ -f "$HOME/broken" ] && { echo boom >&2; exit 1; }\necho OUT\n')
    node.chmod(0o755)
    home.env = {"PATH": "%s:%s" % (fake, PATH)}
    yield home
    home.close()


def mark(h):
    d = h.home / ".ccfzf" / "heads"
    d.mkdir(parents=True, exist_ok=True)
    (d / (SID + ".json")).write_text(json.dumps({"sessionId": SID}))


def run(h, stdin=None, event="PostToolUse", env=None, **extra):
    stdin = h.stdin(hook_event_name=event, **extra) if stdin is None else stdin
    res = h.run(HOOK, stdin=stdin, env=dict(h.env, **(env or {})))
    assert (res.returncode, res.stderr) == (0, ""), (res.returncode, res.stderr)
    return res.stdout


def calls(h):
    p = h.home / "called"
    return p.read_text().count("neighbors --hook") if p.exists() else 0


def age(h, seconds):
    stamp = h.home / ".ccfzf" / "neighbors" / (SID + ".checked")
    stamp.write_text("%d\n" % (int(stamp.read_text()) - seconds))


def test_not_a_head_does_not_start_node(h):
    assert run(h) == ""
    assert calls(h) == 0
    # Проба: с меткой тот же вход до node доходит, целиком.
    mark(h)
    assert run(h, tool_response={"big": "x" * 200000}) == "OUT\n"
    assert calls(h) == 1
    assert "x" * 200000 in (h.home / "called").read_text()


def test_once_a_minute(h):
    mark(h)
    run(h)
    assert run(h) == "" and calls(h) == 1
    assert run(h, event="UserPromptSubmit") == "" and calls(h) == 1
    age(h, 61)
    assert run(h) == "OUT\n" and calls(h) == 2


def test_session_start_is_not_throttled_and_resets_the_minute(h):
    mark(h)
    run(h)
    run(h, event="SessionStart", source="compact")
    assert calls(h) == 2
    run(h)
    assert calls(h) == 3


def test_session_start_waits_for_a_running_check(h):
    """Иначе идущая проверка вернула бы снимок после сброса, и полный список не пришёл бы."""
    mark(h)
    run(h)
    stamp = h.home / ".ccfzf" / "neighbors" / (SID + ".checked")
    inode = stamp.stat().st_ino
    with open(stamp, "a") as held:
        fcntl.flock(held, fcntl.LOCK_EX)
        age(h, 61)
        assert run(h) == "" and calls(h) == 1
        release = threading.Timer(0.5, fcntl.flock, (held, fcntl.LOCK_UN))
        release.start()
        started = time.monotonic()
        assert run(h, event="SessionStart", source="compact") == "OUT\n"
        assert time.monotonic() - started >= 0.4
        release.join()
    # Файл замка тот же: удалённый не держал бы никого.
    assert stamp.stat().st_ino == inode


def test_a_subagent_is_skipped_and_does_not_take_the_minute(h):
    mark(h)
    assert run(h, agent_id="a1") == "" and calls(h) == 0
    # `agent_id` в аргументах инструмента - не субагент.
    assert run(h, tool_name="x", tool_input={"agent_id": "a1"}) == "OUT\n"


@pytest.mark.parametrize("stdin", ["", "не json", "{}", '{"session_id":"../../etc"}',
                                   json.dumps({"prompt": '"session_id":"%s"' % SID})])
def test_garbage_is_silent(h, stdin):
    mark(h)
    assert run(h, stdin=stdin) == ""
    assert calls(h) == 0


def test_a_broken_node_and_a_clarify_fork_are_silent(h):
    mark(h)
    assert run(h, env={"CLAUDE_WT_CLARIFY": "1"}) == "" and calls(h) == 0
    (h.home / "broken").write_text("")
    assert run(h) == "" and calls(h) == 1


@pytest.mark.skipif(not shutil.which("node"), reason="нет node")
def test_through_the_real_cli(h):
    """Обёртка по симлинку, как в ~/.claude/hooks, находит CLI своего клона."""
    mark(h)
    ccfzf = h.root / "ccfzf"
    ccfzf.write_text("#!/bin/sh\necho '%s'\n" % json.dumps(
        {"sessions": [{"id": "x", "title": "neigh", "cwd": "/w", "live": True}]}))
    ccfzf.chmod(0o755)
    env = {"PATH": "%s:%s" % (os.path.dirname(shutil.which("node")), PATH), "CCFZF_BIN": str(ccfzf)}
    link = h.root / "link.sh"
    link.symlink_to(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "hooks", HOOK))
    res = h.run(str(link), stdin=h.stdin(hook_event_name="UserPromptSubmit"), env=env)
    assert (res.returncode, res.stderr) == (0, "")
    out = json.loads(res.stdout)["hookSpecificOutput"]
    assert out["additionalContext"].startswith("Соседи:\nneigh · /w")


def run_agent(h, agent, stdin, env=None):
    res = h.run(HOOK, agent, stdin=stdin, env=dict(h.env, **(env or {})))
    assert (res.returncode, res.stderr) == (0, ""), (res.returncode, res.stderr)
    return res.stdout


def test_codex_wrapper_requires_env_and_throttles(h):
    mark(h)
    payload = h.stdin(hook_event_name="UserPromptSubmit")
    # Без CLAUDE_WT_AGENT=codex молчит и node не запускает
    assert run_agent(h, "codex", payload) == "" and calls(h) == 0
    # С меткой работает и троттлится
    assert run_agent(h, "codex", payload, env={"CLAUDE_WT_AGENT": "codex"}) == "OUT\n"
    assert calls(h) == 1
    assert run_agent(h, "codex", h.stdin(hook_event_name="PostToolUse"), env={"CLAUDE_WT_AGENT": "codex"}) == ""
    assert calls(h) == 1
    # Субагент пропускается
    age(h, 61)
    assert run_agent(h, "codex", h.stdin(hook_event_name="PostToolUse", agent_id="a1"),
                     env={"CLAUDE_WT_AGENT": "codex"}) == ""
    assert calls(h) == 1


def test_agy_wrapper_returns_json_always_and_filters_subagent_and_non_head(h):
    payload = json.dumps({"conversationId": SID, "hookEventName": "PreInvocation"})
    # Без CLAUDE_WT_AGENT=agy возвращает {} и node не запускает
    assert run_agent(h, "agy", payload).strip() == "{}" and calls(h) == 0
    # Не-head -> {}
    assert run_agent(h, "agy", payload, env={"CLAUDE_WT_AGENT": "agy"}).strip() == "{}" and calls(h) == 0
    mark(h)
    # Субагент -> {}
    assert run_agent(h, "agy", payload, env={
        "CLAUDE_WT_AGENT": "agy",
        "ANTIGRAVITY_ROOT_CONVERSATION_ID": "99999999-1111-4222-8333-444444444444",
    }).strip() == "{}" and calls(h) == 0
    # Head -> вызывает node
    assert run_agent(h, "agy", payload, env={"CLAUDE_WT_AGENT": "agy"}) == "OUT\n" and calls(h) == 1
    # Троттлинг в пределах 60с -> {}
    assert run_agent(h, "agy", payload, env={"CLAUDE_WT_AGENT": "agy"}).strip() == "{}" and calls(h) == 1
    # SessionStart сбрасывает троттлинг
    ss = json.dumps({"conversationId": SID, "hookEventName": "SessionStart"})
    assert run_agent(h, "agy", ss, env={"CLAUDE_WT_AGENT": "agy"}) == "OUT\n" and calls(h) == 2
    # Сломанный node -> всё равно {}
    (h.home / "broken").write_text("")
    assert run_agent(h, "agy", payload, env={"CLAUDE_WT_AGENT": "agy"}).strip() == "{}"


@pytest.mark.skipif(not shutil.which("node"), reason="нет node")
def test_agy_through_the_real_cli(h):
    mark(h)
    ccfzf = h.root / "ccfzf"
    ccfzf.write_text("#!/bin/sh\necho '%s'\n" % json.dumps(
        {"sessions": [{"id": "x", "title": "neigh", "cwd": "/w", "live": True}]}))
    ccfzf.chmod(0o755)
    env = {
        "PATH": "%s:%s" % (os.path.dirname(shutil.which("node")), PATH),
        "CCFZF_BIN": str(ccfzf),
        "CLAUDE_WT_AGENT": "agy",
    }
    res = h.run(HOOK, "agy", stdin=json.dumps({"conversationId": SID, "hookEventName": "PreInvocation"}), env=env)
    assert (res.returncode, res.stderr) == (0, "")
    out = json.loads(res.stdout)
    assert out["injectSteps"][0]["systemMessage"]["systemMessage"].startswith("Соседи:\nneigh · /w")
