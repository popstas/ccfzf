#!/usr/bin/env bash
# Подсказка о пятичасовом лимите: claude-wt-hints.sh <claude|codex|agy>, вход - stdin хука.
# События: UserPromptSubmit и PostToolUse (claude, codex), PreInvocation (agy).
# Уровень и тексты готовит claude-wt-bot (limits/<agent>.json); сессии каждый уровень говорится один раз
# на окно, codex и agy в шине просят разбудить (limits/waiting/<id>.json).
# Стоит во всех сессиях: при любом сбое и мусоре на входе молчит (у agy - {}) и выходит с 0.
# Без уровня - только проверки файлов: до 20 мс.
exec 2>/dev/null
agent=${1:-}
none() {
  [ "$agent" = agy ] && echo '{}'
  exit 0
}
# Вход дочитываем всегда: иначе писатель хука получит EPIPE на большом событии.
skip() {
  cat >/dev/null
  none
}

case $agent in
  claude) [[ ${CLAUDE_CODE_ENTRYPOINT:-} == sdk-* ]] && skip ;;
  codex | agy) [ "${CLAUDE_WT_AGENT:-}" = "$agent" ] || skip ;;
  *) skip ;;
esac
[ "${CLAUDE_WT_CLARIFY:-}" = 1 ] && skip

limits=${CCFZF_LIMITS_DIR:-$HOME/.ccfzf/limits}
level_file=$limits/$agent.json
# У codex промпт человека снимает запись waiting и тогда, когда уровня уже нет.
waits=
[ "$agent" = codex ] && compgen -G "$limits/waiting/*.json" >/dev/null && waits=1
[ -f "$level_file" ] || [ -n "$waits" ] || skip

say=1
conf=${CCFZF_HINTS_CONF:-$HOME/.ccfzf/hints.conf}
if [ -f "$conf" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    [[ $line == limits=* ]] || continue
    value=${line#limits=}
    say=
    [ "${value//[[:space:]]/}" = on ] && say=1
  done <"$conf"
fi
[ -f "$level_file" ] || say=
[ -n "$say" ] || [ -n "$waits" ] || skip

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
re="\"$id_key\"[[:space:]]*:[[:space:]]*\"([^\"]*)\""
sid=
[[ $top =~ $re ]] && sid=${BASH_REMATCH[1]}
[ "$agent" = agy ] && sid=${sid:-${ANTIGRAVITY_CONVERSATION_ID:-}}
[[ $sid =~ ^[0-9a-fA-F-]{6,64}$ ]] || none
if [ "$agent" = agy ]; then
  root=${ANTIGRAVITY_ROOT_CONVERSATION_ID:-}
  [ -z "$root" ] || [ "$root" = "$sid" ] || none
fi
re="\"$event_key\"[[:space:]]*:[[:space:]]*\"([A-Za-z]+)\""
[[ $top =~ $re ]] || none
event=${BASH_REMATCH[1]}
case $agent:$event in
  agy:PreInvocation | claude:UserPromptSubmit | claude:PostToolUse | codex:UserPromptSubmit | codex:PostToolUse) ;;
  *) none ;;
esac

waiting=$limits/waiting/$sid.json
# Стас написал остановленной сессии сам - будить не надо. Письма и уведомления шины начинаются с «[claude-wt».
if [ "$agent" = codex ] && [ "$event" = UserPromptSubmit ] && [ -f "$waiting" ]; then
  prompt=$(jq -r '.prompt // ""' <<<"$input") && [ -n "$prompt" ] && [[ $prompt != '[claude-wt'* ]] && rm -f -- "$waiting"
fi
[ -n "$say" ] || none

mapfile -t v < <(jq -r '.level, .until, .at, .left, .text, .textAlone' "$level_file")
level=${v[0]:-} until=${v[1]:-} at=${v[2]:-} left=${v[3]:-} text=${v[4]:-} alone=${v[5]:-}
case $level in stop | soon) ;; *) none ;; esac
[[ $until =~ ^[0-9]+$ && $at =~ ^[0-9]+$ && $left =~ ^[0-9]+(\.[0-9]+)?$ ]] || none
printf -v now '%(%s)T' -1
((now - at <= 300 && until > now)) || none

member=
if [ "$agent" != claude ]; then
  if [ -f "${CCFZF_BUS_DIR:-$HOME/.ccfzf/bus}/members/$sid.json" ]; then member=1; else text=$alone; fi
fi
[ -n "$text" ] && [ "$text" != null ] || none

# Отметка «уже сказано» - под замком и до вывода. Время сброса плавает на секунды: то же окно - ближе 600 с.
hints=${CCFZF_HINTS_DIR:-$HOME/.ccfzf/hints}
[ -d "$hints" ] || mkdir -p "$hints" || none
exec 9>>"$hints/$sid.lock" || none
flock -w 2 9 || none
mark=$hints/$sid.json
stop_mark=0 soon_mark=0
[ -f "$mark" ] && read -r stop_mark soon_mark < <(jq -r '"\(.stop // 0 | floor) \(.soon // 0 | floor)"' "$mark")
[[ $stop_mark =~ ^[0-9]+$ ]] || stop_mark=0
[[ $soon_mark =~ ^[0-9]+$ ]] || soon_mark=0
same() { (($1 > until - 600 && $1 < until + 600)); }
same "$stop_mark" && none
if [ "$level" = soon ]; then
  same "$soon_mark" && none
  soon_mark=$until
else
  stop_mark=$until
fi
printf '{"stop":%d,"soon":%d}\n' "$stop_mark" "$soon_mark" >"$mark.tmp" && mv -f -- "$mark.tmp" "$mark" || none

if [ "$level" = stop ] && [ -n "$member" ]; then
  if ! { mkdir -p "$limits/waiting" &&
    printf '{"agent":"%s","until":%d,"at":%d}\n' "$agent" "$until" "$now" >"$waiting.tmp" &&
    mv -f -- "$waiting.tmp" "$waiting"; }; then
    # Записи нет - будить некому: не обещать письмо.
    text=$alone
    [ -n "$text" ] && [ "$text" != null ] || none
  fi
fi

stats=$HOME/.ccfzf/stats
mkdir -p "$stats" &&
  printf '{"at":%d,"sessionId":"%s","agent":"%s","hint":"limit","level":"%s","data":{"until":%d,"left":%s}}\n' \
    "$now" "$sid" "$agent" "$level" "$until" "$left" >>"$stats/hints.jsonl"

if [ "$agent" = agy ]; then
  jq -cn --arg t "$text" '{injectSteps:[{systemMessage:{systemMessage:$t}}]}' || echo '{}'
else
  jq -cn --arg e "$event" --arg t "$text" '{hookSpecificOutput:{hookEventName:$e,additionalContext:$t}}'
fi
exit 0
