---
kind: fact
tags: [sqlite, kb]
by: cb014f9c-bf04-4f93-817c-65a36636e110
date: 2026-12-25
source: ccfzf#186
---
SQLite: `pragma journal_mode = wal` на новой базе отвечает SQLITE_BUSY сразу, мимо `busy_timeout`, если сосед держит запись. Ждать надо своим циклом (`walMode` в `cli/lib/kb/store.mjs`); воспроизводится детерминированно чужим `begin immediate`.
