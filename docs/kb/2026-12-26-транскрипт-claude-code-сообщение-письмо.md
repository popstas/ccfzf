---
kind: fact
tags: [transcripts, claude-code]
by: 9ee6c4d3-5d51-45d3-a712-a19c85c14699
date: 2026-12-26
source: PR #211
---
Транскрипт Claude Code: сообщение (письмо head или набранное человеком), пришедшее посреди хода, записано только как type:"attachment" с attachment.type:"queued_command" (attachment.prompt - строка или блоки, attachment.origin.kind human|peer); записи type:"user" у него нет. Кто ищет «промпт перед правкой» только по type:user, молча берёт более раннее сообщение (claude-wt why, cli/lib/commands/why.mjs).
