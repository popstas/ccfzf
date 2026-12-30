---
kind: fact
tags: [telegram, hooks]
by: 21bc0b62-fd93-4fb6-991a-1783887e00cc
date: 2026-12-30
source: popstas/ccfzf#254
---
telegram-assistant: `telegram_chat_id` + `telegram_message_id` печатают не только отправки, но и `messages react/edit/pin/unpin/transcribe/download` (и `react --dry-run`) - это id уже существующего сообщения. Результат отправки отличается полем `is_service_command` (`messages send`) или `kind` (`send-poll/location/contact/sticker`); у `scheduled` id из другой нумерации. Так хук wt-progress.sh узнаёт, что сессия отправила сама.
