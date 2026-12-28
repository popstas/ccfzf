"""Задача вольта у строки сессии: разбор vaults-config.md и tasks.md, поле `task`.

Связь пишет скилл sess2task: подпункт `- Сессия <имя>` в блок задачи. Имена
сессий и задачи здесь выдуманные — репозиторий публичный.
"""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import harness
from test_state_mode import A, B, build_home, run_block, run_dump, run_state

CC = harness.load()


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)


def config_text(*vaults):
    """Конфиг в том виде, в каком его держит человек: секция на скилл."""
    out = ["Конфиг вольтов.\n"]
    for name, vault in vaults:
        out.append("## %s\n\n- `vault`: `%s`\n- `title`: что-то\n- `tasks`: `tasks.md`\n"
                   % (name, vault))
    return "\n".join(out)


def parse(text, label="demo"):
    return CC["parse_vault_tasks"](text, label)


# --- Task 1: разбор ---------------------------------------------------------

def test_sections_without_tasks_are_skipped():
    # `sync-conflicts` — секция без `tasks`: вольт там есть, задач нет.
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "vaults-config.md")
        write(p, config_text(("one-connect", "/v/one"), ("two-connect", "/v/two"))
              + "\n## sync-conflicts\n\nПапки.\n\n- `vault`: `/v/shared`\n")
        got = CC["read_vaults_config"](p)
        assert got == [{"vault": "/v/one", "tasks": "tasks.md"},
                       {"vault": "/v/two", "tasks": "tasks.md"}], got


def test_a_missing_config_reads_empty():
    with tempfile.TemporaryDirectory() as d:
        assert CC["read_vaults_config"](os.path.join(d, "нет.md")) == []
        assert CC["read_vaults_config"]("") == []
        assert CC["vault_task_index"](os.path.join(d, "нет.md")) == {}
        assert CC["vault_task_index"]("") == {}


def test_the_name_is_the_first_word_after_the_label():
    # После имени sess2task пишет что угодно: проект в скобках, номера PR.
    got = parse("- [ ] Покрасить забор ➕ 2026-01-02\n"
                "\t- Сессия alpha-head (demo-repo); #12 #13\n")
    assert list(got) == ["alpha-head"], got
    assert got["alpha-head"][0]["text"] == "Покрасить забор", got


def test_leading_junk_before_the_name_is_dropped():
    # Мусорный префикс бывает: копия из дерева сессий несёт `└`.
    got = parse("- [ ] Задача\n\t- Сессия └beta-prepare\n")
    assert list(got) == ["beta-prepare"], got


def test_a_leading_dot_is_part_of_the_name():
    # Точкой начинаются имена дочерних сессий head (`.cli-sessions`): это
    # часть имени, `title` у сессии такой же. Сняв её, подпункт не совпал бы
    # ни с одной сессией. Мусор перед точкой снимается как прежде.
    got = parse("- [ ] Задача\n\t- Сессия .dot-child\n\t- Сессия └.tree-child\n")
    assert set(got) == {".dot-child", ".tree-child"}, got


def test_state_matches_a_dotted_title():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        # Заголовок `t0` из build_home переписывается на имя с точкой.
        d = os.path.join(tmp, ".claude", "projects")
        path = [os.path.join(r, f) for r, _, fs in os.walk(d) for f in fs if f.endswith(".jsonl")][0]
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "custom-title", "customTitle": ".dot-child"}) + "\n")
        vault = os.path.join(tmp, "vault")
        write(os.path.join(vault, "tasks.md"), "- [ ] Открытая\n\t- Сессия .dot-child\n")
        write(os.path.join(tmp, ".claude", "vaults-config.md"), config_text(("x", vault)))
        s = run_state(tmp, "")["sessions"][0]
        assert s["title"] == ".dot-child", s
        assert s["task"]["text"] == "Открытая", s


