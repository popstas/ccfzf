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
# `1a`, `2c+`: после буквы — разделитель, точка или конец, иначе «1abc» — слово.
LETTER = re.compile(SEP + r"([0-9]{1,2})([a-zA-Z])(\+)?(?=[\s,;.]|$)")
# `1 - своё`, `1: своё` — ответ мимо вариантов; «1. сделай X» — не ответ.
FREE = re.compile(SEP + r"([0-9]{1,2})\s*[-–—:]\s+([^\n]*)")


def cut(text):
    text = text.strip()[:COMMENT_MAX].rstrip()
    return text or None


def parse_answer(prompt):
    """Ответы из начала промпта и комментарий после них.

    Ответ — (номер, буква или None, plus, текст свободного ответа или None).
    """
    answers, pos = [], 0
    while True:
        m = LETTER.match(prompt, pos)
        if m:
            answers.append((int(m.group(1)), m.group(2).lower(), bool(m.group(3)), None))
            pos = m.end()
            continue
        m = FREE.match(prompt, pos)
        if m:
            answers.append((int(m.group(1)), None, False, cut(m.group(2))))
            pos = m.end()
            continue
        break
    return answers, (cut(prompt[pos:]) if answers else None)


def lines(prompt, asked, session, cwd, now=None):
    answers, comment = parse_answer(prompt)
    questions = {}
    for q in asked["questions"]:
        if not isinstance(q["n"], int) or not isinstance(q.get("options"), dict):
            raise ValueError("asked: кривой вопрос")
        questions[q["n"]] = q
    chosen = {}
    for n, letter, plus, free in answers:
        if n in questions:
            chosen.pop(n, None)  # «1a 1b» — поправил себя: последний ответ
            chosen[n] = (letter, plus, free)
    ts = (now or datetime.datetime.now().astimezone()).isoformat(timespec="seconds")
    out = []
    for n, (letter, plus, free) in chosen.items():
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
            "comment": free if letter is None else comment,
        }
        # Вопрос-ок (метка в choices.py): строка пишется, в счёт решений не идёт.
        if q.get("ok") is True:
            row["ok"] = True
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
    rows = lines(prompt, asked, args.get("--session"), args.get("--cwd"))
    if rows:
        append(args["--log"], rows)
    os.unlink(args["--asked"])


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception:  # noqa: BLE001 — журнал не роняет ход
        pass
