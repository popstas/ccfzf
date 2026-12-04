#!/usr/bin/env python3
"""Блоки огражденного кода из ответа агента — для поля `codeBlocks` state.json.

Читает текст ответа из stdin, печатает одной строкой JSON-массив
`[{"lang": "...", "text": "...", "truncated": true?}]` — последние MAX_BLOCKS
блоков по порядку в ответе. Нет блоков — `[]`.

Ограда — строка из ``` или ~~~ длиной от трёх, перед ней любой отступ (блоки
в пунктах списка). Закрывает её строка из того же символа не короче
открывающей, с пробелами после и только с ними. Пока блок открыт, всё прочее —
его содержимое: ```` вокруг ``` — один блок, ~~~ внутри ``` — текст. Блок без
закрытия блоком не считается. Отступ открывающей ограды снимается со строк
содержимого (не больше, чем он есть у строки), как в CommonMark.

`lang` — первое слово строки после открывающей ограды, иначе пустая строка.
У ``` в этой строке не бывает обратных кавычек: такая строка — не ограда
(``` `код` ``` в одну строку).

Пределы считаются в байтах UTF-8. Блок длиннее MAX_BLOCK обрезается по
границе символа и получает `truncated: true`. Сумма — не больше MAX_TOTAL;
бюджет раздаётся с конца: читатель копирует последний блок, он должен быть
целым, ранним достаётся остаток, а не уместившиеся раньше — выпадают.
"""
import json
import re
import sys

MAX_BLOCKS = 3
MAX_BLOCK = 48 * 1024
MAX_TOTAL = 64 * 1024

OPEN = re.compile(r"^([ \t]*)(`{3,}|~{3,})(.*)$")


def blocks(text):
    """Все закрытые блоки ответа по порядку: список (lang, text)."""
    out = []
    lines = text.split("\n")
    i = 0
    while i < len(lines):
        m = OPEN.match(lines[i])
        if not m:
            i += 1
            continue
        indent, fence, info = m.group(1), m.group(2), m.group(3)
        if fence[0] == "`" and "`" in info:
            i += 1
            continue
        close = re.compile(r"^[ \t]*" + re.escape(fence[0]) + "{%d,}[ \t]*$" % len(fence))
        j = i + 1
        while j < len(lines) and not close.match(lines[j]):
            j += 1
        if j >= len(lines):
            # Незакрытая ограда: дальше блоков нет — всё до конца её текст.
            break
        body = [strip_indent(s, len(indent)) for s in lines[i + 1:j]]
        words = info.split()
        out.append((words[0] if words else "", "\n".join(body)))
        i = j + 1
    return out


def strip_indent(line, n):
    k = 0
    while k < n and k < len(line) and line[k] in " \t":
        k += 1
    return line[k:]


def cut(text, limit):
    """Обрезать до `limit` байт UTF-8 по границе символа."""
    raw = text.encode("utf-8")
    if len(raw) <= limit:
        return text, False
    return raw[:limit].decode("utf-8", errors="ignore"), True


def code_blocks(text):
    picked = blocks(text.replace("\r\n", "\n"))[-MAX_BLOCKS:]
    budget = MAX_TOTAL
    out = []
    for lang, body in reversed(picked):
        if budget <= 0:
            break
        body, truncated = cut(body, min(MAX_BLOCK, budget))
        if truncated and not body:
            # Остаток бюджета меньше символа (обрезка по его границе): блок
            # выпадает, а не становится пустым с `truncated`.
            break
        budget -= len(body.encode("utf-8"))
        rec = {"lang": lang, "text": body}
        if truncated:
            rec["truncated"] = True
        out.append(rec)
    out.reverse()
    return out


def main():
    text = sys.stdin.buffer.read().decode("utf-8", errors="replace")
    sys.stdout.write(json.dumps(code_blocks(text), ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
