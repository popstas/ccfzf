---
kind: fact
tags: [state, serve]
by: d3703ffc-4e1d-4794-8768-ee69d6023563
date: 2027-01-01
source: https://github.com/popstas/ccfzf/pull/276
---
Службы состояния pc-virt (nb - ccfzf-state, minipc, стенд popstas-pc) делят умолчание CCFZF_WINDOWS_FILE и различаются каталогом CCFZF_WINDOWS_DIR, а ~/.cache/ccfzf у них общий. Новый файл памяти --state, зависящий от окон, иначе затирается соседней службой: либо своя переменная в env стенда (как CCFZF_SENDQ_FILE), либо ключ по паре файл+каталог внутри общего файла (как lost.json).
