#!/usr/bin/env python3
"""Журналы исходов задач ~/.ccfzf/stats/prs.jsonl и messages.jsonl — части, которые пишет хук.

wt-progress.sh зовёт его только на редких событиях, остальное отсекает
встроенными проверками bash (docs/hooks.md, «Outcomes journals»):

    outcomes.py pr --session <id> --cwd <cwd> --log <prs.jsonl>  < stdin хука (PostToolUse Bash)
        `gh pr create` с подтверждённой ссылкой на созданный PR: строка
        {at, sessionId, headId, project, cwd, branch, branchSource, repo, number, url, toolUseId}.
    outcomes.py msg --session <id> --cwd <cwd> --log <messages.jsonl>  < stdin хука (PostToolUse SendMessage)
        успешное письмо своему head (`up`) или ровно одному своему ребёнку (`down`):
        строка {at, sessionId, toolUseId, fromId, toId, dir, questions}. Текст письма не пишется.

Каталоги — `--children`, `--heads`, `--sessions`. Разбор адресата и дерево — общие с
decisions.py (Tree, parse_address). Запись — под flock на `<журнал>.lock`, как у CLI.
Ошибки молчат: ход важнее журнала. Дизайн: docs/superpowers/specs/2026-12-06-efficiency-metrics-design.md.
"""
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))

import choices  # noqa: E402
import decisions  # noqa: E402

PR_URL = re.compile(r"^https://github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)/pull/(\d+)/?$")
PR_URL_ANY = re.compile(r"https://github\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/pull/\d+")
GH_CREATE = re.compile(r"(?:^|[\s;&|(])gh\s+pr\s+create(?=\s|$)")
HEAD_FLAG = re.compile(r"(?:^|\s)(?:--head|-H)[\s=]+[\"']?([^\s\"']+)")
# Внешний timeout хука — 2 с на весь python: gh должен уложиться с запасом на запуск интерпретатора.
GH_TIMEOUT = 1.2


HEREDOC = re.compile(r"<<-?[ \t]*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n")


def shell_code(command):
    """Текст команды без тел heredoc и строк в кавычках: «gh pr create» в теле PR — не вторая команда. Тот же
    разбор, что shellCode в cli/lib/outcomes-history.mjs."""
    cmd = command
    pos = 0
    while True:
        m = HEREDOC.search(cmd, pos)
        if not m:
            break
        start = m.end()
        end = re.compile(r"^[ \t]*" + re.escape(m.group(2)) + r"[ \t]*$", re.M).search(cmd, start)
        cmd = cmd[:start] + (cmd[end.start():] if end else "")
        pos = start
    out = []
    q = None
    esc = False
    for ch in cmd:
        if q is None:
            if ch in "'\"":
                q = ch
                out.append(" ")
            else:
                out.append(ch)
        elif q == "'":
            if ch == "'":
                q = None
            out.append(" ")
        else:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                q = None
            out.append(" ")
    return "".join(out)


def pr_from_bash(command, result):
    """(url, repo, number, head) из результата `gh pr create` или None — то же правило, что prFromBash в
    cli/lib/outcomes-history.mjs: структурный gitOperation.pr с action created, иначе последняя непустая строка
    stdout — единственная ссылка на PR; одна команда `gh pr create`; «already exists» — не создание."""
    if not isinstance(command, str) or not isinstance(result, dict):
        return None
    if len(GH_CREATE.findall(shell_code(command))) != 1 or result.get("interrupted") is True:
        return None
    stdout = result.get("stdout") if isinstance(result.get("stdout"), str) else ""
    stderr = result.get("stderr") if isinstance(result.get("stderr"), str) else ""
    if "already exists" in stdout.lower() or "already exists" in stderr.lower():
        return None
    url = None
    op = (result.get("gitOperation") or {}).get("pr") if isinstance(result.get("gitOperation"), dict) else None
    if isinstance(op, dict) and op.get("action") == "created" and isinstance(op.get("url"), str) and PR_URL.match(op["url"]):
        url = op["url"]
    if not url:
        lines = [l.strip() for l in stdout.splitlines() if l.strip()]
        if not lines or not PR_URL.match(lines[-1]) or len(PR_URL_ANY.findall(stdout)) != 1:
            return None
        url = lines[-1]
    url = url.rstrip("/")
    m = PR_URL.match(url)
    head = HEAD_FLAG.search(command)
    return url, m.group(1), int(m.group(2)), head.group(1) if head else None


def run(cmd, cwd=None, timeout=GH_TIMEOUT):
    try:
        res = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError):
        return None
    out = res.stdout.strip()
    return out if res.returncode == 0 and out else None


def branch_of(url, head, cwd):
    """Ветка PR: --head из команды, иначе headRefName из GitHub, иначе текущая ветка cwd (часто основной
    checkout, поэтому помечается branchSource: git)."""
    if head:
        return head, "command"
    ref = run(["gh", "pr", "view", url, "--json", "headRefName", "-q", ".headRefName"])
    if ref:
        return ref, "github"
    ref = run(["git", "branch", "--show-current"], cwd=cwd if cwd and os.path.isdir(cwd) else None, timeout=0.5)
    return (ref, "git") if ref else (None, None)


def cmd_pr(args, event, tree):
    tool = event.get("tool_input") or {}
    pr = pr_from_bash(tool.get("command"), event.get("tool_response"))
    if not pr:
        return
    url, repo, number, head = pr
    sid, cwd = args["--session"], args.get("--cwd")
    branch, source = branch_of(url, head, cwd)
    decisions.append_locked(args["--log"], {
        "at": decisions.now_iso(), "sessionId": sid, "headId": tree.head_of(sid),
        "project": decisions.project_of(cwd), "cwd": cwd, "branch": branch, "branchSource": source,
        "repo": repo, "number": number, "url": url, "toolUseId": event.get("tool_use_id"), "source": "hook",
    })


def cmd_msg(args, event, tree):
    if event.get("agent_id"):
        return
    tool = event.get("tool_input") or {}
    message = tool.get("message")
    res = event.get("tool_response")
    # Отказ (нет success: true) и чистая подписка notify_when_idle без текста — не письмо.
    if not isinstance(message, str) or not message.strip() or not isinstance(res, dict) or res.get("success") is not True:
        return
    sid, to = args["--session"], tool.get("to")
    head = tree.is_head_address(sid, to)
    if head:
        direction, target = "up", head
    else:
        target = tree.child_address(sid, to)
        if not target:
            return
        direction = "down"
    decisions.append_locked(args["--log"], {
        "at": decisions.now_iso(), "sessionId": sid, "toolUseId": event.get("tool_use_id"),
        "fromId": sid, "toId": target, "dir": direction,
        "questions": bool(choices.questions(message)) if direction == "up" else False, "source": "hook",
    })


COMMANDS = {"pr": cmd_pr, "msg": cmd_msg}


def main(argv):
    import json
    if not argv or argv[0] not in COMMANDS:
        return
    args = dict(zip(argv[1::2], argv[2::2]))
    if not args.get("--log") or not decisions.UUID.match(args.get("--session") or ""):
        return
    home = os.path.expanduser("~")
    tree = decisions.Tree(args.get("--children") or os.path.join(home, ".ccfzf", "children"),
                          args.get("--heads") or os.path.join(home, ".ccfzf", "heads"),
                          args.get("--sessions") or os.path.join(home, ".claude", "sessions"))
    event = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace"))
    if isinstance(event, dict):
        COMMANDS[argv[0]](args, event, tree)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception:  # noqa: BLE001 — журнал не роняет ход
        pass
