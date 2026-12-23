"""hooks/choices.py: вопросы с вариантами и метки строк из последнего ответа.

Весь текст здесь придуман: отрывков из настоящих ответов в тестах нет.
"""
import json
import pathlib
import subprocess
import sys

HOOKS = pathlib.Path(__file__).resolve().parent.parent / "hooks"
SCRIPT = HOOKS / "choices.py"
sys.path.insert(0, str(HOOKS))
# Импорт не должен оставлять __pycache__ в каталоге хуков.
sys.dont_write_bytecode = True
from choices import asked, choices, marks, parse_questions, questions


def q(n, letters):
    return {"n": n, "options": list(letters)}


def batch(first, last):
    return "\n\n".join(f"{n}. Как?\na) x\nb) y" for n in range(first, last + 1))


CASES = [  # (имя, текст, ожидаемые вопросы)
    ("варианты с отступом", "1. Берём?\n   a) да\n   b) нет", [q(1, "ab")]),
    ("списком, с точкой", "2) Как?\n- a. так\n- b. иначе\n- c. никак", [q(2, "abc")]),
    ("жирные", "**1. Как?**\n- **a) так (рекомендую)**\n- **b)** иначе", [q(1, "ab")]),
    ("номер с буквой", "Релиз:\n- **1a** — все три\n- **1b** — один\n- **1c** — нет", [q(1, "abc")]),
    ("в строке вопроса", "1. Можно? a) нет, отказ; b) да.\n2. Нужен ок? a) да; b) нет; c) потом.",
     [q(1, "ab"), q(2, "abc")]),
    ("заголовок", "### 3. Где?\na) тут\nb) там", [q(3, "ab")]),
    ("пять вариантов", "1. Что?\na) 1\nb) 2\nc) 3\nd) 4\ne) 5", [q(1, "abcde")]),
    ("обычный список, потом вопросы", "1. Сделал.\n2. Проверил.\n\n1. Мержим?\n- a) да\n- b) нет", [q(1, "ab")]),
    ("номер дважды — последний", "1. Раз?\na) x\nb) y\n\n1. Два?\na) x\nb) y\nc) z", [q(1, "abc")]),
    ("пропущена буква", "1. Как?\na) так\nc) иначе", []),
    ("один вариант", "1. Как?\na) так", []),
    ("без номера", "Как?\na) так\nb) иначе", []),
    ("кириллица", "1. Как?\nа) так\nб) иначе", []),
    ("блок кода", "```\n1. Как?\na) x\nb) y\n```", []),
    ("цитата", "> 1. Как?\n> a) x\n> b) y", []),
    ("номер вне 1–999", "1000. Как?\na) x\nb) y", []),
    ("пачка 96–100", batch(96, 100), [q(n, "ab") for n in range(96, 101)]),
    ("пачка 101–105", batch(101, 105), [q(n, "ab") for n in range(101, 106)]),
    ("три цифры с буквой", "- **999a** — все\n- **999b** — один", [q(999, "ab")]),
    ("год — не номер вопроса", "2026. Год прошёл.\na) x\nb) y", []),
    ("пусто", "", []),
    # Номера
    ("вопросы, потом обычный список", "1. Мержим?\na) да\nb) нет\n\n1. Сделал.\n2. Проверил.", [q(1, "ab")]),
    ("повтор встаёт на место последнего", "1. Раз?\na) x\nb) y\n2. Два?\na) x\nb) y\n1. Три?\na) x\nb) y\nc) z",
     [q(2, "ab"), q(1, "abc")]),
    ("порядок как в ответе", "3. Раз?\na) x\nb) y\n1. Два?\na) x\nb) y", [q(3, "ab"), q(1, "ab")]),
    ("номер 0", "0. Как?\na) x\nb) y", []),
    ("номер вне 1–999 закрывает прошлый вопрос", "1. Раз?\n1000. Два?\na) x\nb) y", []),
    ("дробь в начале строки — не номер", "1.5 часа на всё\na) x\nb) y", []),
    ("жирный только номер", "**1.** Как?\na) x\nb) y", [q(1, "ab")]),
    # Номер с экранированной точкой или скобкой: Markdown не делает из него список
    ("экранированная точка", "8\\. Берём?\n   a. да\n   b. нет", [q(8, "ab")]),
    ("два экранированных подряд", "9\\. Берём?\n   a. да\n   b. нет\n\n10\\. Ставим?\n   a. да\n   b. нет",
     [q(9, "ab"), q(10, "ab")]),
    ("экранированная скобка", "8\\) Берём?\n   a. да\n   b. нет", [q(8, "ab")]),
    ("экранированная точка в жирном", "**8\\.** Берём?\n- a) да\n- b) нет", [q(8, "ab")]),
    ("экранированный номер закрывает прошлый", "1. Берём?\n2\\. Ставим?\na) да\nb) нет", [q(2, "ab")]),
    ("экранированная дробь — не номер", "1\\.5 часа на всё\na) x\nb) y", []),
    ("экранированный список без вариантов", "1\\. Сделал.\n2\\. Проверил.", []),
    ("экранированная буква — не вариант", "1. Как?\na\\) x\nb\\) y", []),
    # Пропуски и повторы букв
    ("пропуск после двух вариантов", "1. Как?\na) x\nb) y\nd) z", []),
    ("пропуск в строке вопроса", "1. Как? a) x; b) y; d) z", []),
    ("ссылка на вариант внутри варианта", "1. Как?\na) x\nb) как a) но иначе\nc) z", [q(1, "abc")]),
    ("второй вопрос без номера не продолжает первый",
     "1. Как?\na) x\nb) y\n\nА где?\na) x\nb) y\nc) z", [q(1, "ab")]),
    # Варианты в строке
    ("все варианты строкой ниже", "1. Как?\n   a) x; b) y; c) z", [q(1, "abc")]),
    ("варианты после слова", "1. Как?\nВарианты: a) x; b) y", [q(1, "ab")]),
    ("первый вариант на строке номера", "1. a) x\n   b) y\n   c) z\n2. a. x\nb. y", [q(1, "abc"), q(2, "ab")]),
    ("все варианты сразу после номера", "1. a) x; b) y", [q(1, "ab")]),
    ("буквы с двоеточием", "1. Как? a: x, b: y", [q(1, "ab")]),
    ("варианты в скобках", "1. Как? (a) x, (b) y", [q(1, "ab")]),
    ("имена файлов", "1. Правим a.py и b.py?", []),
    ("вызовы в коде", "1. Проверил `f(a) `, `g(b) ` и всё.", []),
    ("вариант в конце скобок", "1. Как?\na) x (см. ветку d) и всё\nb) y", [q(1, "ab")]),
    ("сокращения", "1. Как?\na) x, i.e. так\nb) y, e.g. иначе", [q(1, "ab")]),
    ("обычный текст после вариантов", "1. Как?\na) x\nb) y\n\nСравните x) и z: это разное.", [q(1, "ab")]),
    ("1a в тексте вопроса", "1. Ответь 1a или 1b", []),
    ("1a и скобка в тексте вопроса", "1. Ответь 1a) или 1b)", []),
    # Форма 1a
    ("1a с разными знаками", "1a) x\n1b. y\n- 1c: z\n**1d)** z", [q(1, "abcd")]),
    ("1a под своим номером", "2. Как?\n- 2a — x\n- 2b — y", [q(2, "ab")]),
    ("два вопроса в форме 1a", "1a — x\n1b — y\n2a — x\n2b — y\n2c — z", [q(1, "ab"), q(2, "abc")]),
    ("совет после вопросов", "1. Как?\na) x\nb) y\n2. Где?\na) x\nb) y\n\nСовет:\n- 1a — быстрее\n- 2b — ближе",
     [q(1, "ab"), q(2, "ab")]),
    ("пример ответа — не вопрос", "1. Как?\na) x\nb) y\n\n1a 2b", [q(1, "ab")]),
    # Вложенные списки и абзацы
    ("шаги внутри вопроса", "2. Порядок такой:\n   1) собрать\n   2) проверить\n   3) отдать\n   - a) да\n   - b) нет", [q(2, "ab")]),
    ("шаги внутри варианта", "1. Как?\na) так:\n   1. собрать\n   2. проверить\nb) иначе", [q(1, "ab")]),
    ("вопрос внутри пункта", "1. Про сборку:\n   2. Как?\n      a) x\n      b) y", [q(2, "ab")]),
    ("вопросы с отступом под абзацем", "1. Сделал.\n2. Проверил.\n\nВопросы:\n   1. Как?\n   a) x\n   b) y",
     [q(1, "ab")]),
    ("вопрос без номера после списка", "1. Сделал.\n2. Проверил.\n\nЧто дальше?\na) x\nb) y", []),
    ("пояснение под жирным вопросом", "**1. Как?**\n\nПояснение.\n\na) x\nb) y", [q(1, "ab")]),
    ("буквы в абзаце под заголовком", "## 5. Проверка\n\nСмотрю на три вещи.\n\nВажно: (a) сборка, (b) тесты.", []),
    ("метки задач без знака", "- **3a** собирается\n- **3b** ждёт", []),
    # Чьи варианты: вложенного вопроса или внешнего
    ("вложенные вопросы на одном уровне с вариантами",
     "1. Сборку проверил.\n2. Осталось решить:\n   1. Выкатываем сегодня?\n   a) да\n   b) нет\n"
     "   2. Чистим кеш?\n   a) да\n   b) нет", [q(1, "ab"), q(2, "ab")]),
    ("один вложенный вопрос", "3. Осталось решить:\n   1. Берём?\n   a) да\n   b) нет", [q(1, "ab")]),
    ("вложенные темы без знака вопроса",
     "3. Осталось решить:\n   1. Сроки\n   a) x\n   b) y\n   2. Кеш\n   a) x\n   b) y",
     [q(1, "ab"), q(2, "ab")]),
    ("вопросы с отступом под заголовком",
     "## 3. Вопросы\n\n  1. Берём?\n  a) да\n  b) нет\n\n  2. Ставим?\n  a) да\n  b) нет",
     [q(1, "ab"), q(2, "ab")]),
    ("вопросы с отступом под строкой списка", "1. Сделал.\n2. Проверил.\nВопросы:\n  1. Как?\n  a) x\n  b) y",
     [q(1, "ab")]),
    ("жирный вопрос внутри пункта", "1. Тема\n   **2. Берём?**\n\na) да\nb) нет", [q(2, "ab")]),
    ("вопрос в шагах варианта", "1. Как?\na) так:\n   1. Собрать, всё ли на месте?\nb) иначе", [q(1, "ab")]),
    # Новый раздел без номера
    ("заголовок без номера", "## 1. Что сделано\n\nПоправил.\n\n## Что дальше?\n\na) x\nb) y", []),
    ("заголовок без пустой строки", "1. Сделал.\n2. Проверил.\n## Что дальше?\na) x\nb) y", []),
    ("черта", "### 2. Проверка\n\nГотово.\n\n---\n\nЧто дальше?\n\na) x\nb) y", []),
    ("жирный вопрос без номера", "**2. Проверка**\n\nГотово.\n\n**Что дальше?**\n\n- a) x\n- b) y", []),
    ("жирное слово перед вариантами", "**2. Как?**\n\n**Варианты:**\n\n- a) x\n- b) y", [q(2, "ab")]),
    # Пояснение между вопросом и вариантами
    ("абзац под вопросом", "1. Что с кешем?\n\nЖивёт час.\n\n- a) оставить\n- b) убрать", [q(1, "ab")]),
    ("абзац под жирным вопросом в списке",
     "1. **Как тут?**\n\nТак.\n\na) x\nb) y\n\n2. **Как там?**\n\nТак.\n\na) x\nb) y", [q(1, "ab"), q(2, "ab")]),
    ("список под вопросом", "1. Что с кешем?\n\n- живёт час\n\n- a) оставить\n- b) убрать", [q(1, "ab")]),
    ("абзац внутри вариантов", "1. Выбор\na) сразу\n\nПояснение.\n\nb) потом", [q(1, "ab")]),
    ("варианты в абзаце под вопросом", "1. Что с кешем?\n\nВарианты: a) оставить; b) убрать", [q(1, "ab")]),
    ("варианты в абзаце с отступом", "1. Про кеш\n\n   Варианты: a) оставить; b) убрать", [q(1, "ab")]),
    ("варианты сразу после знака вопроса", "### 1. Сроки\n\nОдно или оба? a) одно; b) оба", [q(1, "ab")]),
    ("буквы не сразу после знака вопроса", "## 5. Проверка\n\nТак годится? Важно: (a) сборка, (b) тесты.", []),
    # Посторонние буквы в тексте
    ("диск c", "1. Куда писать?\na) в сеть\nb) на диск c: напрямую", [q(1, "ab")]),
    ("буквы в пояснении", "1. Как?\nПлан a: старый, план b: новый.\na) x\nb) y\nc) z", [q(1, "abc")]),
    ("буква в конце варианта", "1. Как?\na) в поле x.\nb) никуда", [q(1, "ab")]),
    ("диск d", "1. Как?\na) на диск d: сразу\nb) в сеть", [q(1, "ab")]),
    ("сравнение с c", "1. Как?\na) быстрее, чем c.\nb) y\nc) z", [q(1, "abc")]),
    ("вариант в тексте вопроса", "1. Берём вариант a) из плана?\na) да\nb) нет\nc) потом", [q(1, "abc")]),
    ("варианты в тексте вопроса", "1. Что лучше: a) или b)?\na) x\nb) y\nc) z", [q(1, "abc")]),
    ("разные знаки в строке", "1. Пишем в поле a) или на диск b: ?", []),
    ("последний вариант на своей строке", "1. Как? a) x; b) y;\nc) z", [q(1, "abc")]),
    ("пропуск перед вариантом на своей строке", "1. Как? a) x; b) y;\nd) z", []),
    # Пометка у варианта и длинные номера
    ("пометка у 1a", "- **1a** — да\n- **1b** — нет\n- **1c** (рекомендую) — потом", [q(1, "abc")]),
    ("пометка у первого 2a", "- **2a** (рекомендую) — сразу\n- **2b (запасной)** — потом", [q(2, "ab")]),
    ("тире без пробела", "1a—x\n1b—y", []),
    ("1a заново", "1a — x\n1b — y\n\n1a — x\n1b — y\n1c — z", [q(1, "abc")]),
    ("длинный номер с нулями", "0100) Как?\na) x\nb) y\n0012. Как?\na) x\nb) y\n0012a — x\n0012b — y", []),
    # Блоки кода и цитаты
    ("код в пункте списка", "1. Запустил:\n2. ```sh\n   ls\n   ```\n\n3. Мержим?\na) да\nb) нет", [q(3, "ab")]),
    ("код в пункте со скобкой", "1) ```\nls\n```\n\n1. Мержим?\na) да\nb) нет", [q(1, "ab")]),
    ("код в варианте", "1. Как?\na) ```sh\n   1. ls\n   ```\nb) никак\n2. Где?\na) x\nb) y",
     [q(1, "ab"), q(2, "ab")]),
    ("ограда с пунктом не закрывает блок", "```md\n- ```\n1. Как?\na) x\nb) y\n```", []),
    ("кавычки в одной строке — не блок", "```x``` и всё\n1. Как?\na) x\nb) y", [q(1, "ab")]),
    ("варианты в цитате", "1. Как?\n> Варианты: a) x; b) y", []),
    ("код с тильдами", "~~~\n1. Как?\na) x\nb) y\n~~~", []),
    ("внутри блока другая ограда", "````\n```\n1. Как?\na) x\nb) y\n````", []),
    ("вопрос после блока кода", "```sh\n1. ls\n```\n1. Как?\na) x\nb) y", [q(1, "ab")]),
    ("блок кода внутри вопроса", "1. Как?\n```\n2. ls\n```\na) x\nb) y", [q(1, "ab")]),
    ("цитата внутри вопроса", "1. Как?\n> 2. Где?\na) x\nb) y", [q(1, "ab")]),
    ("переводы строк Windows", "1. Как?\r\na) x\r\nb) y\r\n", [q(1, "ab")]),
]


