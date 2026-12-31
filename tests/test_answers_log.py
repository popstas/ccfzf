"""`ccfzf --answers <id>`: прошлые ответы сессии из транскрипта (docs/hooks.md
«Answers history»). Тексты и времена в транскриптах придуманы.
"""
import itertools
import json
import os
import pathlib
import shutil
import subprocess

import pytest

from harness import stamp

CCFZF = pathlib.Path(__file__).resolve().parent.parent / "ccfzf"
SID = "11111111-2222-3333-4444-555555555555"
T0 = 1_800_000_000

ASK = "1. Выкатываем сегодня или ждём завтра?\n- a) да\n- b) нет"
REPORT = "Итог: всё сделано.\n\n" + "Подробная строка отчёта о проделанной работе.\n" * 5

UUIDS = itertools.count()


def row(kind, at, message, **extra):
    return dict({"type": kind, "uuid": "u%d" % next(UUIDS), "timestamp": stamp(at), "message": message}, **extra)


def user(at, pid, text="сделай", **extra):
    if pid:
        extra["promptId"] = pid
    return row("user", at, {"role": "user", "content": text}, **extra)


def result(at, pid):
    return user(at, pid, [{"type": "tool_result", "tool_use_id": "t", "content": "ok"}])


def said(at, text, mid=None, **extra):
    return row("assistant", at, {"id": mid or "m%d" % next(UUIDS), "role": "assistant",
                                 "content": [{"type": "text", "text": text}]}, **extra)


def bash(at, command):
    return row("assistant", at, {"id": "m%d" % next(UUIDS), "role": "assistant", "content": [
        {"type": "tool_use", "id": "t", "name": "Bash", "input": {"command": command}}]})


def write(path, rows):
    """Как пишет Claude Code: без пробелов, по этому виду и отбираются строки."""
    path.write_text("".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n" for r in rows),
                    encoding="utf-8")


def turn(n, *texts):
    """Ход n: начинается в T0 + 100n, тексты через 10 с."""
    at = T0 + 100 * n
    pid = "p%d" % n
    return [user(at, pid)] + [said(at + 10 * (i + 1), t) for i, t in enumerate(texts)]


@pytest.fixture
def run(tmp_path):
    project = tmp_path / ".claude" / "projects" / "-tmp-demo"
    project.mkdir(parents=True)
    state = tmp_path / ".claude" / "claude-wt"
    state.mkdir()

    class Run:
        transcript = project / (SID + ".jsonl")

        def __call__(self, *rows, sid=SID, script=CCFZF, **env):
            if rows:
                write(self.transcript, rows)
            environ = {k: v for k, v in os.environ.items() if k != "CLAUDE_WT_STATE_DIR"}
            environ.update(HOME=str(tmp_path), **env)
            return subprocess.run([str(script), "--answers", sid], env=environ,
                                  capture_output=True, text=True, encoding="utf-8")

        def items(self, *rows, **kwargs):
            res = self(*rows, **kwargs)
            assert res.returncode == 0 and res.stderr == "", res.stderr
            out = json.loads(res.stdout)
            assert out["id"] == SID
            return out["items"]

        def texts(self, *rows):
            """Без строки последнего хода (`last`) - у неё свои тесты."""
            return [i.get("text", i["id"]) for i in self.items(*rows) if not i.get("last")]

        def stored(self, *items):
            (state / (SID + ".answers.json")).write_text(json.dumps({"items": list(items)}), encoding="utf-8")

    return Run()


def test_previous_turns_oldest_first(run):
    items = run.items(*turn(1, "первый"), *turn(2, "второй"), *turn(3, "третий"))
    assert [(i["text"], i["at"]) for i in items] == [("первый", T0 + 110), ("второй", T0 + 210), ("третий", T0 + 310)]
    assert all(i["id"].startswith("log-u") for i in items)
    assert [set(i) - {"id", "at", "text"} for i in items] == [set(), set(), {"last"}]
    assert items[-1]["last"] is True


def test_same_ids_on_second_read(run):
    first = run.items(*turn(1, "первый"), *turn(2, "второй"))
    assert run.items() == first


def test_last_text_of_turn(run):
    assert run.texts(*turn(1, "начинаю", "сделано"), *turn(2, "дальше")) == ["сделано"]


def test_blocks_of_one_message_are_joined(run):
    assert run.texts(user(T0, "p1"), said(T0 + 1, "раз", mid="m"), said(T0 + 2, "два", mid="m"),
                     *turn(2, "дальше")) == ["раз\nдва"]


def test_tool_result_does_not_split_turn(run):
    assert run.texts(user(T0, "p1"), said(T0 + 1, "читаю"), result(T0 + 2, "p1"), said(T0 + 3, "прочёл"),
                     *turn(2, "дальше")) == ["прочёл"]


