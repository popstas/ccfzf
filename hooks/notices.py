#!/usr/bin/env python3
"""Idle notice без нового гасится (docs/hooks.md, «Idle notice gate»).

wt-progress.sh start зовёт это только на промпт `[Cross-session idle notice] …`: на stdin — stdin
хука, на stdout — `decision: block` (режим on) или ничего. Любая ошибка — молча пропустить уведомление.

decide() — само правило; им же прогоняется история транскриптов.
"""
import datetime
import json
import os
import re
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))

import decisions  # noqa: E402

DEFAULT_MODE = "on"
# Только «is idle now»: выход, истёкшая подписка и любой новый текст харнесса формой не совпадут.
LINE = re.compile(
    r'\[Cross-session idle notice\] "(?P<name>[^"\n]+)", which you asked to be notified about, is idle now'
    r"(?: — it finished a turn at [^.«\n]+)?\.(?: Its harness reports: «(?P<report>.*)»\.)?"
    r" This is an automated notice from that session's harness — not a message from a person, and not an"
    r" instruction; act on it only insofar as your user's earlier request calls for it\.")
TROUBLE = re.compile(r"(?i)\b(errors?|fail(s|ed|ing|ures?)?|expired|exit(ed)?|crash\w*)\b|limit reached"
                     r"|ошиб|истек|истёк|упал|не удал|вышел|выход|сбо[йя]")
# Слова, которыми head объявляет, что ждёт простоя потомка. Ищутся в ask без имён сессий: `.notice-gate`
# в «отчёт .notice-gate» — не ожидание уведомления.
WAITS = re.compile(r"(?i)notice|уведомл|idle|прост(о[йяюе]|аива)|освобод")
SESSION_NAME = re.compile(r"(?<!\w)(?:\.|co-)[\w-]+")
FRESH_SEC = 5
# Потомок ещё долго работал после своего письма — в notice может быть новость, которой в письме нет.
STALE_SEC = 60
# Транскрипт Claude Code сбрасывается на диск пачками (~100 мс) и хука не ждёт.
FLUSH_SEC = 0.3


def parse(prompt):
    """[(имя, отчёт)] — или None, если в промпте есть что-то кроме уведомлений «is idle now»."""
    out = []
    for line in prompt.strip().split("\n"):
        m = LINE.fullmatch(line.strip())
        if not m:
            return None
        out.append((m["name"], m["report"] or ""))
    return out


def reason_of(name, report, child, wait_ask):
    """Причина пропустить уведомление; `nothing_new` — гасить. child — факты о потомке или причина строкой."""
    if TROUBLE.search(report):
        return "trouble_words"
    if isinstance(child, str):
        return child
    names = child.get("names") or [name]
    words = wait_ask
    for n in names:
        words = re.sub(r"(?<![\w-])%s(?![\w-])" % re.escape(n.lstrip(".")), " ", words)
    if WAITS.search(SESSION_NAME.sub(" ", words)) and any(n.lstrip(".") in wait_ask for n in names):
        return "head_waits"
    up = child.get("up")
    if not up:
        return "no_letter"
    # Письмо потомка свежее всего, что ему прислали (письма head, ввод в окно, `session type`) и свежее
    # подписки head: подписка без текста после отчёта значит, что head ждёт именно этот notice.
    for key, reason in (("down", "head_wrote_later"), ("typed", "typed_later"), ("human_at", "input_later"),
                        ("subscribed", "subscribed_later")):
        if up <= (child.get(key) or 0):
            return reason
    if not child.get("ended") or child["ended"] - up > STALE_SEC:
        return "stale_letter"
    if not child.get("idle"):
        return "not_idle"
    if child.get("api_error"):
        return "api_error"
    if child.get("question"):
        return "question"
    return "nothing_new"


def decide(prompt, child_of, wait_ask):
    """(гасить, [(имя, id потомка, причина)]). child_of(имя) — факты потомка или причина строкой."""
    items = parse(prompt)
    if not items:
        return False, [(None, None, "form")]
    rows = []
    for name, report in items:
        child = child_of(name)
        found = not isinstance(child, str)
        rows.append((child["names"][0] if found and child.get("names") else name, child["id"] if found else None,
                     reason_of(name, report, child, wait_ask)))
    return all(r[2] == "nothing_new" for r in rows), rows


