#!/usr/bin/env bash
# Записка о соседях для head (claude-wt neighbors --hook): UserPromptSubmit, PostToolUse, SessionStart.
# Обёртка отсекает не-head, субагентов и вызовы чаще раза в 60 с до запуска node.
# Стоит во всех сессиях: при любом сбое и мусоре на входе молчит и выходит с 0.
exec 2>/dev/null
[ "${CLAUDE_WT_CLARIFY:-}" = 1 ] && { cat >/dev/null; exit 0; }

input=$(cat)
# Поля самого события идут в начале входа; дальше tool_input и tool_response, где бывает что угодно.
top=${input:0:4096}
top=${top%%\"tool_input\"*}
re='"session_id"[[:space:]]*:[[:space:]]*"([0-9a-fA-F-]+)"'
[[ $top =~ $re ]] || exit 0
sid=${BASH_REMATCH[1]}
[[ -f ${CCFZF_HEADS_DIR:-$HOME/.ccfzf/heads}/$sid.json ]] || exit 0
[[ $top == *'"agent_id"'* ]] && exit 0

dir=$HOME/.ccfzf/neighbors
stamp=$dir/$sid.checked
[[ -d $dir ]] || mkdir -p "$dir" || exit 0
# Замок держится до конца node: параллельные хуки не пришлют одно и то же дважды, а сброс на SessionStart
# не проиграет идущей проверке. Поэтому отметку не удаляют, а обнуляют.
exec 9>>"$stamp" || exit 0
re='"hook_event_name"[[:space:]]*:[[:space:]]*"SessionStart"'
if [[ $top =~ $re ]]; then
  flock -w 4 9
  : > "$stamp"
else
  flock -n 9 || exit 0
  read -r last < "$stamp"
  printf -v now '%(%s)T' -1
  ((now - 10#0${last//[!0-9]/} < 60)) && exit 0
  echo "$now" > "$stamp"
fi

self=$(readlink -f "${BASH_SOURCE[0]}") || exit 0
printf '%s' "$input" | timeout 10 node "${self%/hooks/*}/cli/claude-wt.mjs" neighbors --hook
exit 0
