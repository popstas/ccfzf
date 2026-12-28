---
kind: fact
tags: [claude-code, transcript, sendmessage]
by: 4923b1de-047e-4239-b32e-1c670e07e7f0
date: 2026-12-28
source: ccfzf#222
---
Claude Code: письмо SendMessage между сессиями видно в двух транскриптах с одним msg_id

У отправителя - запись с результатом инструмента: toolUseResult с msg_id и success true. У получателя - origin (у поглощённого посреди хода письма attachment.origin) с kind "peer", msg_id, name и body. Отчёты субагентов тоже kind "peer", но без msg_id. На pc-virt 28.12 за 14 дней все письма сошлись с обеих сторон, копий одного msg_id в разных файлах нет. Читает это ccfzf --messages (docs/messages.md).
