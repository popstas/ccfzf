---
kind: fact
tags: [transcripts]
by: ffc5c951-6797-465b-8687-e066d78d5687
date: 2026-12-22
source: https://github.com/popstas/ccfzf/pull/166
---
Команда с ! в Claude Code лежит в транскрипте двумя записями type=user без isMeta: <bash-input>команда</bash-input> и <bash-stdout>вывод</bash-stdout><bash-stderr></bash-stderr>. is_human_message в ccfzf пропускает обе; поиск по репликам отсекает вывод сам (search_text).
