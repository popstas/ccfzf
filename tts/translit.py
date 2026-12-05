"""Текст для ru-модели Silero: латиница → кириллица. Чистые функции, без torch:
их тестирует pytest (tests/test_tts_translit.py).

Почему так: v5_1_ru молча выбрасывает латиницу, а склейка ru- и en-голоса
звучит хуже акцента (решение Стаса 05.12: «лучше акцент, чем склейка»).
Поэтому весь текст читает одна ru-модель, а английское переписано русскими буквами:
- код в бэктиках и пути - выбрасываются, URL - «ссылка»;
- числа - словами по-русски, с ведущим нулём - по цифрам («ноль ноль ноль один»);
- частые термины - по словарю (deploy → деплой, pull request → пулл реквест);
- аббревиатуры (заглавные до 4 букв) и слова без гласных (PR, HTTP, nb) - по буквам
  русскими названиями английских букв («пи ар»);
- остальное - грубо по правилам чтения английского, с акцентом.
В выходе to_cyrillic латиницы нет.
"""
import re
import unicodedata

from segment import number_words

# Латиница с диакритикой (café, Ünicode) - тоже латиница: буквы до U+024F.
LAT_WORD = re.compile(r"[A-Za-zÀ-ÖØ-öø-ɏ]+(?:'[A-Za-zÀ-ÖØ-öø-ɏ]+)*")
LAT = re.compile(r"[A-Za-z]")

LETTERS = {
    "a": "эй", "b": "би", "c": "си", "d": "ди", "e": "и", "f": "эф", "g": "джи",
    "h": "эйч", "i": "ай", "j": "джей", "k": "кей", "l": "эл", "m": "эм", "n": "эн",
    "o": "оу", "p": "пи", "q": "кью", "r": "ар", "s": "эс", "t": "ти", "u": "ю",
    "v": "ви", "w": "дабл ю", "x": "экс", "y": "уай", "z": "зед",
}

