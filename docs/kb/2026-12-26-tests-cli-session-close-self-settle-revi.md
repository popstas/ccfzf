---
kind: fact
tags: [tests, popstas-pc]
by: 20272274-dd6a-404d-9d6a-fba1b8180870
date: 2026-12-29
source: https://github.com/popstas/ccfzf/pull/233
---
Настенные часы WSL2 на popstas-pc раз в 30 с шагают вперёд на ~1,1 с (замер 29.12.2026), на pc-virt шагов нет. Всё, что мерит срок по Date.now() или time.time(), там выходит раньше: так падали SETTLE-тесты session close --self.
Сроки в коде и тестах - по performance.now() / time.monotonic(); тесты наблюдателя ждут записи в его логе (watched() в tests/cli/session-close-world.mjs), а не паузы.
