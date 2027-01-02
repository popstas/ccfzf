"""wt-progress.sh stop + away.py: Стас ответит не скоро — вопрос возвращается один раз.

Возврат - когда Стаса нет 30 минут или вопросы копятся (docs/hooks.md «Reply hint»).
Тексты и сессии здесь придуманы.
"""
import datetime
import json
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import SID, SUPPORTED
from test_scratchpad_hook import Stop

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

ASK = "Готово.\n\n**1.** Какой вид карточки сделать?\n- a) Узкая (рекомендую)\n- b) Широкая\n"
OK = "Готово.\n\n**1.** Мержить #100? (ок)\n- a) Да (рекомендую)\n- b) Нет\n"
TAIL = ("Есть работа, которая от ответа не зависит, - сделай её сейчас, потом повтори вопрос целиком. "
        "Нет - повтори ответ как есть.")
CONSULT = " сначала задай консультанту (head-session, слова.md, «Слово consult»; кроме режима no-consult): ответит - работай дальше без Стаса."


def sid_of(n):
    return "%08d-2222-4333-8444-555555555555" % n


class Away(Stop):
    """Стас отошёл или занят; у этой сессии уже есть один отвеченный вопрос."""

    def __init__(self, answered=True):
        super().__init__()
        self.now = int(time.time())
        self.procs = []
        self.ccfzf = self.home / ".ccfzf"
        self.log = self.ccfzf / "decisions" / "divergence.jsonl"
        self.hints_log = self.ccfzf / "stats" / "hints.jsonl"
        self.state_dir.mkdir(parents=True)
        if answered:
            self.answered(SID, wait=1, ago=24 * 60)

    def close(self):
        for p in self.procs:
            p.kill()
            p.wait()
        super().close()

    def put(self, path, data):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(data if isinstance(data, str) else json.dumps(data, ensure_ascii=False))

    def input_ago(self, minutes):
        self.put(self.ccfzf / "windows" / "box.json", {"lastInputAt": self.now - int(minutes * 60), "windows": {}})

    def answered(self, sid, wait, ago, numbers=(1,), ask_id=None, **extra):
        """Отвеченный вопрос: ждал `wait` минут, ответ пришёл `ago` минут назад."""
        ts = self.now - int(ago * 60)
        self.log.parent.mkdir(parents=True, exist_ok=True)
        with open(self.log, "a", encoding="utf-8") as f:
            for n in numbers:
                row = {"ts": datetime.datetime.fromtimestamp(ts).astimezone().isoformat(timespec="seconds"),
                       "session": sid, "askedId": ask_id or "q%s-%s" % (sid[:8], ts), "n": n,
                       "askedAt": ts - int(wait * 60), "chosen": "a", "kind": "match"}
                row.update(extra)
                f.write(json.dumps(row, ensure_ascii=False) + "\n")

    def session(self, n, alive=True, **state):
        """Другая сессия Claude Code: запись состояния и процесс в реестре."""
        sid = sid_of(n)
        data = {"sessionId": sid, "state": "review", "humanAt": 0, "humanFirst": False, "choices": None}
        data.update(state)
        self.put(self.state_dir / (sid + ".state.json"), data)
        if alive:
            proc = subprocess.Popen(["sleep", "60"])
            self.procs.append(proc)
            with open("/proc/%d/stat" % proc.pid) as f:
                start = f.read().rsplit(")", 1)[1].split()[19]
            self.put(self.home / ".claude" / "sessions" / ("%d.json" % proc.pid),
                     {"pid": proc.pid, "sessionId": sid, "procStart": start})
        return sid

    def waiting(self, n, asked_ago=5, **kw):
        """Сессия ждёт ответа на вопрос с вариантами."""
        kw.setdefault("choices", {"id": "w%d" % n, "questions": [{"n": 1}]})
        sid = self.session(n, **kw)
        asked = self.state_dir / (sid + ".asked.json")
        self.put(asked, {"id": "w%d" % n, "questions": []})
        os.utime(asked, (self.now - asked_ago * 60,) * 2)
        return sid

    def head(self, sid=SID):
        self.put(self.ccfzf / "heads" / (SID + ".json"), {"sessionId": sid, "name": "x-head"})

    def backlog(self):
        """Три последних вопроса ждали 20, 36 и 50 минут, ждут ещё две сессии; Стас за компом."""
        self.input_ago(1)
        for i, wait in enumerate((20, 36, 50)):
            self.answered(sid_of(90 + i), wait=wait, ago=60 - i)
        self.waiting(1)
        self.waiting(2)

    def reason(self, answer=ASK, **extra):
        got = self.stop(answer, **extra)
        if "decision" not in got:
            return None
        assert set(got) == {"decision", "reason"} and got["decision"] == "block", got
        return got["reason"]

    def rows(self):
        return [json.loads(x) for x in self.hints_log.read_text().splitlines()] if self.hints_log.exists() else []

    def mine(self):
        p = self.state_dir / (SID + ".away.json")
        return json.loads(p.read_text()) if p.exists() else None


