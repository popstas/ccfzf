"""Модель исполнителя на карточках: `agent.model`/`agent.modelFamily` и `leaf`.

Модель — сырой model.id из входа статуслайна (status.json, затем state.json),
семейство — слово после `claude-`. `leaf` — у сессии нет детей (записей
claude-wt-new с её `headId`, закрытый ребёнок не в счёт) и метки head без единой
записи ребёнка (свежая голова).
"""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from test_deploy_field import both, make_live
from test_state_mode import A, B, build_home, run_state

CC = harness.load()

C = "cccccccc-1111-2222-3333-444444444444"

# Одна таблица на оба разбора — jq в wt-progress.sh и model_family в ccfzf.
FAMILIES = [
    ("claude-opus-5-5[1m]", "opus"),
    ("claude-sonnet-5-5", "sonnet"),
    ("claude-haiku-5-5", "haiku"),
    ("claude-fable-5-2", "fable"),
    ("claude-Mythos-1", "mythos"),
    ("claude-3-5-sonnet-20241022", ""),
    ("claude-haiku", ""),
    ("gpt-5.2", ""),
    ("", ""),
]


def test_model_family_table():
    for model, fam in FAMILIES:
        assert CC["model_family"](model) == fam, model


def test_model_fields_only_when_known():
    assert CC["model_fields"]("") == {}
    assert CC["model_fields"](None) == {}
    assert CC["model_fields"](7) == {}
    assert CC["model_fields"]("gpt-5") == {"model": "gpt-5"}
    assert CC["model_fields"]("claude-opus-5-5[1m]") == {
        "model": "claude-opus-5-5[1m]", "modelFamily": "opus"}


def child(tmp, sid, head_id, name="kid"):
    d = os.path.join(tmp, ".ccfzf", "children")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, sid + ".json"), "w", encoding="utf-8") as fh:
        json.dump({"sessionId": sid, "name": name, "head": "boss", "headId": head_id,
                   "cwd": "/p", "createdAt": 1}, fh)


def head_mark(tmp, sid, body=None):
    d = os.path.join(tmp, ".ccfzf", "heads")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, sid + ".json"), "w", encoding="utf-8") as fh:
        fh.write(json.dumps(body) if body is not None else "")


def status_files(tmp, sid, status=None, state=None):
    d = os.path.join(tmp, ".claude", "claude-wt")
    os.makedirs(d, exist_ok=True)
    if status is not None:
        with open(os.path.join(d, sid + ".status.json"), "w", encoding="utf-8") as fh:
            json.dump(dict({"sessionId": sid, "costUsd": 1, "contextPct": 10, "updated": 1}, **status), fh)
    if state is not None:
        with open(os.path.join(d, sid + ".state.json"), "w", encoding="utf-8") as fh:
            json.dump(dict({"sessionId": sid, "state": "review", "updated": 1}, **state), fh)


def test_leaf_everywhere():
    """Голова с ребёнком — не лист, ребёнок и посторонняя — листья; ключ булев всегда."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B, C])
        make_live(tmp, A, B, C)
        child(tmp, B, A)
        for who, rows in zip(("state", "dump/state", "dump/dump"), both(tmp)):
            assert rows[A]["leaf"] is False, (who, rows[A])
            assert rows[B]["leaf"] is True, (who, rows[B])
            assert rows[C]["leaf"] is True, (who, rows[C])
            # headId у ребёнка — как и раньше: читатель фильтрует по нему сам.
            assert rows[B]["headId"] == A, (who, rows[B])


def test_a_closed_child_does_not_hold_the_head():
    """Ребёнок закрыт (нет ни процесса, ни окна) - запись есть, голова снова лист."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        make_live(tmp, A)
        child(tmp, C, A)  # у C транскрипта нет вовсе
        for who, rows in zip(("state", "dump/state", "dump/dump"), both(tmp)):
            assert rows[A]["leaf"] is True, (who, rows[A])


