---
kind: fact
tags: [tests, wsl]
by: 71d1765d-ff4f-481f-a355-01e99c99fcd2
date: 2026-12-22
source: https://github.com/popstas/ccfzf/pull/164
---
В WSL /proc/locks не показывает замок flock, чей бравший процесс уже завершился, поэтому тесты ищут ждущих по процессам flock и их /proc/<pid>/fd (lockWaiters в tests/cli/bus-fake.mjs). Тесты там без setsid встают на терминале (состояние T).
