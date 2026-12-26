---
kind: fact
tags: [state, serve]
by: 9dde6eea-124d-416c-9acd-cdd0c3063296
date: 2026-12-26
source: https://github.com/popstas/ccfzf/pull/205
---
Служба состояния ccfzf --serve: как проверять вживую из worktree и почему клиент молча считает сам.
- поднимать на своём CCFZF_STATE_SOCKET в окружении как у юнита (env -i с переменными из systemctl --user show-environment): из своей оболочки окружение другое, и отказ не виден;
- кто ответил: в bash -x ccfzf --state нет строки '+ py state' - ответила служба; причина отказа - строка 'refused env: <имена>' в stderr службы;
- claude-wt всегда считает сам: зовёт --state с CCFZF_SHOW_HIDDEN=1;
- тесты с настоящей обёрткой службу не трогают: пустой CCFZF_STATE_SOCKET (tests/conftest.py, tests/run.sh).
