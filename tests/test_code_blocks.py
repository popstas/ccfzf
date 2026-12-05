"""wt-progress.sh: поле `codeBlocks` — блоки кода ответа, которым кончился ход.

Разбор оград — codeblocks.py, только на stop, текст из `last_assistant_message`.
Ход человека или своего head: start — `[]`, stop — блоки ответа. Ход извне:
start переносит, stop пишет блоки своего ответа, если они есть, иначе переносит. Инструменты, простой, запрос разрешения и
сбой переносят, сжатие пишет `[]`. В `ccfzf --state` и в дамп поле не идёт.
"""
import json
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import HOOKS, SID, SUPPORTED
from test_autocompact_hook import CompactWorld, finished
from test_quiet_hook import CHILD_PID, HEAD_PID, IDLE_NOTICE, World, peer
from test_choices_hook import stop
import test_state_mode as SM

sys.path.insert(0, str(HOOKS))
import codeblocks as CB  # noqa: E402

try:
    import pytest
    hooks_only = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None
    hooks_only = lambda f: f  # noqa: E731

IDLE = "Claude is waiting for your input"
ANSWER = "Промпт для продолжения:\n\n```text\nпродолжи задачу X\n```\n\nи команда:\n\n~~~bash\nmake test\n~~~\n"


# ---- разбор оград (codeblocks.py) ----

def test_fences_backticks_and_tildes_in_order():
    assert CB.code_blocks(ANSWER) == [
        {"lang": "text", "text": "продолжи задачу X"},
        {"lang": "bash", "text": "make test"},
    ]


def test_no_blocks_and_unclosed_fence():
    assert CB.code_blocks("") == []
    assert CB.code_blocks("просто текст, `инлайн` код") == []
    assert CB.code_blocks("```py\nx = 1\n") == [], "без закрытия — не блок"
    assert CB.code_blocks("```\na\n```\n\n```\nb\n") == [{"lang": "", "text": "a"}]


def test_closing_fence_must_be_same_char_and_not_shorter():
    text = "````md\n```py\nx\n```\n~~~\n````\n"
    assert CB.code_blocks(text) == [{"lang": "md", "text": "```py\nx\n```\n~~~"}]
    assert CB.code_blocks("~~~~\na\n~~~\nb\n~~~~~  \n") == [{"lang": "", "text": "a\n~~~\nb"}]


def test_info_string_lang_and_backtick_in_info():
    assert CB.code_blocks("```python title=x\nx\n```")[0]["lang"] == "python"
    assert CB.code_blocks("``` `инлайн` ```\n") == [], "``` с обратной кавычкой в строке — не ограда"
    assert CB.code_blocks("~~~ a`b\nx\n~~~")[0]["lang"] == "a`b"


def test_indented_fence_in_a_list_strips_its_indent():
    text = "1. Запусти:\n   ```sh\n   make\n     deep\n   ```\n"
    assert CB.code_blocks(text) == [{"lang": "sh", "text": "make\n  deep"}]


def test_empty_block_and_crlf():
    assert CB.code_blocks("```\n```") == [{"lang": "", "text": ""}]
    assert CB.code_blocks("```js\r\na\r\n```\r\n") == [{"lang": "js", "text": "a"}]


def test_only_last_three():
    text = "".join("```\n%d\n```\n" % i for i in range(5))
    assert [b["text"] for b in CB.code_blocks(text)] == ["2", "3", "4"]


def test_18kb_cyrillic_prompt_fits_whole():
    body = ("Строка промпта /sdd-compact с кириллицей и `кодом`.\n" * 230).rstrip("\n")
    assert 16 * 1024 < len(body.encode("utf-8")) < 32 * 1024
    got = CB.code_blocks("Промпт:\n\n```\n%s\n```\n" % body)
    assert got == [{"lang": "", "text": body}]


def test_block_over_48kb_is_cut_on_a_char_boundary():
    body = "я" * 30000  # 60000 байт
    [got] = CB.code_blocks("```\n%s\n```" % body)
    assert got["truncated"] is True
    raw = got["text"].encode("utf-8")
    assert len(raw) <= CB.MAX_BLOCK and len(raw) >= CB.MAX_BLOCK - 1
    assert set(got["text"]) == {"я"}


