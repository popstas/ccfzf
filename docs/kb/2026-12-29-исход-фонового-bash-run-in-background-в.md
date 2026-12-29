---
kind: fact
tags: [claude-wt, deploy, transcripts]
by: edc2706d-cd4c-4166-94da-e0a31c682e47
date: 2026-12-29
source: ccfzf feat/deploy-queue-stats
---
Исход фонового Bash (run_in_background) в транскрипте Claude Code: в tool_result только строка 'Output is being written to: /tmp/claude-<uid>/.../tasks/<id>.output', сам вывод - в этом файле (после перезагрузки или уборки /tmp его нет), код выхода и время конца - в записи task-notification. Команда с перенаправлением (> $L) пишет вывод мимо файла задачи. Так deploy-queue-backfill восстанавливает ожидания claim --wait до журнала ~/.ccfzf/stats/deploy-queue.jsonl.
