---
kind: fact
tags: [state, task-status, check]
by: bf58b2e4-83a8-4a38-bb4d-554c1d072a92
date: 2026-12-26
source: https://github.com/popstas/ccfzf/pull/196
---
Сравнение --state ветки с main на копии живых данных: env -i HOME=<временный> CCFZF_PROC_DIR=<пустой каталог>; в HOME - claude-wt-statuses.json, ~/.claude/claude-wt/<sid>.*.json сессий с *.task-status.json и копии их транскриптов в .claude/projects (иначе ни у одной сессии не будет taskStatus и сравнивать нечего). На неизменённых данных различаются только generated; fingerprint меняется вслед за любым новым полем.