def test_total_budget_keeps_the_last_block_whole():
    big = "x" * 30000
    last = "y" * 30000
    got = CB.code_blocks("```\n%s\n```\n```\n%s\n```\n```\n%s\n```" % (big, big, last))
    assert got[-1] == {"lang": "", "text": last}
    total = sum(len(b["text"].encode("utf-8")) for b in got)
    assert total <= CB.MAX_TOTAL, total
    assert got[-2]["text"] == big and "truncated" not in got[-2]
    assert got[0]["truncated"] is True and len(got[0]["text"]) == CB.MAX_TOTAL - 60000


def test_budget_crumb_drops_the_block_instead_of_an_empty_one():
    # Последний 45000 байт, второй режется по границе «ё» и оставляет 1 байт.
    body = "ё\"\\\n" * 9000
    got = CB.code_blocks("".join("```\n%s\n```\n" % body for _ in range(3)))
    assert len(got) == 2 and all(b["text"] for b in got), [len(b["text"]) for b in got]


def test_28kb_prompt_and_48kb_limit():
    body = "п" * 14000  # 28000 байт: самый большой замеренный /sdd-compact
    assert CB.code_blocks("```\n%s\n```" % body) == [{"lang": "", "text": body}]
    assert CB.MAX_BLOCK == 48 * 1024 and CB.MAX_TOTAL == 64 * 1024


def test_cli_prints_one_json_line():
    r = subprocess.run([sys.executable, "-I", str(HOOKS / "codeblocks.py")],
                       input=ANSWER.encode("utf-8"), capture_output=True)
    assert r.returncode == 0 and r.stderr == b""
    lines = r.stdout.decode("utf-8").splitlines()
    assert len(lines) == 1 and json.loads(lines[0])[1]["lang"] == "bash"
    assert "продолжи" in lines[0], "ensure_ascii=False: кириллица не раздувается втрое"


# ---- codeBlocks в state.json ----

@hooks_only
def test_stop_sets_idle_keeps_prompt_clears():
    w = World()
    try:
        assert w.start("сделай X")["codeBlocks"] == []
        st = stop(w, ANSWER)
        assert [b["text"] for b in st["codeBlocks"]] == ["продолжи задачу X", "make test"], st
        assert w.hook("attention", hook_event_name="Notification", message=IDLE)["codeBlocks"] == st["codeBlocks"]
        assert w.start("дальше")["codeBlocks"] == []
        assert stop(w, "Готово, без кода.")["codeBlocks"] == []
    finally:
        w.close()


@hooks_only
def test_permission_request_and_tool_events_carry():
    w = World()
    try:
        w.start("x")
        stop(w, ANSWER)
        st = w.hook("attention", hook_event_name="Notification", message="Claude needs your permission")
        assert len(st["codeBlocks"]) == 2
        assert len(w.hook("tool-start", hook_event_name="PreToolUse", tool_name="Bash")["codeBlocks"]) == 2
        assert len(w.hook("tool-done", hook_event_name="PostToolUse", tool_name="Bash")["codeBlocks"]) == 2
    finally:
        w.close()


@hooks_only
def test_external_turn_keeps_blocks_when_its_answer_has_none():
    # (б) /sdd-compact -> отчёт ребёнка или notice с ответом без блоков.
    for prompt in (IDLE_NOTICE, peer(CHILD_PID, "отчёт ребёнка")):
        w = World()
        try:
            w.start("/sdd-compact")
            blocks = stop(w, ANSWER)["codeBlocks"]
            assert len(blocks) == 2
            st = w.start(prompt)
            assert st["turnFrom"] in ("notice", "child") and st["codeBlocks"] == blocks, st
            w.hook("tool-start", hook_event_name="PreToolUse", tool_name="Bash")
            st = stop(w, "Принял.")
            assert st["codeBlocks"] == blocks and st["codeBlocksCommand"] == "/sdd-compact", st
            st = w.hook("attention", hook_event_name="Notification", message=IDLE)
            assert st["codeBlocks"] == blocks and st["codeBlocksCommand"] == "/sdd-compact", st
        finally:
            w.close()