def test_parse_questions():
    failed = []
    for name, text, want in CASES:
        got = parse_questions(text)
        if got != want:
            failed.append("%s: %r вместо %r" % (name, got, want))
    assert not failed, "\n" + "\n".join(failed)


# ---- marks ----

def test_mark_is_the_first_40_letters_and_digits():
    text = "Это **длинная** строка ответа, её видно на экране целиком"
    assert marks(text) == ["Этодлиннаястрокаответаеёвиднонаэкранецел"]


def test_mark_needs_20_letters_and_digits():
    assert marks("а" * 19) == []
    assert marks("а" * 10 + " _-_ " + "1" * 10) == ["а" * 10 + "1" * 10]


def test_mark_keeps_the_link_text_only():
    text = "Смотри [текст](https://x.test) и ещё несколько слов"
    assert marks(text) == ["Смотритекстиещёнесколькослов"]
    text = "Смотри [текст](https://x.test/a_(b)) и ещё несколько слов"
    assert marks(text) == ["Смотритекстиещёнесколькослов"]


def test_marks_skip_tables_and_code():
    text = ("| длинная строка таблицы | ещё одна ячейка |\n"
            "```\nдлинная строка внутри блока кода\n```\n"
            "длинная строка обычного текста")
    assert marks(text) == ["длиннаястрокаобычноготекста"]