def test_a_closed_task_is_done():
    got = parse("- [x] Сделано ✅ 2026-01-03\n\t- Сессия gamma\n")
    assert got["gamma"][0]["done"] is True, got
    got = parse("- [ ] Не сделано\n\t- Сессия gamma\n")
    assert got["gamma"][0]["done"] is False, got


def test_two_sessions_under_one_task():
    got = parse("- [ ] Общая задача\n\t- Сессия one-a\n\t- Сессия one-b\n")
    assert set(got) == {"one-a", "one-b"}, got
    assert got["one-a"][0]["text"] == got["one-b"][0]["text"] == "Общая задача"


def test_a_session_under_a_nested_task_belongs_to_it():
    got = parse("- [ ] Родитель\n"
                "\t- [ ] Вложенная\n"
                "\t\t- Сессия nested-s\n"
                "\t- Сессия parent-s\n")
    assert got["nested-s"][0]["text"] == "Вложенная", got
    # Подпункт на уровне вложенной задачи — её сосед, а не ребёнок: он
    # относится к родителю.
    assert got["parent-s"][0]["text"] == "Родитель", got


def test_the_session_line_need_not_be_first_in_the_block():
    # Старый формат: подпункт ниже заметок.
    got = parse("- [ ] Задача\n\t- заметка\n\t- [[Ссылка]]\n\t- Сессия late-s\n")
    assert got["late-s"][0]["text"] == "Задача", got


def test_a_session_line_outside_any_task_is_ignored():
    got = parse("## Раздел\n\n- Сессия orphan\n- [ ] Задача\n\n## Другой\n\t- Сессия lost\n")
    assert got == {}, got


def test_the_text_is_cleaned_of_tasks_markers_and_links():
    got = parse("- [ ] Сделать [[Note|ящик]] для [[Почта]] и [сайта](https://example.org) "
                "⚡ ➕ 2026-11-21 📅 2026-11-25\n\t- Сессия clean-s\n")
    e = got["clean-s"][0]
    assert e["text"] == "Сделать ящик для Почта и сайта", e
    assert e["added"] == "2026-11-21", e
    got = parse("- [x] Готово ⏳ 2026-01-01 🛫 2026-01-01 ✅ 2026-01-02\n\t- Сессия d\n")
    assert got["d"][0]["text"] == "Готово", got
    assert got["d"][0]["added"] == "", got


def test_a_long_task_is_cut_to_120():
    got = parse("- [ ] " + "я" * 200 + "\n\t- Сессия long-s\n")
    text = got["long-s"][0]["text"]
    assert len(text) == 120 and text.endswith("…"), (len(text), text[-3:])


def test_the_vault_label_is_carried():
    got = parse("- [ ] Задача\n\t- Сессия s\n", "work")
    assert got["s"][0]["vault"] == "work", got


def test_the_index_joins_vaults_by_name():
    # Одно и то же имя бывает в двух вольтах — задачи складываются.
    with tempfile.TemporaryDirectory() as d:
        one, two = os.path.join(d, "one"), os.path.join(d, "two")
        write(os.path.join(one, "tasks.md"), "- [ ] Первая\n\t- Сессия same\n")
        write(os.path.join(two, "tasks.md"), "- [ ] Вторая\n\t- Сессия same\n")
        p = os.path.join(d, "vaults-config.md")
        write(p, config_text(("a", one), ("b", two), ("c", os.path.join(d, "нет"))))
        got = CC["vault_task_index"](p)
        assert [(e["vault"], e["text"]) for e in got["same"]] == [
            ("one", "Первая"), ("two", "Вторая")], got


# --- Task 2: выбор и поле в --state -----------------------------------------

def test_an_open_task_wins_then_the_freshest():
    entries = [
        {"text": "старая", "done": False, "added": "2026-01-01", "vault": "v"},
        {"text": "закрытая", "done": True, "added": "2026-03-01", "vault": "v"},
        {"text": "свежая", "done": False, "added": "2026-02-01", "vault": "v"},
    ]
    got = CC["pick_task"](entries)
    assert got == {"text": "свежая", "done": False, "vault": "v", "more": 2}, got