@hooks_only
def test_external_turn_with_blocks_writes_them_without_command():
    # (а) ход от child с блоком в чистой сессии.
    w = World()
    try:
        w.start(peer(CHILD_PID, "отчёт ребёнка"))
        st = stop(w, "Ответ Стасу:\n\n```\nls\n```")
        assert st["turnFrom"] == "child", st
        assert st["codeBlocks"] == [{"lang": "", "text": "ls"}] and st["codeBlocksCommand"] == "", st
    finally:
        w.close()
    # (в) /sdd-compact, затем ход извне с блоком: новые блоки, команда "".
    w = World()
    try:
        w.start("/sdd-compact")
        assert stop(w, ANSWER)["codeBlocksCommand"] == "/sdd-compact"
        w.start(IDLE_NOTICE)
        st = stop(w, "Другой код:\n\n```sh\nmake\n```")
        assert st["codeBlocks"] == [{"lang": "sh", "text": "make"}] and st["codeBlocksCommand"] == "", st
        # Следующий ход извне без блоков переносит уже их.
        w.start(peer(CHILD_PID, "ещё отчёт"))
        st = stop(w, "Принял.")
        assert st["codeBlocks"] == [{"lang": "sh", "text": "make"}] and st["codeBlocksCommand"] == "", st
    finally:
        w.close()


@hooks_only
def test_human_or_head_turn_clears_and_replaces():
    w = World()
    try:
        w.start("x")
        stop(w, ANSWER)
        assert w.start(peer(HEAD_PID))["codeBlocks"] == []
        st = stop(w, "```\nhead\n```")
        assert st["turnFrom"] == "head" and st["codeBlocks"] == [{"lang": "", "text": "head"}], st
        assert w.start("да")["codeBlocks"] == []
    finally:
        w.close()


@hooks_only
def test_fail_carries():
    w = World()
    try:
        w.start("x")
        stop(w, ANSWER)
        w.start(IDLE_NOTICE)
        assert len(w.hook("fail", hook_event_name="StopFailure", error="server_error")["codeBlocks"]) == 2
        w.start("y")
        assert w.hook("fail", hook_event_name="StopFailure", error="server_error")["codeBlocks"] == []
    finally:
        w.close()


@hooks_only
def test_compact_does_not_bring_blocks_back():
    for trigger in ("manual", "auto"):
        w = CompactWorld()
        try:
            finished(w)
            stop(w, ANSWER)
            assert w.state()["codeBlocks"]
            w.hook("compact", hook_event_name="PreCompact", trigger=trigger)
            st = w.hook("compact", hook_event_name="PostCompact", trigger=trigger)
            assert st["codeBlocks"] == [], (trigger, st)
            assert w.idle_notice()["codeBlocks"] == [], trigger
        finally:
            w.close()


@hooks_only
def test_old_record_without_field_reads_as_empty():
    w = World()
    try:
        (w.state_dir / (SID + ".state.json")).write_text(json.dumps({"sessionId": SID, "state": "review"}))
        assert w.hook("attention", hook_event_name="Notification", message=IDLE)["codeBlocks"] == []
    finally:
        w.close()


@hooks_only
def test_parser_runs_only_on_stop_with_a_fence():
    w = World()
    try:
        calls = w.root / "calls"
        stub = w.root / "stub.py"
        env = {"CODEBLOCKS_PY": str(stub)}
        # Хук зовёт `python3 -I <файл>`: заглушка отмечает вызов и исполняет
        # настоящий разбор.
        stub.write_text("import os, runpy, sys\nopen(%r, 'a').write('x')\n"
                        "sys.argv = [%r]\nrunpy.run_path(%r, run_name='__main__')\n"
                        % (str(calls), str(HOOKS / "codeblocks.py"), str(HOOKS / "codeblocks.py")))
        w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt="x " + ANSWER)
        w.hook("tool-start", env=env, hook_event_name="PreToolUse", tool_name="Bash")
        w.hook("tool-done", env=env, hook_event_name="PostToolUse", tool_name="Bash")
        w.hook("attention", env=env, hook_event_name="Notification", message=IDLE,
               last_assistant_message=ANSWER)
        assert not calls.exists()
        stop(w, "Без оград.", env=env)
        assert not calls.exists(), "нет ``` и ~~~ — python не запускается"
        st = stop(w, ANSWER, env=env)
        assert calls.read_text() == "x" and len(st["codeBlocks"]) == 2
        w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt=IDLE_NOTICE)
        stop(w, "Принял.", env=env)
        assert calls.read_text() == "x", "без оград python не запускается и в ходе извне"
    finally:
        w.close()


