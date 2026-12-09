#!/usr/bin/env python3
"""`<id>.dialog.json`: вопросы AskUserQuestion и текст хода, на котором сессия встала.

Зовёт wt-progress.sh на PreToolUse AskUserQuestion (tool-start):

    dialog.py write <файл> <question>             # stdin - JSON хука
    dialog.py chase <файл> <транскрипт> <question>

`write` кладёт файл сразу: вопросы с вариантами - из `tool_input`, без текста
хода. Текста на этот момент в транскрипте нет: замерено 2026-12-09 на claude
2.1.340, text-блок хода и tool_use ложатся в файл пачкой через 0.3-0.8 с после
PreToolUse. Поэтому `chase` - отвязанный от хука догон: опрашивает хвост
транскрипта до потолка DIALOG_WAIT_MS (1500 мс) каждые DIALOG_POLL_MS (100 мс) и
дописывает `message`. Файл он перезаписывает, только пока тот на месте и несёт
тот же вызов; стёртый (tool-done, start, stop) не воскрешает.

Всегда выходит с кодом 0: ни одна ошибка здесь не должна мешать сессии.
"""
import json
import os
import sys
import time

FIELD_MAX = 2000
OPTIONS_MAX = 20
QUESTIONS_MAX = 10
MESSAGE_MAX = 16 * 1024  # как у asked.json (choices.py)
WINDOW = 64 * 1024
WINDOW_MAX = 8 * 1024 * 1024
WAIT_MS = 1500
POLL_MS = 100
TOOL = "AskUserQuestion"


def text_of(value):
    """Поле вопроса строкой, не длиннее FIELD_MAX знаков."""
    if value is None:
        return ""
    return (value if isinstance(value, str) else str(value))[:FIELD_MAX]


def option_of(raw):
    if isinstance(raw, dict):
        return {"label": text_of(raw.get("label")), "description": text_of(raw.get("description"))}
    if isinstance(raw, str):
        return {"label": text_of(raw), "description": ""}
    return None


def questions_of(tool_input):
    """Вопросы из `tool_input` как есть, с потолками, или None - вход кривой."""
    raw = tool_input.get("questions") if isinstance(tool_input, dict) else None
    if not isinstance(raw, list):
        return None
    out = []
    for q in raw:
        if not isinstance(q, dict):
            continue
        opts = q.get("options")
        options = [o for o in map(option_of, opts[:OPTIONS_MAX]) if o] if isinstance(opts, list) else []
        out.append({"header": text_of(q.get("header")), "question": text_of(q.get("question")),
                    "multiSelect": q.get("multiSelect") is True, "options": options})
        if len(out) == QUESTIONS_MAX:
            break
    return out or None


def build(stdin, question):
    """Содержимое файла без `message`, или None: писать нечего."""
    questions = questions_of(stdin.get("tool_input")) if isinstance(stdin, dict) else None
    if not question or questions is None:
        return None
    out = {"question": question}
    tool_use_id = stdin.get("tool_use_id")
    if isinstance(tool_use_id, str) and tool_use_id:
        out["toolUseId"] = tool_use_id
    out["questions"] = questions
    return out


def limited(text):
    """Не больше MESSAGE_MAX байт UTF-8; обрезанное кончается «…»."""
    data = text.encode("utf-8")
    if len(data) <= MESSAGE_MAX:
        return text
    cut = data[:MESSAGE_MAX - len("…".encode("utf-8"))]
    return cut.decode("utf-8", "ignore").rstrip() + "…"


def is_human(row):
    """Запись `user` - реплика человека, а не результат инструмента или вставка.

    Те же признаки, что у is_human_message в ccfzf (там и обоснование), плюс
    сообщение другой сессии как начало хода."""
    if not isinstance(row, dict) or row.get("type") != "user":
        return False
    # Сообщение другой сессии (`origin.kind: "peer"`) - isMeta и promptSource
    # system, но ход начинает оно: так работают исполнители и head. ccfzf их
    # человеком не считает, а границе текста хода они нужны.
    origin = row.get("origin")
    if isinstance(origin, dict) and origin.get("kind") == "peer" and not row.get("isSidechain"):
        return True
    if row.get("toolUseResult") is not None or row.get("isMeta") or row.get("isSidechain"):
        return False
    if row.get("promptSource") == "system" or row.get("isCompactSummary") or row.get("repeatsCompactSummary"):
        return False
    if isinstance(origin, dict) and origin.get("kind") == "task-notification":
        return False
    message = row.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, str):
        return not content.startswith(("<local-command-stdout>", "<local-command-stderr>",
                                       "<command-name>/compact</command-name>"))
    if isinstance(content, list):
        return not any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content)
    return False


def blocks_of(row):
    message = row.get("message") if isinstance(row, dict) else None
    content = message.get("content") if isinstance(message, dict) else None
    return [b for b in content if isinstance(b, dict)] if isinstance(content, list) else []


