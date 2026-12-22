#!/usr/bin/env python3
"""Stop: файл для человека назван путём в scratchpad - вернуть ход (docs/hooks.md, "Scratchpad files").

stdin - последний ответ агента, stdout - решение хука Stop или пусто.
Кому это адресовано (сессия без head) и один возврат на ход - решает wt-progress.sh.
"""
import json
import os
import re
import sys

_CHAR = r"""[^\s"'`<>()\[\]*]"""
PATH = re.compile(
    rf"/tmp/claude-{_CHAR}*?/scratchpad/{_CHAR}*?\.(?:png|jpe?g|svg|html|pdf|csv|xlsx|mp4)(?![\w/-]|\.\w)",
    re.I,
)


def found(text):
    """Пути в scratchpad, чьё имя не названо тут же в ~/tmp/claude/ (уже скопирован)."""
    out = []
    for path in dict.fromkeys(PATH.findall(text)):
        name = re.escape(os.path.basename(path))
        if not re.search(rf"(?:~|/home/[^/\s]+)/tmp/claude/{_CHAR}*?(?<![\w.-]){name}", text):
            out.append(path)
    return out


def main():
    paths = found(sys.stdin.buffer.read().decode("utf-8", "replace"))
    if paths:
        reason = (
            "Файлы для человека - в ~/tmp/claude/: скопируй в ~/tmp/claude/ и назови этот путь вместо "
            + ", ".join(paths[:10])
            + ". Повтори финальный ответ целиком, с вопросами, если они были."
        )
        print(json.dumps({"decision": "block", "reason": reason}))


if __name__ == "__main__":
    main()
