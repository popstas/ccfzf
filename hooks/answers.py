#!/usr/bin/env python3
"""Значимые ответы сессии — `<id>.answers.json` для окна Answer пикера.

`answers.py stop --dir D --session S --transcript T --turn-at N`, последний
текст хода в stdin. Зовёт wt-progress.sh на stop, до записи state.json с
`review`. В файл (до KEEP пунктов, от старых к новым) идут из текстов хода:

- `questions` — последний текст с вопросами (разбор choices.py). Из последнего
  текста хода — с тем же `id`, что `choices` в state.json (из asked.json);
- `marked` — самый длинный текст, если ход помечен `claude-wt mark important`
  (`<id>.mark.json` `{at}`; пометка старше начала хода выбрасывается).

Ход в транскрипте — записи после последнего `promptId` чужого хода: `turnAt`
state.json для этого не годится (ход от task-notification его не двигает, а
вставка посреди хода двигает вперёд). `--turn-at` — запасной, когда promptId в
прочитанном хвосте нет.
"""
import argparse
import datetime
import json
import os
import sys
import time
import uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # -I его не добавляет
import choices  # noqa: E402

KEEP = 10
# shortcut: читается не больше 8 МБ с конца; у хода длиннее тексты из начала
# потеряются — поднять, если такое встретится.
TAIL_MAX = 8 << 20
CHUNK = 1 << 18


def lines_from_tail(path):
    """Строки файла с конца, не дальше TAIL_MAX байт."""
    with open(path, "rb") as fh:
        pos = end = fh.seek(0, os.SEEK_END)
        rest = b""
        while pos > 0 and end - pos < TAIL_MAX:
            size = min(CHUNK, pos)
            pos -= size
            fh.seek(pos)
            parts = (fh.read(size) + rest).split(b"\n")
            rest = parts[0]
            yield from reversed(parts[1:])
        if pos == 0:
            yield rest


def epoch(stamp):
    try:
        return datetime.datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return 0


def text_of(message):
    content = message.get("content")
    if not isinstance(content, list):
        return ""
    return "\n".join(c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text").strip()


def read_turn(path, turn_at):
    """`(тексты, начало)`: [(id сообщения, текст, at)] хода по порядку и время
    его первой записи — None, если граница по promptId не найдена."""
    texts, pending = [], []  # с конца; pending — старше последней своей user-записи
    prompt_id, start, bounded = None, None, False
    for line in lines_from_tail(path):
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict) or row.get("isSidechain") or row.get("type") not in ("user", "assistant"):
            continue
        at = epoch(row.get("timestamp"))
        if row["type"] == "user":
            pid = row.get("promptId")
            if not pid:
                continue
            if prompt_id not in (None, pid):
                bounded = True
                break
            prompt_id, start = pid, at or start
            texts += pending
            pending = []
            continue
        message = row.get("message")
        if not isinstance(message, dict) or row.get("isApiErrorMessage"):
            continue
        text = text_of(message)
        if text:
            (texts if prompt_id is None else pending).append((message.get("id"), text, at))
    else:
        bounded = prompt_id is not None and os.path.getsize(path) <= TAIL_MAX
        if not bounded:  # начало хода за пределом чтения
            texts += [t for t in pending if t[2] >= turn_at]
    if prompt_id is None:  # promptId не встретился: ход начинается с turnAt
        texts = [t for t in texts if t[2] >= turn_at]
    merged = []
    for mid, text, at in reversed(texts):
        if mid and merged and merged[-1][0] == mid:
            merged[-1] = (mid, merged[-1][1] + "\n" + text, at)
        else:
            merged.append((mid, text, at))
    return [(text, at) for _, text, at in merged], start if bounded else None


def read_json(path):
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def take_mark(path):
    """`at` пометки или None; файл забирается в любом случае."""
    at = read_json(path).get("at")
    try:
        os.unlink(path)
    except OSError:
        pass
    return at if isinstance(at, (int, float)) else None


def turn_items(texts, final, marked, asked):
    """Пункты хода; `final` — тексты кончаются ответом из stdin."""
    items, questions_text = [], None
    for i in range(len(texts) - 1, -1, -1):
        text, at = texts[i]
        full = choices.analyze(text, uuid.uuid4().hex)[1]
        if not full:
            continue
        if final and i == len(texts) - 1:
            full["id"] = read_json(asked).get("id") or full["id"]
        items.append({"id": full.pop("id"), "at": int(at), "kind": "questions", **full})
        questions_text = text
        break
    if marked and texts:
        text, at = max(reversed(texts), key=lambda t: len(t[0]))
        if text != questions_text:
            items.append({"id": uuid.uuid4().hex, "at": int(at), "kind": "marked", "text": choices.limited(text)})
    return sorted(items, key=lambda item: item["at"])


def stop(args, last):
    base = os.path.join(args.dir, args.session)
    try:
        texts, start = read_turn(args.transcript, args.turn_at)
    except OSError:
        texts, start = [], None
    if last:
        now = time.time()
        if texts and texts[-1][0] == last:
            texts.pop()
        texts.append((last, now))
    mark = take_mark(base + ".mark.json")
    marked = mark is not None and mark >= int(start or args.turn_at)
    new = turn_items(texts, bool(last), marked, base + ".asked.json")
    if not new:
        return
    kinds = {item["kind"] for item in new}
    old = read_json(base + ".answers.json").get("items")
    # Второй stop того же хода (Stop-хук вернул его в работу) заменяет свой пункт.
    old = [i for i in (old if isinstance(old, list) else []) if isinstance(i, dict)
           and not (start and i.get("kind") in kinds and i.get("at", 0) > start)]
    choices.write_atomic(base + ".answers.json", {"items": (old + new)[-KEEP:]})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("event", choices=["stop"])
    parser.add_argument("--dir", required=True)
    parser.add_argument("--session", required=True)
    parser.add_argument("--transcript", required=True)
    parser.add_argument("--turn-at", type=int, default=0)
    stop(parser.parse_args(), sys.stdin.buffer.read().decode("utf-8", "replace").strip())
