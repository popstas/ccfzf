---
kind: fact
tags: [state, serve, engine]
by: dc00135b-c73f-4f0a-b36d-5772da822cc9
date: 2026-12-26
source: https://github.com/popstas/ccfzf/pull/204
---
Блок python в ccfzf исполняется и службой состояния (serve/engine.py) в долгом процессе. Правила для правок блока:
- файлы и каталоги читать через open, os.stat, os.path.*, os.listdir, os.scandir, glob.glob, json.load: их подменяет память движка, так служба узнаёт входы. Чтение мимо них (os.walk, os.lstat, os.fstat, io.open, sqlite3, subprocess) она не видит и отдаст старый ответ до полного прохода раз в 10 с. Для базы sqlite движок следит за самим файлом *.db и за *.db-wal, если блок спросил os.path.isfile(db).
- `@memo` - только функции от аргументов и файлов: не от времени, окружения и глобальных переменных. Результат общий у проходов, править его нельзя.
- проверка равенства с `ccfzf --state` на живых данных: `tests/perf/engine-pass.py`, поле `differs` пустое.