# Словарь: частые слова claude-wt и английские служебные. Ключ - в нижнем регистре;
# фразы из нескольких слов идут раньше отдельных слов. Множественное (-s, -es)
# от слова из словаря склоняется само: commits → коммиты.
WORDS = {
    # разработка
    "pull request": "пулл реквест", "merge request": "мёрдж реквест", "code review": "код ревью",
    "pull": "пулл", "request": "реквест", "deploy": "деплой", "deployed": "задеплоен",
    "production": "продакшн", "prod": "прод", "staging": "стейджинг",
    "github": "гитхаб", "gitlab": "гитлаб", "git": "гит", "commit": "коммит", "push": "пуш",
    "merge": "мёрдж", "rebase": "ребейз", "branch": "бранч", "checkout": "чекаут",
    "stash": "стэш", "diff": "дифф", "patch": "патч", "worktree": "ворктри",
    "main": "мейн", "master": "мастер", "review": "ревью", "release": "релиз",
    "build": "билд", "test": "тест", "pytest": "пайтест", "python": "пайтон",
    "node": "нода", "bash": "баш", "zsh": "зи шелл", "shell": "шелл", "tmux": "ти мукс",
    "zellij": "зеллидж", "wezterm": "везтерм", "docker": "докер", "compose": "компоуз",
    "ansible": "ансибл", "linux": "линукс", "windows": "виндоус", "mac": "мак",
    "bug": "баг", "fix": "фикс", "debug": "дебаг", "feature": "фича", "feat": "фича",
    "refactor": "рефактор", "issue": "ишью", "task": "таск", "todo": "туду",
    "readme": "ридми", "json": "джейсон", "yaml": "ямл", "config": "конфиг",
    "env": "энв", "venv": "ви энв", "log": "лог", "error": "эррор", "warning": "ворнинг",
    "timeout": "таймаут", "fallback": "фолбэк", "server": "сервер", "client": "клиент",
    "daemon": "демон", "service": "сервис", "status": "статус", "state": "стейт",
    "token": "токен", "hook": "хук", "plugin": "плагин", "skill": "скилл", "tool": "тул",
    "pipeline": "пайплайн", "workflow": "воркфлоу", "snapshot": "снэпшот",
    "frontend": "фронтенд", "backend": "бэкенд", "code": "код", "file": "файл",
    "web": "веб", "site": "сайт", "page": "пейдж", "email": "имейл", "browser": "браузер",
    "chrome": "хром", "google": "гугл", "obsidian": "обсидиан", "vault": "волт",
    # claude-wt и агенты
    "claude": "клод", "anthropic": "антропик", "codex": "кодекс", "opus": "опус",
    "sonnet": "соннет", "haiku": "хайку", "fable": "фейбл", "advisor": "эдвайзер",
    "agent": "агент", "session": "сессия", "head": "хед", "coord": "коорд",
    "child": "чайлд", "spawn": "спаун", "prompt": "промпт", "compact": "компакт",
    "clear": "клир", "resume": "резюм", "effort": "эффорт", "bot": "бот",
    "telegram": "телеграм", "chat": "чат", "topic": "топик", "silero": "силеро",
    "whisper": "виспер", "voice": "войс", "speaker": "спикер", "model": "модель",
    "manager": "менеджер", "picker": "пикер", "tracker": "трекер", "bus": "бас",
    "inbox": "инбокс", "message": "месседж", "wait": "вейт", "busy": "бизи",
    "idle": "айдл", "live": "лайв", "stop": "стоп", "mode": "мод", "badge": "бейдж",
    "icon": "иконка", "window": "окно", "zone": "зона", "home assistant": "хоум ассистант",
    "home": "хоум", "virt": "вирт", "ccfzf": "си си эф зед эф",
    "post": "пост", "get": "гет", "put": "пут", "ok": "окей", "okay": "окей",
    "queue": "кью", "sapi": "сапи",
}
# Строчные сокращения, которые читают по буквам (заглавные до 4 букв - и так по буквам).
SPELLED = {
    "cli", "id", "api", "url", "uri", "ui", "ux", "ai", "ip", "cpu", "gpu", "pid", "uuid",
    "tts", "stt", "os", "ci", "cd", "pr", "adr", "sdk", "jwt", "sql", "dns", "vpn", "tcp",
    "udp", "usb", "ram", "ssd", "html", "css", "js", "ts", "npm", "ssh", "pc", "mp3",
}
# Служебные слова: у них нет множественного (its - не «иты»).
FUNC = {
    "the": "зе", "a": "э", "an": "эн", "and": "энд",
    "or": "ор", "of": "оф", "to": "ту", "is": "из", "are": "ар", "was": "воз",
    "in": "ин", "on": "он", "at": "эт", "for": "фор", "with": "виз", "by": "бай",
    "my": "май", "you": "ю", "it": "ит", "not": "нот", "no": "ноу", "yes": "йес",
    "one": "уан", "two": "ту", "done": "дан", "come": "кам", "some": "сам",
    "have": "хэв", "give": "гив", "here": "хир", "there": "зер", "where": "вэр",
    "what": "вот", "why": "вай", "who": "ху", "how": "хау", "new": "нью", "old": "олд",
    "all": "олл", "this": "зис", "that": "зэт", "do": "ду", "does": "даз", "go": "гоу",
    "hello": "хеллоу", "world": "ворлд", "ready": "реди", "open": "оупен",
    "close": "клоуз", "send": "сенд", "user": "юзер", "data": "дата", "key": "ки",
    "hi": "хай", "be": "би", "we": "ви", "me": "ми", "he": "хи", "she": "ши",
}
_PHRASES = sorted((k for k in WORDS if " " in k), key=len, reverse=True)
_VOWELS = set("aeiouy")

# Код и ссылки: читать их вслух бессмысленно.
_FENCE = re.compile(r"```.*?(?:```|$)", re.S)
_CODE = re.compile(r"`[^`\n]*`")
_URL = re.compile(r"(?<![\w/])(?:[a-z][a-z0-9+.-]*://|www\.)[^\s<>\"']+", re.I)
_PATHLIKE = re.compile(r"(?<![\w/~.])(?:~|\.{1,2})?/?[\w.~-]*(?:/[\w.~-]+)+/?")


