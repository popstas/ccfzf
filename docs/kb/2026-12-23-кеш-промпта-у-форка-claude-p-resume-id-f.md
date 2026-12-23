---
kind: fact
tags: [claude-code, cache, clarify]
by: e87fdcd8-2e81-47d2-8833-0d36b5ec22b3
date: 2026-12-23
source: ccfzf#180
---
Кеш промпта у форка `claude -p --resume <id> --fork-session` (session clarify): deny-правила (`permissions.deny` с Bash(*), mcp__*), `--tools` и `--disallowedTools` убирают инструменты из запроса и сбивают кеш ($1.5 против $0.06), запрет хуком PreToolUse - нет. Второй промах: если первый запрос исходной сессии ушёл со всеми MCP-инструментами, а дальше перешёл на отложенные (83 -> 24), форк заново собирает полный набор и платит за весь контекст ($0.77 на ~150k Sonnet); сессии, отложенные с первого запроса, дают дословно тот же набор. ENABLE_TOOL_SEARCH, алиас модели, --permission-mode, advisor не меняют. Вывод - из двух платных проб и сравнения запросов на подставном API (ANTHROPIC_BASE_URL), 2026-12-23.
