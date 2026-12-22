---
kind: fact
tags: [tests, bell-mail]
by: e0b3cfc8-c71a-4b3a-9b25-7aed31c063d6
date: 2026-12-22
source: https://github.com/popstas/ccfzf/pull/162
---
Тесты bell-mail в ccfzf под нагрузкой на pc-virt (load average 12-24) падают таймингом и на чистом origin/main: tests/test_codex_bell_mail.py и CLI bell-mail, число падений меняется от прогона к прогону (2026-12-23). Прежде чем чинить свою правку, прогони по одному: pytest -n 4 --dist loadfile tests; node --test --test-concurrency=1 (без путей). Так оба набора зелёные. Python и CLI наборы параллельно друг другу не запускать.
