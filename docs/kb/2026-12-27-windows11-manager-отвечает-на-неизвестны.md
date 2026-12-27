---
kind: fact
tags: [claude-wt, windows11-manager]
by: 51bc1591-8828-4ed2-9465-f76440bb2cc2
date: 2026-12-27
source: PR #219
---
windows11-manager отвечает на неизвестный путь 404 {error:'Not found'}. Проверка «old manager?» в команде claude-wt не должна требовать пустой error: у say (cli/lib/commands/say.mjs) из-за этого против старого менеджера выходит голое «Not found», а не «manager has no /claude-wt/say».