def test_marks_skip_code_that_opens_on_a_list_item():
    text = ("2. ```sh\n   длинная строка внутри блока кода\n   ```\n"
            "длинная строка обычного текста")
    assert marks(text) == ["длиннаястрокаобычноготекста"]


def test_marks_drop_repeats_and_keep_the_last_60():
    lines = ["строка ответа под номером %03d" % i for i in range(70)]
    got = marks("\n".join(lines + [lines[-1], lines[65]]))
    order = list(range(10, 65)) + [66, 67, 68, 69, 65]
    assert got == ["строкаответаподномером%03d" % i for i in order], got


# ---- choices и запуск ----

ASK = "1. Выкатываем сегодня или ждём завтра?\n- a) да\n- b) нет"


def test_choices_need_questions_and_marks():
    assert choices("1. A?\na) x\nb) y", "i") is None, "меток нет"
    assert choices("Длинный ответ без единого вопроса", "i") is None
    assert choices(ASK, "i") == {
        "id": "i", "questions": [q(1, "ab")],
        "marks": ["1Выкатываемсегодняилиждёмзавтра"]}


def run(data):
    # LANG=C и чужой stdin: кодировку хук не выбирает.
    return subprocess.run([sys.executable, str(SCRIPT)], input=data, capture_output=True,
                          env={"LANG": "C", "PATH": "/usr/bin:/bin"}, timeout=10)


