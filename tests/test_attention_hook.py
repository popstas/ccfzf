"""wt-progress.sh: тихий конец хода по метке Jev («человеку тут делать нечего»).

Метку задаёт тот же запрос, что и статус задачи (test_task_status_hook.py, оттуда мир и сервер). Хук
спрашивает её, только если ход сейчас был бы громким, и ждёт <sid>.attention.json не дольше секунды.
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import SID, SUPPORTED
from test_task_status_hook import ANSWER, NODE, QUESTION, World as StatusWorld, wait_for

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED or not NODE, reason="hooks need Linux with jq and node")
except ImportError:
    pytest = None

CHILD = "77777777-2222-4333-8444-555555555555"
CHILD_PID = 4444
NOTICE = "[SYSTEM NOTIFICATION - NOT USER INPUT] build finished"
NOBODY = ("nobody", 0.99)
READ = ("read", 0.99)


class World(StatusWorld):
    def __init__(self, label=NOBODY, **kwargs):
        super().__init__(label=label, **kwargs)
        self.attention = self.state_dir / (SID + ".attention.json")

    def hook(self, event, **extra):
        res = self.run("wt-progress.sh", event, stdin=self.stdin(**extra), env=self.env)
        assert res.returncode == 0, res.stderr
        return self.state()

    def start(self, prompt="запрос"):
        return self.hook("start", hook_event_name="UserPromptSubmit", prompt=prompt)

    def turn(self, prompt="запрос", answer=ANSWER):
        self.start(prompt)
        self.stop(answer)
        return self.state()

    def idle(self):
        return self.hook("attention", hook_event_name="Notification", message="Claude is waiting for your input")

    def label(self):
        return json.loads(self.attention.read_text(encoding="utf-8"))

    def answer_at(self):
        return json.loads((self.state_dir / (SID + ".answer.json")).read_text(encoding="utf-8"))["at"]

    def status_done(self):
        """Отвязанный процесс дописал статус этого ответа."""
        at = self.answer_at()

        def check():
            return self.saved.exists() and json.loads(self.saved.read_text(encoding="utf-8"))["answer"] == at
        return wait_for(check)

    def wait(self, kind):
        (self.state_dir / (SID + ".wait.json")).write_text(
            json.dumps({"sessionId": SID, "kind": kind, "ask": "x", "setAt": 1}))

    def questions(self):
        return [sorted(body["questions"]) for body in self.jev.asked]


@pytest.mark.parametrize("prompt,origin", [("запрос", "human"), (NOTICE, "notice")])
def test_nobody_ends_the_turn_quiet_and_stays_so_on_idle(prompt, origin):
    w = World(label=READ)
    try:
        loud = w.turn(prompt)
        assert loud["quiet"] is False and loud["loudAt"] == loud["updated"]
        assert w.status_done()
        time.sleep(1.1)  # другая отметка ответа и хода
        w.jev.label, w.jev.asked = NOBODY, []
        state = w.turn(prompt)
        assert (state["turnFrom"], state["quiet"], state["state"]) == (origin, True, "review")
        assert state["loudAt"] == loud["loudAt"] < state["updated"]
        assert w.label()["quiet"] is True
        assert w.status_done()
        idle = w.idle()
        assert (idle["state"], idle["quiet"], idle["loudAt"]) == ("idle", True, loud["loudAt"])
        assert w.questions() == [["attention", "status"]]
    finally:
        w.close()


@pytest.mark.parametrize("answer,wait,why,asked", [
    (QUESTION, None, "question", []),
    ("Отчёт: проверки прошли, ветка готова.\n\nВыкатываем это на прод сегодня вечером?", None, "question", [["status"]]),
    (ANSWER, "decision", "wait", [["status"]]),
    (ANSWER, "review", "wait", [["status"]]),
    ("Команда для тебя:\n\n```\nls -l\n```", None, "code", [["status"]]),
    (ANSWER, "external", "quiet", [["status"]]),
])
def test_a_turn_with_its_own_reason_is_not_judged(answer, wait, why, asked):
    w = World()
    try:
        w.start()
        if wait:
            w.wait(wait)
        w.stop(answer)
        assert w.state()["quiet"] is (wait == "external")
        assert w.label() == {"at": w.answer_at(), "why": why}
        assert w.status_done()
        assert w.questions() == asked
    finally:
        w.close()


def test_a_slow_answer_leaves_the_turn_loud_and_the_status_arrives_later():
    w = World(delay=5)
    try:
        w.start()
        t0 = time.time()
        w.stop()
        assert time.time() - t0 < 4
        assert w.state()["quiet"] is False
        assert w.status_done()
        assert w.label()["quiet"] is True
        # Ход уже прозвенел: опоздавшая метка не переписывает его на простое.
        assert w.idle()["quiet"] is False
    finally:
        w.close()


def test_an_answer_without_a_label_is_loud():
    w = World(label=None)
    try:
        assert w.turn()["quiet"] is False
        assert w.label() == {"at": w.answer_at(), "why": "failed"}
        assert w.status_done()
    finally:
        w.close()


def test_without_at_turn_end_nothing_is_asked():
    w = World(at_turn_end=False)
    try:
        assert w.turn()["quiet"] is False
        assert not wait_for(lambda: w.jev.asked, timeout=1)
        assert not w.attention.exists()
    finally:
        w.close()


def test_the_gate_file_turns_off_only_the_label():
    w = World()
    try:
        gate = w.home / ".ccfzf" / "attention-gate"
        gate.parent.mkdir(exist_ok=True)
        gate.write_text("off\n")
        assert w.turn()["quiet"] is False
        assert w.status_done()
        assert w.questions() == [["status"]]
        assert not w.attention.exists()
    finally:
        w.close()


def test_a_quieted_child_turn_keeps_the_question_on_the_screen():
    w = World(label=READ)
    try:
        first = w.turn(answer=QUESTION)
        asked = w.state_dir / (SID + ".asked.json")
        before = asked.read_bytes()
        assert first["choices"]
        sessions, kids = w.home / ".claude" / "sessions", w.home / ".ccfzf" / "children"
        sessions.mkdir(exist_ok=True)
        kids.mkdir(parents=True, exist_ok=True)
        (sessions / ("%d.json" % CHILD_PID)).write_text(json.dumps({"pid": 999999999, "sessionId": CHILD}))
        (kids / (CHILD + ".json")).write_text(json.dumps({"sessionId": CHILD, "headId": SID}))
        time.sleep(1.1)
        w.jev.label = NOBODY
        state = w.turn('<cross-session-message from="uds:/run/user/1000/cc-socks/%d.sock" '
                       'from-name="x" from-mode="prompting">\nготово\n</cross-session-message>' % CHILD_PID)
        assert (state["turnFrom"], state["quiet"]) == ("child", True)
        assert state["choices"] == first["choices"]
        assert asked.read_bytes() == before
        assert w.status_done()
    finally:
        w.close()


def test_start_drops_the_label_and_a_foreign_one_does_not_silence_idle():
    w = World()
    try:
        assert w.turn()["quiet"] is True
        assert w.status_done()
        w.start()
        assert not w.attention.exists()
        time.sleep(1.1)
        assert w.stop() is not None and w.state()["quiet"] is True
        assert w.status_done()
        w.attention.write_text(json.dumps({"at": 1, "choice": "nobody", "quiet": True}))
        assert w.idle()["quiet"] is False
    finally:
        w.close()


def test_a_failed_turn_is_not_asked():
    w = World()
    try:
        w.start()
        state = w.hook("fail", hook_event_name="StopFailure")
        assert state["quiet"] is False
        assert not wait_for(lambda: w.jev.asked, timeout=1)
    finally:
        w.close()