def _is_path(token):
    """ru/en - не путь (читается «ру/эн»); /tmp, ~/x, a/b/c, cli/x.mjs - путь."""
    if not LAT.search(token) and not token.startswith(("/", "~", ".")):
        return False
    if token.startswith(("/", "~", "./", "../")):
        return True
    return token.count("/") >= 2 or bool(re.search(r"\.[A-Za-z0-9]{1,5}$", token))


def strip_code(text):
    """Код в бэктиках и пути - выбросить, URL - «ссылка»."""
    text = _FENCE.sub(" ", text)
    text = _CODE.sub(" ", text)
    text = _URL.sub(lambda m: "ссылка" + _tail_mark(m.group(0)), text)
    return _PATHLIKE.sub(lambda m: " " if _is_path(m.group(0)) else m.group(0), text)


def _tail_mark(url):
    """Точка или запятая в конце URL - знак предложения, а не часть ссылки."""
    m = re.search(r"[.,;:!?)]+$", url)
    return m.group(0) if m else ""


def numbers(text):
    """Числа - словами по-русски: 2.15 → «два точка пятнадцать», 0001 - по цифрам;
    #84 → «номер восемьдесят четыре» (знак # модель выбросила бы)."""
    text = re.sub(r"#\s*(?=\d)", " номер ", text)
    text = re.sub(r"(?<=\d)[.,](?=\d)", " точка ", text)
    return re.sub(r"\d+", lambda m: f" {number_words(m.group(0), 'ru')} ", text)


def spell(word):
    """PR → «пи ар»."""
    return " ".join(LETTERS[c] for c in word.lower() if c in LETTERS)


def is_abbr(word):
    """Заглавные до 4 букв (PR, ADR, HTTP) или слово без гласных (nb, ccfzf)."""
    letters = word.replace("'", "")
    if letters.isupper() and len(letters) <= 4:
        return True
    return not (set(letters.lower()) & _VOWELS)


def plural(ru):
    """Множественное к слову из словаря: коммит → коммиты, хук → хуки, сессия → сессии."""
    if ru.endswith(("я", "й", "ь")):
        return ru[:-1] + "и"
    if ru.endswith("а"):
        return ru[:-1] + ("и" if len(ru) > 1 and ru[-2] in "гкхжшчщ" else "ы")
    if ru[-1] in "аеёиоуыэюя":
        return ru
    return ru + ("и" if ru[-1] in "гкхжшчщ" else "ы")


_CONS = "bcdfghjklmnpqrstvwxz"
_MAGIC = {"a": "эй", "e": "и", "i": "ай", "o": "оу", "u": "ю", "y": "ай"}
_SOFT = {"c": "с", "g": "дж"}
# Буквосочетания по убыванию длины; первое подошедшее в позиции и берётся.
_CLUSTERS = [
    ("ation", "эйшн"), ("tion", "шн"), ("sion", "жн"), ("ture", "чер"), ("ough", "оу"), ("dge", "дж"),
    ("tch", "ч"), ("igh", "ай"), ("sch", "ск"),
    ("ee", "и"), ("ea", "и"), ("oo", "у"), ("ou", "ау"), ("ow", "оу"), ("oa", "оу"),
    ("ai", "эй"), ("ay", "эй"), ("ey", "эй"), ("oi", "ой"), ("oy", "ой"), ("au", "о"),
    ("aw", "о"), ("ew", "ью"), ("sh", "ш"), ("ch", "ч"), ("th", "з"), ("ph", "ф"),
    ("wh", "у"), ("ck", "к"), ("qu", "кв"), ("gh", ""), ("ng", "нг"),
]
_SINGLE = {
    "a": "э", "b": "б", "c": "к", "d": "д", "e": "е", "f": "ф", "g": "г", "h": "х",
    "i": "и", "j": "дж", "k": "к", "l": "л", "m": "м", "n": "н", "o": "о", "p": "п",
    "q": "к", "r": "р", "s": "с", "t": "т", "u": "а", "v": "в", "w": "у", "x": "кс",
    "y": "и", "z": "з",
}