def test_script_prints_one_json_line_with_a_fresh_id():
    ids = set()
    for _ in range(2):
        res = run(ASK.encode("utf-8"))
        assert res.returncode == 0, res.stderr
        assert res.stdout.count(b"\n") == 1 and res.stdout.endswith(b"\n"), res.stdout
        got = json.loads(res.stdout)
        assert got["questions"] == [q(1, "ab")]
        assert got["marks"] == ["1Выкатываемсегодняилиждёмзавтра"]
        assert len(got["id"]) == 32
        ids.add(got["id"])
    assert len(ids) == 2, "каждый запуск — новый id"


def test_script_without_questions_prints_null():
    assert run(b"").stdout == b"null\n"
    res = run(b"\xff\xfe" + ASK.encode("utf-8")[:20])
    assert res.returncode == 0 and res.stdout == b"null\n", res


# ---- asked: полные вопросы для журнала расхождений ----

INTRO = "Вступление ответа, по нему видно экран.\n\n"


def test_asked_keeps_question_and_option_text():
    text = INTRO + "**1.** Как строим?\n- a) A, потом B (рекомендую)\n- b) Сразу B"
    got = asked(text, "i")
    assert got["id"] == "i"
    assert got["questions"][0] == {
        "n": 1, "text": "Как строим?",
        "options": {"a": "A, потом B (рекомендую)", "b": "Сразу B"},
        "recommended": "a"}, got


