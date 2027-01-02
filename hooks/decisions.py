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
        промпт человека «вето [NNNN]»: строка `kind: veto`, `by: stas`;
        «вето K<N>» — вето ответа консультанта head-session: `of: consultant`, `k: N`.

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
# Слева не буква/цифра и не часть пути или хеша, справа не буква/цифра/дефис и не
# продолжение имени файла: «4df3a67», «#1a», «v1a-2», «1a.json», «1a/x» — не ответы;
# «1a.» в конце фразы — ответ.
TOKEN = re.compile(r"(?<![\w/.#-])(\d{1,3})([a-z])(?![\w-]|[./]\w)")
# «вопрос 2 - a», «на твой вопрос 1 (решение head): вариант a)».
QUESTION_WORD = re.compile(
    r"(?i)вопрос\w*\s*(\d{1,3})(?:\s*[-—–:,]\s*|(?:(?!вопрос)[^\n]){0,60}?вариант\s*)([a-z])(?![\w])")
# «на 1 — a, решаю сам», «по 2: b».
PREPOSITION = re.compile(r"(?i)(?<!\w)(?:на|по)\s+(\d{1,3})\s*[-—–:]\s*([a-z])(?![\w])")
# Head пересылает решение Стаса («Решения Стаса 02.12: 1a», «Стас глянул пикер («1a»)»): не
# решение head. Ищется в строке перед самим ответом: «3a - решил сам, 1 и 2 ушли Стасу» - решение head.
RELAY = re.compile(r"(?i)(?<!\w)(?:(?:решени[ея]|ок|ответ[ыа]?|выбор)\s+стаса|стас)(?!\w)")
# «ушло Стасу», «передал Стасу варианты 1a и 1b» — эскалация.
ESCALATION = re.compile(r"(?i)(?<!\w)стасу(?!\w)")
# Граница фразы для эскалации: «…ушло Стасу. 3b - сам» — 3b уже решение head.
SENTENCE = re.compile(r"[.;!?](?=\s)")
VETO = re.compile(r"^\s*вето(?:\s+(\d{1,4}))?(?:\s|$)", re.I)
# K латиницей или кириллицей; дальше может идти текст или знак («вето K3, не то»).
VETO_CONSULTANT = re.compile(r"^\s*вето\s+[kк](\d{1,4})(?!\w)", re.I)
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


