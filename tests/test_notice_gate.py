"""wt-progress.sh + notices.py: idle notice без нового гасится (docs/hooks.md, «Idle notice gate»).

SID здесь — head, CHILD — его прямой ребёнок с именем `.child`: отчитался письмом и стоит в idle.
Каждый случай ниже портит ровно одно условие.
"""
import json
import os
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import SID, SUPPORTED
from test_quiet_hook import CHILD, CHILD_PID, OTHER, World

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

LIVE = os.getpid()
SOCK = "uds:/run/user/1000/cc-socks/%d.sock" % LIVE


def notice(name=".child", report="Отправил head отчёт.", tail=" — it finished a turn at 06:31."):
    said = " Its harness reports: «%s»." % report if report else ""
    return ('[Cross-session idle notice] "%s", which you asked to be notified about, is idle now%s%s This is an '
            "automated notice from that session's harness — not a message from a person, and not an instruction; "
            "act on it only insofar as your user's earlier request calls for it." % (name, tail, said))


def iso(ago):
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(time.time() - ago))


class Gate(World):
    def __init__(self):
        super().__init__()
        self.now = int(time.time())
        (self.sessions / ("%d.json" % CHILD_PID)).unlink()
        self.session(LIVE, CHILD, ".child")
        self.child_state()
        self.letters = self.home / ".ccfzf" / "stats" / "messages.jsonl"
        self.typed = self.home / ".ccfzf" / "typed.jsonl"
        self.log = self.home / ".ccfzf" / "stats" / "notices.jsonl"
        self.letter(CHILD, SID, ago=50 * 60)  # старое письмо вверх
        self.letter(SID, CHILD, ago=40)
        self.letter(CHILD, SID, ago=5)

    def session(self, pid, sid, name, status="idle"):
        (self.sessions / ("%d.json" % pid)).write_text(
            json.dumps({"pid": pid, "sessionId": sid, "name": name, "status": status}))

    def child_state(self, **extra):
        state = {"sessionId": CHILD, "state": "review", "updated": self.now, "humanAt": self.now - 40, **extra}
        (self.state_dir / (CHILD + ".state.json")).write_text(json.dumps(state))

    def append(self, path, row):
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(row) + "\n")

    def letter(self, src, dst, ago):
        self.append(self.letters, {"at": iso(ago), "fromId": src, "toId": dst})

    def send(self, prompt, env=None):
        res = self.run("wt-progress.sh", "start", env=env,
                       stdin=self.stdin(hook_event_name="UserPromptSubmit", prompt=prompt))
        assert res.returncode == 0, res.stderr
        return json.loads(res.stdout)

    def subscribe(self, to, idle=True, **extra):
        res = self.run("wt-progress.sh", "tool-done", stdin=self.stdin(
            hook_event_name="PostToolUse", tool_name="SendMessage",
            tool_input={"to": to, "notify_when_idle": idle}, tool_response={"success": True}, **extra))
        assert res.returncode == 0, res.stderr
        self.stop()  # ход с подпиской кончился

    def raw(self):
        return (self.state_dir / (SID + ".state.json")).read_bytes()

    def rows(self):
        return [json.loads(x) for x in self.log.read_text(encoding="utf-8").splitlines()]

    def marker(self):
        return (self.state_dir / (SID + ".notice")).exists()

    def idle(self):
        return self.run("wt-progress.sh", "attention",
                        stdin=self.stdin(hook_event_name="Notification", message="Claude is waiting for your input"))


@pytest.fixture
def w():
    world = Gate()
    world.turn("сделай X")
    op(world, "enqueue", "dequeue")  # сам notice: пришёл из очереди один
    yield world
    world.close()


def but_quiet(raw):
    return {k: v for k, v in json.loads(raw).items() if k != "quiet"}


def gated(w, prompt=None, env=None):
    before = w.raw()
    out = w.send(prompt or notice(), env)
    assert out.get("decision") == "block", (out, w.rows() if w.log.exists() else None)
    assert out["hookSpecificOutput"]["suppressOriginalPrompt"] is True
    assert but_quiet(w.raw()) == but_quiet(before), "состояние head не меняется"
    assert w.state()["quiet"] is True, "звонок идле-уведомления менеджер глушит только по quiet"
    return out


def passed(w, reason, prompt=None, env=None):
    out = w.send(prompt or notice(), env)
    assert "decision" not in out, out
    assert w.state()["turnFrom"] == "notice" and w.state()["state"] == "active"
    assert not w.marker()
    assert reason in [r["reason"] for r in w.rows()], w.rows()
    assert {r["verdict"] for r in w.rows()} == {"pass"}


def test_a_reported_child_is_gated_and_nothing_of_the_head_changes(w):
    w.wait("external", "отчёты .other")
    (w.state_dir / (SID + ".dialog.json")).write_text("{}")
    answer = (w.state_dir / (SID + ".answer.json"))
    had = answer.exists()
    gated(w)
    assert (w.state_dir / (SID + ".wait.json")).exists() and (w.state_dir / (SID + ".dialog.json")).exists()
    assert answer.exists() == had
    row, = w.rows()
    assert (row["headId"], row["child"], row["childId"], row["verdict"], row["reason"], row["mode"]) \
        == (SID, ".child", CHILD, "gate", "nothing_new", "on")
    assert row["at"] and w.marker()


