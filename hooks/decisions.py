#!/usr/bin/env python3
"""Журнал решений ~/.ccfzf/decisions/decisions.jsonl — части, которые пишет хук.

wt-progress.sh зовёт его только на редких событиях, остальное отсекает
встроенными проверками bash (docs/hooks.md, «Decisions journal»):

    decisions.py up --session <id> --cwd <cwd>  < hook stdin (JSON PreToolUse)
        SendMessage своему head с пронумерованными вопросами: строка `kind: up`
        от имени отправителя, вопросы — в `<dir>/up/<id>.json` до ответа head.
    decisions.py answer --session <id> --cwd <cwd> [--asked <f>]  < промпт
        ход от своего head (`<cross-session-message …>`): ответы вида `1a`,
        `вопрос 2 - a` по всему тексту сверяются с ждущими вопросами (или с
        `--asked`, вопросами финального ответа); строка `kind: answer` от имени
        head — решил он, ребёнок в `childId`.
    decisions.py veto --session <id> --cwd <cwd>  < промпт
        промпт человека «вето [NNNN]»: строка `kind: veto`, `by: stas`.

Каталоги — `--children`, `--heads`, `--sessions`, журнал — `--log` (хук
передаёт свои, тесты — копии). Одна строка — одна запись O_APPEND. Ошибки
молчат: ход важнее журнала (тот же уговор, что у divergence.py).

`python3 -I` не кладёт каталог скрипта в sys.path, поэтому соседей (choices,
divergence) он добавляет сам.
"""
import datetime
import hashlib
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))

import choices  # noqa: E402
import divergence  # noqa: E402

UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
# Ждущие ответа вопросы старше — не ответ на них: head ответил другим путём
# (Стасу в окне, текстом), а поздний `1a` относится уже к другим вопросам.
PENDING_TTL = 2 * 86400
TEXT_MAX = 120
DEPTH = 16

# Ответ внутри прозы head: «head: 1a - …», «Решения: 1a и 2a», «3a, 4a и 5a».
# Слева не буква/цифра и не часть пути или хеша, справа не буква/цифра/дефис:
# «4df3a67», «#1a», «v1a-2» — не ответы.
TOKEN = re.compile(r"(?<![\w/.#-])(\d{1,2})([a-z])(?![\w-])")
# «вопрос 2 - a», «на твой вопрос 1 (решение head): вариант a)».
QUESTION_WORD = re.compile(
    r"(?i)вопрос\w*\s*(\d{1,2})(?:\s*[-—–:,]\s*|(?:(?!вопрос)[^\n]){0,60}?вариант\s*)([a-z])(?![\w])")
# «на 1 — a, решаю сам», «по 2: b».
PREPOSITION = re.compile(r"(?i)(?<!\w)(?:на|по)\s+(\d{1,2})\s*[-—–:]\s*([a-z])(?![\w])")
# Head пересылает решение Стаса («Решения Стаса 02.12: 1a», «Стас глянул пикер («1a»)»): не
# решение head. Ищется в строке перед самим ответом: «3a - решил сам, 1 и 2 ушли Стасу» - решение head.
RELAY = re.compile(r"(?i)(?<!\w)(?:(?:решени[ея]|ок|ответ[ыа]?|выбор)\s+стаса|стас)(?!\w)")
VETO = re.compile(r"^\s*вето(?:\s+(\d{1,4}))?(?:\s|$)", re.I)
WRAPPER = re.compile(r"^\s*<cross-session-message[^>]*>\s*")


def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def first_line(path):
    try:
        with open(path, encoding="utf-8") as f:
            return f.readline().strip()
    except OSError:
        return None


def project_of(cwd):
    """Basename основного репо: тот же алгоритм, что projectOf в cli/lib/stats.mjs."""
    start = os.path.abspath(cwd or ".")
    if not os.path.isdir(start):
        return os.path.basename(start)
    d = start
    while True:
        dotgit = os.path.join(d, ".git")
        if os.path.isdir(dotgit):
            if os.path.isfile(os.path.join(dotgit, "HEAD")):
                return os.path.basename(d) or os.path.basename(start)
        elif os.path.isfile(dotgit):
            line = first_line(dotgit) or ""
            if not line.startswith("gitdir:"):
                return os.path.basename(d)
            gitdir = os.path.normpath(os.path.join(d, line[len("gitdir:"):].strip()))
            if not os.path.isdir(gitdir):
                return os.path.basename(d)
            common = first_line(os.path.join(gitdir, "commondir"))
            if not common:
                return os.path.basename(d)
            shared = os.path.normpath(os.path.join(gitdir, common))
            if os.path.basename(shared) != ".git":
                return os.path.basename(d)
            return os.path.basename(os.path.dirname(shared))
        parent = os.path.dirname(d)
        if parent == d:
            return os.path.basename(start)
        d = parent


