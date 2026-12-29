---
kind: fact
tags: [state, serve]
by: 33c827b5-b5f4-4ef1-b205-30c1bb08507d
date: 2026-12-29
source: https://github.com/popstas/ccfzf/pull/245
---
Python-блок ccfzf не знает своего пути (идёт из stdin, служба компилирует его из текста). Файл из репо рядом с ccfzf блоку называет обёртка последним элементом state_argv, абсолютным путём через pwd -P: служба сверяет argv с клиентским. Локальный режим пикера на Windows запускает блок без обёртки - такого файла у него нет (пример: cli/lib/step-types.json).
