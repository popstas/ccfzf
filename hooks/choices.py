#!/usr/bin/env python3
"""Вопросы с вариантами из последнего ответа агента — поле `choices` в state.json.

По ним кнопки доски печатают ответ вида `1a` (windows11-manager). Ошибиться тут
можно в две стороны: пропущенный вопрос — это пустые кнопки, а лишний номер или
буква — неверный ответ в терминале. Поэтому всё сомнительное — не вопрос.

`marks` — начала строк ответа: по ним менеджер узнаёт этот ответ на экране.
Экран он чистит так же, до букв и цифр.

Запускает wt-progress.sh на stop: текст в stdin, в stdout — строка JSON или null.
С `--free` второй строкой идёт `true`/`false` — вопрос без вариантов
(`freeQuestion`, см. free_question): тем же запуском, второй python на stop
не нужен.
"""
import json
import re
import sys
import uuid

MARK_MIN, MARK_LEN, MARK_MAX = 20, 40, 60

# Что бывает перед номером или буквой: отступ, пункт списка, заголовок, жирный.
PREFIX = r"\s*(?:[-*+]\s+|#+\s+|\*\*|__)*"
# После знака нужен пробел, конец строки или конец жирного: иначе вопросом
# стала бы дробь «1.5», а вариантом — файл a.py. Только номер со скобкой
# пишут и слитно: «1)Как?».
END = r"(?=[\s*_]|$)"
# «8\.» пишут, чтобы Markdown не начал список и не сбил нумерацию.
NUMBER = re.compile(PREFIX + r"([0-9]+)(?:\*\*)?\\?(?:\)|\." + END + ")")
OPTION = re.compile(PREFIX + r"\(?([a-z])(?:\*\*)?[).:]" + END)
# `1a`: после буквы знак или тире через пробел, перед ними бывает пометка
# «(рекомендую)». Просто «1a 2b» — пример ответа, а «**3a** собирается» — метка
# задачи, а не вариант.
NUMBERED = re.compile(
    PREFIX + r"([0-9]+)([a-z])(?:\*\*)?(?:\s*\([^()]{1,40}\))?(?:\*\*)?"
    r"(?:[).:]" + END + r"|\s+[-–—]\s)")
TITLE = re.compile(r"\s*(?:[-*+]\s+)*(?:#|\*\*|__)")
# Знак вопроса в конце слова, а не внутри ссылки.
ASKS = re.compile(r"\?(?=[\s*_)»\"]|$)")
# Новый раздел без номера: заголовок или черта.
SECTION = re.compile(r"\s*(?:#+\s|([-*_])(?:\s*\1){2,}\s*$)")
BOLD_LINE = re.compile(r"\s*\*\*([^*]+)\*\*\s*$")
# Вариант внутри строки: перед буквой пробел или знак. Точка в «i.e.» и «e.g.»
# стоит сразу за буквой — это сокращение.
INLINE = re.compile(
    r"(?<![^\s(\[{*_.,;:!?—–«\"])(?<!\w\.)([a-z])(?:\*\*)?([).:])" + END)
# В абзаце под вопросом варианты читаем, только если это стоит прямо перед `a`.
LEAD = re.compile(r"(?:\?|варианты:)[\s*_(]*$", re.I)
CODE_SPAN = re.compile(r"`[^`]*`")
# Скобки с текстом. «(a)» не трогаем: это вариант.
PARENS = re.compile(r"\([^()]{2,}\)")

# Блок кода может начаться прямо в пункте списка или варианте, а
# закрывающая ограда стоит на строке одна.
FENCE = re.compile(
    r"(\s*(?:(?:[-*+]|\**(?:[0-9]+|[0-9]*[a-z])[).:]\**)\s+)*)(`{3,}|~{3,})(.*)")
FENCE_END = re.compile(r"\s*(`{3,}|~{3,})\s*$")
LINK = re.compile(r"\[([^\[\]]*)\]\((?:[^()]|\([^()]*\))*\)")
NOT_ALNUM = re.compile(r"[\W_]+")


def visible_lines(text):
    """Строки ответа без блоков кода. Номер или буква перед оградой остаются."""
    fence = ""
    for line in text.splitlines():
        if fence:
            m = FENCE_END.match(line)
            if m and m.group(1).startswith(fence):
                fence = ""
            continue
        m = FENCE.match(line)
        if m and not (m.group(2)[0] == "`" and "`" in m.group(3)):
            fence = m.group(2)
            if m.group(1).strip():
                yield m.group(1)
        else:
            yield line