def with_away(fn):
    def run():
        g = Away()
        try:
            fn(g)
        finally:
            g.close()
    run.__name__ = fn.__name__
    return run


@with_away
def test_gone_returns_the_turn(g):
    g.input_ago(47)
    assert g.reason() == "Стас ответит не скоро: его нет 47 минут. Этот ответ он не увидел. " + TAIL
    assert not g.recorded()
    assert not (g.state_dir / (SID + ".asked.json")).exists()
    [row] = g.rows()
    assert row == {"at": row["at"], "sessionId": SID, "agent": "claude", "hint": "away", "level": "gone",
                   "data": {"idleMin": 47, "waiting": 0, "consult": False}}, row
    assert abs(row["at"] - g.now) < 30


@with_away
def test_recent_input_means_present(g):
    g.input_ago(10)
    assert g.reason() is None
    assert g.rows() == []


@with_away
def test_recent_message_of_a_headless_session_means_present(g):
    g.input_ago(47)
    g.session(3, alive=False, humanAt=g.now - 600)
    assert g.reason() is None


@with_away
def test_first_prompt_and_child_messages_are_not_presence(g):
    g.input_ago(47)
    g.session(3, humanAt=g.now - 600, humanFirst=True)
    child = g.session(4, humanAt=g.now - 600)
    g.put(g.ccfzf / "children" / (child + ".json"), {"sessionId": child, "headId": sid_of(9)})
    g.session(5, humanAt=g.now - 600, source="codex-choices", humanFirst=True)
    g.session(6, humanAt=g.now - 600, source="agy", humanFirst=True)
    g.session(7, humanAt=g.now - 600, source="transcript")
    assert "его нет 47 минут" in g.reason()


@with_away
def test_agy_and_codex_human_messages_count_as_presence(g):
    g.input_ago(47)
    g.session(5, alive=False, humanAt=g.now - 600, source="codex-choices", humanFirst=False)
    assert g.reason() is None
    (g.state_dir / (sid_of(5) + ".state.json")).unlink()
    g.session(6, alive=False, humanAt=g.now - 600, source="agy", humanFirst=False)
    assert g.reason() is None


@with_away
def test_message_from_the_phone_counts_without_trackers(g):
    g.session(3, humanAt=g.now - 41 * 60)
    assert "его нет 41 минуту" in g.reason()


@with_away
def test_no_marks_at_all_is_no_data(g):
    g.session(3, humanFirst=True, humanAt=g.now - 7200)
    assert g.reason() is None
    g.put(g.ccfzf / "windows" / "box.json", "{")
    assert g.reason() is None


@with_away
def test_backlog_returns_the_turn(g):
    g.backlog()
    assert g.reason() == ("Стас ответит не скоро: последние три вопроса ждали 36 минут, перед твоим ещё 2. "
                          "Этот ответ он не увидел. " + TAIL)
    [row] = g.rows()
    assert (row["level"], row["data"]) == ("backlog", {"waitMin": 36, "waiting": 2, "consult": False}), row


