---
kind: fact
tags: [stats, loki]
by: 7e7fcabb-4b0b-4162-b80f-2feeb991c2b3
date: 2026-12-28
source: https://github.com/popstas/ccfzf/pull/221
---
durationsReport (cli/lib/durations.mjs) разбирает транскрипты синхронно и держит цикл событий секундами: параллельный с ним отчёт с fetch к Loki (spend, таймаут запроса 5 с) получает ложный 'loki unavailable: timeout'. Отчёт с сетью вызывать до durations, не в Promise.all.
