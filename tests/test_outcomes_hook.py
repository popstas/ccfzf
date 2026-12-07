"""wt-progress.sh: журналы исходов задач (outcomes.py) — prs.jsonl и messages.jsonl.

PostToolUse Bash с `gh pr create` и подтверждённой ссылкой на PR — строка PR;
PostToolUse SendMessage между head и его ребёнком — строка письма (`up`/`down`).
Python зовётся только на этих событиях (spy-проверки ниже). `gh` — подставной
скрипт в начале PATH: живой GitHub тест не трогает.
"""
import json
import os
import stat
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import PATH, SID, SUPPORTED
from test_quiet_hook import CHILD, CHILD_PID, HEAD, HEAD_PID, OTHER, OTHER_PID, World

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

URL = "https://github.com/popstas/ccfzf/pull/101"
QUESTIONS = "Отчёт.\n\n**1.** Мержим?\n- a) да (рекомендую)\n- b) нет"


def setup(w, gh_branch="feat/x", gh_fail=False):
    """Имена в записях и реестре, подставной gh в PATH; журналы — в каталоге теста."""
    (w.sessions / ("%d.json" % HEAD_PID)).write_text(json.dumps({"pid": HEAD_PID, "sessionId": HEAD, "name": "my-head"}))
    (w.sessions / ("%d.json" % OTHER_PID)).write_text(json.dumps({"pid": OTHER_PID, "sessionId": OTHER, "name": "other"}))
    (w.kids / (CHILD + ".json")).write_text(json.dumps({"sessionId": CHILD, "headId": SID, "name": ".kid"}))
    (w.kids / (SID + ".json")).write_text(json.dumps({"sessionId": SID, "headId": HEAD, "name": ".me", "head": "my-head"}))
    bin_dir = w.root / "bin"
    bin_dir.mkdir()
    gh = bin_dir / "gh"
    gh.write_text("#!/bin/sh\necho \"$@\" >> %s\n%s\n" % (
        w.root / "gh.calls", "exit 1" if gh_fail else "echo '%s'" % gh_branch), encoding="utf-8")
    gh.chmod(gh.stat().st_mode | stat.S_IEXEC)
    return {"PATH": "%s:%s" % (bin_dir, PATH),
            "CCFZF_PRS_LOG": str(w.root / "stats" / "prs.jsonl"),
            "CCFZF_MESSAGES_LOG": str(w.root / "stats" / "messages.jsonl")}


def rows(w, name):
    p = w.root / "stats" / (name + ".jsonl")
    return [json.loads(l) for l in p.read_text(encoding="utf-8").splitlines() if l.strip()] if p.exists() else []


def gh_calls(w):
    p = w.root / "gh.calls"
    return p.read_text().splitlines() if p.exists() else []


def bash(w, env, command, stdout="", stderr="", tool_use_id="toolu_b1", **response):
    return w.hook("tool-done", env=env, hook_event_name="PostToolUse", tool_name="Bash", tool_use_id=tool_use_id,
                  tool_input={"command": command},
                  tool_response={"stdout": stdout, "stderr": stderr, "interrupted": False, **response})


def send(w, env, to, message="готово", response=None, **extra):
    return w.hook("tool-done", env=env, hook_event_name="PostToolUse", tool_name="SendMessage",
                  tool_use_id=extra.pop("tool_use_id", "toolu_m1"),
                  tool_input={"to": to, "message": message} if message is not None else {"to": to},
                  tool_response={"success": True} if response is None else response, **extra)


def spy(w, env):
    mark = w.root / "ran"
    script = w.root / "spy.py"
    script.write_text("open(%r, 'a').write('x')\n" % str(mark), encoding="utf-8")
    return {**env, "OUTCOMES_PY": str(script)}, mark


# --- PR ---

def test_pr_from_gh_pr_create():
    w = World()
    try:
        env = setup(w)
        bash(w, env, "gh pr create --title t --body b", stdout="Creating pull request\n" + URL + "\n")
        got = rows(w, "prs")
        assert len(got) == 1, got
        r = got[0]
        assert r["number"] == 101 and r["repo"] == "popstas/ccfzf" and r["url"] == URL
        assert r["sessionId"] == SID and r["headId"] == HEAD and r["cwd"] == str(w.cwd) and r["project"] == "proj"
        assert r["branch"] == "feat/x" and r["branchSource"] == "github"
        assert r["toolUseId"] == "toolu_b1" and r["source"] == "hook" and r["at"].endswith("Z")
        assert any("pr view " + URL in c for c in gh_calls(w)), gh_calls(w)
    finally:
        w.close()