def test_asked_recommended_forms():
    def rec(a, b):
        return asked(INTRO + "1. Как?\n- a) %s\n- b) %s" % (a, b), "i")["questions"][0]["recommended"]

    assert rec("так (рекомендую: картина проекта у head)", "иначе") == "a"
    assert rec("так", "иначе (Recommended)") == "b"
    assert rec("так", "иначе **(РЕКОМЕНДУЮ)**") == "b"
    assert rec("так", "иначе") is None
    assert rec("так (не рекомендую)", "иначе") is None, "скобка начинается не с «рекоменд»"


def test_asked_keeps_long_texts_whole():
    ask, option = "слово " * 200 + "да?", "слово " * 200 + "(рекомендую)"
    got = asked(INTRO + "**1.** " + ask + "\n- a) так\n- b) " + option, "i")["questions"][0]
    assert got == {"n": 1, "text": ask, "options": {"a": "так", "b": option}, "recommended": "b"}, got


def test_asked_inline_and_numbered_options():
    got = asked(INTRO + "1. Можно? a) нет, отказ; b) да (рекомендую).", "i")["questions"][0]
    assert got["text"] == "Можно? a) нет, отказ; b) да (рекомендую)."
    assert got["options"] == {"a": "нет, отказ", "b": "да (рекомендую)."}, got
    assert got["recommended"] == "b"
    got = asked(INTRO + "Релиз:\n- **1a** (рекомендую) — все три\n- **1b** — один", "i")["questions"][0]
    assert got["options"] == {"a": "(рекомендую) — все три", "b": "один"}, got
    assert got["recommended"] == "a"