def test_long_text_is_cut(run):
    [item, _] = run.items(*turn(1, "я" * 20000), *turn(2, "дальше"))
    assert len(item["text"].encode("utf-8")) <= 16 * 1024 and item["text"].endswith("…")


def marked_last(items):
    return [(i["text"], i.get("last", False)) for i in items]


def test_last_turn_is_marked(run):
    """Идущий ход отдаётся той же строкой с `last`: показывать ли её, решает пикер."""
    assert marked_last(run.items(*turn(1, "первый"), *turn(2, "ещё пишу"))) == [("первый", False), ("ещё пишу", True)]
    # Без текста в последнем ходе `last` не получает никто.
    assert marked_last(run.items(*turn(1, "первый"), *turn(2))) == [("первый", False)]
    with open(run.transcript, "a", encoding="utf-8") as fh:
        fh.write('{"type":"assistant","message":{"content":[{"type":"te')
    assert marked_last(run.items()) == [("первый", False)]


def test_quiet_last_turn_leaves_no_last(run):
    assert marked_last(run.items(
        *turn(1, "первый"), user(T0 + 200, "p2"), bash(T0 + 201, "claude-wt wait set --kind external"),
        said(T0 + 203, "жду"))) == [("первый", False)]


def test_cache_ping_is_not_a_turn(run):
    """Пинг «.» записи сессии не трогает: живой кадр показывает ответ до него."""
    run.stored(item("s", T0 + 205, text="другое"))
    items = run.items(*turn(1, "первый"), user(T0 + 200, "p2", "."), said(T0 + 210, "."),
                      user(T0 + 300, "p3", "."), said(T0 + 310, "."))
    assert [(i.get("text", i["id"]), i.get("last", False)) for i in items] == [("первый", True), ("s", False)]


@pytest.mark.parametrize("kind,text", [("questions", ASK), ("marked", REPORT.strip())])
def test_stored_last_turn_not_duplicated(run, kind, text):
    run.stored(item("s", T0 + 211, kind, text=text, questions=[]))
    items = run.items(*turn(1, "первый"), *turn(2, text))
    assert [i["id"] if i.get("stored") else i["text"] for i in items] == ["первый", "s"]
    assert not any(i.get("last") for i in items)


@pytest.mark.parametrize("command", [
    'claude-wt wait set --kind external --ask "жду отчёта"',
    "# тихий конец: \nclaude-wt wait set --ask 'жду' --kind=external 2>&1 | head -1",
    "claude-wt wait clear; claude-wt wait set --kind external --ask x",
    'claude-wt msg send --to a --wait "ответ" \'текст\'',
    'claude-wt msg send --to a --reply-to b \\\n  --file f.md --wait="ответ"',
    "claude-wt wait set --kind decision --ask y; claude-wt msg send --to a --wait x z",
    "# don't wait here: \nclaude-wt wait set --kind external --ask x",
    "claude-wt wait set --kind external --ask x\n# потом claude-wt wait clear",
])
def test_quiet_turn_skipped(run, command):
    assert run.texts(*turn(1, "первый"), user(T0 + 200, "p2"), bash(T0 + 201, command),
                     result(T0 + 202, "p2"), said(T0 + 203, "жду"), *turn(3, "дальше")) == ["первый"]


@pytest.mark.parametrize("commands", [
    ["claude-wt wait set --kind external --ask x", "claude-wt wait clear"],
    ["claude-wt wait set --kind external --ask x", "claude-wt wait set --kind decision --ask y"],
    ['claude-wt wait set --kind decision --ask "ждём --kind external"'],
    ['git commit -m "claude-wt wait set --kind external"'],
    ["cat > n.md <<'EOF'\nclaude-wt wait set --kind external\nEOF"],
    ["claude-wt msg send --to a 'про --wait в тексте'"],
    ['claude-wt msg send --to a "claude-wt msg send --wait x"'],
    ["claude-wt msg read --wait --timeout 5"],
    ["claude-wt msg send --to a x; echo --wait"],
    ["# claude-wt msg send --to a --wait x y: \nclaude-wt msg send --to a x"],
    ["claude-wt msg send --to a x # потом claude-wt wait set --kind external"],
    ["claude-wt msg send --to a --wait x y", "claude-wt wait clear"],
])
def test_wait_cleared_turn_kept(run, commands):
    rows = [user(T0, "p1")] + [bash(T0 + 1 + i, c) for i, c in enumerate(commands)] + [said(T0 + 9, "готово")]
    assert run.texts(*rows, *turn(2, "дальше")) == ["готово"]


def test_cache_ping_reply_skipped(run):
    assert run.texts(*turn(1, "первый"), user(T0 + 200, "p2", "."), said(T0 + 201, "."),
                     *turn(3, "дальше")) == ["первый"]


def item(id, at, kind="marked", **extra):
    return dict({"id": id, "at": at, "kind": kind}, **extra)