@with_away
def test_backlog_needs_two_waiting_sessions(g):
    g.input_ago(1)
    for i, wait in enumerate((20, 36, 50)):
        g.answered(sid_of(90 + i), wait=wait, ago=60 - i)
    g.waiting(1)
    assert g.reason() is None
    g.waiting(2)
    assert g.reason() is not None


@with_away
def test_backlog_needs_three_messages_within_twelve_hours(g):
    g.input_ago(1)
    g.answered(sid_of(89), wait=40, ago=13 * 60)
    g.answered(sid_of(90), wait=40, ago=60)
    # Одно сообщение с тремя номерами - один вопрос.
    g.answered(sid_of(91), wait=40, ago=50, numbers=(1, 2, 3), ask_id="same")
    g.waiting(1)
    g.waiting(2)
    assert g.reason() is None
    g.answered(sid_of(92), wait=40, ago=40)
    assert "ждали 40 минут" in g.reason()


@with_away
def test_snoozed_answer_and_answers_without_time_are_not_in_the_median(g):
    g.backlog()
    g.answered(sid_of(93), wait=600, ago=5, snoozed=True)
    g.answered(sid_of(94), wait=600, ago=4, askedAt=None)
    assert "ждали 36 минут" in g.reason()


@with_away
def test_quick_answers_are_no_backlog(g):
    g.input_ago(1)
    for i, wait in enumerate((5, 15, 50)):
        g.answered(sid_of(90 + i), wait=wait, ago=60 - i)
    g.waiting(1)
    g.waiting(2)
    assert g.reason() is None


@with_away
def test_who_does_not_wait(g):
    g.input_ago(1)
    for i, wait in enumerate((20, 36, 50)):
        g.answered(sid_of(90 + i), wait=wait, ago=60 - i)
    g.waiting(1)
    g.waiting(2, alive=False)
    child = g.waiting(3)
    g.put(g.ccfzf / "children" / (child + ".json"), {"sessionId": child, "headId": sid_of(9)})
    snoozed = g.waiting(4)
    g.put(g.ccfzf / "hints" / "snoozed.json", {snoozed: {"until": g.now + 600, "seen": g.now}})
    own = g.waiting(5)
    g.put(g.state_dir / (own + ".snooze.json"), {"until": g.now + 600, "at": g.now})
    g.waiting(6, choices=None)
    g.waiting(7, asked_ago=13 * 60)
    g.waiting(8, alive=False, source="codex-choices")
    g.waiting(9, alive=False, source="agy")
    g.waiting(11, source="transcript")
    # Своя прежняя запись с открытым вопросом тоже не очередь перед своим.
    g.put(g.state_dir / (SID + ".state.json"), {"sessionId": SID, "choices": {"id": "x"}})
    assert g.reason() is None
    g.waiting(10)
    assert "перед твоим ещё 2" in g.reason()


@with_away
def test_agy_and_codex_live_waiting_count_and_agent_id_child_and_agent_arg(g):
    import fcntl
    g.input_ago(1)
    for i, wait in enumerate((20, 36, 50)):
        g.answered(sid_of(90 + i), wait=wait, ago=60 - i)
    # 1) Живой codex в шине (members/*.json + /proc)
    codex_sid = g.waiting(12, alive=False, source="codex-choices")
    proc = subprocess.Popen(["sleep", "60"])
    g.procs.append(proc)
    with open("/proc/%d/stat" % proc.pid) as f:
        start = int(f.read().rsplit(")", 1)[1].split()[19])
    boot = open("/proc/sys/kernel/random/boot_id").read().strip()
    g.put(g.ccfzf / "bus" / "members" / (codex_sid + ".json"), {
        "id": codex_sid, "tool": "codex", "pid": proc.pid, "pidStarted": start, "boot": boot, "movedTo": None,
    })
    # 2) Живой agy по presence/<id>.lock с удержанным flock (даже вне шины)
    agy_sid = g.waiting(13, alive=False, source="agy")
    lock_path = g.home / ".gemini" / "antigravity-cli" / "presence" / (agy_sid + ".lock")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lock_fd = open(lock_path, "w")
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        assert "перед твоим ещё 2" in g.reason()
    finally:
        lock_fd.close()

    # 3) 5-й аргумент CLI `agent` пишется в hints.jsonl, а ребёнок по agentId не гейтится
    away_py = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "hooks", "away.py")
    env = dict(os.environ, HOME=str(g.home), CLAUDE_WT_STATE_DIR=str(g.state_dir))
    agy_me = sid_of(50)
    g.answered(agy_me, wait=1, ago=24 * 60)
    g.input_ago(47)
    r = subprocess.run([sys.executable, "-I", "-B", away_py, agy_me, str(g.state_dir), "", "", "agy"],
                       input=ASK, text=True, capture_output=True, env=env)
    assert r.returncode == 0 and json.loads(r.stdout)["decision"] == "block"
    assert [row for row in g.rows() if row["sessionId"] == agy_me][-1]["agent"] == "agy"

    # Ребёнок (coord) по agentId не гейтится
    coord_spawn = sid_of(51)
    coord_agent = sid_of(52)
    g.answered(coord_agent, wait=1, ago=24 * 60)
    g.put(g.ccfzf / "children" / (coord_spawn + ".json"), {
        "sessionId": coord_spawn, "headId": SID, "agent": "agy", "agentId": coord_agent, "name": "co-test",
    })
    r2 = subprocess.run([sys.executable, "-I", "-B", away_py, coord_agent, str(g.state_dir), "", "", "agy"],
                        input=ASK, text=True, capture_output=True, env=env)
    assert r2.returncode == 0 and r2.stdout == ""


