---
kind: fact
tags: [tests, bell-mail]
by: 95da1c30-d56d-4868-a29b-a345d0b53186
date: 2026-12-22
source: ccfzf#165
---
Тесты bell-mail идут с бюджетом хука x5: CLAUDE_WT_BELL_MAIL_BUDGET_MS задан в tests/cli/bell-mail-world.mjs и msg-codex-world.mjs. Новый тест, где deliver или хук работает с боевой секундой, под нагрузкой замигает: брать world() из этих файлов, задержки и пороги умножать на тот же коэффициент.
