---
kind: fact
tags: [tests]
by: 820b03cc-ed73-4b24-aa91-4afa82be93c7
date: 2026-12-22
source: PR #173
---
Тест-машина popstas-pc (WSL) живёт в поясе +05: пока там уже следующий день, а по CET ещё нет, падают tests/test_hooks.py::test_install_backs_up_* (дата бэкапа .bak-<дата> расходится). Локально на pc-virt они проходят - это не поломка правки.