def test_gh_pr_create_quoted_in_the_body_is_not_a_second_command():
    """Тело PR с текстом «gh pr create» (в кавычках или heredoc) - одна команда, PR пишется."""
    w = World()
    try:
        env = setup(w)
        body = "gh pr create --title t --body \"$(cat <<'EOF'\nхук ловит gh pr create и \"gh pr create\"\nEOF\n)\""
        bash(w, env, body, stdout=URL + "\n")
        assert len(rows(w, "prs")) == 1
        bash(w, env, "gh pr create --title 'about gh pr create' --body x", stdout=URL.replace("101", "102") + "\n", tool_use_id="toolu_b2")
        assert len(rows(w, "prs")) == 2
        bash(w, env, "gh pr create -t a && gh pr create -t b", stdout=URL.replace("101", "103") + "\n", tool_use_id="toolu_b3")
        assert len(rows(w, "prs")) == 2, "две настоящие команды - не пишется"
    finally:
        w.close()


def test_pr_from_structured_git_operation():
    w = World()
    try:
        env = setup(w)
        bash(w, env, "gh pr create -t t -b b", stdout="",
             gitOperation={"pr": {"number": 7, "url": "https://github.com/o/r/pull/7", "action": "created"}})
        assert [(r["repo"], r["number"]) for r in rows(w, "prs")] == [("o/r", 7)]
    finally:
        w.close()


def test_compound_command_with_head_and_repo():
    """`cd ... && gh pr create --repo --head`: ветка из --head, gh за ней не ходит."""
    w = World()
    try:
        env = setup(w)
        bash(w, env, "cd ../other && git push -u origin feat/y && gh pr create --repo o/r --head feat/y -t t -b b",
             stdout="branch 'feat/y' set up\nhttps://github.com/o/r/pull/9\n")
        got = rows(w, "prs")
        assert [(r["repo"], r["number"], r["branch"], r["branchSource"]) for r in got] == [("o/r", 9, "feat/y", "command")]
        assert gh_calls(w) == []
    finally:
        w.close()


def test_gh_view_fails_branch_from_git():
    w = World()
    try:
        env = setup(w, gh_fail=True)
        subprocess.run(["git", "init", "-q", "-b", "feat/z", str(w.cwd)], check=True, env={"PATH": PATH, "HOME": str(w.home)})
        bash(w, env, "gh pr create -t t -b b", stdout=URL + "\n")
        r = rows(w, "prs")[0]
        assert r["branch"] == "feat/z" and r["branchSource"] == "git"
    finally:
        w.close()


def test_no_pr_line_without_a_confirmed_link():
    w = World()
    try:
        env = setup(w)
        # Ошибка gh: ссылка на чужой, уже существующий PR.
        bash(w, env, "gh pr create -t t -b b 2>&1",
             stdout='a pull request for branch "feat/x" into branch "main" already exists:\n'
                    "https://github.com/popstas/ccfzf/pull/5\n")
        bash(w, env, "gh pr create -t t -b b", stdout="", stderr="GraphQL: something failed")
        # Ссылка не последней строкой и не одна.
        bash(w, env, "gh pr create -t t -b b", stdout=URL + "\nsee also https://github.com/o/r/pull/2\n")
        # Два создания в одной команде.
        bash(w, env, "gh pr create -t a -b a; gh pr create -t b -b b", stdout=URL + "\n")
        # Прерванная команда.
        bash(w, env, "gh pr create -t t -b b", stdout=URL + "\n", interrupted=True)
        # gh pr list с той же ссылкой — не создание.
        bash(w, env, "gh pr list", stdout=URL + "\n")
        assert rows(w, "prs") == []
    finally:
        w.close()


def test_pr_line_is_appended_after_a_torn_tail():
    w = World()
    try:
        env = setup(w)
        log = w.root / "stats" / "prs.jsonl"
        log.parent.mkdir(parents=True)
        log.write_text('{"at":"x","url":"torn', encoding="utf-8")
        bash(w, env, "gh pr create -t t -b b", stdout=URL + "\n")
        lines = log.read_text(encoding="utf-8").splitlines()
        assert lines[0] == '{"at":"x","url":"torn' and json.loads(lines[1])["number"] == 101
    finally:
        w.close()


def test_unwritable_journal_keeps_the_hook_alive():
    w = World()
    try:
        env = setup(w)
        blocker = w.root / "stats"
        blocker.write_text("not a dir")
        state = bash(w, env, "gh pr create -t t -b b", stdout=URL + "\n")
        assert state["state"] == "active"
        state = send(w, env, "my-head", "готово")
        assert state["state"] == "active"
    finally:
        w.close()


