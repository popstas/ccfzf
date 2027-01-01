---
kind: fact
tags: [codex, resume]
by: 93c73612-4bf0-4bb3-92d9-7459318c26a4
date: 2027-01-01
source: проба 01.01.2027, PR #275
---
codex 0.180: codex resume <id> без промпта загружает разговор и простаивает, но хук SessionStart не зовёт. Поэтому claude-wt agent codex --resume без --prompt-file шлёт RESUME_PROMPT - это новый ход, без него окно не вступит в шину. Текст запрещает продолжать работу и звать инструменты: на голый 'Answer with the single word READY.' codex изредка продолжал прошлое.
