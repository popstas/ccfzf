"""wt-progress.sh и `--state`: письмо извне (`mailAt`, громкий ход) и новый вопрос (`askedAt`).

Отметки письма кладёт шина (cli/lib/bus/adapters/claude.mjs): `<id>.mail.json` {"at"} - письмо пришло,
`<id>.mailin` - отдано сессии. Хук переносит `at` в `mailAt` и делает ход с письмом громким.
"""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_agent_of import CC, UUID_A, _agent_of, _write
from test_choices_hook import ASK, ASK2, stop
from test_hooks import SID, SUPPORTED
from test_quiet_hook import CHILD, IDLE_NOTICE, World, peer, CHILD_PID

try:
    import pytest
    hooks = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    def hooks(f):
        return f

IDLE = "Claude is waiting for your input"
AT = 1_700_000_100


def arrived(w, at=AT):
    (w.state_dir / (SID + ".mail.json")).write_text(json.dumps({"at": at}, separators=(",", ":")))  # как writeJson шины


def handed(w, at=AT):
    arrived(w, at)
    (w.state_dir / (SID + ".mailin")).write_text("")


def flags(w):
    return sorted(p.name for p in w.state_dir.glob(SID + ".mail[it]*"))


def notify(w, message):
    return w.hook("attention", hook_event_name="Notification", message=message)


def rewind(w, key, seconds=5):
    """Отодвинуть отметку записи в прошлое: хук ставит их с точностью до секунды."""
    p = w.state_dir / (SID + ".state.json")
    st = json.loads(p.read_text(encoding="utf-8"))
    st[key] -= seconds
    p.write_text(json.dumps(st, ensure_ascii=False), encoding="utf-8")
    return st[key]


# ---- письмо ----

@hooks
def test_a_turn_woken_by_a_letter_is_loud_despite_its_own_external_wait():
    w = World()
    try:
        w.turn("сделай X")
        handed(w)
        w.wait("external")  # объявлен в ходе, начатом письмом: UserPromptSubmit не было
        was = rewind(w, "loudAt")
        st = w.stop()
        assert st["quiet"] is False and st["loudAt"] == st["updated"] > was, st
        assert st["mailAt"] == AT, st
        assert flags(w) == [], flags(w)
        idle = notify(w, IDLE)
        assert idle["quiet"] is False and idle["mailAt"] == AT, idle
    finally:
        w.close()


@hooks
def test_a_letter_in_the_middle_of_a_turn_makes_it_loud_once():
    w = World()
    try:
        w.set_state(CHILD, "active")
        w.start(IDLE_NOTICE)
        w.hook("tool-start", hook_event_name="PreToolUse", tool_name="Bash")
        handed(w)
        assert w.stop()["quiet"] is False
        st = w.turn(peer(CHILD_PID))  # следующий ход без письма - снова тихий
        assert st["quiet"] is True and st["mailAt"] == AT, st
    finally:
        w.close()


@hooks
def test_a_letter_held_by_the_bus_sets_mail_at_but_not_loudness():
    w = World()
    try:
        w.set_state(CHILD, "active")
        arrived(w)
        st = w.turn(peer(CHILD_PID))
        assert st["quiet"] is True and st["mailAt"] == AT, st
    finally:
        w.close()


@hooks
def test_a_flag_taken_by_a_returned_stop_still_makes_the_final_one_loud():
    w = World()
    try:
        w.set_state(CHILD, "active")
        w.start(IDLE_NOTICE)
        (w.state_dir / (SID + ".mailturn")).write_text("")  # забрал stop, который потом вернул ход
        assert w.stop()["quiet"] is False
        assert flags(w) == [], flags(w)
    finally:
        w.close()


# ---- askedAt ----

@hooks
def test_asked_at_moves_on_a_new_permission_question_only():
    w = World()
    try:
        assert w.start("сделай X")["askedAt"] == 0
        q = notify(w, "Claude needs your permission to use Bash")
        assert q["askedAt"] == q["updated"] > 0, q
        was = rewind(w, "askedAt")
        assert notify(w, "Claude needs your permission to use Bash")["askedAt"] == was
        assert w.hook("tool-done", hook_event_name="PostToolUse", tool_name="Bash")["askedAt"] == was
        assert notify(w, "Claude needs your permission to use Edit")["askedAt"] > was
        was = rewind(w, "askedAt")
        w.hook("compact", hook_event_name="PreCompact", trigger="auto")
        assert w.hook("compact", hook_event_name="PostCompact", trigger="auto")["askedAt"] == was
        assert notify(w, IDLE)["askedAt"] == was
    finally:
        w.close()


@hooks
def test_asked_at_of_ask_user_question_is_not_moved_by_its_notification():
    w = World()
    try:
        w.start("сделай X")
        st = w.hook("tool-start", hook_event_name="PreToolUse", tool_name="AskUserQuestion",
                    tool_input={"questions": [{"question": "Мержить?"}]})
        assert st["askedAt"] == st["updated"] > 0, st
        was = rewind(w, "askedAt")
        assert notify(w, "Claude needs your permission to use AskUserQuestion")["askedAt"] == was
    finally:
        w.close()


@hooks
def test_asked_at_of_the_end_of_a_turn():
    w = World()
    try:
        w.start("что дальше?")
        assert stop(w, "Готово.")["askedAt"] == 0
        w.start("что дальше?")
        st = stop(w, ASK)
        assert st["askedAt"] == st["updated"] > 0, st
        was = rewind(w, "askedAt")
        # старые вопросы переезжают через ход извне и idle-уведомление
        w.start(IDLE_NOTICE)
        st = stop(w, "Принял.")
        assert st["choices"] and st["askedAt"] == was, st
        assert notify(w, IDLE)["askedAt"] == was
        # новые вопросы в тихом ходе извне всё равно ставят отметку
        w.set_state(CHILD, "active")
        w.start(peer(CHILD_PID))
        st = stop(w, ASK2)
        assert st["quiet"] is True and st["askedAt"] > was, st
        was = rewind(w, "askedAt")
        w.start("что дальше?")
        st = stop(w, "Отправить?")
        assert st["freeQuestion"] is True and st["askedAt"] > was, st
    finally:
        w.close()


# ---- строка --state ----

def test_agent_of_passes_asked_at_and_mail_at():
    with tempfile.TemporaryDirectory() as d:
        _write(d, UUID_A, ".state.json", {"state": "review", "updated": AT, "askedAt": AT - 2})
        got = CC["state_agent"](_agent_of(d, UUID_A))
        assert got["askedAt"] == AT - 2 and "mailAt" not in got, got
        # письмо ждёт в ящике: хук ещё ничего не писал, отметка берётся из файла шины
        _write(d, UUID_A, ".mail.json", {"at": AT})
        assert CC["state_agent"](_agent_of(d, UUID_A))["mailAt"] == AT
