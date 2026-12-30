---
kind: fact
tags: [spawn, tests]
by: d3f65465-e3fb-4469-a28d-0e2d17f9e4df
date: 2026-12-30
source: https://github.com/popstas/ccfzf/pull/262
---
claude-wt session spawn после запуска ждёт окно ребёнка до 45 с (--find-timeout, 0 - не ждать). В тестах legacy-world ставит SPAWN_TEST_FIND_TIMEOUT=0: заглушка claude ребёнка не покажет. Обёртки с таймаутом на весь spawn (delegate.mjs - 60 с) передают --find-timeout 0.
