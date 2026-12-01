"""Дочерние сессии: `head`/`headId` в строке --state и `headId` в дампе.

Источник у обоих один — записи claude-wt-new.

Запуск: python3 tests/test_children.py
"""
import json
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from test_state_mode import (
    A, B, C, SRC, _facts_env, build_home, fresh_session, run_dump, run_state)

CC = harness.load()
HEAD_ID = "cccccccc-1111-2222-3333-444444444444"
# Родитель для самой `C`: HEAD_ID ей не годится, он совпадает с её id.
OTHER_HEAD_ID = "ffffffff-1111-2222-3333-444444444444"


def write_child(d, sid, **rec):
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, sid + ".json"), "w", encoding="utf-8") as fh:
        json.dump(dict({"sessionId": sid, "name": "t-child"}, **rec), fh)


def dump_rows(path):
    with open(path, encoding="utf-8") as fh:
        return {s["id"]: s for s in json.load(fh)["sessions"]}


def test_state_names_the_head_of_a_child():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        # Умолчание каталога — ~/.ccfzf/children, то есть HOME подставной.
        write_child(os.path.join(tmp, ".ccfzf", "children"), A,
                    head="head-x", headId=HEAD_ID)
        got = {s["id"]: s for s in run_state(tmp, "")["sessions"]}
        assert got[A]["head"] == "head-x", got[A]
        assert got[A]["headId"] == HEAD_ID, got[A]
        # Обычная сессия — без ключей, как у todo и comment.
        assert "head" not in got[B] and "headId" not in got[B], got[B]
        # `parent` занят фоновыми форками и записью не трогается. В ответе
        # пустой `parent` опускается (state_record) — значит, ключа нет.
        assert not got[A].get("parent"), got[A]


def test_an_adopted_session_and_a_grandchild_carry_their_heads():
    """Привязанный исполнитель (head-adopt) открывался не через session-new и
    окна в трекере может не иметь — head ему всё равно отдаётся. Внук и его
    head-ребёнок несут каждый своего."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        d = os.path.join(tmp, ".ccfzf", "children")
        write_child(d, A, head="new-h", headId=B, adopted=True,
                    prevHeadId=HEAD_ID, prevHead="old-h", cwd="/x", createdAt=1)
        write_child(d, B, head="top", headId=HEAD_ID)
        got = {s["id"]: s for s in run_state(tmp, "")["sessions"]}
        assert got[A]["head"] == "new-h" and got[A]["headId"] == B, got[A]
        assert got[B]["head"] == "top" and got[B]["headId"] == HEAD_ID, got[B]
        # Служебные поля привязки в строку не попадают: белый список.
        for key in ("adopted", "prevHeadId", "prevHead"):
            assert key not in got[A], (key, got[A])


def test_the_directory_is_configurable_and_can_be_off():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        other = os.path.join(tmp, "elsewhere")
        write_child(other, A, head="h")
        got = run_state(tmp, "", env_extra={"CCFZF_CHILDREN_DIR": other})
        assert got["sessions"][0]["head"] == "h"
        got = run_state(tmp, "", env_extra={"CCFZF_CHILDREN_DIR": ""})
        assert "head" not in got["sessions"][0]


def test_the_python_block_finds_the_default_directory_itself():
    """Пикер на Windows зовёт блок без bash — умолчание обязано совпасть."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        write_child(os.path.join(tmp, ".ccfzf", "children"), A, head="h")
        py = os.path.join(tmp, "ccfzf.py")
        with open(py, "w", encoding="utf-8") as fh:
            fh.write(harness.block())
        env = dict(os.environ)
        env.update(_facts_env(tmp, ""))
        r = subprocess.run([sys.executable, py, "--state"],
                           capture_output=True, text=True, env=env)
        assert r.returncode == 0, r.stderr
        assert json.loads(r.stdout)["sessions"][0]["head"] == "h"