def test_asked_letters_match_choices():
    seen = 0
    for name, text, _ in CASES:
        found = choices(INTRO + text, "i")
        if found is None:
            assert asked(INTRO + text, "i") is None, name
            continue
        seen += 1
        got = asked(INTRO + text, "i")
        assert [{"n": x["n"], "options": list(x["options"])} for x in got["questions"]] \
            == found["questions"], name
    assert seen > 30, seen


def test_asked_is_none_without_choices():
    assert asked("1. A?\na) x\nb) y", "i") is None, "меток нет — и choices нет"
    assert asked("Длинный ответ без единого вопроса", "i") is None


def test_script_writes_asked_file(tmp_path):
    path = tmp_path / "s.asked.json"
    res = subprocess.run([sys.executable, str(SCRIPT), "--free", "--asked", str(path)],
                         input=ASK.encode("utf-8"), capture_output=True,
                         env={"LANG": "C", "PATH": "/usr/bin:/bin"}, timeout=10)
    assert res.returncode == 0, res.stderr
    lines = res.stdout.decode().splitlines()
    assert len(lines) == 2 and lines[1] == "false", res.stdout
    printed = json.loads(lines[0])
    saved = json.loads(path.read_text(encoding="utf-8"))
    assert saved["id"] == printed["id"]
    assert saved["questions"] == [{"n": 1, "text": "Выкатываем сегодня или ждём завтра?",
                                   "options": {"a": "да", "b": "нет"}, "recommended": None}]
    assert list(tmp_path.iterdir()) == [path], "временный файл не остался"


