---
kind: fact
tags: [tests, run-sh]
by: 71d1765d-ff4f-481f-a355-01e99c99fcd2
date: 2026-12-22
source: https://github.com/popstas/ccfzf/pull/164
---
tests/run.sh гоняет на машине из ~/.ccfzf/test-host наборы по очереди: параллельно тесты CLI с дедлайнами (bell-mail) краснели в 2 прогонах из 3 даже на свободной 16-поточной машине (~2:00 против ~2:10 по очереди). В venv той машины нужен num2words (tts/requirements.txt): без него тесты tts молча пропускаются и прогон зелёный на 36 тестов меньше.