def test_read_children_whitelists():
    with tempfile.TemporaryDirectory() as d:
        write_child(d, A, head="h", headId=HEAD_ID, cwd="/x", createdAt=1)
        write_child(d, B, head=["не строка"], headId="не uuid")
        # Имя файла не uuid, кривой json, чужой sessionId внутри.
        with open(os.path.join(d, "notes.json"), "w") as fh:
            fh.write("{}")
        bad = "dddddddd-1111-2222-3333-444444444444"
        with open(os.path.join(d, bad + ".json"), "w") as fh:
            fh.write("{not json")
        lie = "eeeeeeee-1111-2222-3333-444444444444"
        write_child(d, lie, sessionId=A, head="чужая")
        got = CC["read_children"](d, {A, B, bad, lie})
        assert got == {A: {"head": "h", "headId": HEAD_ID}}, got
        # Читаются только спрошенные: незнакомые id не открываются вовсе.
        assert CC["read_children"](d, {B}) == {}
        assert CC["read_children"](os.path.join(d, "нет"), {A}) == {}
        assert CC["read_children"]("", {A}) == {}


def test_both_dump_writers_carry_the_head_id():
    """Файл пишут оба режима: поле, которое знает только `--state`, стирал бы
    `--dump`, а его зовёт хук SessionStart на каждом старте сессии."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        write_child(os.path.join(tmp, ".ccfzf", "children"), A,
                    head="head-x", headId=HEAD_ID)
        path = os.path.join(tmp, "dump.json")
        run_state(tmp, path, env_extra={"CCFZF_STATE_DUMP_MAX_AGE": "0"})
        by_state = dump_rows(path)
        run_dump(tmp, path)
        by_dump = dump_rows(path)
        for who, rows in (("state", by_state), ("dump", by_dump)):
            assert rows[A]["headId"] == HEAD_ID, (who, rows[A])
            # Имя головы в дамп не едет: дереву нужен только id.
            assert "head" not in rows[A], (who, rows[A])
            assert "headId" not in rows[B], (who, rows[B])


def test_a_child_without_a_transcript_has_the_head_id_in_both_dumps():
    """Новый ребёнок до первого хода попадает в дамп мимо списка файлов."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        write_child(os.path.join(tmp, ".ccfzf", "children"), C,
                    head="head-x", headId=OTHER_HEAD_ID)
        path = os.path.join(tmp, "dump.json")
        with fresh_session(tmp):
            run_state(tmp, path, env_extra={"CCFZF_STATE_DUMP_MAX_AGE": "0"})
            by_state = dump_rows(path)
            run_dump(tmp, path)
            by_dump = dump_rows(path)
        for who, rows in (("state", by_state), ("dump", by_dump)):
            assert rows[C]["headId"] == OTHER_HEAD_ID, (who, rows[C])


def test_dump_without_a_children_directory_has_no_head_id():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        path = os.path.join(tmp, "dump.json")
        run_dump(tmp, path)
        assert "headId" not in dump_rows(path)[A]


def test_dump_with_children_turned_off_has_no_head_id():
    """Запись лежит там, где её нашло бы умолчание: пустая переменная обязана
    выключить чтение, а не вернуть к умолчанию."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        write_child(os.path.join(tmp, ".ccfzf", "children"), A,
                    head="head-x", headId=HEAD_ID)
        path = os.path.join(tmp, "dump.json")
        # Код выхода 0 проверяет сама run_dump.
        run_dump(tmp, path, env_extra={"CCFZF_CHILDREN_DIR": ""})
        assert "headId" not in dump_rows(path)[A]


def test_every_dump_call_passes_the_children_directory():
    """Вызовов `py dump` два, а сквозные тесты доходят только до `--dump`.
    Второй, в dump_state(), работает за интерактивным fzf: без каталога
    каждый запуск ccfzf руками стирал бы `headId` из дампа."""
    with open(SRC, encoding="utf-8") as fh:
        text = fh.read().replace("\\\n", " ")
    calls = [line.strip() for line in text.splitlines()
             if line.strip().startswith("py dump ")]
    assert len(calls) == 2, calls
    for call in calls:
        args = call.split(">", 1)[0].split()
        assert args[-1] == '"$CHILDREN_DIR"', call
        # Режим читает каталог как sys.argv[8]. `py` здесь на месте argv[0],
        # поэтому номера совпадают; пропавший сосед сдвинул бы каталог молча.
        assert args.index('"$CHILDREN_DIR"') == 8, call


if __name__ == "__main__":
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print("ok", name)
