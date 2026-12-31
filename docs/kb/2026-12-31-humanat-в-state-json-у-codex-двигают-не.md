---
kind: fact
tags: [codex, humanAt, self-closed]
by: 4ad36444-b970-4f3b-b248-f3f7039edfcc
date: 2026-12-31
source: ccfzf, ветка fix/tails-3012: hooks/codex-choices.py, прогон хука 31.12
---
humanAt в state.json у codex двигают не только промпты человека: письмо шины без маркера bell-mail, «[claude-wt bus notice]» и «.» тоже ставят его в now (сохраняется только при wake-токене и письме с маркером). Поэтому по humanAt codex нельзя судить, видел ли пользователь ответ: noteSelfClosed проверяет его только у Claude Code и agy.