def test_a_closed_child_with_a_transcript_does_not_hold_the_head():
    """Закрытый ребёнок с транскриптом (строка в списке, live=false) - то же."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        make_live(tmp, A)  # B - транскрипт без процесса
        child(tmp, B, A)
        for who, rows in zip(("state", "dump/state", "dump/dump"), both(tmp)):
            assert rows[B]["live"] is False, (who, rows[B])
            assert rows[A]["leaf"] is True, (who, rows[A])


def test_a_live_child_keeps_the_head_a_parent_next_to_a_closed_one():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        make_live(tmp, A, B)
        child(tmp, B, A)
        child(tmp, C, A)  # закрытый брат
        for who, rows in zip(("state", "dump/state", "dump/dump"), both(tmp)):
            assert rows[A]["leaf"] is False, (who, rows[A])


def test_a_marked_head_with_only_closed_children_is_a_leaf():
    """Метка вечная, но голова, чьи дети все закрыты, снова лист (решение 06.12)."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        make_live(tmp, A)
        head_mark(tmp, A)
        child(tmp, C, A)
        for who, rows in zip(("state", "dump/state", "dump/dump"), both(tmp)):
            assert rows[A]["leaf"] is True, (who, rows[A])


def test_a_marked_head_with_a_live_child_is_not_a_leaf():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        make_live(tmp, A, B)
        head_mark(tmp, A)
        child(tmp, B, A)
        child(tmp, C, A)
        for who, rows in zip(("state", "dump/state", "dump/dump"), both(tmp)):
            assert rows[A]["leaf"] is False, (who, rows[A])


def test_live_filter_only_in_parent_ids_not_in_edges():
    """Рёбра (сумма дерева) считают и закрытых: срез по живости - только в parent_ids."""
    with tempfile.TemporaryDirectory() as tmp:
        child(tmp, B, A)
        child(tmp, C, A)
        d = os.path.join(tmp, ".ccfzf", "children")
        marks = os.path.join(tmp, "no-marks")
        assert CC["child_edges"](d)[A] == [[B, 1, "kid", ""], [C, 1, "kid", ""]]
        assert CC["parent_ids"](d, None, None, marks, live=set()) == set()
        assert CC["parent_ids"](d, None, None, marks, live={C}) == {A}
        assert CC["parent_ids"](d, None, None, marks, live=set(), live_heads={B}) == {B}
        # Метка: держит голову без записей детей; с записями (все закрыты) - нет.
        os.makedirs(marks)
        for sid in (A, B):
            open(os.path.join(marks, sid + ".json"), "w").close()
        assert CC["parent_ids"](d, None, None, marks, live=set()) == {B}
        assert CC["parent_ids"](d, None, None, marks) == {A, B}


def test_a_head_mark_without_children_is_not_a_leaf():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        make_live(tmp, A, B)
        head_mark(tmp, A)  # пустой файл — метка всё равно
        for who, rows in zip(("state", "dump/state", "dump/dump"), both(tmp)):
            assert rows[A]["leaf"] is False, (who, rows[A])
            assert rows[B]["leaf"] is True, (who, rows[B])


def test_heads_dir_is_configurable():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        make_live(tmp, A)
        other = os.path.join(tmp, "marks")
        os.makedirs(other)
        open(os.path.join(other, A + ".json"), "w").close()
        state, _, _ = both(tmp, {"CCFZF_HEADS_DIR": other})
        assert state[A]["leaf"] is False, state[A]
        state, _, _ = both(tmp)
        assert state[A]["leaf"] is True, state[A]


def test_junk_children_records_do_not_make_parents():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        make_live(tmp, A, B)
        d = os.path.join(tmp, ".ccfzf", "children")
        os.makedirs(d)
        # Имя и sessionId внутри расходятся.
        with open(os.path.join(d, C + ".json"), "w") as fh:
            json.dump({"sessionId": B, "headId": A}, fh)
        # headId не UUID, битый JSON, не объект, не .json.
        with open(os.path.join(d, B + ".json"), "w") as fh:
            json.dump({"sessionId": B, "headId": "boss"}, fh)
        with open(os.path.join(d, "dddddddd-1111-2222-3333-444444444444.json"), "w") as fh:
            fh.write("{not json")
        with open(os.path.join(d, "eeeeeeee-1111-2222-3333-444444444444.json"), "w") as fh:
            fh.write("[]")
        with open(os.path.join(d, C + ".json.tmp"), "w") as fh:
            json.dump({"sessionId": C, "headId": B}, fh)
        for who, rows in zip(("state", "dump/state", "dump/dump"), both(tmp)):
            assert rows[A]["leaf"] is True and rows[B]["leaf"] is True, (who, rows)


def test_children_off_leaves_only_head_marks():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        make_live(tmp, A, B)
        child(tmp, B, A)
        state, _, _ = both(tmp, {"CCFZF_CHILDREN_DIR": ""})
        assert state[A]["leaf"] is True and "headId" not in state[B], state


