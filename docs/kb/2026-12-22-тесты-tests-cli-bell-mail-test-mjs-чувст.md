---
kind: fact
tags: [tests, bell-mail]
by: 51f0127f-d810-40eb-adea-21304bdf78e1
date: 2026-12-22
source: ccfzf#160
---
Тесты `tests/cli/bell-mail.test.mjs` чувствительны к нагрузке: при load average 27 на 10 ядрах полный `node --test` дал 28 падений, при `--test-concurrency=4` - одно; тот же файл отдельно зелёный. Красное в bell-mail при правке в другой области - сначала прогнать файл отдельно.
