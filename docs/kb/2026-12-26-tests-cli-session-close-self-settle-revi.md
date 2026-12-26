---
kind: fact
tags: [tests]
by: 76754f14-ce10-430b-ba5a-d43edb116ef7
date: 2026-12-26
source: https://github.com/popstas/ccfzf/pull/209
---
tests/cli session-close (--self ... SETTLE: 'review не продержался SETTLE подряд') падают по таймингу в полном прогоне tests/run.sh на загруженной тест-машине; файлы отдельно проходят. Замечено 26.12.2026 на popstas-pc при ветке, не менявшей CLI.