@hooks_only
def test_override_parser_runs_isolated_but_with_site():
    """CODEBLOCKS_PY (и CHOICES_PY, DIVERGENCE_PY) - скрипт пользователя: ему
    нужны установленные пакеты, поэтому `python3 -I`, но без `-S`."""
    w = World()
    try:
        flags = w.root / "flags"
        stub = w.root / "stub.py"
        stub.write_text("import runpy, sys\nopen(%r, 'w').write('%%d %%d' %% "
                        "(sys.flags.isolated, sys.flags.no_site))\n"
                        "sys.argv = [%r]\nrunpy.run_path(%r, run_name='__main__')\n"
                        % (str(flags), str(HOOKS / "codeblocks.py"), str(HOOKS / "codeblocks.py")))
        st = stop(w, ANSWER, env={"CODEBLOCKS_PY": str(stub)})
        assert flags.read_text() == "1 0" and len(st["codeBlocks"]) == 2
    finally:
        w.close()


@hooks_only
def test_broken_parser_still_writes_the_record():
    w = World()
    try:
        bad = w.root / "bad.py"
        bad.write_text("print('[{\"lang\": ')\n")
        st = stop(w, ANSWER, env={"CODEBLOCKS_PY": str(bad)})
        assert st["state"] == "review" and st["codeBlocks"] == [], st
        bad.write_text("print('{\"a\": 1}')\n")
        assert stop(w, ANSWER, env={"CODEBLOCKS_PY": str(bad)})["codeBlocks"] == []
        bad.write_text("import sys; sys.exit(3)\n")
        assert stop(w, ANSWER, env={"CODEBLOCKS_PY": str(bad)})["codeBlocks"] == []
        assert not list(w.state_dir.glob("*.cb.*")), "временные файлы убраны"
    finally:
        w.close()


@hooks_only
def test_three_big_blocks_still_write_the_stop_record():
    w = World()
    try:
        body = "ё\"\\\n" * 9000  # 45 КБ на блок, кавычки и слэши раздувают JSON
        answer = "".join("```\n%s\n```\n" % body for _ in range(3))
        st = stop(w, answer)
        assert st["state"] == "review", st
        # Последний целый (45 КБ), второй получает остаток бюджета, первый выпадает.
        assert len(st["codeBlocks"]) == 2, st["codeBlocks"]
        assert "truncated" not in st["codeBlocks"][-1] and st["codeBlocks"][0]["truncated"] is True
        total = sum(len(b["text"].encode("utf-8")) for b in st["codeBlocks"])
        assert total <= CB.MAX_TOTAL
    finally:
        w.close()


# ---- не в --state и не в дампе ----

def test_code_blocks_stay_out_of_state_and_dump():
    marker = "КОДМАРКЕР-7f3a"
    with tempfile.TemporaryDirectory() as tmp:
        SM.build_home(tmp, [SM.A])
        hooks = os.path.join(tmp, ".claude", "claude-wt")
        os.makedirs(hooks)
        with open(os.path.join(hooks, SM.A + ".state.json"), "w", encoding="utf-8") as fh:
            json.dump({"sessionId": SM.A, "state": "review", "summary": "СВОДКА-итог",
                       "updated": 5,
                       "codeBlocks": [{"lang": "text", "text": marker}]}, fh, ensure_ascii=False)
        dump_path = os.path.join(tmp, "dump.json")
        env = dict(os.environ)
        env.update(SM._facts_env(tmp, dump_path))
        r = subprocess.run(["bash", SM.SRC, "--state"], capture_output=True, text=True, env=env)
        assert r.returncode == 0, r.stderr
        assert "СВОДКА-итог" in r.stdout, "запись хука прочитана"
        assert marker not in r.stdout and "codeBlocks" not in r.stdout
        SM.run_dump(tmp, dump_path)
        with open(dump_path, encoding="utf-8") as fh:
            dumped = fh.read()
        assert marker not in dumped and "codeBlocks" not in dumped


