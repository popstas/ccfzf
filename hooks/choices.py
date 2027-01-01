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

С `--asked <path>` тем же разбором пишется `<path>`: вопросы целиком — текст
вопроса, текст вариантов и рекомендованный (см. asked), а в `message` — весь
ответ без блоков вопросов (см. without_questions): его рисует пикер. На следующем
промпте человека divergence.py пишет журнал расхождений. Файл пишется только
при вопросах (`choices` не null) и атомарно; удаляет его хук: он решает, жить
ли этим вопросам (ход извне без вопросов прежние не меняет). stdout с флагом
тот же.

С `--questions` — отдельный режим для бота claude-wt (`claude-wt notify`): в
stdout одна строка JSON — полные вопросы (как в `--asked`, без `id`) или null,
и без условия меток (см. questions).
"""
import json
import os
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


def numbered_lines(text):
    """(номер строки, строка) без блоков кода. Номер или буква перед оградой
    остаются."""
    fence = ""
    for i, line in enumerate(text.splitlines()):
        if fence:
            m = FENCE_END.match(line)
            if m and m.group(1).startswith(fence):
                fence = ""
            continue
        m = FENCE.match(line)
        if m and not (m.group(2)[0] == "`" and "`" in m.group(3)):
            fence = m.group(2)
            if m.group(1).strip():
                yield i, m.group(1)
        else:
            yield i, line


def visible_lines(text):
    return (line for _, line in numbered_lines(text))


def indent_of(line):
    line = line.expandtabs(4)
    return len(line) - len(line.lstrip())


def to_number(digits):
    return int(digits) if len(digits) <= 3 else 0  # 0 — не номер вопроса: 4 цифры — уже год («2026.»)


def following(letters):
    return chr(ord("a") + len(letters))


def masked(text):
    """Текст без кода в обратных кавычках и скобок с текстом — и для каждого
    его знака место в исходном тексте: по нему режется текст вариантов."""
    where = list(range(len(text)))
    for rx in (CODE_SPAN, PARENS):
        out, at, pos = [], [], 0
        for m in rx.finditer(text):
            out.append(text[pos:m.start()] + " ")
            at.extend(where[pos:m.start()] + [where[m.start()]])
            pos = m.end()
        out.append(text[pos:])
        at.extend(where[pos:])
        text, where = "".join(out), at
    return text, where


def inline_scan(source, lead=False):
    """Буквы подряд с `a` и одним знаком внутри строки и текст каждой —
    ("", {}), если их нет."""
    text, where = masked(source)
    found = list(INLINE.finditer(text))
    for sign in ").:":
        letters, run = "", []
        for m in found:
            if m.group(2) != sign:
                continue
            if m.group(1) == following(letters):
                if not letters and lead and not LEAD.search(text[:m.start()]):
                    continue
                letters += m.group(1)
                run.append(m)
            elif letters and m.group(1) > following(letters):
                return "", {}  # буква пропущена
        if len(letters) >= 2:
            texts = {}
            for i, m in enumerate(run):
                begin = where[m.end() - 1] + 1  # знак после буквы в скобки не попадает
                end = where[run[i + 1].start()] if i + 1 < len(run) else len(source)
                texts[m.group(1)] = clean(source[begin:end]).rstrip(";,").rstrip()
            return letters, texts
    return "", {}


def inline_run(text, lead=False):
    """Буквы подряд с `a` и одним знаком внутри строки или пусто."""
    return inline_scan(text, lead)[0]


def clean(text):
    """Видимый текст строки: без жирного и пробелов по краям."""
    return text.replace("**", "").strip()


# Остаток строки `1a` после буквы: «** (рекомендую) — текст», «) текст».
NUMBERED_LEAD = re.compile(r"^[\s).:]*(?:[-–—]\s*)?")


class Question:
    def __init__(self, n, line, rest="", row=0):
        self.n = n
        # Номера строк ответа: самого номера и откуда взяты варианты.
        self.row = row
        self.own_rows = []
        self.inline_row = row
        self.extra_rows = []
        self.indent = indent_of(line)
        self.title = bool(TITLE.match(line))  # заголовок или жирный, а не пункт списка
        self.asks = bool(ASKS.search(LINK.sub(r"\1", CODE_SPAN.sub(" ", rest))))
        self.adjacent = True  # после номера ещё не было пустой строки
        self.children = []
        self.valid = 1 <= n <= 999
        # Варианты на своих строках важнее букв внутри текста: те бывают и
        # просто упоминанием («на диск c: …», «вариант a) из плана»).
        self.own = ""
        self.own_indent = 0
        self.own_line = ""
        self.own_texts = {}
        self.inline = inline_run(rest)
        self.inline_src = rest  # строка, где нашлись буквы `inline`
        self.extra = {}  # варианты на своих строках, продолжившие `inline`
        self.text = clean(rest)

    def holds(self, indent):
        """Строка с таким отступом вложена в этот номер."""
        return indent >= self.indent + 2

    def has_steps(self):
        """Вложенные номера — список шагов, а не вопросы."""
        return len(self.children) >= 2 and not any(
            c.asks or c.own or c.inline for c in self.children)

    def add(self, letter, line, text="", row=0):
        if not self.own:
            self.own_indent = indent_of(line)
            self.own_line = line
        if letter == following(self.own):
            self.own += letter
            self.own_texts[letter] = clean(text)
            self.own_rows.append(row)
        elif letter > following(self.own):
            self.valid = False  # буква пропущена
        # Меньшая буква — ссылка на вариант, который уже был.

    def letters(self):
        if not self.valid:
            return ""
        if self.own == "a":
            return inline_run(self.own_line)  # «a) …; b) …» одной строкой
        return self.own or self.inline

    def rows(self):
        """Строки блока вопроса: номер и его варианты."""
        return {self.row, *(self.own_rows if self.own
                            else [self.inline_row, *self.extra_rows])}

    def option_texts(self):
        """Текст каждого варианта из letters(): там же, откуда взяты буквы."""
        letters = self.letters()
        if not letters:
            return {}
        if self.own == "a":
            texts = inline_scan(self.own_line)[1]
        elif self.own:
            texts = self.own_texts
        else:
            texts = {**inline_scan(self.inline_src)[1], **self.extra}
        return {letter: texts.get(letter, "") for letter in letters}


def add_option(stack, letter, line, text="", row=0):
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
            stack[-1].add(letter, line, text, row)
        return
    owners = [q for q in stack if q.own]
    if owners:
        # Внутри варианта бывает свой список: продолжаем вопрос того же уровня.
        fit = [q for q in owners if indent > q.own_indent - 2]
        owner = fit[-1] if fit else owners[0]
        del stack[stack.index(owner) + 1:]
        owner.add(letter, line, text, row)
    elif stack[-1].inline and letter == following(stack[-1].inline):
        stack[-1].inline += letter
        stack[-1].extra[letter] = clean(text)
        stack[-1].extra_rows.append(row)
    else:
        stack[-1].valid = False  # варианты начались не с `a`


def add_text(stack, line, after_blank, row=0):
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
        stack[-1].inline_src = line
        stack[-1].inline_row = row


def parse(text):
    """Вопросы с вариантами — объекты Question в порядке ответа."""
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

    for row, line in numbered_lines(text):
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
            open_question(Question(to_number(number.group(1)), line, rest, row))
            first = OPTION.match(rest)
            if first and first.group(1) == "a":
                # «1. a) …», остальные варианты ниже
                stack[-1].add("a", line, rest[first.end():], row)
        elif numbered:
            n, letter = to_number(numbered.group(1)), numbered.group(2)
            while stack and stack[-1].n != n:
                stack.pop()
            if letter == "a" and (not stack or stack[-1].own):
                stack.clear()
                open_question(Question(n, line, row=row))
            if stack and (letter == "a" or stack[-1].own):
                tail = NUMBERED_LEAD.sub("", line[numbered.end(2):].replace("**", ""))
                stack[-1].add(letter, line, tail, row)
        elif stack and option:
            add_option(stack, option.group(1), line, line[option.end():], row)
        elif stack:
            add_text(stack, line, after_blank, row)
        after_blank = False

    found = {}
    for question in seen:
        if question.letters():
            found.pop(question.n, None)  # повтор встаёт на место последнего
            found[question.n] = question
    return list(found.values())


def short_questions(questions):
    return [{"n": q.n, "options": list(q.letters())} for q in questions]


def parse_questions(text):
    return short_questions(parse(text))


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


# Рекомендованный вариант: скобка, начатая с «рекоменд» или «recommend» —
# «(рекомендую)», «(рекомендую: причина…)», «(Recommended)».
RECOMMENDED = re.compile(r"\((?:рекоменд|recommend)", re.I)
# Метка ок в конце строки вопроса: «**3.** Мержим? (ок)». Вопрос-ок (мерж,
# выкатка, «отправить? да») решением не считается: журнал решений его не
# засчитывает (docs/hooks.md, «Decisions journal»).
OK_MARK = re.compile(r"\((?:ок|ok)\)\s*$", re.I)
MESSAGE_MAX = 16 * 1024


def closer_indent(lines, mark):
    """Отступ закрывающей ограды — столько и снимать с блока: всё, что глубже,
    это отступ самого кода. Не закрыт — 0, не трогаем."""
    for line in lines:
        end = FENCE_END.match(line)
        if end and end.group(1).startswith(mark):
            return len(line) - len(line.lstrip(" "))
    return 0


def without_questions(text, questions):
    """Ответ без строк блоков вопросов — их читатель рисует сам.

    Ограду блока кода, открытую в строке вопроса («- a) ```sh»), оставляем:
    без неё закрывающая открыла бы блок, и дальше всё стало бы кодом. Весь блок
    при этом сдвигается к краю: закрывающую с отступом от четырёх пробелов
    Markdown не узнаёт.
    """
    drop = set().union(*(q.rows() for q in questions))
    out, cut, mark, pad = [], False, "", 0
    lines = text.splitlines(keepends=True)
    for i, whole in enumerate(lines):
        line = whole.splitlines()[0]
        end = whole[len(line):]  # свой конец строки: U+2028 и прочие как были
        if mark:
            closer = FENCE_END.match(line)
            if closer and closer.group(1).startswith(mark):
                line, mark = line.lstrip(), ""
            else:
                line = line[:pad].lstrip(" ") + line[pad:]  # табы — отступ кода
            out.append(line + end)
            continue
        if i in drop:
            fence = FENCE.match(line)
            if not fence or (fence.group(2)[0] == "`" and "`" in fence.group(3)):
                cut = True
                continue
            mark = fence.group(2)
            line = line[fence.start(2):]
            pad = min(fence.start(2), closer_indent(lines[i + 1:], mark))
        blank = not (out and out[-1].strip())
        if not line.strip():
            if cut and blank:
                continue  # на месте вырезанного не копим пустые строки
        else:
            if cut and not blank:
                out.append("\n")  # иначе абзац перед «---» стал бы заголовком
            cut = False
        out.append(line + end)
    rest = "".join(out).strip("\r\n")
    return rest if rest.strip() else ""


def limited(text):
    """Не больше MESSAGE_MAX байт UTF-8; обрезанное кончается «…»."""
    data = text.encode("utf-8")
    if len(data) <= MESSAGE_MAX:
        return text
    cut = data[:MESSAGE_MAX - len("…".encode("utf-8"))]
    return cut.decode("utf-8", "ignore").rstrip() + "…"


def recommended(options):
    for letter, text in options.items():
        if RECOMMENDED.search(text):
            return letter
    return None


def analyze(text, id):
    """`choices` и полные вопросы (`asked`) одного разбора — или (None, None).

    Номера и буквы у обоих одни и те же: журнал расхождений сравнивает ответ
    с вопросами, на которые печатали кнопки доски.
    """
    questions = parse(text)
    found = marks(text) if questions else []
    if not found:
        return None, None
    short = {"id": id, "questions": short_questions(questions),
             "marks": found}
    # Сбой в текстах вариантов не стоит кнопок доски: тогда только без файла.
    try:
        full = full_questions(questions)
    except Exception:  # noqa: BLE001
        return short, None
    full = {"id": id, "questions": full}
    # И сбой вырезания не стоит файла: тогда он без `message`.
    try:
        message = limited(without_questions(text, questions))
    except Exception:  # noqa: BLE001
        message = ""
    if message:
        full["message"] = message
    return short, full


def full_questions(questions):
    """Вопрос целиком: текст, тексты вариантов, рекомендованный."""
    full = []
    for q in questions:
        options = q.option_texts()
        item = {
            "n": q.n, "text": q.text,
            "options": options,
            "recommended": recommended(options),
        }
        # Только когда метка есть: у прочих вопросов формат файла прежний.
        if OK_MARK.search(q.text):
            item["ok"] = True
        full.append(item)
    return full


def questions(text):
    """Полные вопросы без условия меток — или None.

    Для кнопок бота claude-wt (`claude-wt notify`): экрана там нет, метки не
    нужны, а короткое уведомление («**1.** Мержим?» и два слова вариантов)
    меток не даёт вовсе — `analyze` вернул бы None.
    """
    found = parse(text)
    return full_questions(found) if found else None


def choices(text, id):
    return analyze(text, id)[0]


def asked(text, id):
    return analyze(text, id)[1]


def write_atomic(path, data):
    tmp = "%s.%d.tmp" % (path, os.getpid())
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
        os.replace(tmp, path)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def take_mark(path):
    """`at` пометки из `<id>.mark.json`; файл удаляется в любом случае."""
    at = None
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            val = data.get("at")
            if isinstance(val, (int, float)) and not isinstance(val, bool):
                at = val
    except (OSError, ValueError):
        pass
    try:
        os.unlink(path)
    except OSError:
        pass
    return at


def record_answer(answers_path, item, turn_at=0, keep=10):
    """Добавить пункт в `<id>.answers.json` (атомарно, до keep штук).

    При повторном Stop того же хода заменяет пункт того же `kind` с `at > turn_at`.
    """
    old = []
    try:
        with open(answers_path, encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict) and isinstance(data.get("items"), list):
            old = [i for i in data["items"] if isinstance(i, dict)]
    except (OSError, ValueError):
        pass
    kind = item.get("kind")
    if turn_at and turn_at > 0 and kind:
        turn = [
            i for i in old
            if (
                isinstance(i.get("at"), (int, float))
                and not isinstance(i.get("at"), bool)
                and i["at"] > turn_at
            )
        ]
        # Пометку забрал первый stop хода: вопросы получают marked по любому помеченному пункту этого хода.
        if kind == "questions" and any(i.get("kind") == "marked" or i.get("marked") for i in turn):
            item = {**item, "marked": True}
        old = [i for i in old if not (i in turn and i.get("kind") == kind)]
    write_atomic(answers_path, {"items": (old + [item])[-keep:]})


if __name__ == "__main__":
    # Локаль у хука бывает любая, поэтому байты и ASCII в JSON.
    source = sys.stdin.buffer.read().decode("utf-8", "replace")
    args = sys.argv[1:]
    if "--questions" in args:
        # Отдельный режим для бота: одна строка JSON, хуку он не нужен.
        print(json.dumps(questions(source)))
        sys.exit(0)
    found, full = analyze(source, uuid.uuid4().hex)
    if full is not None and "--asked" in args[:-1]:
        write_atomic(args[args.index("--asked") + 1], full)
    print(json.dumps(found))
    if "--free" in args:
        print("true" if found is None and free_question(source) else "false")