class Tree:
    """Записи детей (~/.ccfzf/children), метки head и реестр процессов Claude Code."""

    def __init__(self, children, heads, sessions):
        self.heads = heads
        self.sessions = sessions
        self.records = {}
        self.has_kids = set()
        try:
            names = os.listdir(children)
        except OSError:
            names = []
        for name in names:
            if not name.endswith(".json"):
                continue
            rec = read_json(os.path.join(children, name))
            if not isinstance(rec, dict) or not isinstance(rec.get("sessionId"), str):
                continue
            self.records[rec["sessionId"]] = rec
            if isinstance(rec.get("headId"), str) and rec["headId"]:
                self.has_kids.add(rec["headId"])
        self._registry = None

    def head_of(self, sid):
        h = (self.records.get(sid) or {}).get("headId")
        return h if isinstance(h, str) and h else None

    def root_of(self, sid):
        cur = sid
        for _ in range(DEPTH):
            h = self.head_of(cur)
            if not h or h == sid:
                return cur
            cur = h
        return cur

    def registry(self):
        """sessionId → (pid, имя) по ~/.claude/sessions/<pid>.json."""
        if self._registry is None:
            self._registry = {}
            try:
                names = os.listdir(self.sessions)
            except OSError:
                names = []
            for name in names:
                if not name.endswith(".json"):
                    continue
                rec = read_json(os.path.join(self.sessions, name))
                if isinstance(rec, dict) and isinstance(rec.get("sessionId"), str):
                    self._registry[rec["sessionId"]] = (name[:-len(".json")], rec.get("name"))
        return self._registry

    def name_of(self, sid):
        name = (self.records.get(sid) or {}).get("name")
        if isinstance(name, str) and name:
            return name
        return self.registry().get(sid, (None, None))[1]

    def role_of(self, sid):
        """coord — имя `co-*`; head — есть дети или метка head; иначе executor."""
        name = self.name_of(sid)
        if isinstance(name, str) and name.startswith("co-"):
            return "coord"
        if sid in self.has_kids or os.path.isfile(os.path.join(self.heads, sid + ".json")):
            return "head"
        return "executor"

    def row(self, sid, cwd, kind, n, by=None, **extra):
        head = self.head_of(sid)
        out = {
            "at": now_iso(), "sessionId": sid, "headId": head,
            "rootHead": self.root_of(sid), "project": project_of(cwd), "cwd": cwd,
            "by": by or self.role_of(sid), "kind": kind, "n": n, "source": "hook",
        }
        out.update(extra)
        return out

    def is_head_address(self, sid, to):
        """`to` у SendMessage называет своего head: имя (с ` [ref]`) или его сокет."""
        head = self.head_of(sid)
        if not head or not isinstance(to, str) or not to.strip():
            return None
        to = to.strip()
        pid, name = self.registry().get(head, (None, None))
        if to.startswith("uds:"):
            sock = to.rsplit("/", 1)[-1]
            return head if pid and sock == pid + ".sock" else None
        bare = re.sub(r"\s+\[[^\]]*\]$", "", to)
        names = {n for n in (name, (self.records.get(head) or {}).get("name"),
                             (read_json(os.path.join(self.heads, head + ".json")) or {}).get("name"))
                 if isinstance(n, str) and n}
        return head if bare in names or to == head else None


def append(path, row):
    """Строка одной записью с O_APPEND: параллельные сессии не рвут её."""
    data = (json.dumps(row, ensure_ascii=False) + "\n").encode("utf-8")
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        os.write(fd, data)
    finally:
        os.close(fd)


def write_atomic(path, data):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, path)


def pending_path(log, sid):
    return os.path.join(os.path.dirname(log) or ".", "up", sid + ".json")


def brief(q):
    out = {"n": q["n"], "text": (q.get("text") or "")[:TEXT_MAX], "recommended": q.get("recommended")}
    if q.get("ok") is True:
        out["ok"] = True
    return out


