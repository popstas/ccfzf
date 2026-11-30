"""hooks/choices.py: вопросы с вариантами и метки строк из последнего ответа.

Весь текст здесь придуман: отрывков из настоящих ответов в тестах нет.

Запуск: python3 tests/test_choices.py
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
from choices import choices, marks, parse_questions


def q(n, letters):
    return {"n": n, "options": list(letters)}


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
    ("номер вне 1–99", "100. Как?\na) x\nb) y", []),
    ("пусто", "", []),
    # Номера
    ("вопросы, потом обычный список", "1. Мержим?\na) да\nb) нет\n\n1. Сделал.\n2. Проверил.", [q(1, "ab")]),
    ("повтор встаёт на место последнего", "1. Раз?\na) x\nb) y\n2. Два?\na) x\nb) y\n1. Три?\na) x\nb) y\nc) z",
     [q(2, "ab"), q(1, "abc")]),
    ("порядок как в ответе", "3. Раз?\na) x\nb) y\n1. Два?\na) x\nb) y", [q(3, "ab"), q(1, "ab")]),
    ("номер 0", "0. Как?\na) x\nb) y", []),
    ("номер вне 1–99 закрывает прошлый вопрос", "1. Раз?\n100. Два?\na) x\nb) y", []),
    ("дробь в начале строки — не номер", "1.5 часа на всё\na) x\nb) y", []),
    ("жирный только номер", "**1.** Как?\na) x\nb) y", [q(1, "ab")]),
    # Пропуски и повторы букв
    ("пропуск после двух вариантов", "1. Как?\na) x\nb) y\nd) z", []),
    ("пропуск в строке вопроса", "1. Как? a) x; b) y; d) z", []),
    ("ссылка на вариант внутри варианта", "1. Как?\na) x\nb) как a) но иначе\nc) z", [q(1, "abc")]),
    ("второй вопрос без номера не продолжает первый",
     "1. Как?\na) x\nb) y\n\nА где?\na) x\nb) y\nc) z", [q(1, "ab")]),
    # Варианты в строке
    ("все варианты строкой ниже", "1. Как?\n   a) x; b) y; c) z", [q(1, "abc")]),
    ("варианты после слова", "1. Как?\nВарианты: a) x; b) y", [q(1, "ab")]),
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
    # Блоки кода и цитаты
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


def test_marks_drop_repeats_and_keep_the_last_60():
    lines = ["строка ответа под номером %03d" % i for i in range(70)]
    got = marks("\n".join(lines + [lines[-1], lines[65]]))
    want = ["строкаответаподномером%03d" % i for i in range(70)]
    assert sorted(got) == want[10:], got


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


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
    print("ok")
