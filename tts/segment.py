"""Текст для озвучки → отрезки по письму для Silero (режим SILERO_MIXED=1; по
умолчанию весь текст читает ru-модель, см. translit.py). Чистые функции, без torch:
их тестирует pytest (tests/test_tts_segment.py).

Почему так: ru-модель Silero молча выбрасывает латиницу и цифры, en-модель
падает на цифрах и на отрезке из одних знаков. Поэтому:
- split: кириллица → "ru", латиница → "en"; цифры, пробелы и знаки
  прилипают к предыдущему отрезку (в начале текста - к следующему);
- normalize: числа словами на языке отрезка (с ведущим нулём - по цифрам),
  заглавные аббревиатуры до 3 букв (PR, ADR) и слова без гласных (nb, v, HTTP) - по буквам;
- chunks: отрезок длиннее лимита модели делится по концам предложений, потом
  по запятым и пробелам; ничего не теряется.
Регистр не меняется, текст не переводится.
"""
import re

CYR = re.compile(r"[А-Яа-яЁё]")
LAT = re.compile(r"[A-Za-z]")
# ru-модель отказывает примерно с 1000 символов; запас.
MAX_CHUNK = 800


def _script(ch):
    if CYR.match(ch):
        return "ru"
    if LAT.match(ch):
        return "en"
    return None


def split(text, default="ru"):
    """[(lang, text)]: склейка всех кусков даёт исходный text."""
    out = []  # [lang, text]
    lead = ""  # нейтральное до первой буквы
    for ch in text:
        lang = _script(ch)
        if lang is None:
            if out:
                out[-1][1] += ch
            else:
                lead += ch
            continue
        if out and out[-1][0] == lang:
            out[-1][1] += ch
        else:
            out.append([lang, (lead if not out else "") + ch])
            lead = ""
    if not out:
        return [(default, lead)] if lead else []
    return [(lang, t) for lang, t in out]


_RU_DIGITS = ["ноль", "один", "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять"]
_EN_DIGITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]
_POINT = {"ru": "точка", "en": "point"}
_VOWELS = set("aeiouyAEIOUY")


def number_words(digits, lang):
    """'15' → 'пятнадцать'; '0001' → 'ноль ноль ноль один' (ведущий ноль - по цифрам)."""
    if len(digits) > 1 and digits.startswith("0") or len(digits) > 15:
        table = _RU_DIGITS if lang == "ru" else _EN_DIGITS
        return " ".join(table[int(d)] for d in digits)
    from num2words import num2words

    return num2words(int(digits), lang=lang)


# Названия букв словами: на них en-модель читает аббревиатуру внятно. Проверено
# распознаванием: "pee ar, ay dee ar" → "PR, ADR"; "P. R." и "P R" дают паузы и мусор.
_LETTERS = {
    "a": "ay", "b": "bee", "c": "see", "d": "dee", "e": "ee", "f": "ef", "g": "jee",
    "h": "aitch", "i": "eye", "j": "jay", "k": "kay", "l": "el", "m": "em", "n": "en",
    "o": "oh", "p": "pee", "q": "cue", "r": "ar", "s": "es", "t": "tee", "u": "you",
    "v": "vee", "w": "double you", "x": "ex", "y": "why", "z": "zee",
}


def _spell(word):
    return " ".join(_LETTERS[c.lower()] for c in word)


def spell_numbers(text, lang):
    """Числа - словами: 2.15 → «два точка пятнадцать» (ru), 0001 - по цифрам."""
    text = re.sub(r"(?<=\d)[.,](?=\d)", f" {_POINT[lang]} ", text)
    return re.sub(r"\d+", lambda m: f" {number_words(m.group(0), lang)} ", text)


def normalize(text, lang):
    """Числа - словами, латинские аббревиатуры и слова без гласных - по буквам."""
    text = spell_numbers(text, lang)
    if lang == "en":
        def word(m):
            w = m.group(0)
            letters = w.replace("'", "")
            # Короткая аббревиатура (PR, ADR, CLI) или нечитаемое словом (nb, v, HTTP) - по буквам;
            # длинные заглавные (README, ERROR) en-модель читает словом.
            if (len(letters) <= 3 and letters.isupper() and len(letters) >= 2) or not (set(letters) & _VOWELS):
                return _spell(letters)
            return w

        text = re.sub(r"[A-Za-z]+(?:'[A-Za-z]+)*", word, text)  # don't - одно слово
    text = re.sub(r"[ \t]+([.,!?;:…])", r"\1", text)
    return re.sub(r"[ \t]{2,}", " ", text).strip()


def chunks(text, limit=MAX_CHUNK):
    """Куски не длиннее limit; по концам предложений, потом по запятым и пробелам."""
    if len(text) <= limit:
        return [text]
    for sep in (r"(?<=[.!?…\n])\s+", r"(?<=[,;:])\s+", r"\s+"):
        # Одна часть даёт один кусок, и цикл идёт к следующему разделителю.
        out, cur = [], ""
        for p in re.split(sep, text):
            if cur and len(cur) + 1 + len(p) > limit:
                out.append(cur)
                cur = p
            else:
                cur = f"{cur} {p}" if cur else p
        if cur:
            out.append(cur)
        if len(out) > 1:
            return [c for piece in out for c in chunks(piece, limit)]
    return [text[i:i + limit] for i in range(0, len(text), limit)]


def has_letters(text):
    return bool(CYR.search(text) or LAT.search(text))


def lost_letters(lang, text):
    """ru-модель молча выбрасывает некириллические буквы (латиницу, в т.ч. с
    диакритикой, греческие): такой кусок синтезировать нельзя."""
    return lang == "ru" and any(c.isalpha() and not CYR.match(c) for c in text)


def plan(text, default="ru"):
    """Текст → [(lang, кусок для синтеза)]: разрез, нормализация, деление длинных.
    Куски без букв после нормализации (одни знаки) пропускаются: их нечем читать."""
    out = []
    for lang, seg in split(text, default):
        norm = normalize(seg, lang)
        # Число без букв рядом стало словами - язык по получившимся словам.
        if not has_letters(seg) and has_letters(norm):
            lang = "ru" if CYR.search(norm) else "en"
        for c in chunks(norm):
            if has_letters(c):
                out.append((lang, c))
    return out