def indent_of(line):
    line = line.expandtabs(4)
    return len(line) - len(line.lstrip())


def to_number(digits):
    return int(digits) if len(digits) <= 2 else 0  # 0 — не номер вопроса


def following(letters):
    return chr(ord("a") + len(letters))


def inline_run(text, lead=False):
    """Буквы подряд с `a` и одним знаком внутри строки или пусто."""
    text = PARENS.sub(" ", CODE_SPAN.sub(" ", text))
    found = list(INLINE.finditer(text))
    for sign in ").:":
        letters = ""
        for m in found:
            if m.group(2) != sign:
                continue
            if m.group(1) == following(letters):
                if not letters and lead and not LEAD.search(text[:m.start()]):
                    continue
                letters += m.group(1)
            elif letters and m.group(1) > following(letters):
                return ""  # буква пропущена
        if len(letters) >= 2:
            return letters
    return ""


class Question:
    def __init__(self, n, line, rest=""):
        self.n = n
        self.indent = indent_of(line)
        self.title = bool(TITLE.match(line))  # заголовок или жирный, а не пункт списка
        self.asks = bool(ASKS.search(LINK.sub(r"\1", CODE_SPAN.sub(" ", rest))))
        self.adjacent = True  # после номера ещё не было пустой строки
        self.children = []
        self.valid = 1 <= n <= 99
        # Варианты на своих строках важнее букв внутри текста: те бывают и
        # просто упоминанием («на диск c: …», «вариант a) из плана»).
        self.own = ""
        self.own_indent = 0
        self.own_line = ""
        self.inline = inline_run(rest)

    def holds(self, indent):
        """Строка с таким отступом вложена в этот номер."""
        return indent >= self.indent + 2

    def has_steps(self):
        """Вложенные номера — список шагов, а не вопросы."""
        return len(self.children) >= 2 and not any(
            c.asks or c.own or c.inline for c in self.children)

    def add(self, letter, line):
        if not self.own:
            self.own_indent = indent_of(line)
            self.own_line = line
        if letter == following(self.own):
            self.own += letter
        elif letter > following(self.own):
            self.valid = False  # буква пропущена
        # Меньшая буква — ссылка на вариант, который уже был.

    def letters(self):
        if not self.valid:
            return ""
        if self.own == "a":
            return inline_run(self.own_line)  # «a) …; b) …» одной строкой
        return self.own or self.inline


def add_option(stack, letter, line):
    """Отдать вариант на своей строке одному из открытых номеров."""
    indent = indent_of(line)
    if letter == "a":
        while len(stack) > 1 and not stack[-1].holds(indent):
            inner, outer = stack[-1], stack[-2]
            # На уровне вложенных номеров варианты внешнего идут только
            # после списка шагов. Иначе они относятся к ближайшему номеру.
            if inner.asks or (indent > inner.indent - 2 and not outer.has_steps()):
                break
            stack.pop()
        if stack[-1].own:
            # Снова `a` без номера — уже другой вопрос, а без номера
            # вопросы не считаются.
            stack.clear()
        else:
            stack[-1].add(letter, line)
        return
    owners = [q for q in stack if q.own]
    if owners:
        # Внутри варианта бывает свой список: продолжаем вопрос того же уровня.
        fit = [q for q in owners if indent > q.own_indent - 2]
        owner = fit[-1] if fit else owners[0]
        del stack[stack.index(owner) + 1:]
        owner.add(letter, line)
    elif stack[-1].inline and letter == following(stack[-1].inline):
        stack[-1].inline += letter
    else:
        stack[-1].valid = False  # варианты начались не с `a`


def add_text(stack, line, after_blank):
    """Обычная строка: варианты внутри неё или конец вопроса."""
    indent = indent_of(line)
    bold = BOLD_LINE.match(line)
    if SECTION.match(line):
        stack.clear()
    elif bold and after_blank and not bold.group(1).rstrip().endswith(":") and (
            ASKS.search(bold.group(1)) or not stack[-1].asks):
        stack.clear()  # «**Что дальше?**» — тоже новый раздел
    elif after_blank:
        # Абзац без отступа закрывает пункт списка. Вопрос, жирный номер и
        # заголовок он не закрывает: под ними пишут пояснение.
        while stack and not (stack[-1].holds(indent) or stack[-1].title
                             or stack[-1].asks or stack[-1].own or stack[-1].inline):
            stack.pop()
    if stack and not stack[-1].inline:
        # «Варианты: a) …; b) …» сразу под номером или в абзаце ниже.
        stack[-1].inline = inline_run(line, lead=not stack[-1].adjacent)


