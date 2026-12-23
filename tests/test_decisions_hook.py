"""wt-progress.sh: журнал решений (decisions.py) — вопросы вверх, ответы head, вето.

Хук стоит на каждом событии всех сессий, поэтому python зовётся только на
редких: PostToolUse SendMessage из сессии-ребёнка с `**N.**` в теле, ход
своего head при ждущих вопросах, промпт человека «вето …». Всё остальное —
ни одного процесса (spy-проверки ниже). Скрипт — настоящий, под `python3 -I`:
соседей (choices, divergence) он подключает сам.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_choices_hook import asked_file, stop
from test_divergence_hook import pasted
from test_hooks import SID, SUPPORTED
from test_quiet_hook import CHILD, FAST, GRAND, HEAD, HEAD_PID, OTHER_PID, World, peer

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

QUESTIONS = ("Отчёт этапа 1.\n\n"
             "**1.** Как строим?\n- a) A, потом B (рекомендую)\n- b) Сразу B\n\n"
             "**2.** Мержим PR? (ок)\n- a) да\n- b) нет")


def log_of(w):
    return w.home / ".ccfzf" / "decisions" / "decisions.jsonl"


def journal(w):
    p = log_of(w)
    return [json.loads(l) for l in p.read_text(encoding="utf-8").splitlines()] if p.exists() else []


def pending(w, sid=SID):
    return w.home / ".ccfzf" / "decisions" / "up" / (sid + ".json")


def named(w):
    """Head в реестре с именем, как у живой сессии."""
    (w.sessions / ("%d.json" % HEAD_PID)).write_text(
        json.dumps({"pid": HEAD_PID, "sessionId": HEAD, "name": "my-head"}))
    return w


def send(w, to, message, env=None, **extra):
    return w.hook("tool-done", env=env, hook_event_name="PostToolUse", tool_name="SendMessage",
                  tool_input={"to": to, "message": message}, tool_response={"success": True}, **extra)


def spy(w):
    mark = w.root / "ran"
    script = w.root / "spy.py"
    script.write_text("open(%r, 'a').write('x')\n" % str(mark), encoding="utf-8")
    return {"DECISIONS_PY": str(script)}, mark


def test_up_to_own_head_by_name():
    w = named(World())
    try:
        send(w, "my-head", QUESTIONS)
        rows = journal(w)
        assert len(rows) == 1, rows
        r = rows[0]
        assert r["kind"] == "up" and r["source"] == "hook" and r["sessionId"] == SID
        assert r["n"] == 1 and r["ok"] == 1, "вопрос-ок в счёт не идёт"
        assert r["to"] == HEAD and r["headId"] == HEAD and r["rootHead"] == HEAD
        # У SID есть ребёнок (CHILD): по правилу ролей это head.
        assert r["by"] == "head" and r["project"] == "proj" and r["cwd"] == str(w.cwd)
        assert [q["n"] for q in r["questions"]] == [1, 2] and r["questions"][1]["ok"] is True
        assert pending(w).exists()
    finally:
        w.close()


def test_up_by_socket_and_ref_suffix():
    for to in ("uds:/run/user/1000/cc-socks/%d.sock" % HEAD_PID, "my-head [3fa9c1]"):
        w = named(World())
        try:
            send(w, to, QUESTIONS)
            assert [r["kind"] for r in journal(w)] == ["up"], to
        finally:
            w.close()


def test_up_to_head_with_several_registry_files():
    """После resume у head два pid-файла: сокет любого из них — его адрес."""
    w = named(World())
    try:
        (w.sessions / "7777.json").write_text(json.dumps({"pid": 7777, "sessionId": HEAD, "name": "my-head"}))
        send(w, "uds:/run/user/1000/cc-socks/7777.sock", QUESTIONS)
        assert [r["kind"] for r in journal(w)] == ["up"]
    finally:
        w.close()


def test_up_to_someone_else_is_not_logged():
    w = named(World())
    try:
        (w.sessions / ("%d.json" % OTHER_PID)).write_text(
            json.dumps({"pid": OTHER_PID, "sessionId": "x", "name": "other"}))
        send(w, "other", QUESTIONS)
        send(w, "uds:/run/user/1000/cc-socks/%d.sock" % OTHER_PID, QUESTIONS)
        send(w, "my-head", "Готово, вопросов нет. **PR** #5")
        assert journal(w) == [] and not pending(w).exists()
    finally:
        w.close()


def test_same_questions_twice_are_one_up():
    w = named(World())
    try:
        send(w, "my-head", QUESTIONS)
        send(w, "my-head", "Напоминаю.\n\n" + QUESTIONS)
        assert [r["kind"] for r in journal(w)] == ["up"]
    finally:
        w.close()


def test_head_answer_in_prose():
    w = named(World())
    try:
        send(w, "my-head", QUESTIONS)
        st = w.start(peer(HEAD_PID, "head: 1b - сразу B проще. По 2 - 2a, мержим."))
        assert st["turnFrom"] == "head"
        up, ans = journal(w)
        assert ans["kind"] == "answer" and ans["sessionId"] == HEAD and ans["childId"] == SID
        assert ans["by"] == "head" and ans["n"] == 1 and ans["ok"] == 1 and ans["relayed"] == 0
        assert ans["askedId"] == up["askedId"] and ans["project"] == "proj"
        aid = up["askedId"]
        assert ans["answers"] == [
            {"n": 1, "chosen": "b", "recommended": "a", "kind": "diverge", "askedId": aid},
            {"n": 2, "chosen": "a", "recommended": None, "kind": "norec", "ok": True, "askedId": aid}]
        assert not pending(w).exists(), "на все вопросы ответили"
    finally:
        w.close()


def test_partial_answer_keeps_the_rest():
    w = named(World())
    try:
        send(w, "my-head", QUESTIONS)
        w.start(peer(HEAD_PID, "Ответ на твой вопрос 1 (решение head): вариант a). Второй - позже."))
        assert pending(w).exists()
        w.start(peer(HEAD_PID, "Ответы: 2a"))
        rows = journal(w)
        assert [(r["kind"], r["n"], r.get("ok")) for r in rows] == [
            ("up", 1, 1), ("answer", 1, 0), ("answer", 0, 1)], rows
        assert not pending(w).exists()
    finally:
        w.close()


def test_unparsed_head_turn_keeps_questions():
    w = named(World())
    try:
        send(w, "my-head", QUESTIONS)
        w.start(peer(HEAD_PID, "Отчёт принял, вопросы передаю Стасу. Жди."))
        assert [r["kind"] for r in journal(w)] == ["up"] and pending(w).exists()
    finally:
        w.close()


def test_relayed_stas_decision_is_not_heads():
    w = named(World())
    try:
        send(w, "my-head", QUESTIONS)
        w.start(peer(HEAD_PID, "Решение Стаса 06.12: 1a.\nПо второму сам: 2a"))
        ans = journal(w)[-1]
        assert (ans["n"], ans["relayed"], ans["ok"]) == (0, 1, 1), ans
        assert ans["answers"][0]["relay"] is True
    finally:
        w.close()


def test_peer_and_human_turns_are_not_answers():
    w = named(World())
    try:
        send(w, "my-head", QUESTIONS)
        w.start(peer(OTHER_PID, "1a 2a"))
        w.start("1a 2a")
        assert [r["kind"] for r in journal(w)] == ["up"] and pending(w).exists()
    finally:
        w.close()


def test_answer_to_questions_of_final_text():
    """Вопросы ушли не письмом, а финальным ответом: сверка по asked.json."""
    w = World()
    try:
        w.start("что дальше?")
        stop(w, "Вступление ответа, по нему видно экран.\n\n" + QUESTIONS)
        assert asked_file(w).exists()
        w.start(peer(HEAD_PID, "1a 2b"))
        ans = journal(w)[-1]
        assert ans["kind"] == "answer" and (ans["n"], ans["ok"]) == (1, 1)
        assert not asked_file(w).exists(), "asked.json забирает divergence_log, как раньше"
    finally:
        w.close()


def test_veto():
    w = World()
    try:
        w.start("вето 0005")
        w.start("  Вето")
        w.start("ветошь в углу")
        w.start("не вето")
        rows = journal(w)
        assert [(r["kind"], r["by"], r["adr"], r["n"]) for r in rows] == [
            ("veto", "stas", "0005", 1), ("veto", "stas", None, 1)], rows
        assert rows[0]["sessionId"] == SID
    finally:
        w.close()


def test_veto_consultant():
    """`вето K<N>` — вето ответа консультанта head-session, через настоящий хук."""
    w = World()
    try:
        for prompt in ("вето K3", "вето к12", "  ВЕТО К7, не то", "Вето k4: переделай",
                       "вето 0005", "вето", "вето K3abc"):
            w.start(prompt)
        rows = journal(w)
        assert [(r["kind"], r["by"], r["n"], r.get("of"), r.get("k"), r.get("adr")) for r in rows] == [
            ("veto", "stas", 1, "consultant", 3, None),
            ("veto", "stas", 1, "consultant", 12, None),
            ("veto", "stas", 1, "consultant", 7, None),
            ("veto", "stas", 1, "consultant", 4, None),
            ("veto", "stas", 1, None, None, "0005"),
            ("veto", "stas", 1, None, None, None),
            ("veto", "stas", 1, None, None, None)], rows
        assert all("of" not in r and "k" not in r for r in rows[4:]), "обычное вето — без новых полей"
    finally:
        w.close()


def test_veto_pasted():
    w = World()
    try:
        w.start("смотри:" + pasted("вето 0007"))
        w.start(pasted("вето 0005\nи длинное объяснение почему"))
        assert [(r["kind"], r["adr"]) for r in journal(w)] == [("veto", "0005")]
    finally:
        w.close()


def test_veto_from_head_message_is_not_stas():
    w = World()
    try:
        w.start(peer(HEAD_PID, "вето 0005"))
        assert journal(w) == []
    finally:
        w.close()


def test_no_python_on_ordinary_events():
    w = named(World())
    try:
        env, mark = spy(w)
        w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt="привет")
        w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt=peer(HEAD_PID, "1a"))
        send(w, "my-head", "готово, PR #5", env=env)
        w.hook("tool-done", env=env, hook_event_name="PostToolUse", tool_name="Bash",
               tool_input={"command": "echo '**1.** x'"})
        w.hook("tool-start", env=env, hook_event_name="PreToolUse", tool_name="SendMessage",
               tool_input={"to": "my-head", "message": QUESTIONS})
        send(w, "my-head", QUESTIONS, env=env, agent_id="a1b2")
        w.hook("stop", env=env, hook_event_name="Stop", last_assistant_message="Готово.")
        assert not mark.exists(), "обычные события python не запускают"
    finally:
        w.close()


def test_root_session_up_needs_no_python():
    """Сессия без записи в children (корневая) вверх не спрашивает."""
    w = named(World())
    try:
        env, mark = spy(w)
        (w.kids / (SID + ".json")).unlink()
        send(w, "my-head", QUESTIONS, env=env)
        assert not mark.exists()
    finally:
        w.close()


def test_empty_log_env_turns_it_off():
    w = named(World())
    try:
        env = {"CCFZF_DECISIONS_LOG": ""}
        send(w, "my-head", QUESTIONS, env=env)
        w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt="вето")
        assert journal(w) == [] and not pending(w).exists()
    finally:
        w.close()


def test_log_path_from_env_and_pending_beside_it():
    w = named(World())
    try:
        other = w.root / "x" / "d.jsonl"
        env = {"CCFZF_DECISIONS_LOG": str(other)}
        send(w, "my-head", QUESTIONS, env=env)
        assert (w.root / "x" / "up" / (SID + ".json")).exists()
        w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt=peer(HEAD_PID, "1a"))
        assert [json.loads(l)["kind"] for l in other.read_text().splitlines()] == ["up", "answer"]
        assert journal(w) == []
    finally:
        w.close()


def test_broken_journal_does_not_break_the_hook():
    w = named(World())
    try:
        bad = w.root / "file"
        bad.write_text("x")
        env = {"CCFZF_DECISIONS_LOG": str(bad / "d.jsonl")}  # каталог — файл
        res = w.run("wt-progress.sh", "tool-done", env={**FAST, **env}, stdin=w.stdin(
            hook_event_name="PostToolUse", tool_name="SendMessage",
            tool_input={"to": "my-head", "message": QUESTIONS}))
        assert res.returncode == 0 and res.stderr == ""
        assert [json.loads(l) for l in res.stdout.splitlines()] == [
            {"terminalSequence": "\x1b]9;4;1;100\x07", "suppressOutput": True}]
    finally:
        w.close()


def test_coord_role_by_name():
    w = named(World())
    try:
        (w.kids / (SID + ".json")).write_text(json.dumps({"sessionId": SID, "headId": HEAD, "name": "co-x"}))
        send(w, "my-head", QUESTIONS)
        assert journal(w)[0]["by"] == "coord"
    finally:
        w.close()


def test_executor_role_and_grand_root():
    """GRAND — внук SID без своих детей: executor, корень дерева — HEAD."""
    w = World()
    try:
        (w.sessions / "4444.json").write_text(json.dumps({"pid": 4444, "sessionId": CHILD, "name": "mid"}))
        res = w.run("wt-progress.sh", "tool-done", env=FAST, stdin=json.dumps({
            "session_id": GRAND, "cwd": str(w.cwd), "hook_event_name": "PostToolUse",
            "tool_name": "SendMessage", "tool_input": {"to": "mid", "message": QUESTIONS}}))
        assert res.returncode == 0, res.stderr
        r = journal(w)[0]
        assert (r["by"], r["sessionId"], r["headId"], r["rootHead"]) == ("executor", GRAND, CHILD, HEAD)
    finally:
        w.close()


# --- после ревью codex ---

BATCH2 = "Ещё вопрос.\n\n**3.** Куда кладём?\n- a) сюда (рекомендую)\n- b) туда"


def test_second_batch_adds_to_waiting():
    w = named(World())
    try:
        send(w, "my-head", QUESTIONS)
        send(w, "my-head", BATCH2)
        w.start(peer(HEAD_PID, "head: 1a, 3b"))
        rows = journal(w)
        assert [r["kind"] for r in rows] == ["up", "up", "answer"]
        assert [(a["n"], a["chosen"]) for a in rows[2]["answers"]] == [(1, "a"), (3, "b")]
        left = json.loads(pending(w).read_text())
        assert [q["n"] for q in left["questions"]] == [2], "ок-вопрос 2 ещё ждёт"
    finally:
        w.close()


def test_changed_options_are_a_new_batch():
    w = named(World())
    try:
        send(w, "my-head", QUESTIONS)
        send(w, "my-head", QUESTIONS.replace("Сразу B", "Сразу C"))
        assert [r["kind"] for r in journal(w)] == ["up", "up"]
    finally:
        w.close()


def test_questions_to_former_head_after_adopt():
    """head adopt: ребёнок теперь у OTHER, вопросы ждали ответа HEAD — не ответ OTHER на них."""
    w = named(World())
    try:
        send(w, "my-head", QUESTIONS)
        w.child_of(SID, "88888888-2222-4333-8444-555555555555")  # OTHER
        st = w.start(peer(OTHER_PID, "1a 2a"))
        assert st["turnFrom"] == "head"
        assert [r["kind"] for r in journal(w)] == ["up"] and not pending(w).exists()
    finally:
        w.close()


def test_final_text_questions_wait_after_partial_answer():
    w = World()
    try:
        w.start("что дальше?")
        stop(w, "Вступление ответа, по нему видно экран.\n\n" + QUESTIONS)
        w.start(peer(HEAD_PID, "по первому: 1b"))
        assert not asked_file(w).exists() and pending(w).exists()
        w.start(peer(HEAD_PID, "второй: 2a"))
        rows = journal(w)
        assert [(r["kind"], r["n"], r["ok"]) for r in rows] == [("answer", 1, 0), ("answer", 0, 1)], rows
        assert not pending(w).exists()
    finally:
        w.close()


def test_plain_numbered_questions_go_up():
    w = named(World())
    try:
        send(w, "my-head", "Вопрос.\n\n1. Как строим?\n- a) так\n- b) иначе")
        assert [(r["kind"], r["n"]) for r in journal(w)] == [("up", 1)]
    finally:
        w.close()


def test_relative_log_path():
    w = named(World())
    try:
        env = {"CCFZF_DECISIONS_LOG": "d.jsonl"}
        send(w, "my-head", QUESTIONS, env=env)
        assert (w.cwd / "up" / (SID + ".json")).exists()
        w.hook("start", env=env, hook_event_name="UserPromptSubmit", prompt=peer(HEAD_PID, "1a"))
        assert [json.loads(l)["kind"] for l in (w.cwd / "d.jsonl").read_text().splitlines()] == ["up", "answer"]
    finally:
        w.close()


def test_waiting_and_final_text_questions_together():
    """Письмо вверх — вопрос 1-2, финальный ответ — вопрос 3: head отвечает на оба источника."""
    w = named(World())
    try:
        send(w, "my-head", QUESTIONS)
        stop(w, "Вступление ответа, по нему видно экран.\n\n" + BATCH2)
        assert asked_file(w).exists()
        w.start(peer(HEAD_PID, "1a, 3b"))
        ans = journal(w)[-1]
        assert [(a["n"], a["chosen"]) for a in ans["answers"]] == [(1, "a"), (3, "b")]
        assert ans["answers"][0]["askedId"] != ans["answers"][1]["askedId"]
        assert [q["n"] for q in json.loads(pending(w).read_text())["questions"]] == [2]
    finally:
        w.close()
