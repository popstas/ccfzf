#!/usr/bin/env python3
"""Вопросы с вариантами из последнего ответа агента — поле `choices` в state.json.

По ним кнопки доски печатают ответ вида `1a` (windows11-manager). Ошибиться тут
можно в две стороны: пропущенный вопрос — это пустые кнопки, а лишний номер или
буква — неверный ответ в терминале. Поэтому всё сомнительное — не вопрос.

`marks` — начала строк ответа: по ним менеджер узнаёт этот ответ на экране.
Экран он чистит так же, до букв и цифр.

Запускает wt-progress.sh на stop: текст в stdin, в stdout — строка JSON или null.
"""
import json
import re
import sys
import uuid

MARK_MIN, MARK_LEN, MARK_MAX = 20, 40, 60

# Что бывает перед номером или буквой: отступ, пункт списка, заголовок, жирный.
PREFIX = r"\s*(?:[-*+]\s+|#+\s+|\*\*|__)*"
# После `.` и `:` нужен пробел, конец строки или конец жирного: иначе вопросом
# стала бы дробь «1.5», а вариантом — файл a.py.
END = r"(?=[\s*_]|$)"
NUMBER = re.compile(PREFIX + r"([0-9]+)(?:\*\*)?(?:\)|\." + END + ")")
OPTION = re.compile(PREFIX + r"\(?([a-z])(?:\*\*)?[).:]" + END)
# `1a`: после буквы знак или тире через пробел. Просто «1a 2b» — пример
# ответа, а «**3a** собирается» — метка задачи, а не вариант.
NUMBERED = re.compile(
    PREFIX + r"([0-9]+)([a-z])(?:\*\*)?(?:[).:]" + END + r"|\s+[-–—]\s)")
TITLE = re.compile(r"\s*(?:[-*+]\s+)*(?:#|\*\*|__)")
# Вариант внутри строки: перед буквой пробел или знак. Точка в «i.e.» и «e.g.»
# стоит сразу за буквой — это сокращение.
INLINE = re.compile(r"(?<![^\s(\[{*_.,;:!?—–«\"])(?<!\w\.)([a-z])(?:\*\*)?[).:]" + END)
CODE_SPAN = re.compile(r"`[^`]*`")
# Скобки с текстом. «(a)» не трогаем: это вариант.
PARENS = re.compile(r"\([^()]{2,}\)")

FENCE = re.compile(r"\s*(?:[-*+]\s+)?(`{3,}|~{3,})(.*)")
LINK = re.compile(r"\[([^\[\]]*)\]\((?:[^()]|\([^()]*\))*\)")
NOT_ALNUM = re.compile(r"[\W_]+")


def visible_lines(text):
    """Строки ответа без блоков кода."""
    fence = ""
    for line in text.splitlines():
        m = FENCE.match(line)
        if fence:
            if m and m.group(1).startswith(fence) and not m.group(2).strip():
                fence = ""
        elif m and not (m.group(1)[0] == "`" and "`" in m.group(2)):
            fence = m.group(1)
        else:
            yield line


def indent_of(line):
    line = line.expandtabs(4)
    return len(line) - len(line.lstrip())


class Question:
    def __init__(self, n, line):
        self.n = n
        self.indent = indent_of(line)
        self.title = bool(TITLE.match(line))  # заголовок или жирный, а не пункт списка
        self.adjacent = True  # после номера ещё не было абзаца
        self.letters = ""
        self.valid = 1 <= n <= 99

    def holds(self, indent):
        """Строка с таким отступом вложена в этот номер."""
        return indent >= self.indent + 2

    def add(self, letter):
        want = chr(ord("a") + len(self.letters))
        if letter == want:
            self.letters += letter
        elif letter > want and self.letters:
            self.valid = False  # буква пропущена
        # Меньшая буква — ссылка на вариант, который уже был.

    def add_inline(self, text):
        for m in INLINE.finditer(PARENS.sub(" ", CODE_SPAN.sub(" ", text))):
            self.add(m.group(1))


def parse_questions(text):
    seen = []
    # Открытые номера, вложенные друг в друга: у вопроса бывает список шагов,
    # и варианты после него относятся к вопросу, а не к последнему шагу.
    stack = []
    blank = False

    def open_question(n, line):
        stack.append(Question(n, line))
        seen.append(stack[-1])

    for line in visible_lines(text):
        if line.lstrip().startswith(">"):
            continue
        if not line.strip():
            blank = True
            continue
        after_blank, blank = blank, False
        indent = indent_of(line)
        number = NUMBER.match(line)
        numbered = None if number else NUMBERED.match(line)
        option = None if number or numbered else OPTION.match(line)

        if number:
            while stack and not stack[-1].holds(indent):
                stack.pop()
            open_question(int(number.group(1)[:3]), line)
            stack[-1].add_inline(line[number.end():])
            continue

        if numbered or option:
            # Вариант на уровне вложенного номера — вариант внешнего.
            while len(stack) > 1 and not stack[-1].holds(indent):
                stack.pop()

        if numbered:
            n, letter = int(numbered.group(1)[:3]), numbered.group(2)
            if not stack or stack[-1].n != n or (letter == "a" and stack[-1].letters):
                stack.clear()
                if letter != "a":
                    continue
                open_question(n, line)
            stack[-1].add(letter)
        elif not stack:
            continue
        elif option:
            if option.group(1) == "a" and stack[-1].letters:
                # Снова `a` без номера — уже другой вопрос, а без номера
                # вопросы не считаются.
                stack.clear()
                continue
            stack[-1].add(option.group(1))
            stack[-1].add_inline(line[option.end():])
        elif not after_blank:
            # «Варианты: a) …; b) …» сразу под номером.
            if not stack[-1].letters and stack[-1].adjacent:
                stack[-1].add_inline(line)
        else:
            stack[-1].adjacent = False
            # Абзац без отступа закрывает пункт списка. Жирный номер и
            # заголовок он не закрывает: под ними пишут пояснение.
            while stack and not (stack[-1].holds(indent) or stack[-1].title or stack[-1].letters):
                stack.pop()

    found = {}
    for question in seen:
        if question.valid and len(question.letters) >= 2:
            found.pop(question.n, None)  # повтор встаёт на место последнего
            found[question.n] = question.letters
    return [{"n": n, "options": list(letters)} for n, letters in found.items()]


def marks(text):
    out = {}
    for line in visible_lines(text):
        if line.lstrip().startswith("|"):
            continue
        mark = NOT_ALNUM.sub("", LINK.sub(r"\1", line))[:MARK_LEN]
        if len(mark) >= MARK_MIN:
            out.pop(mark, None)  # у повтора важнее место ближе к концу ответа
            out[mark] = True
    return list(out)[-MARK_MAX:]


def choices(text, id):
    questions = parse_questions(text)
    found = marks(text) if questions else []
    if not found:
        return None
    return {"id": id, "questions": questions, "marks": found}


if __name__ == "__main__":
    # Локаль у хука бывает любая, поэтому байты и ASCII в JSON.
    source = sys.stdin.buffer.read().decode("utf-8", "replace")
    print(json.dumps(choices(source, uuid.uuid4().hex)))
