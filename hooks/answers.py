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

`answers.py log --dir D --session S --transcript T` (его зовёт `ccfzf
--answers`) только читает: прошлые ответы из всего транскрипта вместе с
пунктами `<id>.answers.json`, json в stdout.
"""
import argparse
import datetime
import json
import os
import re
import sys
import time
import uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # -I его не добавляет
import away  # noqa: E402
import choices  # noqa: E402
import consult  # noqa: E402

KEEP = 10
# shortcut: читается не больше 8 МБ с конца; у хода длиннее тексты из начала
# потеряются — поднять, если такое встретится.
TAIL_MAX = 8 << 20
CHUNK = 1 << 18
LOG_KEEP = 50
# `msg send … --wait` объявляет то же внешнее ожидание (третья группа). Строки, heredoc и комментарии убирает shell_code.
WAIT_CALL = re.compile(r"claude-wt\s+(?:wait\s+(set|clear)\b([^\n;&|]*)|msg\s+send\b[^\n;&|]*\s(--wait)(?=[\s=]|$))", re.M)
EXTERNAL = re.compile(r"--kind[\s=]+external\b")


def lines_from_tail(path, limit=TAIL_MAX):
    """Строки файла с конца, не дальше limit байт."""
    with open(path, "rb") as fh:
        pos = end = fh.seek(0, os.SEEK_END)
        rest = b""
        while pos > 0 and end - pos < limit:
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
    """`at` пометки; файл забирается в любом случае."""
    at = read_json(path).get("at")
    try:
        os.unlink(path)
    except OSError:
        pass
    return at


def in_turn(mark, start, turn_at):
    """Пометка с `at` = `mark` поставлена в этом ходе."""
    return isinstance(mark, (int, float)) and mark >= int(start or turn_at)


def marked(args):
    """Код 0 — ход помечен. Спрашивает хук, решая `quiet`; файл пометки не трогает."""
    try:
        start = read_turn(args.transcript, args.turn_at)[1]
    except OSError:
        start = None
    mark = read_json(os.path.join(args.dir, args.session + ".mark.json")).get("at")
    return 0 if in_turn(mark, start, args.turn_at) else 1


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
        for item in items:  # вопросы помеченного хода: по этому полю их видит self-closed.json
            item["marked"] = True
        text, at = max(reversed(texts), key=lambda t: len(t[0]))
        if text != questions_text:
            items.append({"id": uuid.uuid4().hex, "at": int(at), "kind": "marked", "text": choices.limited(text)})
    return sorted(items, key=lambda item: item["at"])


def log_turns(path, by_text=False):
    """Ходы с конца: `(начало, записи assistant хода с конца)`. Граница — смена
    promptId; в логе без единого promptId — запись user с текстом человека."""
    key, start, rows, pending = None, 0, [], []
    for line in lines_from_tail(path, float("inf")):
        if b'"type":"user"' not in line and b'"type":"assistant"' not in line:
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict) or row.get("isSidechain") or row.get("type") not in ("user", "assistant"):
            continue
        message = row.get("message")
        if not isinstance(message, dict):
            continue
        if row["type"] == "assistant":
            if not row.get("isApiErrorMessage"):
                pending.append(row)
            continue
        if not by_text:
            pid = row.get("promptId")
        else:
            typed = isinstance(message.get("content"), str) or text_of(message)
            pid = row.get("uuid") if typed and not row.get("isMeta") else None
        if not pid:
            continue
        if key not in (None, pid):
            yield start, rows
            rows = []
        key, start = pid, epoch(row.get("timestamp")) or start
        rows += pending
        pending = []
    if key is not None:
        yield start, rows
    elif not by_text:
        yield from log_turns(path, True)


def quiet_turn(rows):
    """Тихий ход: последняя в нём команда `claude-wt wait set|clear` — `set --kind external`, или `msg send --wait`."""
    from outcomes import shell_code  # стоп-хуку он не нужен
    for row in rows:
        content = row["message"].get("content")
        for block in reversed(content if isinstance(content, list) else []):
            if not isinstance(block, dict) or block.get("type") != "tool_use" or block.get("name") != "Bash":
                continue
            command = str((block.get("input") or {}).get("command", ""))
            if "claude-wt" not in command:
                continue
            calls = WAIT_CALL.findall(shell_code(command.replace("\\\n", " ")))
            if calls:
                verb, rest, send = calls[-1]
                return bool(send) or (verb == "set" and bool(EXTERNAL.search(rest)))
    return False


def last_text(rows):
    """`(uuid, текст, at)` последнего текста хода или None; rows — с конца."""
    parts, last = [], None
    for row in rows:
        text = text_of(row["message"])
        if not text:
            continue
        if last is None:
            last = row
        elif not last["message"].get("id") or row["message"].get("id") != last["message"]["id"]:
            break
        parts.append(text)
    if last is None:
        return None
    text = "\n".join(reversed(parts)).encode("utf-8", "replace").decode("utf-8")  # без одиночных суррогатов
    return last.get("uuid"), text, int(epoch(last.get("timestamp")))


def log_items(path, stored, keep=LOG_KEEP):
    """Прошлые ответы от старых к новым: не больше keep строк `log-…` и пункты
    `stored` из прочитанных ходов."""
    items, count, after, latest = [], 0, float("inf"), True
    for start, rows in log_turns(path):
        found = None if quiet_turn(rows) else last_text(rows)
        # «.» — ответ на пинг продления кеша. Запись сессии он не трогает, и это не ход:
        # `last` и пункты его времени достаются ходу перед ним.
        if found and found[1].strip() == ".":
            continue
        own = [i for i in stored if start <= i["at"] < after]
        turn = [{"id": i["id"], "at": i["at"], "stored": True} for i in own]
        if found:
            uid, text, at = found
            text = choices.limited(text)
            asked = any(i.get("kind") == "questions" for i in own) and choices.analyze(text, "")[1]
            marked = any(i.get("kind") == "marked" and str(i.get("text", "")).strip() == text.strip() for i in own)
            if not asked and not marked:
                # Ответ последнего хода бывает и в живом кадре пикера: брать ли строку, решает он.
                turn.append({"id": "log-%s" % uid, "at": at, "text": text, **({"last": True} if latest else {})})
                count += 1
        items += sorted(turn, key=lambda i: i["at"])[::-1]
        after, latest = start, False
        if count >= keep:
            break
    return items[::-1]


def log(args):
    old = read_json(os.path.join(args.dir, args.session) + ".answers.json").get("items")
    stored = [i for i in (old if isinstance(old, list) else []) if isinstance(i, dict)
              and isinstance(i.get("id"), str) and isinstance(i.get("at"), (int, float))]
    out = {"id": args.session, "items": log_items(args.transcript, stored)}
    sys.stdout.buffer.write((json.dumps(out, ensure_ascii=False) + "\n").encode("utf-8", "replace"))


def stop(args, last):
    base = os.path.join(args.dir, args.session)
    try:
        texts, start = read_turn(args.transcript, args.turn_at)
    except OSError:
        texts, start = [], None
    # Ответ, который вернул хук consult.py или away.py, человек не увидел.
    skip = consult.returned(args.dir, args.session) + away.returned(args.dir, args.session)
    texts = [t for t in texts if consult.digest(t[0]) not in skip]
    if last:
        now = time.time()
        if texts and texts[-1][0] == last:
            texts.pop()
        texts.append((last, now))
    mark = take_mark(base + ".mark.json")
    new = turn_items(texts, bool(last), in_turn(mark, start, args.turn_at), base + ".asked.json")
    if not new:
        return
    kinds = {item["kind"] for item in new}
    old = read_json(base + ".answers.json").get("items")
    # Второй stop того же хода (Stop-хук вернул его в работу) заменяет свой пункт. Пометку забрал первый stop:
    # вопросы получают marked по любому помеченному пункту хода, отчёт это или прежние вопросы.
    old = [i for i in (old if isinstance(old, list) else []) if isinstance(i, dict)]
    turn = [i for i in old if start and i.get("at", 0) > start]
    if any(i.get("kind") == "marked" or i.get("marked") for i in turn):
        for item in new:
            if item["kind"] == "questions":
                item["marked"] = True
    old = [i for i in old if not (i in turn and i.get("kind") in kinds)]
    choices.write_atomic(base + ".answers.json", {"items": (old + new)[-KEEP:]})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("event", choices=["stop", "log", "marked"])
    parser.add_argument("--dir", required=True)
    parser.add_argument("--session", required=True)
    parser.add_argument("--transcript", required=True)
    parser.add_argument("--turn-at", type=int, default=0)
    args = parser.parse_args()
    if args.event == "log":
        log(args)
    elif args.event == "marked":
        sys.exit(marked(args))
    else:
        stop(args, sys.stdin.buffer.read().decode("utf-8", "replace").strip())
