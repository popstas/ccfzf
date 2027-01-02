#!/usr/bin/env bash
# Записка о соседях для head (claude-wt neighbors --hook): claude-wt-neighbors.sh [claude|codex|agy].
# События: SessionStart, UserPromptSubmit, PostToolUse (claude, codex), SessionStart, PreInvocation (agy).
# Обёртка отсекает не-head, субагентов и вызовы чаще раза в 60 с до запуска node.
# Стоит во всех сессиях: при любом сбое и мусоре на входе молчит (у agy - {}) и выходит с 0.
exec 2>/dev/null
agent=${1:-claude}
none() {
  [ "$agent" = agy ] && echo '{}'
  exit 0
}
skip() {
  cat >/dev/null
  none
}

case $agent in
  claude) ;;
  codex | agy) [ "${CLAUDE_WT_AGENT:-}" = "$agent" ] || skip ;;
  *) skip ;;
esac
[ "${CLAUDE_WT_CLARIFY:-}" = 1 ] && skip

input=$(cat)
if [ "$agent" = agy ]; then
  id_key=conversationId event_key=hookEventName top=$input
else
  id_key=session_id event_key=hook_event_name
  # Поля самого события идут в начале входа; дальше tool_input и tool_response, где бывает что угодно.
  top=${input:0:4096}
  top=${top%%\"tool_input\"*}
  [[ $top == *'"agent_id"'* ]] && none
fi

re="\"$id_key\"[[:space:]]*:[[:space:]]*\"([0-9a-fA-F-]+)\""
sid=
[[ $top =~ $re ]] && sid=${BASH_REMATCH[1]}
[ "$agent" = agy ] && sid=${sid:-${ANTIGRAVITY_CONVERSATION_ID:-}}
[[ $sid =~ ^[0-9a-fA-F-]{6,64}$ ]] || none
if [ "$agent" = agy ]; then
  root=${ANTIGRAVITY_ROOT_CONVERSATION_ID:-}
  [ -z "$root" ] || [ "$root" = "$sid" ] || none
fi
[[ -f ${CCFZF_HEADS_DIR:-$HOME/.ccfzf/heads}/$sid.json ]] || none

re="\"$event_key\"[[:space:]]*:[[:space:]]*\"([A-Za-z]+)\""
event=
[[ $top =~ $re ]] && event=${BASH_REMATCH[1]}
case $agent:$event in
  agy:SessionStart | agy:PreInvocation | claude:SessionStart | claude:UserPromptSubmit | claude:PostToolUse | codex:SessionStart | codex:UserPromptSubmit | codex:PostToolUse) ;;
  *) none ;;
esac

dir=$HOME/.ccfzf/neighbors
stamp=$dir/$sid.checked
[[ -d $dir ]] || mkdir -p "$dir" || none
# Замок держится до конца node: параллельные хуки не пришлют одно и то же дважды, а сброс на SessionStart
# не проиграет идущей проверке. Поэтому отметку не удаляют, а обнуляют.
exec 9>>"$stamp" || none
if [ "$event" = SessionStart ]; then
  flock -w 4 9
  : > "$stamp"
else
  flock -n 9 || none
  read -r last < "$stamp"
  printf -v now '%(%s)T' -1
  ((now - 10#0${last//[!0-9]/} < 60)) && none
  echo "$now" > "$stamp"
fi

self=$(readlink -f "${BASH_SOURCE[0]}") || none
out=$(printf '%s' "$input" | timeout 10 node "${self%/hooks/*}/cli/claude-wt.mjs" neighbors --hook) || out=
if [ -n "$out" ]; then
  printf '%s\n' "$out"
elif [ "$agent" = agy ]; then
  echo '{}'
fi
exit 0