@with_away
def test_oks_count_and_plain_answers_do_not(g):
    g.input_ago(47)
    assert g.reason("Готово, вопросов нет.") is None
    assert g.reason("Сделал:\n\n1. Карточку:\n   a) узкую\n   b) широкую\n") is None
    assert g.reason(OK) is not None


@with_away
def test_head_is_reminded_about_the_consultant(g):
    g.input_ago(47)
    g.head()
    text = g.reason(OK + "\n**2.** Какой цвет?\n- a) Синий (рекомендую)\n- b) Серый\n")
    assert "Этот ответ он не увидел. Вопрос 2 без « (ок)»" + CONSULT + " " + TAIL in text, text
    assert g.rows()[0]["data"]["consult"] is True


@with_away
def test_two_questions_for_the_consultant(g):
    g.input_ago(47)
    g.head()
    two = "\n**2.** Какой цвет?\n- a) Синий\n- b) Серый\n\n**3.** Какой шрифт?\n- a) Моно\n- b) Обычный\n"
    assert "Вопросы 2, 3 без « (ок)»" + CONSULT in g.reason(OK + two)


def test_no_consultant_phrase_for_oks_reports_and_plain_sessions():
    for head, answer in ((True, OK), (True, ASK + "\nКонсультант: вернул Стасу, опоры нет."), (False, ASK)):
        g = Away()
        try:
            g.input_ago(47)
            if head:
                g.head()
            text = g.reason(answer)
            assert text and "консультант" not in text, (head, answer, text)
        finally:
            g.close()


def test_first_questions_of_a_session_are_not_returned():
    g = Away(answered=False)
    try:
        g.input_ago(47)
        assert g.reason() is None
        g.answered(sid_of(5), wait=1, ago=5)
        assert g.reason() is None
        g.answered(SID, wait=1, ago=40)
        assert g.reason() is not None
    finally:
        g.close()


@with_away
def test_one_return_per_turn_and_per_hour(g):
    g.input_ago(47)
    assert g.reason() is not None
    assert g.reason(stop_hook_active=True) is None
    assert g.recorded()
    assert [r["level"] for r in g.rows()] == ["gone", "repeat"]
    assert g.reason() is None
    assert g.reason(stop_hook_active=True) is None
    mine = g.mine()
    g.put(g.state_dir / (SID + ".away.json"), dict(mine, at=g.now - 3660))
    assert g.reason() is not None


@with_away
def test_turn_woken_by_a_letter_is_checked(g):
    g.input_ago(47)
    assert g.reason(stop_hook_active=True) is not None