def is_call(block, tool_use_id, questions):
    if block.get("type") != "tool_use":
        return False
    if tool_use_id:
        return block.get("id") == tool_use_id
    return block.get("name") == TOOL and questions_of(block.get("input")) == questions


def answered(rows, start, call_id):
    """У вызова call_id в rows[start:] уже есть tool_result."""
    return bool(call_id) and any(
        b.get("type") == "tool_result" and b.get("tool_use_id") == call_id
        for row in rows[start:] for b in blocks_of(row))


def turn_text(rows, tool_use_id, questions):
    """(текст хода, дошли до промпта человека) - или None, если вызова в rows нет.

    Текст - text-блоки ассистента после последнего промпта человека и до вызова,
    склеенные пустой строкой."""
    found = None
    for i in range(len(rows) - 1, -1, -1):
        row = rows[i]
        if isinstance(row, dict) and row.get("type") == "assistant" and not row.get("isSidechain"):
            for j, block in enumerate(blocks_of(row)):
                # Без id тот же вопрос мог быть и в прошлом ходе: годится только
                # вызов, на который ещё не ответили.
                if is_call(block, tool_use_id, questions) and (
                        tool_use_id or not answered(rows, i + 1, block.get("id"))):
                    found = (i, j)
                    break
        if found:
            break
    if not found:
        return None
    i, j = found
    parts, bounded = [], False
    for k in range(i, -1, -1):
        row = rows[k]
        if is_human(row):
            bounded = True
            break
        if not isinstance(row, dict) or row.get("type") != "assistant" or row.get("isSidechain"):
            continue
        blocks = blocks_of(row)
        if k == i:
            blocks = blocks[:j]
        texts = [b["text"].strip() for b in blocks if b.get("type") == "text"
                 and isinstance(b.get("text"), str) and b["text"].strip()]
        parts = texts + parts
    return limited("\n\n".join(parts)), bounded


def tail_rows(path, window):
    """(записи хвоста файла, хвост это весь файл)."""
    with open(path, "rb") as f:
        size = f.seek(0, os.SEEK_END)
        start = max(0, size - window)
        f.seek(start)
        data = f.read()
    if start:
        data = data.partition(b"\n")[2]  # первая строка окна оборвана
    rows = []
    for line in data.decode("utf-8", "replace").splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    return rows, start == 0


def find_text(transcript, tool_use_id, questions):
    """Текст хода из транскрипта; окно растёт, пока не найдётся промпт человека."""
    window = WINDOW
    while True:
        rows, whole = tail_rows(transcript, window)
        got = turn_text(rows, tool_use_id, questions)
        if got is None or got[1] or whole or window >= WINDOW_MAX:
            return got
        window *= 4


def write_json(path, data, tmp):
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, path)


def chase(path, transcript, expected, wait_ms=WAIT_MS, poll_ms=POLL_MS):
    """Дописать `message` в файл, пока он на месте и несёт тот же вызов."""
    deadline = time.monotonic() + wait_ms / 1000
    tool_use_id, questions = expected.get("toolUseId", ""), expected["questions"]
    while os.path.exists(path):
        try:
            got = find_text(transcript, tool_use_id, questions)
        except OSError:
            got = None
        if got is not None:
            if got[0]:
                return append_message(path, expected, got[0])
            return False
        if time.monotonic() >= deadline:
            return False
        time.sleep(poll_ms / 1000)
    return False


def append_message(path, expected, message):
    try:
        with open(path, encoding="utf-8") as f:
            cur = json.load(f)
    except (OSError, ValueError):
        return False
    if not isinstance(cur, dict) or any(cur.get(k) != expected.get(k) for k in ("question", "toolUseId", "questions")):
        return False  # файл уже чужой или стёрт: новый вызов, не воскрешаем
    out = {k: cur[k] for k in ("question", "toolUseId") if k in cur}
    out["message"] = message
    out["questions"] = cur["questions"]
    write_json(path, out, "%s.%d.new" % (path, os.getpid()))
    return True


def number(name, default):
    try:
        return max(0, int(os.environ.get(name, default)))
    except ValueError:
        return default


def main(argv):
    try:
        mode, path = argv[1], argv[2]
        stdin = json.loads(sys.stdin.read())
        if mode == "write":
            data = build(stdin, argv[3])
            if data is None:
                if os.path.exists(path):
                    os.unlink(path)  # кривой вход заменяет прежний вызов ничем
            else:
                write_json(path, data, path + ".new")
        elif mode == "chase":
            expected = build(stdin, argv[4])
            if expected:
                chase(path, argv[3], expected, number("DIALOG_WAIT_MS", WAIT_MS),
                      number("DIALOG_POLL_MS", POLL_MS))
    except Exception:  # хук не должен падать из-за разбора
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