def parse_address(to):
    """Адрес SendMessage: ("uds", "<pid>.sock") для сокета, ("name", имя) для имени — хвост ` [ref]`
    отрезается; пусто — None. Общий разбор для decisions.py и outcomes.py."""
    if not isinstance(to, str) or not to.strip():
        return None
    to = to.strip()
    if to.startswith("uds:"):
        return ("uds", to.rsplit("/", 1)[-1])
    return ("name", re.sub(r"\s+\[[^\]]*\]$", "", to))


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
            aid = rec.get("agentId")
            if isinstance(aid, str) and aid:
                self.records[aid] = rec
            if isinstance(rec.get("headId"), str) and rec["headId"]:
                self.has_kids.add(rec["headId"])
        self._registry = None

    def kids_of(self, sid):
        seen, out = set(), []
        for rec in self.records.values():
            if rec.get("headId") != sid:
                continue
            aid = rec.get("agentId")
            kid = aid if isinstance(aid, str) and aid else rec.get("sessionId")
            if isinstance(kid, str) and kid and kid != sid and kid not in seen:
                seen.add(kid)
                out.append(kid)
        return out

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
        """sessionId → [(pid, имя)] по ~/.claude/sessions/<pid>.json: после resume файлов бывает несколько."""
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
                    self._registry.setdefault(rec["sessionId"], []).append((name[:-len(".json")], rec.get("name")))
        return self._registry

    def head_mark(self, sid):
        """Метка head (~/.ccfzf/heads/<id>.json) — только своя: sessionId внутри совпадает."""
        mark = read_json(os.path.join(self.heads, sid + ".json"))
        return mark if isinstance(mark, dict) and mark.get("sessionId") == sid else None

    def name_of(self, sid):
        """Имя: запись ребёнка, метка head, реестр — тот же порядок, что readTree в cli/lib/decisions.mjs."""
        for name in ((self.records.get(sid) or {}).get("name"), (self.head_mark(sid) or {}).get("name")):
            if isinstance(name, str) and name:
                return name
        for _, n in self.registry().get(sid, []):
            if isinstance(n, str) and n:
                return n
        return None

    def role_of(self, sid):
        """coord — имя `co-*`; head — есть дети или метка head; иначе executor."""
        name = self.name_of(sid)
        if isinstance(name, str) and name.startswith("co-"):
            return "coord"
        if sid in self.has_kids or self.head_mark(sid):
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

    def addresses(self, sid, to):
        """`to` у SendMessage называет сессию sid: её сокет по живому реестру ~/.claude/sessions, её имя
        (реестр, запись ребёнка, метка head; хвост ` [ref]` не в счёт) или сам sessionId."""
        addr = parse_address(to)
        if not addr or not sid:
            return False
        live = self.registry().get(sid, [])
        if addr[0] == "uds":
            return any(addr[1] == pid + ".sock" for pid, _ in live)
        names = {n for n in [name for _, name in live] + [
                     (self.records.get(sid) or {}).get("name"), (self.head_mark(sid) or {}).get("name")]
                 if isinstance(n, str) and n}
        return addr[1] in names or to.strip() == sid

    def is_head_address(self, sid, to):
        """`to` у SendMessage называет своего head: имя (с ` [ref]`) или его сокет."""
        head = self.head_of(sid)
        return head if head and self.addresses(head, to) else None

    def child_address(self, sid, to):
        """`to` называет ровно одного ребёнка sid (по записям children): его id; нет или двое — None."""
        hits = [k for k in self.kids_of(sid) if self.addresses(k, to)]
        return hits[0] if len(hits) == 1 else None


