---
kind: fact
tags: [search, sqlite]
by: ffc5c951-6797-465b-8687-e066d78d5687
date: 2026-12-22
source: https://github.com/popstas/ccfzf/pull/166
---
SQLite на pc-virt при тысячах мелких коммитов упирается в fsync (около 16 мс на коммит под нагрузкой): для индекса вроде search.db включай journal_mode=wal и synchronous=normal (0,6 мс).