def test_only_a_closed_task_is_shown_done():
    got = CC["pick_task"]([{"text": "x", "done": True, "added": "", "vault": "v"}])
    assert got == {"text": "x", "done": True, "vault": "v"}, got
    assert CC["pick_task"]([]) is None
    assert CC["pick_task"](None) is None


def test_state_carries_the_task():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])  # заголовки t0 и t1
        vault = os.path.join(tmp, "vault")
        write(os.path.join(vault, "tasks.md"),
              "- [ ] Открытая задача ➕ 2026-01-01\n\t- Сессия t0\n")
        # Умолчание — ~/.claude/vaults-config.md, HOME подставной.
        write(os.path.join(tmp, ".claude", "vaults-config.md"), config_text(("x", vault)))
        got = {s["id"]: s for s in run_state(tmp, "")["sessions"]}
        assert got[A]["task"] == {"text": "Открытая задача", "done": False,
                                  "vault": "vault"}, got[A]
        # Имя без задачи — ключа нет вовсе.
        assert "task" not in got[B], got[B]


def test_dump_carries_the_task():
    """Менеджер читает дамп, а не --state: по `task` он прячет кнопку sess2task."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A, B])
        vault = os.path.join(tmp, "vault")
        write(os.path.join(vault, "tasks.md"),
              "- [ ] Открытая задача ➕ 2026-01-01\n\t- Сессия t0\n")
        write(os.path.join(tmp, ".claude", "vaults-config.md"), config_text(("x", vault)))
        dump = os.path.join(tmp, "sessions.json")
        run_dump(tmp, dump)
        with open(dump, encoding="utf-8") as fh:
            got = {s["id"]: s for s in json.load(fh)["sessions"]}
        assert got[A]["task"] == {"text": "Открытая задача", "done": False,
                                  "vault": "vault"}, got[A]
        assert "task" not in got[B], got[B]
        # Тот же ключ, что в --state: дамп пишут оба режима.
        state = {s["id"]: s for s in run_state(tmp, "")["sessions"]}
        assert state[A]["task"] == got[A]["task"]


def test_a_renamed_session_gets_no_task():
    # Сессию переименовали после sess2task: в вольте старое имя.
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        vault = os.path.join(tmp, "vault")
        write(os.path.join(vault, "tasks.md"), "- [ ] Задача\n\t- Сессия old-name\n")
        write(os.path.join(tmp, ".claude", "vaults-config.md"), config_text(("x", vault)))
        assert "task" not in run_state(tmp, "")["sessions"][0]


def test_the_config_is_configurable_and_can_be_missing():
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        vault = os.path.join(tmp, "vault")
        write(os.path.join(vault, "tasks.md"), "- [ ] Задача\n\t- Сессия t0\n")
        other = os.path.join(tmp, "elsewhere.md")
        write(other, config_text(("x", vault)))
        got = run_state(tmp, "", env_extra={"CCFZF_VAULTS_CONFIG": other})
        assert got["sessions"][0]["task"]["text"] == "Задача", got["sessions"][0]
        got = run_state(tmp, "", env_extra={"CCFZF_VAULTS_CONFIG": os.path.join(tmp, "нет.md")})
        assert "task" not in got["sessions"][0]
        got = run_state(tmp, "", env_extra={"CCFZF_VAULTS_CONFIG": ""})
        assert "task" not in got["sessions"][0]


def test_the_python_block_finds_the_default_config_itself():
    """Пикер на Windows зовёт блок без bash — умолчание обязано совпасть."""
    with tempfile.TemporaryDirectory() as tmp:
        build_home(tmp, [A])
        vault = os.path.join(tmp, "vault")
        write(os.path.join(vault, "tasks.md"), "- [x] Закрытая\n\t- Сессия t0\n")
        write(os.path.join(tmp, ".claude", "vaults-config.md"), config_text(("x", vault)))
        task = run_block(tmp, "", "--state")["sessions"][0]["task"]
        assert task == {"text": "Закрытая", "done": True, "vault": "vault"}, task


# --- сохранённые связки (`claude-wt stats durations`) -----------------------

def build_saved(tmp, labels, tasks_md=""):
    """Сессии t0 и t1, вольт `vault` и task-labels.json (строка - как есть)."""
    build_home(tmp, [A, B])
    vault = os.path.join(tmp, "vault")
    write(os.path.join(vault, "tasks.md"), tasks_md)
    write(os.path.join(tmp, ".claude", "vaults-config.md"), config_text(("x", vault)))
    write(os.path.join(tmp, ".ccfzf", "stats", "task-labels.json"),
          labels if isinstance(labels, str) else json.dumps(labels))


def state_rows(tmp, dump=""):
    return {s["id"]: s for s in run_state(tmp, dump)["sessions"]}


def saved_record(label, **extra):
    return dict({"label": label, "source": "tasks.md", "vault": "work", "done": True}, **extra)


def test_state_takes_the_saved_task_when_the_vault_has_none():
    with tempfile.TemporaryDirectory() as tmp:
        build_saved(tmp, {A: saved_record("Старая задача")})
        got = state_rows(tmp)
        assert got[A]["task"] == {"text": "Старая задача", "done": True,
                                  "vault": "work", "saved": True}, got[A]
        assert "task" not in got[B], got[B]


def test_the_vault_task_wins_over_the_saved_one():
    with tempfile.TemporaryDirectory() as tmp:
        build_saved(tmp, {A: saved_record("Старая задача")},
                    "- [ ] Открытая задача\n\t- Сессия t0\n")
        assert state_rows(tmp)[A]["task"] == {"text": "Открытая задача", "done": False,
                                              "vault": "vault"}


def test_a_renamed_session_keeps_the_saved_task():
    with tempfile.TemporaryDirectory() as tmp:
        build_saved(tmp, {A: saved_record("Старая задача", done=False)},
                    "- [ ] Задача\n\t- Сессия old-name\n")
        assert state_rows(tmp)[A]["task"] == {"text": "Старая задача", "done": False,
                                              "vault": "work", "saved": True}


def test_an_old_label_without_done_reads_closed():
    with tempfile.TemporaryDirectory() as tmp:
        build_saved(tmp, {A: {"label": "Старая [[Note|задача]]", "source": "tasks.md"}})
        assert state_rows(tmp)[A]["task"] == {"text": "Старая задача", "done": True,
                                              "vault": "", "saved": True}


def test_the_dump_never_carries_a_saved_task():
    """По `task` доска прячет кнопку sess2task, а дамп пишут оба режима."""
    with tempfile.TemporaryDirectory() as tmp:
        build_saved(tmp, {A: saved_record("Старая задача")})
        for dump, run in (("by-dump.json", run_dump), ("by-state.json", state_rows)):
            path = os.path.join(tmp, dump)
            run(tmp, path)
            with open(path, encoding="utf-8") as fh:
                got = {s["id"]: s for s in json.load(fh)["sessions"]}
            assert "task" not in got[A], (dump, got[A])
        # Ответ самого --state связку при этом несёт.
        assert state_rows(tmp)[A]["task"]["saved"] is True


def test_a_broken_labels_file_reads_as_none():
    for labels in ("{битый", "[1]", {A: {"label": 5}}, {A: "строка"},
                   {A: saved_record("➕ 2026-01-01")}):
        with tempfile.TemporaryDirectory() as tmp:
            build_saved(tmp, labels)
            got = state_rows(tmp)
            assert "task" not in got[A] and "task" not in got[B], (labels, got[A])


def test_a_half_of_an_emoji_in_a_label_does_not_break_the_answer():
    """`durations` режет подпись по UTF-16 и может оставить одинокий суррогат."""
    with tempfile.TemporaryDirectory() as tmp:
        build_saved(tmp, '{"%s": {"label": "Задача \\ud83d", "vault": 7}}' % A)
        assert state_rows(tmp)[A]["task"] == {"text": "Задача ?", "done": True,
                                              "vault": "", "saved": True}