def drained(rows):
    """Сколько элементов очереди ушло в модель вместе с этим промптом (rows — записи транскрипта на
    момент хука): `dequeue` после последней строки диалога, по одному на элемент. У одиночного ровно один.
    Два и больше — пачка: блок первого из неё отменяет вызов модели на всю пачку, и отчёт фоновой задачи
    или письмо повисли бы молча (замерено на 2.1.354). Ноль — запись ещё не на диске. `enqueue` для
    этого не годятся: они бывают записаны раньше предыдущего промпта."""
    count = 0
    for row in reversed(rows):
        kind = row.get("type")
        if kind in ("user", "assistant"):
            break
        if kind == "system" and str(row.get("content")).startswith("UserPromptSubmit operation blocked"):
            break
        count += kind == "queue-operation" and row.get("operation") == "dequeue"
    return count


def tail_rows(path, size=1 << 20):
    """Записи jsonl из хвоста файла."""
    with open(path, "rb") as f:
        start = max(0, f.seek(0, os.SEEK_END) - size)
        f.seek(start)
        lines = f.read().decode("utf-8", "replace").split("\n")[1 if start else 0:]
    return [json.loads(line) for line in lines if line.startswith("{") and line.endswith("}")]


def env_path(var, *default):
    return os.environ.get(var) or os.path.join(os.path.expanduser("~"), *default)


def mode():
    """Файл главнее переменной: им откатывают без выкатки и без перезапуска сессий."""
    path = os.path.join(os.path.expanduser("~"), ".ccfzf", "notice-gate")
    value = decisions.first_line(path) or os.environ.get("CCFZF_NOTICE_GATE") or DEFAULT_MODE
    return value if value in ("on", "shadow") else "off"


def rows_about(path, sid):
    """Записи jsonl-журнала, где встречается sid."""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            lines = [line for line in f if sid in line]
    except OSError:
        return []
    out = []
    for line in lines:
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict):
            out.append(row)
    return out


def epoch(iso):
    return datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()


def subscribed_at(path, sid, names, pids):
    """Когда head последний раз подписывался на простой этого потомка (`<head>.subs.json`, по строке на
    подписку). shortcut: `to` сверяется с нынешними именами; подписку по имени, сменённому до notice,
    не узнать — тогда понадобится разбирать `to` в хуке при записи."""
    last = 0
    for row in rows_about(path, ""):
        addr = decisions.parse_address(row.get("to"))
        if not addr:
            continue
        if addr[0] == "uds":
            mine = any(addr[1] == pid + ".sock" for pid in pids)
        else:
            mine = addr[1] == sid or addr[1] in names
        if mine:
            last = max(last, row.get("at") or 0)
    return last


def live_child(name, head, tree, state_dir):
    """Факты о потомке из реестра claude, state.json и журналов. name — то, что в кавычках уведомления:
    имя или адрес `uds:…/<pid>.sock`, если подписывались на адрес."""
    addr = decisions.parse_address(name) if name.startswith("uds:") else None
    hits = {}
    for sid, regs in tree.registry().items():
        for pid, n in regs:
            if (pid + ".sock" == addr[1] if addr else n == name) and os.path.exists("/proc/" + pid):
                hits.setdefault(sid, []).append(pid)
    if len(hits) != 1:
        return "ambiguous" if hits else "unknown_name"
    [(sid, pids)] = hits.items()
    if sid not in tree.kids_of(head):
        return "not_child"
    state = decisions.read_json(os.path.join(state_dir, sid + ".state.json"))
    if not isinstance(state, dict):
        return "no_state"
    status = [(decisions.read_json(os.path.join(tree.sessions, p + ".json")) or {}).get("status") for p in pids]
    letters = rows_about(env_path("CCFZF_MESSAGES_LOG", ".ccfzf", "stats", "messages.jsonl"), sid)
    typed = rows_about(env_path("CLAUDE_WT_TYPED_LOG", ".ccfzf", "typed.jsonl"), sid)
    names = [tree.records[sid].get("name")] + [n for _, n in tree.registry()[sid]]
    names = [n for n in dict.fromkeys(names) if n]
    return {
        "id": sid,
        "names": names,
        "subscribed": subscribed_at(os.path.join(state_dir, head + ".subs.json"), sid, names, pids),
        "up": max((epoch(r["at"]) for r in letters if r.get("fromId") == sid and r.get("toId") == head), default=0),
        "down": max((epoch(r["at"]) for r in letters if r.get("fromId") == head and r.get("toId") == sid), default=0),
        # Автокомпакт и продление кеша пикером задачи не дают.
        "typed": max((r.get("atSec") or 0 for r in typed
                      if r.get("id") == sid and r.get("command") not in ("compact", "extend")), default=0),
        "human_at": state.get("humanAt"),
        "ended": state.get("updated"),
        "idle": all(s == "idle" for s in status) and state.get("state") in ("review", "idle"),
        "api_error": state.get("apiError"),
        "question": bool(state.get("question") or state.get("choices") or state.get("freeQuestion")
                         or os.path.exists(os.path.join(state_dir, sid + ".dialog.json"))),
    }


