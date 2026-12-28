#!/usr/bin/env python3
"""Stop: head на автопилоте спрашивает человека мимо консультанта - вернуть ход (docs/hooks.md, "Consultant gate").

argv[1] - id сессии, stdin - последний ответ агента, stdout - решение хука Stop или пусто.
Кому это адресовано (head верхнего уровня на автопилоте) и один возврат на ход - решает wt-progress.sh.
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))

import choices  # noqa: E402
import decisions  # noqa: E402

HOME = os.path.join(os.path.expanduser("~"), ".ccfzf")
# «Консультант K1: …» - отчёт о прошлом ответе, а не причина этого вопроса.
ASKED = re.compile(r"(?im)^[ \t]*(?:[-*][ \t]+)?\**консультант\**:")


def mode():
    value = decisions.first_line(os.path.join(HOME, "consult-gate"))
    if value is None:
        return "shadow"
    return value if value in ("on", "shadow") else "off"


def main():
    how = mode()
    if how == "off":
        return
    text = sys.stdin.buffer.read().decode("utf-8", "replace")
    asked = [{"n": q["n"], "text": q["text"]} for q in choices.questions(text) or [] if not q.get("ok")]
    if not asked:
        return
    gate = not ASKED.search(text)
    decisions.append_locked(os.path.join(HOME, "stats", "consult-gate.jsonl"), {
        "at": decisions.now_iso(), "sessionId": sys.argv[1], "verdict": "gate" if gate else "pass",
        "mode": how, "questions": asked})
    if gate and how == "on":
        numbers = ", ".join(str(q["n"]) for q in asked)
        reason = (
            f"Автопилот: вопрос {numbers} без « (ок)» сначала консультанту (head-session, слова.md, «Слово consult»). "
            "Ответил - работай по его ответу, человеку вопрос не задавай. Вернул «Стасу», не ответил или факт знает "
            "только человек - повтори финальный ответ целиком, с вопросами и строкой «Консультант: <почему>». "
            "Разрешение и утверждение дизайна или плана - повтори с « (ок)» в конце строки вопроса."
        )
        print(json.dumps({"decision": "block", "reason": reason}))


if __name__ == "__main__":
    try:
        main()
    except Exception:  # noqa: BLE001 - сбой не держит ход
        pass
