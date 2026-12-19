"""Достать python-блок из ccfzf и выполнить его в отдельном пространстве имён.

Блок живёт heredoc-ом внутри bash-скрипта, поэтому импортировать его нечем:
файла с ним не существует. Вырезается он по тем же меткам, по которым его
читает сам bash, и выполняется с argv из одного элемента — тогда ни одна
ветка разбора режима не срабатывает и наружу остаются только определения.

Открывающая метка ищется без перевода строки и хвост её строки отбрасывается
отдельно: в скрипте она записана как `read -r -d '' PY <<'PYEOF' || true`, и
поиск по `"<<'PYEOF'\n"` не находит ничего.
"""
import functools
import pathlib
import subprocess
import sys

SRC = pathlib.Path(__file__).resolve().parent.parent / "ccfzf"
BEGIN = "<<'PYEOF'"
END = "\nPYEOF"


def block():
    """Текст python-программы, вырезанный из скрипта.

    Тем же приёмом, что и `load()`, но без исполнения: пикер на Windows кладёт
    эту программу отдельным файлом и зовёт `python`, и проверять её надо ровно
    в этом виде.
    """
    text = SRC.read_text(encoding="utf-8")
    head, marker, rest = text.partition(BEGIN)
    if not marker or END not in rest:
        raise AssertionError("python block markers not found in %s" % SRC)
    return rest.split("\n", 1)[1].split(END, 1)[0]


@functools.lru_cache(maxsize=None)
def code():
    """Скомпилированный блок, один на процесс.

    Его грузят 50 с лишним тестовых модулей, а под pytest-xdist каждый воркер
    собирает их все; компиляция 6 тыс. строк — около 30 мс. Объект кода не
    меняется при исполнении: `load()` и `run()` исполняют его каждый в своём
    пространстве имён, как раньше.
    """
    return compile(block(), str(SRC), "exec")


def load():
    ns = {"__name__": "ccfzf_py"}
    saved = sys.argv
    sys.argv = ["ccfzf"]
    try:
        exec(code(), ns)
    finally:
        sys.argv = saved
    return ns


def run(argv):
    """Выполнить блок в режиме `argv[0]` и вернуть (stdout, stderr).

    Ветки режимов живут на верхнем уровне блока, импортировать их нечем и
    вызвать по имени тоже: `load()` намеренно запускает блок с пустым argv,
    чтобы ни одна из них не сработала. Здесь наоборот — argv задаётся целиком,
    а оба потока перехватываются, потому что ветка пишет прямо в них.
    """
    import contextlib
    import io

    ns = {"__name__": "ccfzf_py"}
    out, err = io.StringIO(), io.StringIO()
    saved = sys.argv
    sys.argv = ["ccfzf"] + list(argv)
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            exec(code(), ns)
    finally:
        sys.argv = saved
    return out.getvalue(), err.getvalue()


# --- Общие построители транскриптов -----------------------------------------


def stamp(at):
    """ISO-метка Claude Code (`...Z`) для секунд эпохи."""
    import datetime
    return datetime.datetime.fromtimestamp(
        at, datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def human(at, text="сделай так"):
    """Реплика человека в транскрипте."""
    return {"type": "user", "timestamp": stamp(at),
            "message": {"role": "user", "content": text}}


def write_jsonl(path, records):
    """Записи транскрипта по строке, кириллица как есть (ensure_ascii=False):
    хвост читается по байтам, и экранированная запись была бы другой длины."""
    import json
    with open(path, "w", encoding="utf-8") as fh:
        for r in records:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")


WRAPPER = SRC.parent / "claude-wt-new"


def wrapper_table():
    """Текст таблицы агентов claude-wt-new: блок исполняется один, без остального скрипта."""
    text = WRAPPER.read_text(encoding="utf-8")
    start, end = "# --- agent table ---", "# --- end agent table ---"
    assert start in text and end in text, "в claude-wt-new нет блока таблицы агентов"
    return text[text.index(start):text.index(end)]


def table_call(function, word):
    """(код, вывод) функции таблицы для слова агента."""
    r = subprocess.run(["bash", "-c", "set -euo pipefail\n" + wrapper_table() + '\n"$1" "$2"',
                        "bash", function, word], capture_output=True, text=True, timeout=30)
    assert r.stderr == "", (function, word, r.stderr)
    return r.returncode, r.stdout.strip()