@with_away
def test_turn_returned_by_the_consultant_is_not_returned_again(g):
    g.input_ago(47)
    g.put(g.ccfzf / "consult-gate", "on\n")
    g.put(g.ccfzf / "heads" / (SID + ".json"), {"sessionId": SID, "autopilot": True})
    assert "Автопилот" in g.reason()
    assert g.reason(stop_hook_active=True) is None
    assert g.mine() is None


@with_away
def test_turn_returned_for_the_reply_is_not_returned_by_the_consultant(g):
    g.input_ago(47)
    g.put(g.ccfzf / "consult-gate", "on\n")
    g.put(g.ccfzf / "heads" / (SID + ".json"), {"sessionId": SID, "autopilot": True})
    assert "Стас ответит не скоро" in g.reason(ASK + "\n\nКонсультант: не ответил")
    assert g.reason(stop_hook_active=True) is None
    assert g.recorded()
    assert "Автопилот" in g.reason()


@with_away
def test_turn_returned_for_the_scratchpad_is_not_returned_again(g):
    g.input_ago(47)
    named = ASK + "\n\nСкриншот: /tmp/claude-1000/s/1/scratchpad/shot.png"
    assert "~/tmp/claude/" in g.reason(named)
    assert g.reason(stop_hook_active=True) is None
    assert g.rows() == []
    assert g.reason() is not None


def test_silent_cases():
    stop_mark = lambda g: g.put(g.ccfzf / "hints" / (SID + ".json"), {"stop": g.now + 600, "soon": 0})
    cases = {
        "ребёнок head": (lambda g: g.child_of(sid_of(9)), {}),
        "субагент": (lambda g: None, {"agent_id": "a1"}),
        "away=off": (lambda g: g.put(g.ccfzf / "hints.conf", "away=off\n"), {}),
        "away=что-то": (lambda g: g.put(g.ccfzf / "hints.conf", "away=no\n"), {}),
        "лимит остановил": (stop_mark, {}),
    }
    for name, (prepare, extra) in cases.items():
        g = Away()
        try:
            g.input_ago(47)
            prepare(g)
            assert g.reason(**extra) is None, name
            assert g.rows() == [], name
        finally:
            g.close()


@with_away
def test_print_mode_and_past_stop_mark(g):
    g.input_ago(47)
    res = g.run("wt-progress.sh", "stop", stdin=g.stdin(hook_event_name="Stop", last_assistant_message=ASK),
                env={"CLAUDE_CODE_ENTRYPOINT": "sdk-cli"})
    assert "decision" not in res.stdout
    g.put(g.ccfzf / "hints" / (SID + ".json"), {"stop": g.now - 1, "soon": 0})
    g.put(g.ccfzf / "hints.conf", "limits=off\naway=on\n")
    assert g.reason() is not None


@with_away
def test_returned_answer_is_not_in_history(g):
    g.input_ago(47)
    assert g.reason() is not None
    g.input_ago(1)
    transcript = g.transcript.read_text(encoding="utf-8")
    g.transcript.write_text(transcript + json.dumps({"type": "assistant", "message": {
        "role": "assistant", "stop_reason": "end_turn", "content": [{"type": "text", "text": ASK}]}},
        ensure_ascii=False) + "\n", encoding="utf-8")
    assert g.reason("Сделал соседнюю задачу.", stop_hook_active=True) is None
    history = g.state_dir / (SID + ".answers.json")
    assert not history.exists() or "Какой вид карточки" not in history.read_text(encoding="utf-8")


@with_away
def test_broken_files_end_the_turn_as_usual(g):
    g.input_ago(47)
    g.put(g.state_dir / (SID + ".away.json"), "{")
    g.put(g.ccfzf / "hints" / (SID + ".json"), "[")
    g.put(g.ccfzf / "hints" / "snoozed.json", "[1]")
    g.put(g.state_dir / (sid_of(3) + ".state.json"), "{")
    g.put(g.home / ".claude" / "sessions" / "1.json", "[]")
    g.log.write_bytes(g.log.read_bytes() + b'{"session": "\xff\n[1]\n5\n')
    assert g.reason() is not None
    g.log.unlink()
    g.log.mkdir()
    assert g.reason() is None
    assert g.recorded()