def test_script_without_questions_leaves_asked_file(tmp_path):
    path = tmp_path / "s.asked.json"
    path.write_text("old", encoding="utf-8")
    res = subprocess.run([sys.executable, str(SCRIPT), "--asked", str(path)],
                         input="Принял, жду.".encode("utf-8"), capture_output=True,
                         env={"LANG": "C", "PATH": "/usr/bin:/bin"}, timeout=10)
    assert res.stdout == b"null\n", res
    assert path.read_text(encoding="utf-8") == "old", "файл трогает только хук"


def test_asked_failure_keeps_choices(monkeypatch):
    import choices as mod

    def boom(self):
        raise RuntimeError("x")

    want = choices(INTRO + ASK, "i")
    monkeypatch.setattr(mod.Question, "option_texts", boom)
    assert choices(INTRO + ASK, "i") == want
    assert asked(INTRO + ASK, "i") is None


# --questions: полные вопросы для кнопок бота claude-wt, без условия меток.

def test_questions_without_marks():
    short = "**1.** Мержим?\n- a) Да (рекомендую)\n- b) Нет"
    assert asked(short, "i") is None, "меток нет — у хука вопросов нет"
    assert questions(short) == [{"n": 1, "text": "Мержим?",
                                 "options": {"a": "Да (рекомендую)", "b": "Нет"},
                                 "recommended": "a"}]
    assert questions("Принял, жду.") is None


def test_questions_match_asked():
    seen = 0
    for name, text, _ in CASES:
        full = asked(INTRO + text, "i")
        if full is None:
            continue
        seen += 1
        assert questions(INTRO + text) == full["questions"], name
    assert seen > 30, seen


def test_script_questions_mode(tmp_path):
    def run(text):
        res = subprocess.run([sys.executable, str(SCRIPT), "--questions"],
                             input=text.encode("utf-8"), capture_output=True,
                             env={"LANG": "C", "PATH": "/usr/bin:/bin"}, timeout=10, cwd=tmp_path)
        assert res.returncode == 0, res.stderr
        return res.stdout.decode()
    out = run("**1.** Берём?\n- a) да\n- b) нет\n\n**2.** Когда?\n- a) сегодня\n- b) завтра\n- c) потом")
    assert out.count("\n") == 1, out
    got = json.loads(out)
    assert [(q["n"], list(q["options"])) for q in got] == [(1, ["a", "b"]), (2, ["a", "b", "c"])]
    assert run("Принял, жду.") == "null\n"
    assert list(tmp_path.iterdir()) == [], "режим ничего не пишет"


def test_ok_mark_goes_to_full_questions_only():
    """` (ок)` в конце строки вопроса — `ok: true` в asked/--questions; короткий `choices` прежний."""
    text = ("Вступление ответа, по нему видно экран.\n\n"
            "**1.** Мержим PR? (ок)\n- a) да\n- b) нет\n\n"
            "**2.** Выкатываем? (OK)\n- a) да\n- b) нет\n\n"
            "**3.** Как строим (ок) дальше?\n- a) так\n- b) иначе")
    full = questions(text)
    assert [q.get("ok") for q in full] == [True, True, None]
    assert "ok" not in full[2]
    assert [q.get("ok") for q in asked(text, "x")["questions"]] == [True, True, None]
    assert choices(text, "x")["questions"] == [
        {"n": 1, "options": ["a", "b"]}, {"n": 2, "options": ["a", "b"]}, {"n": 3, "options": ["a", "b"]}]


# `message` — ответ без блока вопросов (пикер рисует его под вопросами).
def message(text):
    return asked(text, "i").get("message")


Q = "**1.** Берём?\n- a) да\n- b) нет"


def test_message_is_answer_without_question_block():
    text = INTRO + Q + "\n\nПояснение после.\n\n**2.** Когда?\n- a) сейчас\n- b) потом\n"
    assert message(text) == "Вступление ответа, по нему видно экран.\n\nПояснение после."


