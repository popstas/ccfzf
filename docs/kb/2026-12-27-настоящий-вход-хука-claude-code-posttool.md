---
kind: fact
tags: [hooks, test]
by: 14bfb35e-ce62-4538-8a88-b92a4c090d68
date: 2026-12-27
source: ccfzf#215
---
Настоящий вход хука Claude Code (PostToolUse, UserPromptSubmit): `session_id` первым, `agent_id` (только у субагента) и `hook_event_name` - раньше `tool_input`, `tool_response` и `prompt`. Bash-обёртке хватает начала входа без jq. Проверять: `claude -p --setting-sources project --settings <файл>` с хуком, пишущим stdin в файл.