def parse_questions(text):
    seen = []
    # Открытые номера, вложенные друг в друга: у вопроса бывает список шагов,
    # и варианты после него относятся к вопросу, а не к последнему шагу.
    stack = []
    after_blank = False

    def open_question(question):
        if stack:
            stack[-1].children.append(question)
        stack.append(question)
        seen.append(question)

    for line in visible_lines(text):
        if line.lstrip().startswith(">"):
            continue
        if not line.strip():
            after_blank = True
            if stack:
                stack[-1].adjacent = False
            continue
        number = NUMBER.match(line)
        numbered = NUMBERED.match(line)
        option = OPTION.match(line)
        if number:
            while stack and not stack[-1].holds(indent_of(line)):
                stack.pop()
            rest = line[number.end():]
            open_question(Question(to_number(number.group(1)), line, rest))
            first = OPTION.match(rest)
            if first and first.group(1) == "a":
                stack[-1].add("a", line)  # «1. a) …», остальные варианты ниже
        elif numbered:
            n, letter = to_number(numbered.group(1)), numbered.group(2)
            while stack and stack[-1].n != n:
                stack.pop()
            if letter == "a" and (not stack or stack[-1].own):
                stack.clear()
                open_question(Question(n, line))
            if stack and (letter == "a" or stack[-1].own):
                stack[-1].add(letter, line)
        elif stack and option:
            add_option(stack, option.group(1), line)
        elif stack:
            add_text(stack, line, after_blank)
        after_blank = False

    found = {}
    for question in seen:
        letters = question.letters()
        if letters:
            found.pop(question.n, None)  # повтор встаёт на место последнего
            found[question.n] = letters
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


# Вопрос без вариантов: последний абзац ответа кончается знаком вопроса.
#
# Правило проверено на истории (03.12, все транскрипты): человек ответил «да»
# на 343 ответа без нумерованных вопросов, правило ловит 233. Почти все
# промахи — вопрос не в конце («Годится? Если да — пишу спеку»): ловить их
# шире значило бы ловить и «?» посреди строки. Ложное «да» на ответе без
# вопроса — худший исход, поэтому сомнительное — не вопрос:
#   - вопрос со слова «какой/что/где/как/куда…» — на него «да» не ответ;
#   - абзац — цитата (`>`), или после строки с двоеточием он целиком жирный
#     или в кавычках: это черновик сообщения кому-то («Сообщение для Бояны:»
#     и ниже «**… Koja je tačna adresa?**»), а не вопрос нам. Жирный вопрос
#     без такого вступления («**Одобряете — начинаю?**») — вопрос;
#   - ответ кончается блоком кода.
TRAILING = re.compile(r"[\s*_`]+$")
WH_WORD = re.compile(
    r"^[\s*_«\"(]*(?:как(?:ой|ая|ое|ие|ую|им|ого)?|что|чем|где|куда|когда|сколько|"
    r"почему|зачем|кто|кому|кого|чей|откуда|what|which|how|where|when|why|who)\b",
    re.I)
QUOTED = re.compile(r"^\s*(?:\*\*.*\*\*|[«\"„“].*[»\"“”])\s*$")
SENTENCE_END = re.compile(r"(?<=[.!?…])\s+")


def free_question(text):
    if FENCE_END.match(text.rstrip().rsplit("\n", 1)[-1] or ""):
        return False
    # Последний абзац: непустые строки после последней пустой.
    last, before, blank = [], "", False
    for line in visible_lines(text):
        if not line.strip():
            blank = True
            continue
        if blank:
            before = last[-1] if last else before
            last, blank = [], False
        last.append(line.rstrip())
    if not last:
        return False
    para = "\n".join(last)
    if para.lstrip().startswith(">"):
        return False
    if TRAILING.sub("", before).endswith(":") and all(QUOTED.match(l) for l in last):
        return False
    tail = TRAILING.sub("", para)
    if not tail.endswith("?"):
        return False
    sentence = SENTENCE_END.split(tail.replace("\n", " "))[-1]
    return not WH_WORD.match(sentence)


def choices(text, id):
    questions = parse_questions(text)
    found = marks(text) if questions else []
    if not found:
        return None
    return {"id": id, "questions": questions, "marks": found}


if __name__ == "__main__":
    # Локаль у хука бывает любая, поэтому байты и ASCII в JSON.
    source = sys.stdin.buffer.read().decode("utf-8", "replace")
    found = choices(source, uuid.uuid4().hex)
    print(json.dumps(found))
    if "--free" in sys.argv[1:]:
        print("true" if found is None and free_question(source) else "false")
