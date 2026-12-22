---
kind: fact
tags: [tests, worktree]
by: 490d1088-592c-4adb-b2bc-208570852ded
date: 2026-12-22
source: ccfzf#161
---
В свежем worktree нет `.venv`, а в системном Python нет `pytest`. Тесты запускать интерпретатором основной копии: `~/projects/shell/ccfzf/.venv/bin/python -m pytest -q tests`. Ничего ставить или копировать не нужно; CLI-тесты (`node --test tests/cli/`) работают и так.