# ---- codeBlocksCommand / turnCommand ----

@hooks_only
def test_command_survives_a_child_report():
    w = World()
    try:
        st = w.start("/sdd-compact")
        assert st["turnCommand"] == "/sdd-compact" and st["codeBlocksCommand"] == "", st
        st = stop(w, ANSWER)
        assert st["codeBlocksCommand"] == "/sdd-compact" and st["codeBlocks"], st
        st = w.start(peer(CHILD_PID, "отчёт ребёнка"))
        assert st["prompt"] != "/sdd-compact", "prompt перезаписан ходом извне — для того поле и есть"
        assert st["codeBlocksCommand"] == "/sdd-compact" and st["turnCommand"] == "/sdd-compact", st
        st = stop(w, "Принял.")
        assert st["codeBlocksCommand"] == "/sdd-compact" and st["codeBlocks"], st
        assert w.hook("attention", hook_event_name="Notification", message=IDLE)["codeBlocksCommand"] == "/sdd-compact"
    finally:
        w.close()


@hooks_only
def test_command_lives_with_the_blocks():
    w = World()
    try:
        w.start("/sdd-compact")
        stop(w, ANSWER)
        st = w.start("сделай X")
        assert (st["codeBlocksCommand"], st["turnCommand"], st["codeBlocks"]) == ("", "", []), st
        assert stop(w, ANSWER)["codeBlocksCommand"] == "", "не slash-промпт"
        w.start("/do задача 3")
        assert stop(w, "Без блоков.")["codeBlocksCommand"] == "", "нет блоков — нет команды"
        w.start("/sdd-compact")
        stop(w, ANSWER)
        w.hook("compact", hook_event_name="PreCompact", trigger="manual")
        st = w.hook("compact", hook_event_name="PostCompact", trigger="manual")
        assert st["codeBlocksCommand"] == "" and st["codeBlocks"] == [], st
    finally:
        w.close()


@hooks_only
def test_command_from_head_and_command_name_tag():
    w = World()
    try:
        w.start(peer(HEAD_PID, "/sdd-compact"))
        assert stop(w, ANSWER)["codeBlocksCommand"] == "/sdd-compact"
        # Промпт тегами turn_origin относит к обёрткам (wrapper) — ход извне:
        # turnCommand он не ставит, его блоки пишутся без команды. Набранная
        # человеком команда приходит в stdin текстом `/x` (учёт dock-skills).
        st = w.start("<command-message>sdd-compact</command-message>\n<command-name>/sdd-compact</command-name>")
        assert st["turnFrom"] == "wrapper", st
        assert stop(w, ANSWER)["codeBlocksCommand"] == ""
        w.start("  /feat: добавь кнопку")
        assert stop(w, ANSWER)["codeBlocksCommand"] == "/feat"
        w.start("путь /tmp/x в середине")
        assert stop(w, ANSWER)["codeBlocksCommand"] == ""
    finally:
        w.close()


def test_command_fields_stay_out_of_state():
    with tempfile.TemporaryDirectory() as tmp:
        SM.build_home(tmp, [SM.A])
        hooks = os.path.join(tmp, ".claude", "claude-wt")
        os.makedirs(hooks)
        with open(os.path.join(hooks, SM.A + ".state.json"), "w", encoding="utf-8") as fh:
            json.dump({"sessionId": SM.A, "state": "review", "summary": "СВОДКА-итог", "updated": 5,
                       "codeBlocksCommand": "/КОМАНДА-маркер", "turnCommand": "/КОМАНДА-маркер"},
                      fh, ensure_ascii=False)
        out = json.dumps(SM.run_state(tmp, os.path.join(tmp, "dump.json")), ensure_ascii=False)
        assert "СВОДКА-итог" in out and "КОМАНДА-маркер" not in out