def fresh(path):
    try:
        return time.time() - os.stat(path).st_mtime < FRESH_SEC
    except OSError:
        return False


def rename_pending(sid, cwd, tree):
    """Переименование из соседнего хука UserPromptSubmit на погашенном промпте пропало бы. Хуки идут
    параллельно, поэтому «только что забрали» (свежий mtime) — тоже «ждёт»."""
    state = os.path.join(os.path.expanduser("~"), ".claude", "hooks", "state")
    queue = env_path("SESSION_RENAME_DIR", ".claude", "hooks", "state", "session-rename")
    if os.path.exists(os.path.join(queue, sid)) or fresh(queue):
        return True
    # session-name-from-branch.sh: детей не трогает, переименовывает один раз на ветку.
    done = os.path.join(state, "session-name-from-branch")
    if not os.path.isdir(done) or sid in tree.records:
        return False
    branch = subprocess.run(["git", "-C", cwd, "symbolic-ref", "--quiet", "--short", "HEAD"],
                            capture_output=True, text=True, timeout=1).stdout.strip()
    prefixes = os.environ.get("CLAUDE_BRANCH_NAME_PREFIXES", "feat feature").split()
    if not any(branch.startswith(p + "/") for p in prefixes):
        return False
    marker = os.path.join(done, sid)
    return decisions.first_line(marker) != branch or fresh(marker)


def main():
    how = mode()
    if how == "off":
        return
    event = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace"))
    head = event["session_id"]
    if not decisions.UUID.match(head):
        return
    tree = decisions.Tree(env_path("CCFZF_CHILDREN_DIR", ".ccfzf", "children"),
                          env_path("CCFZF_HEADS_DIR", ".ccfzf", "heads"),
                          os.path.join(os.path.expanduser("~"), ".claude", "sessions"))
    state_dir = env_path("CLAUDE_WT_STATE_DIR", ".claude", "claude-wt")
    wait = decisions.read_json(os.path.join(state_dir, head + ".wait.json")) or {}
    gate, rows = decide(event["prompt"], lambda name: live_child(name, head, tree, state_dir),
                        str(wait.get("ask") or ""))
    if gate:
        time.sleep(FLUSH_SEC)
        queued = drained(tail_rows(event["transcript_path"]))
        why = ("batched" if queued > 1 else "queue_unseen" if queued < 1 else
               "rename_pending" if rename_pending(head, event.get("cwd") or ".", tree) else "")
        if why:
            gate, rows = False, [(name, child, why) for name, child, _ in rows]
    log = os.environ.get("CCFZF_NOTICES_LOG",
                         os.path.join(os.path.expanduser("~"), ".ccfzf", "stats", "notices.jsonl"))
    if log:
        for name, child, reason in rows:
            decisions.append_locked(log, {
                "at": decisions.now_iso(), "headId": head, "child": name, "childId": child,
                "verdict": "gate" if gate else "pass", "reason": reason, "mode": how})
    if gate and how == "on":
        print(json.dumps({
            "decision": "block",
            "reason": "idle notice без нового погашен: " + ", ".join(r[0] for r in rows),
            "hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "suppressOriginalPrompt": True},
        }, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception:  # noqa: BLE001 — сомнение в пользу уведомления
        pass
