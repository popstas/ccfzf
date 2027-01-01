---
kind: fact
tags: [hooks, transcript]
by: 93c73612-4bf0-4bb3-92d9-7459318c26a4
date: 2027-01-01
source: PR #275
---
На stop хука Claude Code финальный текст хода ещё может не быть в транскрипте, а последний ответ в хвосте - end_turn прошлого хода. Ответ хода брать из last_assistant_message в stdin: на настоящем Claude Code 2.1.358 поле есть и совпадает с финальным ответом.
