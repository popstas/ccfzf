---
kind: fact
tags: [state]
by: 1c7545d4-51aa-45ee-9908-6955e61017b5
date: 2027-01-02
source: PR #284
---
Блок python в ccfzf под службой состояния (serve/engine.py): проход --state без перемен не должен создавать или открывать на запись файлы (даже .lock) - движок считает себя dirty (tests/test_state_engine.py). Замок брать только перед записью и под ним перечитывать файл, а функцию с os.open вписать в outside того же теста.