def test_parent_ids_memo_follows_the_directory():
    """Разбор лежит в памятке по mtime каталога и пересчитывается при новой записи."""
    with tempfile.TemporaryDirectory() as tmp:
        child(tmp, B, A)
        d = os.path.join(tmp, ".ccfzf", "children")
        marks = os.path.join(tmp, "no-marks")
        facts = {}
        assert CC["parent_ids"](d, {}, facts, marks) == {A}
        memo = facts["parent-ids"]
        assert memo["ids"] == [A] and memo["dir"] == d, memo
        # Попадание: файлы не читаются — подложенный ответ из памятки и уходит.
        # Ответ строится по рёбрам (`edges`, их же берёт сумма дерева), `ids` —
        # для ccfzf прошлой версии, читающего тот же файл.
        assert memo["edges"] == {A: [[B, 1, "kid", ""]]}, memo
        assert CC["parent_ids"](d, {"parent-ids": dict(memo, ids=[C], edges={C: [[B, 0, "", ""]]})},
                                {}, marks) == {C}
        # Новая запись сдвигает mtime каталога — памятка устарела.
        child(tmp, C, B)
        os.utime(d, (memo["mtime"] + 5, memo["mtime"] + 5))
        assert CC["parent_ids"](d, {"parent-ids": memo}, {}, marks) == {A, B}


def test_model_from_status_first_then_state():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B, C])
        make_live(tmp, A, B, C)
        # После /model: статуслайн уже знает новую, state.json ещё старую.
        status_files(tmp, A, status={"model": "claude-opus-5-5[1m]"},
                     state={"model": "claude-sonnet-5-5", "modelFamily": "sonnet"})
        # Статуслайн старой версии (без модели) — из state.json.
        status_files(tmp, B, status={}, state={"model": "claude-haiku-5-5"})
        # Модели нет нигде — полей нет.
        status_files(tmp, C, status={}, state={})
        rows = {s["id"]: s for s in run_state(tmp, os.path.join(tmp, "dump.json"))["sessions"]}
        assert rows[A]["agent"]["model"] == "claude-opus-5-5[1m]", rows[A]
        assert rows[A]["agent"]["modelFamily"] == "opus", rows[A]
        assert rows[B]["agent"]["model"] == "claude-haiku-5-5", rows[B]
        assert rows[B]["agent"]["modelFamily"] == "haiku", rows[B]
        assert "model" not in rows[C]["agent"] and "modelFamily" not in rows[C]["agent"], rows[C]


def test_model_does_not_go_to_the_dump():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        make_live(tmp, A)
        status_files(tmp, A, status={"model": "claude-opus-5-5"}, state={})
        for who, rows in zip(("dump/state", "dump/dump"), both(tmp)[1:]):
            # `agent` у Claude-строки дампа — только контекст и метка сжатия.
            assert "model" not in rows[A], (who, rows[A])
            assert rows[A].get("agent") == {"contextPct": 10}, (who, rows[A])


def test_model_and_leaf_change_the_fingerprint():
    """Пикер опрашивает с --if-changed: смена модели и нового ребёнка видна сразу."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        make_live(tmp, A, B)
        path = os.path.join(tmp, "dump.json")
        status_files(tmp, A, status={"model": "claude-sonnet-5-5"}, state={})
        fp = run_state(tmp, path)["fingerprint"]
        assert run_state(tmp, path, "--if-changed", fp).get("unchanged") is True
        status_files(tmp, A, status={"model": "claude-opus-5-5"})
        got = run_state(tmp, path, "--if-changed", fp)
        assert not got.get("unchanged") and got["fingerprint"] != fp, got
        fp = got["fingerprint"]
        child(tmp, A, B)
        got = run_state(tmp, path, "--if-changed", fp)
        assert not got.get("unchanged"), got
        assert {s["id"]: s for s in got["sessions"]}[B]["leaf"] is False


def test_state_record_keeps_both_leaf_values():
    base = {"id": A, "cwd": "/p", "title": "t", "mtime": 1.0, "live": True, "kind": "interactive"}
    assert CC["state_record"](dict(base, leaf=False))["leaf"] is False
    assert CC["state_record"](dict(base, leaf=True))["leaf"] is True
    assert "leaf" not in CC["state_record"](dict(base, leaf=None))