def append_locked(path, row):
    """Строка журнала статистики (~/.ccfzf/stats/*.jsonl) под flock на `<журнал>.lock` — тот же файл блокировки,
    что берёт CLI (cli/lib/journal.mjs). Обрыв прошлой записи (нет `\n` в конце) — `\n` перед строкой в том же
    write: новая строка не склеивается с обрывком."""
    import fcntl
    data = (json.dumps(row, ensure_ascii=False) + "\n").encode("utf-8")
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    lock = os.open(path + ".lock", os.O_WRONLY | os.O_CREAT, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        fd = os.open(path, os.O_RDWR | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            size = os.fstat(fd).st_size
            if size and os.pread(fd, 1, size - 1) != b"\n":
                data = b"\n" + data
            view = memoryview(data)
            while view:
                n = os.write(fd, view)
                if n <= 0:
                    raise OSError("short write")
                view = view[n:]
        finally:
            os.close(fd)
    finally:
        os.close(lock)


def write_atomic(path, data):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, path)


class Lock:
    """flock на `<pending>.lock`: send и answer одной сессии не затирают правки друг друга."""

    def __init__(self, path):
        self.path = path + ".lock"
        self.fd = None

    def __enter__(self):
        import fcntl
        os.makedirs(os.path.dirname(self.path) or ".", exist_ok=True)
        self.fd = os.open(self.path, os.O_WRONLY | os.O_CREAT, 0o644)
        fcntl.flock(self.fd, fcntl.LOCK_EX)
        return self

    def __exit__(self, *exc):
        os.close(self.fd)  # закрытие снимает flock


def pending_path(log, sid):
    return os.path.join(os.path.dirname(log) or ".", "up", sid + ".json")


def brief(q):
    out = {"n": q["n"], "text": (q.get("text") or "")[:TEXT_MAX], "recommended": q.get("recommended")}
    if q.get("ok") is True:
        out["ok"] = True
    return out


def valid_pending(data, head):
    """Ждущие вопросы годятся: свежие и отправлены этому head (после head adopt — нет)."""
    return (isinstance(data, dict) and isinstance(data.get("questions"), list) and data.get("to") == head
            and isinstance(data.get("at"), (int, float)) and time.time() - data["at"] < PENDING_TTL)


def _record_up(sid, head, cwd, log, message, tree):
    qs = choices.questions(message)
    if not qs:
        return
    digest = hashlib.sha1(json.dumps(
        [[q["n"], q["text"], q["options"], q.get("recommended"), q.get("ok") is True] for q in qs],
        ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()[:16]
    pend = pending_path(log, sid)
    with Lock(pend):
        prev = read_json(pend)
        prev = prev if valid_pending(prev, head) else None
        # Та же пачка вопросов второй раз (напоминание head) — не новые вопросы вверх.
        if prev and digest in prev.get("digests", []):
            return
        # Новая пачка дополняет ждущие: вопрос с тем же номером заменяется, прочие ждут дальше.
        # У каждого вопроса — id своей пачки: ответ на старый вопрос несёт его askedId.
        numbers = {q["n"] for q in qs}
        kept = [q for q in (prev or {}).get("questions", []) if isinstance(q, dict) and q.get("n") not in numbers]
        write_atomic(pend, {"id": digest, "digests": ((prev or {}).get("digests", []) + [digest])[-20:],
                            "to": head, "at": time.time(),
                            "questions": kept + [{**q, "askedId": digest} for q in qs]})
    ok = sum(1 for q in qs if q.get("ok") is True)
    divergence.append(log, [tree.row(sid, cwd, "up", len(qs) - ok, ok=ok, to=head,
                                     askedId=digest, questions=[brief(q) for q in qs])])


def cmd_up(args, stdin, tree):
    event = json.loads(stdin)
    tool = event.get("tool_input") or {}
    message = tool.get("message")
    if not isinstance(message, str):
        return
    head = tree.is_head_address(args["--session"], tool.get("to"))
    if not head:
        return
    _record_up(args["--session"], head, args.get("--cwd"), args["--log"], message, tree)


def cmd_bus_up(args, stdin, tree):
    """Письмо шины своему head с вопросами (сырой текст письма на stdin, без обёртки tool_input)."""
    sid = args["--session"]
    head = tree.head_of(sid)
    to = args.get("--to")
    if not head or (to and head != to):
        return
    _record_up(sid, head, args.get("--cwd"), args["--log"], stdin, tree)


def find_answers(body, questions):
    """{номер: (буква, переслано ли от Стаса)} — только варианты ждущих вопросов.

    Номер с разными буквами в письме («переслал варианты 1a и 1b») — не ответ.
    «Стасу» перед ответом в той же фразе — эскалация, а не выбор. Строка-заголовок
    «Решение Стаса:» переносит пересылку на строки под ней до пустой строки."""
    found, letters = {}, {}
    carry = False
    for line in body.splitlines():
        if not line.strip():
            carry = False
            continue
        hits = sorted((m.start(), m.group(1), m.group(2))
                      for rx in (TOKEN, QUESTION_WORD, PREPOSITION) for m in rx.finditer(line))
        for at, n, letter in hits:
            n = int(n)
            q = questions.get(n)
            if q is None or letter not in q.get("options", {}):
                continue
            letters.setdefault(n, set()).add(letter)
            prefix = line[:at]
            clause = SENTENCE.split(prefix)[-1]
            if n in found or ESCALATION.search(clause):
                continue
            found[n] = (letter, carry or bool(RELAY.search(prefix)))
        if not hits and RELAY.search(line) and line.rstrip().endswith(":"):
            carry = True
    return {n: v for n, v in found.items() if len(letters.get(n, ())) == 1}


def questions_of(data):
    return [q for q in (data or {}).get("questions", [])
            if isinstance(q, dict) and isinstance(q.get("n"), int) and isinstance(q.get("options"), dict)]


def _record_answer(args, body, tree):
    sid, log = args["--session"], args["--log"]
    answerer = tree.head_of(sid)
    if not answerer:
        return
    pend = pending_path(log, sid)
    with Lock(pend):
        pending = read_json(pend)
        if not valid_pending(pending, answerer):
            if pending is not None:
                try:
                    os.unlink(pend)  # устарели или отправлены прежнему head
                except OSError:
                    pass
            pending = None
        asked = read_json(args["--asked"]) if args.get("--asked") else None
        asked = asked if isinstance(asked, dict) else None
        if pending is None and asked is None:
            return
        # Ждущие (письма вверх) и вопросы финального ответа вместе; номер из письма важнее.
        waiting = [{**q, "askedId": q.get("askedId") or (pending or {}).get("id")} for q in questions_of(pending)]
        numbers = {q["n"] for q in waiting}
        waiting += [{**q, "askedId": asked.get("id")} for q in questions_of(asked) if q["n"] not in numbers]
        questions = {q["n"]: q for q in waiting}
        found = find_answers(body, questions)
        if found:
            answers, n, ok, relayed = [], 0, 0, 0
            for num, (letter, relay) in found.items():
                q = questions[num]
                rec = q.get("recommended")
                item = {"n": num, "chosen": letter, "recommended": rec,
                        "kind": "norec" if rec is None else ("match" if letter == rec else "diverge"),
                        "askedId": q.get("askedId")}
                if q.get("ok") is True:
                    item["ok"] = True
                    ok += 1
                elif relay:
                    item["relay"] = True
                    relayed += 1
                else:
                    n += 1
                answers.append(item)
            divergence.append(log, [tree.row(answerer, args.get("--cwd"), "answer", n, ok=ok, relayed=relayed,
                                             childId=sid, askedId=answers[0]["askedId"], answers=answers)])
        # Неотвеченные ждут следующего хода head (неразобранный ход их не снимает); вопросы
        # финального ответа переходят сюда же — asked.json хук на этом ходе удаляет.
        rest = [q for q in waiting if q["n"] not in found]
        if rest:
            write_atomic(pend, {"id": (pending or asked or {}).get("id"), "digests": (pending or {}).get("digests", []),
                                "to": answerer, "at": (pending or {}).get("at") or time.time(), "questions": rest})
        else:
            try:
                os.unlink(pend)
            except OSError:
                pass


def cmd_answer(args, stdin, tree):
    body = WRAPPER.sub("", stdin, count=1).split("</cross-session-message>", 1)[0]
    _record_answer(args, body, tree)


def cmd_bus_answer(args, stdin, tree):
    """Ответ head ребёнку по шине: на stdin сырой текст письма без `<cross-session-message>`."""
    _record_answer(args, stdin, tree)


def cmd_veto(args, stdin, tree):
    k = VETO_CONSULTANT.match(stdin)
    if k:
        extra = {"of": "consultant", "k": int(k.group(1))}
    else:
        m = VETO.match(stdin)
        if not m:
            return
        extra = {"adr": m.group(1)}
    sid = args["--session"]
    divergence.append(args["--log"], [tree.row(sid, args.get("--cwd"), "veto", 1, by="stas", **extra)])


COMMANDS = {
    "up": cmd_up, "answer": cmd_answer, "veto": cmd_veto,
    "bus-up": cmd_bus_up, "bus-answer": cmd_bus_answer,
}


def tree_of(args):
    """Tree по каталогам из аргументов, без них - по умолчанию."""
    home = os.path.expanduser("~")
    return Tree(args.get("--children") or os.path.join(home, ".ccfzf", "children"),
                args.get("--heads") or os.path.join(home, ".ccfzf", "heads"),
                args.get("--sessions") or os.path.join(home, ".claude", "sessions"))


def main(argv):
    if not argv or argv[0] not in COMMANDS:
        return
    args = dict(zip(argv[1::2], argv[2::2]))
    if not args.get("--log") or not UUID.match(args.get("--session") or ""):
        return
    tree = tree_of(args)
    stdin = sys.stdin.buffer.read().decode("utf-8", "replace")
    COMMANDS[argv[0]](args, stdin, tree)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception:  # noqa: BLE001 — журнал не роняет ход
        pass
