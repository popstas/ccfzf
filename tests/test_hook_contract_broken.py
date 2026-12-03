"""wt-progress.sh: кривой stdin и кривые файлы рядом не роняют хук.

Хук не падает, в stderr не пишет, строка stdout побайтово та же, запись
состояния (где она должна быть) не теряется. Отдельным файлом от
test_hook_contract.py: прогонов тут много, а `--dist loadfile` держит файл на
одном воркере.

Запуск: python3 tests/test_hook_contract_broken.py
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_hooks import SID, SUPPORTED, Home, transcript
from test_hook_contract import ACTIVE, ATTENTION, DONE, IDLE, KEYS, fire, keys

try:
    import pytest
    pytestmark = pytest.mark.skipif(not SUPPORTED, reason="hooks need Linux with jq in /usr/bin")
except ImportError:
    pytest = None


def raw_run(h, event, stdin):
    res = h.run("wt-progress.sh", event, stdin=stdin)
    assert res.returncode == 0, (event, stdin, res.stderr)
    assert res.stderr == "", (event, stdin, res.stderr)
    return res


def test_broken_stdin_does_not_break_the_hook():
    # На кривом stdin поля читаются прежними одиночными вызовами - событий
    # тут ровно столько, сколько разных веток чтения.
    want = {"start": ACTIVE, "tool-start": ACTIVE, "stop": DONE,
            "attention": ATTENTION, "compact": ACTIVE}
    for stdin in ["", "   \n", "не JSON", "[1]", '"строка"', "null", "{",
                  '{"session_id": 5}', '{"session_id": "a"} trailing']:
        h = Home()
        try:
            for event, out in want.items():
                assert raw_run(h, event, stdin).stdout == out, (event, stdin)
        finally:
            h.close()


def test_broken_neighbour_files_do_not_lose_the_record():
    for body in ["", "не JSON", "[1]", "null", '"строка"', "{",
                 '{"summaryAt": "x", "turnAt": 1.5, "quiet": "yes", "loudAt": [1],'
                 ' "choices": [1], "turnFrom": 7, "state": {"a": 1}, "question": ["q"]}']:
        h = Home()
        try:
            transcript(h.transcript, "q", "Ответ агента целиком")
            h.state_dir.mkdir(parents=True, exist_ok=True)
            target = h.state_dir / (SID + ".state.json")
            for event, out, extra in [
                    ("tool-start", ACTIVE, {"hook_event_name": "PreToolUse", "tool_name": "Bash"}),
                    ("tool-done", ACTIVE, {"hook_event_name": "PostToolUse", "tool_name": "Bash"}),
                    ("start", ACTIVE, {"hook_event_name": "UserPromptSubmit", "prompt": "x"}),
                    ("stop", DONE, {"hook_event_name": "Stop"}),
                    ("attention", DONE, {"hook_event_name": "Notification", "message": IDLE}),
                    ("compact", ACTIVE, {"hook_event_name": "PreCompact", "trigger": "auto"})]:
                target.write_text(body, encoding="utf-8")
                (h.state_dir / (SID + ".status.json")).write_text(body, encoding="utf-8")
                fire(h, event, out, **extra)
                if event != "attention":
                    assert keys(h) == KEYS, (body, event)
        finally:
            h.close()


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print("ok", name)