def cmd_up(args, stdin, tree):
    event = json.loads(stdin)
    tool = event.get("tool_input") or {}
    message = tool.get("message")
    if not isinstance(message, str):
        return
    head = tree.is_head_address(args["--session"], tool.get("to"))
    if not head:
        return
    qs = choices.questions(message)
    if not qs:
        return
    sid, log = args["--session"], args["--log"]
    digest = hashlib.sha1(json.dumps(
        [[q["n"], q["text"], sorted(q["options"])] for q in qs], ensure_ascii=False).encode("utf-8")).hexdigest()[:16]
    pend = pending_path(log, sid)
    prev = read_json(pend)
    # Та же пачка вопросов второй раз (напоминание head) — не новые вопросы вверх.
    if isinstance(prev, dict) and prev.get("digest") == digest and time.time() - prev.get("at", 0) < PENDING_TTL:
        return
    ok = sum(1 for q in qs if q.get("ok") is True)
    write_atomic(pend, {"id": digest, "digest": digest, "to": head, "at": time.time(), "questions": qs})
    append(log, tree.row(sid, args.get("--cwd"), "up", len(qs) - ok, ok=ok, to=head,
                         askedId=digest, questions=[brief(q) for q in qs]))


def find_answers(body, questions):
    """{номер: (буква, переслано ли от Стаса)} — первые упоминания, только варианты вопросов."""
    found = {}
    for line in body.splitlines():
        hits = sorted((m.start(), m.group(1), m.group(2))
                      for rx in (TOKEN, QUESTION_WORD, PREPOSITION) for m in rx.finditer(line))
        for at, n, letter in hits:
            n = int(n)
            q = questions.get(n)
            if q is None or n in found or letter not in q.get("options", {}):
                continue
            found[n] = (letter, bool(RELAY.search(line[:at])))
    return found


def cmd_answer(args, stdin, tree):
    sid, log = args["--session"], args["--log"]
    answerer = tree.head_of(sid)
    if not answerer:
        return
    body = WRAPPER.sub("", stdin, count=1).split("</cross-session-message>", 1)[0]
    pend = pending_path(log, sid)
    source = read_json(pend)
    fresh = isinstance(source, dict) and time.time() - source.get("at", 0) < PENDING_TTL
    if not fresh:
        if source is not None:
            try:
                os.unlink(pend)
            except OSError:
                pass
        source = read_json(args["--asked"]) if args.get("--asked") else None
        pend = None
    if not isinstance(source, dict) or not isinstance(source.get("questions"), list):
        return
    questions = {q["n"]: q for q in source["questions"]
                 if isinstance(q, dict) and isinstance(q.get("n"), int) and isinstance(q.get("options"), dict)}
    found = find_answers(body, questions)
    if not found:
        return  # ответ не разобран: вопросы ждут следующего хода head
    answers, n, ok, relayed = [], 0, 0, 0
    for num, (letter, relay) in found.items():
        q = questions[num]
        rec = q.get("recommended")
        item = {"n": num, "chosen": letter, "recommended": rec,
                "kind": "norec" if rec is None else ("match" if letter == rec else "diverge")}
        if q.get("ok") is True:
            item["ok"] = True
            ok += 1
        elif relay:
            item["relay"] = True
            relayed += 1
        else:
            n += 1
        answers.append(item)
    append(log, tree.row(answerer, args.get("--cwd"), "answer", n, ok=ok, relayed=relayed,
                         childId=sid, askedId=source.get("id"), answers=answers))
    if pend:
        rest = [q for q in source["questions"] if not (isinstance(q, dict) and q.get("n") in found)]
        if rest:
            write_atomic(pend, {**source, "questions": rest})
        else:
            try:
                os.unlink(pend)
            except OSError:
                pass


def cmd_veto(args, stdin, tree):
    m = VETO.match(stdin)
    if not m:
        return
    sid = args["--session"]
    append(args["--log"], tree.row(sid, args.get("--cwd"), "veto", 1, by="stas", adr=m.group(1)))


COMMANDS = {"up": cmd_up, "answer": cmd_answer, "veto": cmd_veto}


def main(argv):
    if not argv or argv[0] not in COMMANDS:
        return
    args = dict(zip(argv[1::2], argv[2::2]))
    if not args.get("--log") or not UUID.match(args.get("--session") or ""):
        return
    home = os.path.expanduser("~")
    tree = Tree(args.get("--children") or os.path.join(home, ".ccfzf", "children"),
                args.get("--heads") or os.path.join(home, ".ccfzf", "heads"),
                args.get("--sessions") or os.path.join(home, ".claude", "sessions"))
    stdin = sys.stdin.buffer.read().decode("utf-8", "replace")
    COMMANDS[argv[0]](args, stdin, tree)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception:  # noqa: BLE001 — журнал не роняет ход
        pass
