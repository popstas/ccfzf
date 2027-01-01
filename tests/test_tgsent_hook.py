"""wt-progress.sh: id отправленного самой сессией через telegram-assistant — в `<sid>.tgsent`.

По этому файлу приёмник шины выбрасывает эхо из пачки чата (cli/lib/bus/telegram-in.mjs). Лишний id
теряет сообщение Стаса, поэтому id берётся только из результата отправки: `react`, `edit`, `pin`,
`transcribe`, `download` отдают id уже существующего сообщения, и их результаты не считаются.
"""
import json
import os
import stat
import sys
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import PATH, SID, SUPPORTED
from test_quiet_hook import World

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None

CHAT = 2227999508
SEND = "telegram-assistant messages send --chat-id -1002227999508 --text 'привет'"
# Так выглядит stdout: лог Telethon и строка результата.
LOG = "2026-12-30 12:00:00 INFO telethon.network.mtprotosender Connecting to 149.154.167.51:443/TcpFull...\n"


def sent(message_id, chat=CHAT, **over):
    """Результат `messages send` (SendMessageResult.to_dict)."""
    result = {"telegram_chat_id": chat, "telegram_topic_id": None, "telegram_message_id": message_id,
              "is_service_command": False, "chat_name": "Проект", "topic_name": None, "replayed": False,
              "telegram_message_ids": None, "scheduled": False, "schedule_at": None, "warnings": [],
              "dry_run": False}
    result.update(over)
    return result


def out(*results):
    return LOG + "".join(json.dumps(r, ensure_ascii=False, sort_keys=True) + "\n" for r in results)


def bash(w, command, stdout, env=None, **extra):
    res = w.run("wt-progress.sh", "tool-done", env={"QUIET_RECHECK_MS": "0", **(env or {})}, stdin=w.stdin(
        hook_event_name="PostToolUse", tool_name="Bash", tool_use_id="toolu_b1",
        tool_input={"command": command},
        tool_response={"stdout": stdout, "stderr": "", "interrupted": False}, **extra))
    assert res.returncode == 0, res.stderr
    assert res.stderr == ""
    return res.stdout


def path(w):
    return w.state_dir / (SID + ".tgsent")


def lines(w):
    return path(w).read_text(encoding="utf-8").splitlines() if path(w).exists() else None


def test_one_send():
    w = World()
    try:
        bash(w, SEND, out(sent(101)))
        assert lines(w) == ["%d 101" % CHAT]
        assert stat.S_IMODE(path(w).stat().st_mode) == 0o600
        bash(w, SEND, out(sent(102)))
        assert lines(w) == ["%d 101" % CHAT, "%d 102" % CHAT]
    finally:
        w.close()


def test_two_sends_in_one_command_and_other_chat_forms():
    w = World()
    try:
        bash(w, SEND + " && " + SEND, out(sent(101)) + out(sent(5, chat=-1002227999508), sent(6, chat=-123)))
        assert lines(w) == ["%d 101" % CHAT, "-1002227999508 5", "-123 6"]
    finally:
        w.close()


def test_album_ids():
    w = World()
    try:
        bash(w, SEND, out(sent(201, telegram_message_ids=[201, 202, 203])))
        assert lines(w) == ["%d 201" % CHAT, "%d 202" % CHAT, "%d 203" % CHAT]
    finally:
        w.close()


def test_extra_kinds_of_send():
    """send-poll, send-location, send-contact, send-sticker — по полю kind (SendExtraMessageResult)."""
    w = World()
    try:
        poll = {"telegram_chat_id": CHAT, "telegram_topic_id": None, "telegram_message_id": 301,
                "kind": "poll", "scheduled": False, "schedule_at": None}
        bash(w, "telegram-assistant messages send-poll --chat-id %d" % CHAT, out(poll))
        assert lines(w) == ["%d 301" % CHAT]
    finally:
        w.close()


def test_subagent_send_counts():
    w = World()
    try:
        bash(w, SEND, out(sent(101)), agent_id="agent-1", agent_type="general-purpose")
        assert lines(w) == ["%d 101" % CHAT]
    finally:
        w.close()


def test_not_a_send_creates_nothing():
    """react, edit, pin, unpin, transcribe, download — id чужого или уже бывшего сообщения."""
    w = World()
    try:
        base = {"telegram_chat_id": CHAT, "telegram_message_id": 7, "chat_name": "Проект"}
        results = {
            "react": {**base, "emoji": "👍", "cleared": False},
            "edit": {**base, "text": "новое", "dry_run": False},
            "pin": {**base, "silent": True, "pm_oneside": False, "dry_run": False},
            "unpin": {**base, "unpinned_all": False, "dry_run": False},
            "transcribe": {**base, "transcription_id": 1, "text": "голос", "pending": False},
            "download": {**base, "path": "/tmp/a.ogg", "size": 1, "mime": "audio/ogg", "dry_run": False},
            "react --dry-run": {"status": "dry_run", "dry_run": True, "command": "messages.react",
                                "resolved": {"telegram_chat_id": CHAT, "telegram_message_id": 7}},
        }
        for command, result in results.items():
            bash(w, "telegram-assistant messages %s --message-id 7" % command, out(result))
            assert lines(w) is None, command
    finally:
        w.close()