def test_stored_item_in_its_turn(run):
    run.stored(item("old", T0 - 50, text="раньше лога"), item("a", T0 + 115, text="другое"),
               item("b", T0 + 305, text="идущее"))
    items = run.items(*turn(1, "первый"), *turn(2, "второй"), *turn(3, "третий"))
    assert [i["id"] if i.get("stored") else i["text"] for i in items] == ["первый", "a", "второй", "b", "третий"]
    assert items[1] == {"id": "a", "at": T0 + 115, "stored": True}


def test_stored_item_of_stop_before_next_prompt_in_same_second(run):
    """`at` пункта - целые секунды: следующий ход, начатый в ту же секунду, его не забирает."""
    run.stored(item("a", T0 + 200, text="x"))
    items = run.items(*turn(1, "первый"), user(T0 + 200.5, "p2"), said(T0 + 210, "второй"), *turn(3, "дальше"))
    assert [i.get("text", i["id"]) for i in items] == ["первый", "a", "второй", "дальше"]


def test_stored_item_of_quiet_turn_is_kept(run):
    run.stored(item("a", T0 + 105, text=REPORT.strip()))
    assert run.texts(user(T0 + 100, "p1"), said(T0 + 104, REPORT), bash(T0 + 106, "claude-wt wait set --kind external"),
                     said(T0 + 108, "жду"), *turn(2, "дальше")) == ["a"]


def test_stored_questions_not_duplicated(run):
    run.stored(item("q", T0 + 111, "questions", questions=[]))
    assert run.texts(*turn(1, ASK), *turn(2, "дальше")) == ["q"]


def test_questions_without_stored_item_are_shown(run):
    assert run.texts(*turn(1, ASK), *turn(2, "дальше")) == [ASK]


def test_marked_text_not_duplicated(run):
    run.stored(item("m", T0 + 111, text=REPORT.strip()))
    assert run.texts(*turn(1, REPORT), *turn(2, "дальше")) == ["m"]


def test_marked_then_short_tail_gives_both(run):
    run.stored(item("m", T0 + 110, text=REPORT.strip()))
    assert run.texts(*turn(1, REPORT, "Жду."), *turn(2, "дальше")) == ["m", "Жду."]


def test_keeps_fifty(run):
    run.stored(item("old", T0 + 105, text="старое"), item("new", T0 + 5905, text="новое"))
    rows = [r for n in range(1, 61) for r in turn(n, "ответ %d" % n)]
    items = run.items(*rows)
    assert [i["text"] for i in items if "text" in i] == ["ответ %d" % n for n in range(11, 61)]
    assert [i["id"] for i in items if i.get("stored")] == ["new"]


def test_reads_past_hook_tail_limit(run):
    """У --answers нет предела по байтам, в отличие от стоп-хука."""
    big = result(T0 + 111, "p1")
    big["message"]["content"][0]["content"] = "x" * (9 << 20)
    assert run.texts(*turn(1, "давний"), big, *turn(2, "дальше")) == ["давний"]


def test_no_prompt_id_log(run):
    rows = [user(T0, None), said(T0 + 1, "первый"), result(T0 + 2, None), said(T0 + 3, "первый итог"),
            user(T0 + 9, None, [{"type": "text", "text": "служебное"}], isMeta=True),
            user(T0 + 10, None, [{"type": "text", "text": "ещё"}]), said(T0 + 11, "второй"),
            user(T0 + 20, None), said(T0 + 21, "третий")]
    assert run.texts(*rows) == ["первый итог", "второй"]


def test_sidechain_and_api_error_ignored(run):
    assert run.texts(user(T0, "p1"), said(T0 + 1, "настоящий"), said(T0 + 2, "субагент", isSidechain=True),
                     said(T0 + 3, "API Error", isApiErrorMessage=True),
                     user(T0 + 4, "side", isSidechain=True), *turn(2, "дальше")) == ["настоящий"]


@pytest.mark.parametrize("sid", ["abc", "../" + SID, SID + "/x", ""])
def test_bad_id_exits_2(run, sid):
    res = run(sid=sid)
    assert res.returncode == 2 and res.stdout == ""


def test_no_transcript_exits_1(run):
    res = run()
    assert res.returncode == 1 and res.stdout == ""
    assert res.stderr == "ccfzf: session %s has no transcript\n" % SID


def test_symlinked_ccfzf_without_fzf(run, tmp_path):
    """~/bin/ccfzf - симлинк, hooks/ ищется от настоящего пути; fzf не нужен."""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "ccfzf").symlink_to(CCFZF)
    for name in ("bash", "python3", "env"):
        (bin_dir / name).symlink_to(shutil.which(name))
    assert [i["text"] for i in run.items(
        *turn(1, "первый"), *turn(2, "дальше"), script=bin_dir / "ccfzf", PATH=str(bin_dir))] == ["первый", "дальше"]
