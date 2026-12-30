#!/usr/bin/env python3
"""Журнал расхождений: какой вариант человек выбрал против рекомендованного.

Запускает wt-progress.sh на start хода человека, только если есть
`<id>.asked.json` (вопросы прошлого ответа, choices.py --asked) и промпт
начинается с цифры. Ответ вида `1a 2c+` сверяется с этими вопросами, и в
журнал (JSONL, append-only) идёт строка на каждый отвеченный вопрос —
совпадения тоже, иначе не из чего считать долю расхождений.

    divergence.py --prompt-file <f|-> --asked <f> --session <id> --cwd <cwd> --log <f>

`kind`: `match` — выбран рекомендованный, `diverge` — другая буква, `norec` —
рекомендации не было, `free` — номер без буквы («1 - своё»), текст в `comment`.
В строке `askedAt` — время файла `--asked` (секунды: последний повтор вопроса), по нему
away.py считает, сколько ждали; `snoozed: true` — сессию откладывали, пока ждали ответа
(hints/snoozed.json от claude-wt-bot: `seen` не раньше `askedAt`).
Буква и ниже `1 - своё` на тот же номер (окно Answer пикера) — вариант вместе со
своим текстом: `plus`, текст в `comment`. Свой текст на заданный вопрос может
быть в несколько строк, см. `own_end`.
`1a!` (Shift в окне Answer) — «такой вопрос агент должен был решить сам»:
в строке `auto: true`, у непомеченных поля нет.
После записи `--asked` удаляется: второй ответ на те же вопросы не пишется.
Хук удаляет его и сам; ошибки здесь молчат — ход важнее журнала.
"""
import datetime
import json
import os
import re
import sys

COMMENT_MAX = 500
SEP = r"[\s,;]*"
# `1a`, `2c+`, `1a!`, `1a!+`: после буквы и меток (каждая не больше раза, в любом
# порядке) — разделитель, точка или конец, иначе «1abc» — слово.
LETTER = re.compile(SEP + r"([0-9]{1,3})([a-zA-Z])(\+!?|!\+?)?(?=[\s,;.]|$)")
# `1 - своё`, `1: своё` — ответ мимо вариантов; «1. сделай X» — не ответ.
FREE = re.compile(SEP + r"([0-9]{1,3})\s*[-–—:]\s+([^\n]*)")
NEXT_FREE = re.compile(r"\s*([0-9]{1,3})\s*[-–—:]\s")


def cut(text):
    text = text.strip()[:COMMENT_MAX].rstrip()
    return text or None


def ends_own(line, asked):
    """Строка, на которой свой текст кончился: пустая, `N - …` или `Na …`."""
    if not line.strip():
        return True
    m = NEXT_FREE.match(line) or LETTER.match(line)
    return bool(m) and int(m.group(1)) in asked


def own_end(prompt, pos, asked):
    """Конец своего текста, первая строка которого кончается на `pos`."""
    while pos < len(prompt):
        end = prompt.find("\n", pos + 1)
        if end < 0:
            end = len(prompt)
        if ends_own(prompt[pos + 1:end], asked):
            break
        pos = end
    return pos


def parse_answer(prompt, asked=()):
    """Ответы из начала промпта и комментарий после них.

    Ответ — (номер, буква или None, plus, текст свободного ответа или None, auto).
    """
    answers, pos = [], 0
    while True:
        m = LETTER.match(prompt, pos)
        if m:
            marks = m.group(3) or ""
            answers.append((int(m.group(1)), m.group(2).lower(), "+" in marks, None, "!" in marks))
            pos = m.end()
            continue
        m = FREE.match(prompt, pos)
        if m:
            n, pos = int(m.group(1)), m.end()
            if n in asked:  # чужой номер — как был: одна строка, в журнал не идёт
                pos = own_end(prompt, pos, asked)
            answers.append((n, None, False, cut(prompt[m.start(2):pos]), False))
            continue
        break
    return answers, (cut(prompt[pos:]) if answers else None)


def snoozed_since(session, asked_at):
    """Видел ли claude-wt-bot эту сессию отложенной после вопроса."""
    hints = os.environ.get("CCFZF_HINTS_DIR") or os.path.join(os.path.expanduser("~"), ".ccfzf", "hints")
    try:
        with open(os.path.join(hints, "snoozed.json"), encoding="utf-8") as f:
            return json.load(f)[session]["seen"] >= asked_at
    except (OSError, ValueError, KeyError, TypeError):
        return False


def lines(prompt, asked, session, cwd, now=None, asked_at=None):
    questions = {}
    for q in asked["questions"]:
        if not isinstance(q["n"], int) or not isinstance(q.get("options"), dict):
            raise ValueError("asked: кривой вопрос")
        questions[q["n"]] = q
    answers, comment = parse_answer(prompt, questions)
    chosen = {}
    for n, letter, plus, free, auto in answers:
        if n in questions:
            had = chosen.pop(n, None)  # «1a 1b» — поправил себя: последний ответ
            if letter is None and had and had[0]:
                # `1b` и `1 - текст` — вариант со своим текстом, метка `!` при нём
                letter, plus, auto = had[0], True, had[3]
            chosen[n] = (letter, plus, free, auto)
    ts = (now or datetime.datetime.now().astimezone()).isoformat(timespec="seconds")
    out = []
    for n, (letter, plus, free, auto) in chosen.items():
        q = questions[n]
        rec = q.get("recommended")
        if letter is None:
            kind = "free"
        elif rec is None:
            kind = "norec"
        else:
            kind = "match" if letter == rec else "diverge"
        row = {
            "ts": ts, "session": session, "cwd": cwd, "askedId": asked.get("id"),
            "n": n, "question": q.get("text"), "options": q["options"],
            "recommended": rec, "chosen": letter, "plus": plus, "kind": kind,
            "comment": free if letter is None or free else comment,
        }
        # Вопрос-ок (метка в choices.py): строка пишется, в счёт решений не идёт.
        if q.get("ok") is True:
            row["ok"] = True
        if auto:
            row["auto"] = True
        if asked_at is not None:
            row["askedAt"] = asked_at
            if snoozed_since(session, asked_at):
                row["snoozed"] = True
        out.append(row)
    return out


def append(path, rows):
    """Все строки одной записью с O_APPEND: параллельные сессии не рвут их."""
    data = "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows).encode("utf-8")
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        os.write(fd, data)
    finally:
        os.close(fd)


def main(argv):
    args = dict(zip(argv[::2], argv[1::2]))
    src = args["--prompt-file"]
    if src == "-":
        prompt = sys.stdin.buffer.read().decode("utf-8", "replace")
    else:
        with open(src, encoding="utf-8", errors="replace") as f:
            prompt = f.read()
    with open(args["--asked"], encoding="utf-8") as f:
        asked = json.load(f)
        asked_at = int(os.fstat(f.fileno()).st_mtime)
    rows = lines(prompt, asked, args.get("--session"), args.get("--cwd"), asked_at=asked_at)
    if rows:
        append(args["--log"], rows)
    os.unlink(args["--asked"])


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception:  # noqa: BLE001 — журнал не роняет ход
        pass
