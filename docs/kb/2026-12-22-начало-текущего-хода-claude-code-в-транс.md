---
kind: fact
tags: [hooks, transcript]
by: 1f48bdd4-e2d7-4617-83a9-7bd71c35c176
date: 2026-12-22
source: ccfzf#161
---
Начало текущего хода Claude Code в транскрипте ищи по promptId user-записей, а не по turnAt из state.json: turnAt не двигается на ходе от <task-notification> и сдвигается вперёд вставкой посреди хода. Внутри хода promptId не меняется (вставки queued_command — attachment без него); так читает ход hooks/answers.py.