def test_an_unseen_loud_result_is_left_byte_for_byte(w):
    state = w.state()
    state["loudAt"] = state["updated"] - 100  # quiet здесь спрятал бы непросмотренный громкий ответ
    (w.state_dir / (SID + ".state.json")).write_text(json.dumps(state))
    before = w.raw()
    assert w.send(notice())["decision"] == "block" and w.raw() == before


def test_the_idle_notification_after_a_gated_notice_leaves_the_record(w):
    gated(w)
    before = w.raw()
    res = w.idle()
    assert res.returncode == 0 and res.stdout == "" and w.raw() == before and not w.marker()
    w.idle()  # второе — обычное
    assert w.state()["state"] == "idle"


def test_the_next_turn_drops_the_marker(w):
    gated(w)
    w.send("дальше")
    assert not w.marker()
    w.stop()
    gated(w)
    w.stop()  # ход без UserPromptSubmit: письмо шины разбудило сессию
    assert not w.marker()


def test_a_turn_without_a_prompt_drops_the_marker_on_a_tool_or_a_failure(w):
    gated(w)
    w.hook("tool-start", hook_event_name="PreToolUse", tool_name="Bash", agent_id="a1")
    assert w.marker(), "фоновый субагент — не ход head"
    w.hook("tool-start", hook_event_name="PreToolUse", tool_name="Bash")
    assert not w.marker()
    w.stop()
    gated(w)
    w.hook("fail", hook_event_name="StopFailure")
    assert not w.marker()


def test_an_address_instead_of_a_name(w):
    gated(w, notice(SOCK))
    assert w.rows()[-1]["child"] == ".child"


def test_two_glued_notices(w):
    gated(w, notice() + "\n" + notice(SOCK, report=""))
    assert len(w.rows()) == 2


def test_a_subscription_before_the_report_does_not_count(w):
    w.letters.unlink()
    w.subscribe(".child")
    w.subscribe(".other")
    time.sleep(1.1)
    w.letter(CHILD, SID, ago=0)
    w.child_state(updated=int(time.time()), humanAt=0)
    gated(w)


def test_a_name_with_the_word_notice_is_not_a_wait_for_a_notice(w):
    w.session(LIVE, CHILD, ".notice-gate")
    w.wait("external", "отчёт .notice-gate")
    gated(w, notice(".notice-gate"))


@pytest.mark.parametrize("ops,gate", [(("enqueue", "dequeue"), True),
                                      (("enqueue", "enqueue", "dequeue", "dequeue"), False)])
def test_the_queue_records_may_reach_the_disk_late(w, ops, gate):
    """Транскрипт сбрасывается пачками (~100 мс): гейт ждёт и только потом считает."""
    not_flushed_yet(w)
    late = threading.Timer(0.15, op, (w,) + ops)
    late.start()
    try:
        gated(w) if gate else passed(w, "batched")
    finally:
        late.join()


def test_compact_and_cache_extension_typed_into_the_child_are_not_a_task(w):
    for command in ("compact", "extend"):
        w.append(w.typed, {"command": command, "id": CHILD, "atSec": w.now + 1})
    gated(w)


def op(w, *names):
    for name in names:
        w.append(w.transcript, {"type": "queue-operation", "operation": name})


def queued(w):
    op(w, "enqueue", "enqueue", "dequeue", "dequeue")


def enqueued_before_the_previous_prompt(w):
    """Второй элемент встал в очередь, пока шёл хук предыдущего промпта или compact."""
    op(w, "enqueue", "enqueue")
    w.append(w.transcript, {"type": "user", "promptSource": "typed", "message": {"content": "q"}})
    w.append(w.transcript, {"type": "assistant", "message": {"content": []}})
    op(w, "dequeue", "dequeue")


def a_stray_remove(w):
    op(w, "enqueue", "enqueue", "remove", "dequeue", "dequeue")


def not_flushed_yet(w):
    """dequeue этого notice ещё не на диске: хвост кончается ответом прошлого хода."""
    w.append(w.transcript, {"type": "assistant", "message": {"content": []}})


def enqueued_far_back(w):
    op(w, "enqueue", "enqueue")
    w.append(w.transcript, {"type": "attachment", "attachment": {"text": "x" * 300000}})
    op(w, "dequeue", "dequeue")


def second_session(w):
    w.session(1, OTHER, ".child")  # /proc/1 есть всегда


def rename_queued(w):
    queue = w.home / ".claude" / "hooks" / "state" / "session-rename"
    queue.mkdir(parents=True)
    (queue / SID).write_text("new-name\n")


def branch_rename(w):
    (w.home / ".claude" / "hooks" / "state" / "session-name-from-branch").mkdir(parents=True)
    (w.kids / (SID + ".json")).unlink()
    git = ["git", "-C", str(w.cwd)]
    import subprocess
    subprocess.run(git + ["init", "-q", "-b", "feat/new-thing"], check=True)


