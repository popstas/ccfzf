---
kind: fact
tags: [worktree, node_modules, hooks]
by: 546125e8-240a-4575-b567-47f29350b513
date: 2026-12-26
source: ccfzf#198
---
Зависимости в новый git worktree кладёт хук post-checkout `hooks/worktree-deps.sh` (установка в репо - `ln -s`, README). Где хука нет, симлинк на `node_modules` руками не делать: `npm ci` через него чистит `node_modules` основной копии.