def test_no_python_for_other_bash_and_tools():
    w = World()
    try:
        env, mark = spy(w, setup(w))
        bash(w, env, "git status", stdout="clean")
        bash(w, env, "gh pr create -t t -b b", stdout="error: no commits")
        bash(w, env, "echo gh pr list", stdout=URL)
        w.hook("tool-done", env=env, hook_event_name="PostToolUse", tool_name="Read", tool_input={"file_path": "/x"})
        w.hook("tool-start", env=env, hook_event_name="PreToolUse", tool_name="Bash",
               tool_input={"command": "gh pr create -t t"})
        assert not mark.exists()
    finally:
        w.close()


# --- письма ---

def test_up_to_own_head_with_questions():
    w = World()
    try:
        env = setup(w)
        send(w, env, "my-head", QUESTIONS)
        send(w, env, "my-head [3fa9c1]", "Готово, PR #5", tool_use_id="toolu_m2")
        got = rows(w, "messages")
        assert [(r["dir"], r["questions"], r["toolUseId"]) for r in got] == [("up", True, "toolu_m1"), ("up", False, "toolu_m2")]
        r = got[0]
        assert r["fromId"] == SID and r["toId"] == HEAD and r["sessionId"] == SID and r["source"] == "hook"
        assert "message" not in r and "text" not in r, "текст письма в журнал не пишется"
    finally:
        w.close()


def test_up_by_head_socket():
    w = World()
    try:
        env = setup(w)
        send(w, env, "uds:/run/user/1000/cc-socks/%d.sock" % HEAD_PID, "готово")
        assert [(r["dir"], r["toId"]) for r in rows(w, "messages")] == [("up", HEAD)]
    finally:
        w.close()


def test_down_to_own_child_by_name_and_socket():
    w = World()
    try:
        env = setup(w)
        send(w, env, ".kid", "Задание: сделай X")
        (w.sessions / ("%d.json" % CHILD_PID)).write_text(json.dumps({"pid": CHILD_PID, "sessionId": CHILD, "name": ".kid-renamed"}))
        send(w, env, "uds:/run/user/1000/cc-socks/%d.sock" % CHILD_PID, "1a", tool_use_id="toolu_m2")
        send(w, env, ".kid-renamed", "ещё", tool_use_id="toolu_m3")
        got = rows(w, "messages")
        assert [(r["dir"], r["toId"], r["questions"]) for r in got] == [("down", CHILD, False)] * 3
    finally:
        w.close()


def test_ambiguous_child_name_writes_nothing():
    w = World()
    try:
        env = setup(w)
        twin = "55555555-2222-4333-8444-555555555555"
        (w.kids / (twin + ".json")).write_text(json.dumps({"sessionId": twin, "headId": SID, "name": ".kid"}))
        send(w, env, ".kid", "кому?")
        assert rows(w, "messages") == []
    finally:
        w.close()


def test_not_a_pair_refused_or_empty_writes_nothing():
    w = World()
    try:
        env = setup(w)
        send(w, env, "other", "привет соседу")
        send(w, env, "uds:/run/user/1000/cc-socks/%d.sock" % OTHER_PID, "привет")
        send(w, env, "nobody", "кто-нибудь")
        send(w, env, "my-head", "отказано", response={"success": False, "message": "No agent named my-head is reachable"})
        send(w, env, "my-head", "отказано строкой", response="Error: not reachable")
        send(w, env, "my-head", None, notify_when_idle=True)
        assert rows(w, "messages") == []
    finally:
        w.close()


def test_subagent_send_and_outsiders_run_no_python():
    w = World()
    try:
        env, mark = spy(w, setup(w))
        send(w, env, "my-head", "из субагента", agent_id="a1b2")
        send(w, env, "my-head", "отказ", response={"success": False})
        assert not mark.exists()
        # Сессия вне дерева: ни записи ребёнка, ни детей.
        for f in w.kids.iterdir():
            f.unlink()
        send(w, env, "my-head", "готово")
        assert not mark.exists()
    finally:
        w.close()


def test_root_head_without_record_logs_down():
    """Корневой head (своей записи в children нет) пишет письма своим детям."""
    w = World()
    try:
        env = setup(w)
        (w.kids / (SID + ".json")).unlink()
        send(w, env, ".kid", "Задание")
        assert [(r["dir"], r["toId"]) for r in rows(w, "messages")] == [("down", CHILD)]
    finally:
        w.close()


def test_empty_log_env_turns_journals_off():
    w = World()
    try:
        env = {**setup(w), "CCFZF_PRS_LOG": "", "CCFZF_MESSAGES_LOG": ""}
        env, mark = spy(w, env)
        bash(w, env, "gh pr create -t t -b b", stdout=URL + "\n")
        send(w, env, "my-head", "готово")
        assert not mark.exists()
    finally:
        w.close()
