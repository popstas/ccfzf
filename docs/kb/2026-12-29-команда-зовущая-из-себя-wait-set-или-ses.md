---
kind: fact
tags: [self-close, codex, agy]
by: feb40739-8f10-4dd6-9808-f2c008a4f0be
date: 2026-12-29
source: ccfzf#237
---
Команда, зовущая из себя wait set или session seen от имени codex/agy, чистит окружение от чужих id: протёкший CLAUDE_CODE_SESSION_ID уводит wait set на чужую сессию (agy) или даёт отказ (codex). session seen узнаёт вызывающего только по id Claude и agy, не по CODEX_THREAD_ID (пример - hush в cli/lib/commands/session-close.mjs).
