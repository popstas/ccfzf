---
kind: fact
tags: [state, test]
by: 14bfb35e-ce62-4538-8a88-b92a4c090d68
date: 2026-12-27
source: ccfzf#214
---
Живая проба `ccfzf --state` из worktree на настоящем HOME без записи в живые файлы: `CCFZF_STATE_SOCKET=` (мимо службы), `CCFZF_SESSIONS_FILE` и `CCFZF_FACTS_FILE` - во временные. Метки head подменяет `CCFZF_HEADS_DIR`: с ним `claude-wt head mark` из сессии пишет временную метку, а не настоящую.