def test_dry_run_help_and_scheduled_create_nothing():
    w = World()
    try:
        dry = {"status": "dry_run", "dry_run": True, "command": "messages.send",
               "resolved": {"telegram_chat_id": CHAT}}
        bash(w, SEND + " --dry-run", out(dry))
        bash(w, "telegram-assistant messages send --help", "Usage: telegram-assistant messages send\n")
        # id отложенного сообщения из другой нумерации: может совпасть с настоящим сообщением чата.
        bash(w, SEND + " --schedule-at 2027-01-01", out(sent(3, scheduled=True)))
        assert lines(w) is None
    finally:
        w.close()


def test_command_without_telegram_assistant_creates_nothing():
    w = World()
    try:
        bash(w, "cat /tmp/result.json", out(sent(101)))
        assert lines(w) is None
    finally:
        w.close()


def test_garbage_in_response():
    """Мусор в ответе: код 0, stdout как у обычного tool-done, файла нет."""
    w = World()
    try:
        usual = bash(w, "true", "")
        junk = "{\n{broken\n[1,2]\n5\n\"x\"\n{\"is_service_command\":false,\"telegram_chat_id\":\"a\"," \
               "\"telegram_message_id\":\"b\"}\n{\"is_service_command\":false,\"telegram_message_id\":5}\n"
        assert bash(w, SEND, junk) == usual
        res = w.run("wt-progress.sh", "tool-done", env={"QUIET_RECHECK_MS": "0"}, stdin=w.stdin(
            hook_event_name="PostToolUse", tool_name="Bash", tool_input={"command": SEND},
            tool_response="Exit code 1"))
        assert res.returncode == 0 and res.stderr == "" and res.stdout == usual
        assert lines(w) is None
    finally:
        w.close()


def test_written_before_tool_mark_removed():
    """Приёмник читает .tgsent, как только метка открытого вызова снята: id должны быть уже там."""
    w = World()
    try:
        shim = w.root / "shim"
        shim.mkdir()
        rm = shim / "rm"
        rm.write_text('#!/bin/sh\ncase "$*" in *.toolpending*) cat "%s" >"%s" 2>/dev/null ;; esac\n'
                      'exec /bin/rm "$@"\n' % (path(w), w.root / "seen"), encoding="utf-8")
        rm.chmod(0o755)
        (w.state_dir / (SID + ".toolpending")).write_text("toolu_b1")
        bash(w, SEND, out(sent(101)), env={"PATH": "%s:%s" % (shim, PATH)})
        assert not (w.state_dir / (SID + ".toolpending")).exists()
        assert (w.root / "seen").read_text() == "%d 101\n" % CHAT
    finally:
        w.close()


def test_parallel_sends_keep_every_id():
    w = World()
    try:
        path(w).write_text("".join("%d %d\n" % (CHAT, i) for i in range(1, 201)), encoding="utf-8")
        for round_ in range(3):
            ids = [1000 * (round_ + 1) + i for i in range(12)]
            with ThreadPoolExecutor(len(ids)) as pool:
                list(pool.map(lambda i: bash(w, SEND, out(sent(i))), ids))
            got = lines(w)
            assert len(got) == 200
            assert set("%d %d" % (CHAT, i) for i in ids) <= set(got)
    finally:
        w.close()


def test_keeps_last_200_lines():
    w = World()
    try:
        path(w).write_text("".join("%d %d\n" % (CHAT, i) for i in range(1, 200)), encoding="utf-8")
        bash(w, SEND, out(sent(200, telegram_message_ids=[200, 201, 202])))
        got = lines(w)
        assert len(got) == 200
        assert got[0] == "%d 3" % CHAT and got[-1] == "%d 202" % CHAT
    finally:
        w.close()


def test_old_file_pruned_on_start():
    w = World()
    try:
        old = w.state_dir / "99999999-2222-4333-8444-555555555555.tgsent"
        tmp = w.state_dir / (old.name + ".4321")  # хук убит до mv
        mark = old.with_suffix(".cwt-9999-ab.4321.tgsending")  # `telegram send` оборвался: метка остаётся
        ops = old.with_suffix(".tgops")
        for f in (old, tmp, mark, ops):
            f.write_text("1 1\n")
            os.utime(f, (1, 1))
        bash(w, SEND, out(sent(101)))
        w.start(prompt="дальше")
        assert not old.exists() and not tmp.exists() and not mark.exists() and not ops.exists()
        assert lines(w) == ["%d 101" % CHAT]
    finally:
        w.close()


if __name__ == "__main__":
    failed = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print("ok", name)
            except Exception as exc:  # noqa: BLE001
                failed += 1
                print("FAIL", name, exc)
    sys.exit(1 if failed else 0)