def by_rules(word):
    """Грубо по правилам чтения английского: make → мэйк, file → файл, update → апдейт."""
    w = re.sub(rf"([{_CONS}])\1", r"\1", word.lower().replace("'", ""))
    if w.startswith(("kn", "wr")):
        w = w[1:]
    out = []
    i, n = 0, len(w)
    while i < n:
        rest = w[i:]
        # «Немая e»: гласная + согласная + e в конце слова - гласная читается по имени.
        m = re.match(rf"([aeiouy])([{_CONS}])e$", rest)
        if m and n > 3:
            out.append(_MAGIC[m.group(1)] + _SOFT.get(m.group(2), _SINGLE[m.group(2)]))
            break
        if rest == "le" and i > 0:
            out.append("л")
            break
        if rest == "e" and i > 1:
            break
        hit = next(((k, v) for k, v in _CLUSTERS if rest.startswith(k)), None)
        if hit and hit[0] == "ew" and rest[2:3] in _VOWELS:
            hit = None  # firewall: e + wa, а не «ью»
        if hit:
            out.append(hit[1])
            i += len(hit[0])
            continue
        c = w[i]
        nxt = w[i + 1] if i + 1 < n else ""
        prev = out[-1][-1] if out and out[-1] else ""
        if c in "cg" and nxt in ("e", "i", "y"):
            out.append("с" if c == "c" else "дж")
        elif c == "y" and i == 0 and nxt and nxt not in _CONS:
            out.append("й")
        elif c == "e" and (i == 0 or prev in "аеиоуыэюя"):
            out.append("э")
        elif c == "u" and i == 0 and re.match(rf"u[{_CONS}][aeiouy]", rest):
            out.append("ю")
        elif c == "a" and i == n - 1:
            out.append("а")
        elif c == "u" and i == n - 1:
            out.append("у")
        else:
            out.append(_SINGLE.get(c, ""))
        i += 1
    return "".join(out)


def _camel(word):
    """sessionId → [session, Id]; HTTPServer → [HTTP, Server]."""
    return re.findall(r"[A-Z]+(?![a-z])|[A-Z]?[a-z]+", word)


def word(w):
    """Одно латинское слово → кириллица."""
    w = "".join(c for c in unicodedata.normalize("NFKD", w.replace("ß", "ss")) if not unicodedata.combining(c))
    low = w.lower().replace("'", "")
    if low in WORDS:
        return WORDS[low]
    if low in SPELLED:
        return spell(low)
    # IT, OK, AND заглавными - сокращение, а не служебное слово
    if low in FUNC and not (len(w) > 1 and w.isupper()):
        return FUNC[low]
    for end in ("s", "es"):
        stem = low[: -len(end)]
        if "'" not in w and low.endswith(end) and stem in WORDS:
            return plural(WORDS[stem])
    if is_abbr(w):
        return spell(w)
    parts = _camel(w.replace("'", ""))
    if len(parts) > 1:
        return " ".join(word(p) for p in parts)
    return by_rules(low)


def to_cyrillic(text):
    """Текст для ru-модели: без кода и путей, числа словами, латиница кириллицей."""
    text = strip_code(text)
    text = re.sub(r"(?<=\w)_+(?=\w)", " ", text)  # en_44, v5_1_ru
    text = numbers(text)
    for ph in _PHRASES:
        pat = r"(?<![A-Za-z])" + r"\s+".join(map(re.escape, ph.split())) + r"(?![A-Za-z])"
        text = re.sub(pat, WORDS[ph], text, flags=re.I)
    text = LAT_WORD.sub(lambda m: word(m.group(0)), text)
    # Остаток не стираем: латиница в ru-куске - ошибка (segment.lost_letters), а не тихая потеря.
    text = re.sub(r"[ \t]+([.,!?;:…])", r"\1", text)
    text = re.sub(r"([.,!?;:])(?:\s*[.,;:])+", r"\1", text)
    return re.sub(r"[ \t]{2,}", " ", text).strip()


def plan(text):
    """Текст → [("ru", кусок)]: весь текст одной ru-моделью, длинный - кусками."""
    from segment import chunks, has_letters

    return [("ru", c) for c in chunks(to_cyrillic(text)) if has_letters(c)]
