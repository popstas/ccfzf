---
kind: fact
tags: [stats, calls, hooks, tests]
by: 85bd4980-b707-48d9-93f8-8c51f2bfc733
date: 2026-12-29
source: PR #243
---
Счётчик вызовов claude-wt (cli/lib/calls.mjs, stats calls): команда из COMMANDS/LEGACY считается сама; команду мимо них (как review, inbox open) надо добавить в commandNames() и позвать logCall в main(). Новый автозапуск claude-wt из хука надо исключить в calls.mjs (флаг HOOK_FLAG или env CLAUDE_WT_AUTO_CALL), иначе он пойдёт в статистику как вызов. Любой вызов, и отказ тоже, пишет $HOME/.ccfzf/stats/calls.jsonl: тест «ничего не записано на диск» проверяет конкретные файлы, а не отсутствие stats/ или всё дерево HOME.
