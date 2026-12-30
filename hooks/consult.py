#!/usr/bin/env python3
"""Stop: head на автопилоте спрашивает человека мимо консультанта - вернуть ход (docs/hooks.md, "Consultant gate").

argv: id сессии, каталог state-файлов, "1" при stop_hook_active, "1" - ход уже вернул away.py; stdin - последний
ответ агента, stdout -
решение хука Stop или пусто. Кому это адресовано (head верхнего уровня на автопилоте) - решает wt-progress.sh.

Один возврат на ход - по `<id>.consult.json` `{open, returned}`, а не по stop_hook_active: тот стоит и у хода,
который разбудило письмо шины (asyncRewake). `returned` - отпечатки возвращённых ответов, по ним answers.py
не берёт такой вопрос в историю.
"""
import hashlib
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


def digest(text):
    return hashlib.sha256(text.strip().encode("utf-8", "replace")).hexdigest()


def returned(state_dir, sid):
    """Отпечатки ответов сессии, которые хук вернул."""
    data = decisions.read_json(os.path.join(state_dir, sid + ".consult.json"))
    return data["returned"] if isinstance(data, dict) and isinstance(data.get("returned"), list) else []


def is_choice(q):
    """«1. Сделал:» с подпунктами а), б) - отчёт, а не вопрос."""
    return "?" in q["text"] or bool(q["recommended"])


def main():
    sid, state_dir, again = sys.argv[1:4]
    how = mode()
    if how == "off":
        return
    path = os.path.join(state_dir, sid + ".consult.json")
    old = decisions.read_json(path)
    past = returned(state_dir, sid)
    # Ход уже возвращали (сами или away.py - четвёртый аргумент): второй раз не держать, что бы в нём ни было.
    repeat = sys.argv[4:5] == ["1"] or (again == "1" and isinstance(old, dict) and old.get("open") is True)
    if repeat:
        choices.write_atomic(path, {"open": False, "returned": past})
    text = sys.stdin.buffer.read().decode("utf-8", "replace")
    asked = [{"n": q["n"], "text": q["text"]} for q in choices.questions(text) or [] if not q.get("ok") and is_choice(q)]
    if not asked:
        return
    gate = not ASKED.search(text)
    decisions.append_locked(os.path.join(HOME, "stats", "consult-gate.jsonl"), {
        "at": decisions.now_iso(), "sessionId": sid, "verdict": "pass" if not gate else "repeat" if repeat else "gate",
        "mode": how, "questions": asked})
    if gate and not repeat and how == "on":
        os.makedirs(state_dir, exist_ok=True)
        choices.write_atomic(path, {"open": True, "returned": past[-9:] + [digest(text)]})
        if digest(text) not in returned(state_dir, sid):
            return  # без отметки следующий stop вернул бы ход снова
        numbers = ", ".join(str(q["n"]) for q in asked)
        reason = (
            f"Автопилот: вопрос {numbers} без « (ок)» сначала консультанту (head-session, слова.md, «Слово consult»). "
            "Этот ответ человек не увидел. Консультант ответил - работай по его ответу, а финальный ответ повтори целиком, "
            "с остальными вопросами, без решённого. Вернул «Стасу» или не ответил - повтори финальный ответ целиком, "
            "с вопросами и строкой «Консультант: <почему>». Не запускался (факт знает только человек, запуск отказал) - "
            "повтори целиком без этой строки, причину в ноту: второй раз ход пройдёт. "
            "Разрешение и утверждение дизайна или плана - повтори с « (ок)» в конце строки вопроса."
        )
        print(json.dumps({"decision": "block", "reason": reason}))


if __name__ == "__main__":
    try:
        main()
    except Exception:  # noqa: BLE001 - сбой не держит ход
        pass