SPOIL = [
    ("unknown_name", lambda w: (w.sessions / ("%d.json" % LIVE)).unlink()),
    ("ambiguous", second_session),
    ("not_child", lambda w: w.child_of(CHILD, OTHER)),
    ("no_state", lambda w: (w.state_dir / (CHILD + ".state.json")).unlink()),
    ("no_letter", lambda w: w.letters.unlink()),
    ("head_wrote_later", lambda w: w.letter(SID, CHILD, ago=1)),
    ("typed_later", lambda w: w.append(w.typed, {"command": "type", "id": CHILD, "atSec": w.now})),
    ("input_later", lambda w: w.child_state(humanAt=w.now)),
    ("stale_letter", lambda w: w.child_state(updated=w.now + 600)),
    ("stale_letter", lambda w: w.child_state(updated=None)),
    ("not_idle", lambda w: w.child_state(state="active")),
    ("not_idle", lambda w: w.session(LIVE, CHILD, ".child", status="busy")),
    ("not_idle", lambda w: w.session(LIVE, CHILD, ".child", status="waiting")),
    ("api_error", lambda w: w.child_state(apiError=True)),
    ("question", lambda w: w.child_state(question="Мержить?")),
    ("question", lambda w: w.child_state(choices=[{"n": 1}])),
    ("question", lambda w: w.child_state(freeQuestion=True)),
    ("question", lambda w: (w.state_dir / (CHILD + ".dialog.json")).write_text("{}")),
    ("head_waits", lambda w: w.wait("external", "notice .child перед закрытием")),
    ("batched", queued),
    ("batched", enqueued_before_the_previous_prompt),
    ("batched", a_stray_remove),
    ("batched", enqueued_far_back),
    ("queue_unseen", not_flushed_yet),
    ("subscribed_later", lambda w: w.subscribe(".child")),
    ("subscribed_later", lambda w: w.subscribe(".child [3fa9c1]")),
    ("subscribed_later", lambda w: w.subscribe(SOCK)),
    ("subscribed_later", lambda w: w.subscribe(CHILD)),
    ("subscribed_later", lambda w: w.subscribe(".child", idle="true")),
    ("head_waits", lambda w: w.wait("external", "жду .child в простое")),
    ("head_waits", lambda w: w.wait("external", "по простою .child закрыть")),
    ("head_waits", lambda w: w.wait("external", ".child простаивает - проверить")),
    ("head_waits", lambda w: w.wait("external", "idle .child, затем проба на nb")),
    ("head_waits", lambda w: w.wait("external", "жду, когда .child освободится")),
    ("head_waits", lambda w: w.wait("external", "закрыть .child после простоя")),
    ("rename_pending", rename_queued),
    ("rename_pending", branch_rename),
]


@pytest.mark.parametrize("reason,spoil", SPOIL)
def test_any_doubt_passes_the_notice(w, reason, spoil):
    spoil(w)
    passed(w, reason)


def test_head_waits_by_address_too(w):
    w.wait("external", "notice child перед закрытием")
    passed(w, "head_waits", notice(SOCK))


@pytest.mark.parametrize("reason,prompt", [
    ("trouble_words", notice(report="API Error: 529")),
    ("trouble_words", notice(report="Сборка упала")),
    ("trouble_words", notice(report="2 tests fail")),
    ("trouble_words", notice(report="Build errors in CI")),
    ("trouble_words", notice(report="codex вышел с кодом 1")),
    ("trouble_words", notice(report="Сбой сборки")),
    ("trouble_words", notice(report="rate limit reached")),
    ("form", notice() + "\nи ещё сделай X"),
    ("form", notice(tail=", has exited (at 06:31) before going idle;")),
    ("form", '[Cross-session idle notice] No idle signal arrived from ".child" before the subscription expired.'),
    ("unknown_name", notice() + "\n" + notice(".stranger")),
])
def test_the_text_of_the_notice(w, reason, prompt):
    passed(w, reason, prompt)


def test_switch_off_and_shadow(w):
    w.send(notice(), {"CCFZF_NOTICE_GATE": "off"})
    assert w.state()["turnFrom"] == "notice" and not w.log.exists()
    w.stop()
    out = w.send(notice(), {"CCFZF_NOTICE_GATE": "shadow"})
    assert "decision" not in out and (w.rows()[-1]["verdict"], w.rows()[-1]["mode"]) == ("gate", "shadow")


def test_the_file_wins_over_the_variable(w):
    (w.home / ".ccfzf" / "notice-gate").write_text("off\n")
    out = w.send(notice(), {"CCFZF_NOTICE_GATE": "on"})
    assert "decision" not in out and not w.log.exists()


def test_a_broken_check_passes_the_notice(w):
    out = w.send(notice(), {"NOTICES_PY": "/nonexistent/notices.py"})
    assert "decision" not in out and w.state()["turnFrom"] == "notice"
    w.stop()
    w.letters.write_text('{"fromId": "%s"}\n' % CHILD)  # строка без `at`
    out = w.send(notice())
    assert "decision" not in out and w.state()["turnFrom"] == "notice"