def test_message_cuts_every_question_form():
    for block in ("- **1a** — все три\n- **1b** — один",
                  "1. Можно? a) нет, отказ; b) да.",
                  "**1.** Как быть\nВарианты: a) так; b) иначе.",
                  "**1.** Как?\n- a) так; b) иначе",
                  "**1.** Как? a) так; b) иначе\n- c) никак",
                  "1. a) так\nb) иначе"):
        assert message(INTRO + block + "\n\nХвост.") == INTRO + "Хвост.", block


def test_message_keeps_code_quotes_lists_and_notes():
    kept = ("Вступление ответа, по нему видно экран.\n\n"
            "1. Сделал.\n2. Проверил.\n\n"
            "```\n**1.** Не вопрос?\n- a) x\n- b) y\n\n\n```\n\n"
            "> **1.** Тоже не вопрос?\n> - a) x\n> - b) y\n\n"
            "    отступ кода")
    note = "Пояснение под вопросом.\n- a) лучше, потому что короче"
    assert message(kept + "\n\n" + Q + "\n\n" + note) == kept + "\n\n" + note


def test_message_repeated_number_cuts_only_the_shown_question():
    old = "1. Раз?\na) x\nb) y"
    assert message(INTRO + old + "\n\n1. Два?\na) z\nb) w") == INTRO + old


def test_message_keeps_fence_opened_by_option():
    text = INTRO + "**1.** Чем?\n- a) ```sh\n  make\n  ```\n- b) руками"
    assert message(text) == INTRO + "```sh\nmake\n```"


def test_message_dedents_promoted_fence():
    # Закрывающая с отступом 8 пробелов без пункта списка блок не закрыла бы.
    text = INTRO + "**1.** Чем?\n   - a) ~~~\n           make -j\n        ~~~\n   - b) руками\n\nХвост."
    assert message(text) == INTRO + "~~~\n   make -j\n~~~\n\nХвост."


def test_message_promoted_fence_keeps_tabs():
    text = INTRO + "**1.** Чем?\n- a) ```py\nif x:\n\t\treturn\n```\n- b) руками"
    assert message(text) == INTRO + "```py\nif x:\n\t\treturn\n```"


def test_message_promoted_fence_keeps_relative_indent():
    text = INTRO + "**1.** Чем?\n- a) ```py\n  if ready:\n    run()\n  ```\n- b) руками"
    assert message(text) == INTRO + "```py\nif ready:\n  run()\n```"


def test_message_keeps_odd_line_breaks():
    kept = "```\nx\u2028y\x0bz\n```"
    assert message(INTRO + kept + "\n\n" + Q) == INTRO + kept
    assert message((INTRO + Q + "\n\nХвост.").replace("\n", "\r\n")) == (INTRO + "Хвост.").replace("\n", "\r\n")


def test_message_does_not_glue_paragraph_to_divider():
    assert message(INTRO + "Абзац\n" + Q + "\n---") == INTRO + "Абзац\n\n---"


def test_no_message_when_only_questions():
    got = asked("**1.** Выкатываем сегодня или ждём до завтра?\n- a) да\n- b) нет\n\n", "i")
    assert sorted(got) == ["id", "questions"]


def test_message_is_cut_by_utf8_bytes():
    # Нечётный сдвиг: граница попадает в середину кириллической буквы.
    for head in ("", "x"):
        got = message(head + "ж" * 20000 + "\n\n" + Q)
        assert 16 * 1024 - 2 <= len(got.encode("utf-8")) <= 16 * 1024, head
        assert got.endswith("ж…") and "�" not in got
    exact = "x" * (16 * 1024)
    assert message(exact + "\n\n" + Q) == exact


def test_failed_cut_keeps_questions(monkeypatch):
    import choices as mod
    monkeypatch.setattr(mod, "without_questions", lambda *a: 1 / 0)
    got = mod.asked(INTRO + Q, "i")
    assert got["questions"] and "message" not in got
