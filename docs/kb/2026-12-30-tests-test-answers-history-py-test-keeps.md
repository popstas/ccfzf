---
kind: fact
tags: [tests]
by: 34fd174a-710b-412a-aa9a-5bcbc9dcac52
date: 2026-12-30
source: ccfzf#253
---
tests/test_answers_history.py::test_keeps_ten_items: одно падение 29.12 на popstas-pc (пропал один пункт из итогов 2-6), не воспроизведён 30.12: 10 прогонов на pc-virt при load 23-36 и 12 полных py-наборов на popstas-pc, answers.py там отрабатывал за 0,13-0,17 с из 2. Гипотеза, не проверена: повторный stop отбрасывает прошлый пункт по at > start, это срабатывает при шаге настенных часов назад; замер 100 с на popstas-pc видел только шаги вперёд.
