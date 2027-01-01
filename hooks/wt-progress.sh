#!/usr/bin/env bash
set -euo pipefail

# Форк-уточнение (`claude-wt session clarify`): сессия не настоящая, по ней не пишем ничего.
[ "${CLAUDE_WT_CLARIFY:-}" = 1 ] && { cat >/dev/null 2>&1 || true; exit 0; }

event="${1:-}"
input="$(cat 2>/dev/null || true)"

# Каталог состояний сессий. Читается и с Windows — через сетевой диск,
# смонтированный на домашний каталог этой машины, — см. src/claude-wt в
# windows11-manager.
#
# Переменные — те же, что у CLI (cli/lib/sources.mjs): прогон хука на копии
# каталогов не должен трогать живые состояния.
state_dir="${CLAUDE_WT_STATE_DIR:-$HOME/.claude/claude-wt}"
children_dir="${CCFZF_CHILDREN_DIR:-$HOME/.ccfzf/children}"
sessions_dir="$HOME/.claude/sessions"
heads_dir="${CCFZF_HEADS_DIR:-$HOME/.ccfzf/heads}"
# Журнал `claude-wt session type|compact` (cli/lib/commands/session-type.mjs).
typed_log="${CLAUDE_WT_TYPED_LOG:-$HOME/.ccfzf/typed.jsonl}"

# Журнал решений; пустая CCFZF_DECISIONS_LOG его выключает.
decisions_log="${CCFZF_DECISIONS_LOG-$HOME/.ccfzf/decisions/decisions.jsonl}"

# Сколько секунд строка-намерение `session compact` считается свежей для
# PreCompact: Enter ушёл, сжатие начинается сразу, хук приходит за секунды.
AUTOCOMPACT_FRESH=120

# Сколько на stop перепроверять «тихий» ход, пока не найдётся активный потомок
# (см. quiet_verdict): head шлёт ребёнку задачу последним шагом хода, и
# start-хук ребёнка может прийти позже stop head.
QUIET_RECHECK_MS="${QUIET_RECHECK_MS:-3000}"
QUIET_POLL_MS="${QUIET_POLL_MS:-500}"

# Как часто сводку можно пересчитывать посреди хода. Полторы минуты — компромисс
# между «строка живая» и «хвост транскрипта читается на каждый вызов
# инструмента»: на ходу их бывает по десятку в минуту.
SUMMARY_TTL=90

# Сколько ждать на stop, пока финальный ответ доедет до транскрипта.
#
# Замерено пробником: на момент запуска Stop-хука последнего ответа в файле нет
# — ни разу из восьми подряд, с запасом от 32 до 195 мс, — а появляется он
# примерно через 110 мс и завершения хука не ждёт. Записи Claude Code копит и
# сбрасывает пачкой, и хук успевает прочитать файл до сброса.
#
# Без ожидания сводка на stop вечно отстаёт на ответ. Чинилось это само, но
# позже и не всегда: следующим событием, обычно уведомлением о простое через
# минуту. Пока оно не пришло — а к сфокусированному окну оно не приходит вовсе,
# — сессия висит в review с позапрошлым ответом.
STOP_WAIT_MS=1500
STOP_POLL_MS=50

# Строка для Claude Code, байт в байт та, что печатал
# `jq -nc '{terminalSequence: $seq, suppressOutput: true}'`: ESC и BEL - как
# \u001b и \u0007. Последовательности хука - только из ESC, BEL, `]`, цифр и
# `;`; всё прочее (нужно экранировать иначе) уходит в jq, как раньше.
emit() {
  local seq="$1" rest body
  rest="${seq//[];0123456789]/}"
  rest="${rest//$'\033'/}"
  rest="${rest//$'\007'/}"
  if [ -n "$rest" ]; then
    jq -nc --arg seq "$seq" '{terminalSequence: $seq, suppressOutput: true}'
    return
  fi
  body="${seq//$'\033'/\\u001b}"
  body="${body//$'\007'/\\u0007}"
  printf '{"terminalSequence":"%s","suppressOutput":true}\n' "$body"
}

# Полоса прогресса вкладки (OSC 9;4): выкл, работа, вопрос (+bell), сбой
# (bell, выкл), неизвестно.
BAR_OFF=$'\033]9;4;0;0\007'
BAR_BUSY=$'\033]9;4;1;100\007'
BAR_ASK=$'\033]9;4;4;22\007'
BAR_ASK_BELL=$'\033]9;4;4;22\007\007'
BAR_FAIL=$'\007\033]9;4;0;0\007'
BAR_UNKNOWN=$'\033]9;4;3;0\007'

# Каталог этого скрипта (рядом лежат choices.py, codeblocks.py и прочие).
hook_dir() { dirname "$(readlink -f "${BASH_SOURCE[0]}")"; }

# «состояние updated» прошлой записи сессии, пусто - записи нет.
prev_state() { jq -r '"\(.state // "") \(.updated // 0)"' "$state_dir/$1.state.json" 2>/dev/null || true; }

# Текст heredoc в переменную ИМЯ без запуска `cat`: `read` - встроенная, а
# `$(cat <<...)` стоил форка и exec на каждом событии хука. Хвостовой `\n`
# срезается, как его срезал `$(...)`.
heredoc() { IFS= read -r -d '' "$1" || true; printf -v "$1" '%s' "${!1%$'\n'}"; }

# Несколько полей одного JSON - одним запуском jq.
#
#   jq_fields ФАЙЛ ИМЯ РЕЖИМ ВЫРАЖЕНИЕ ЗАПАСНОЕ [ИМЯ РЕЖИМ ВЫРАЖЕНИЕ ЗАПАСНОЕ]...
#
# ФАЙЛ пустой - читается stdin хука ($input). Переменная ИМЯ получает ровно то,
# что раньше давал одиночный вызов `ИМЯ="$(jq -r 'ВЫРАЖЕНИЕ' ФАЙЛ 2>/dev/null
# || echo ЗАПАСНОЕ)"` (пустое ЗАПАСНОЕ - `|| true`; РЕЖИМ c - `jq -c`):
# строки как есть, числа и булевы JSON-ом, несколько значений через `\n`,
# хвостовые `\n` срезаны, как их срезает `$(...)`, NUL выброшены, как их
# выбрасывает он же. Чего так не повторить - массив или объект под `-r`
# (печатаются с отступами), ошибка выражения, вход не из одного JSON-значения,
# - то читается прежним одиночным вызовом: путь редкий, поведение точное.
#
# РЕЖИМ n - поле без прежнего вызова: ВЫРАЖЕНИЕ само отдаёт строку (или null),
# а где не отдало - ИМЯ получает $'\001', и вызывающий считает значение сам.
#
# Имена полей, прочитанных не одним запуском, - в JF_SLOW через пробел.
#
# Имена переменных вызывающего не должны начинать с `_jf`.
JQ_FIELDS_DEFS='
def _jf_s: gsub("\u0000"; "") | sub("\n+\\z"; "");
def _jf_r(e): try ([e] | if all(.[]; type != "array" and type != "object")
  then map(if type == "string" then . else tojson end) | join("\n") | _jf_s
  else null end) catch null;
def _jf_c(e): try ([e] | map(tojson) | join("\n") | _jf_s) catch null;
'
jq_fields() {
  local _jf_src="$1"; shift
  local -a _jf_names=() _jf_modes=() _jf_exprs=() _jf_fbs=() _jf_vals=()
  local _jf_prog="" _jf_i _jf_n _jf_v
  while [ "$#" -ge 4 ]; do
    _jf_names+=("$1"); _jf_modes+=("$2"); _jf_exprs+=("$3"); _jf_fbs+=("$4")
    case "$2" in
      c) _jf_prog+=", _jf_c(($3))" ;;
      n) _jf_prog+=", (try (($3)) catch null)" ;;
      *) _jf_prog+=", _jf_r(($3))" ;;
    esac
    shift 4
  done
  _jf_n="${#_jf_names[@]}"
  JF_SLOW=""
  _jf_prog="$JQ_FIELDS_DEFS
if length == 1 then .[0] | [\"ok\"$_jf_prog] | map((. // \"\\u0001\") + \"\\u0000\") | add
else empty end"
  if [ -n "$_jf_src" ]; then
    [ -f "$_jf_src" ] && mapfile -d '' -t _jf_vals < <(jq -j -s "$_jf_prog" "$_jf_src" 2>/dev/null || true)
  else
    mapfile -d '' -t _jf_vals < <(jq -j -s "$_jf_prog" <<<"$input" 2>/dev/null || true)
  fi
  if [ "${#_jf_vals[@]}" != "$((_jf_n + 1))" ] || [ "${_jf_vals[0]:-}" != "ok" ]; then
    _jf_vals=(ok)
  fi
  for ((_jf_i = 0; _jf_i < _jf_n; _jf_i++)); do
    _jf_v="${_jf_vals[$((_jf_i + 1))]-$'\001'}"
    if [ "$_jf_v" != $'\001' ] || [ "${_jf_modes[$_jf_i]}" = n ]; then
      :
    elif [ -n "$_jf_src" ] && [ ! -f "$_jf_src" ]; then
      # Прежний вызов на отсутствующем файле падает - остаётся запасное.
      JF_SLOW+=" ${_jf_names[$_jf_i]}"
      _jf_v="${_jf_fbs[$_jf_i]}"
    else
      JF_SLOW+=" ${_jf_names[$_jf_i]}"
      _jf_v="$(jq_legacy "$_jf_src" "${_jf_modes[$_jf_i]}" "${_jf_exprs[$_jf_i]}" "${_jf_fbs[$_jf_i]}")"
    fi
    printf -v "${_jf_names[$_jf_i]}" '%s' "$_jf_v"
  done
  return 0
}

# Прежний одиночный вызов для jq_fields; печатает, вызывающий берёт `$(...)`.
jq_legacy() {
  local src="$1" mode="-r" expr="$3" fb="$4"
  [ "$2" = c ] && mode="-c"
  if [ -n "$src" ]; then
    jq "$mode" "$expr" "$src" 2>/dev/null || { [ -z "$fb" ] || printf '%s\n' "$fb"; }
  else
    jq "$mode" "$expr" <<<"$input" 2>/dev/null || { [ -z "$fb" ] || printf '%s\n' "$fb"; }
  fi
  return 0
}

# Первая содержательная строка последнего ответа агента, без разметки.
# Проверено на десятке живых сессий: именно она работает как заголовок ответа —
# «Закоммитил — ea527f0, рабочее дерево чистое», «Дизайн, секция 1 из 5:
# границы ответственности». Заголовок `##` встречается лишь в каждом пятом
# ответе, последняя строка обычно оговорка, а вопрос в конце — редкость.
#
# Нижний порог в 12 знаков не случаен: половина ответов открывается голым
# «Готово.», и без порога сводка была бы бесполезна. С ним подтягивается
# следующая строка.
#
# Верхняя граница щедрая. Резать здесь незачем: у каждого, кто это показывает,
# своя ширина — в списке сессий её больше сотни знаков, на панели вдвое меньше,
# — и обрезают они сами, многоточием по месту. Двести знаков стоят только как
# страховка от ответа, начинающегося простынёй в один абзац.
heredoc summary_program <<'JQ'
def strip_md:
  gsub("`"; "")
  | gsub("\\*\\*"; "")
  | gsub("\\[(?<t>[^\\]]+)\\]\\([^)]*\\)"; .t)
  | sub("^[[:space:]]*[#>]+[[:space:]]*"; "")
  | sub("^[[:space:]]*[-*+][[:space:]]+"; "")
  | sub("^[[:space:]]*[0-9]+\\.[[:space:]]+"; "")
  | gsub("[[:space:]]+"; " ")
  | sub("^ "; "")
  | sub(" $"; "");

split("\n")
| map(fromjson? // empty)
| map(select(.type == "assistant"))
| map((.message.content // []) | map(select(.type == "text") | .text) | join("\n"))
| map(select(length > 0))
| (last // "")
# Сводке хватает начала ответа: разбор всех строк с их префиксами квадратичен,
# и 4000 строк считались 20 с.
| .[0:4000]
| split("\n") | map(strip_md) | map(select(length >= 3))
| . as $l
| (if ($l | length) == 0 then ""
   else (first(range(1; ($l | length) + 1) | $l[0:.] | join(" ") | select(length >= 12))
         // ($l | join(" ")))
   end)
| if length == 0 then ""
  elif length <= 200 then .
  else ((.[0:200] | sub("[[:space:]]+[^[:space:]]*$"; "")) | sub("[[:space:][:punct:]]+$"; "")) + "…"
  end
JQ

# Последний запрос человека — одной строкой, без обёрток slash-команд и без
# ANSI. Сырой текст приходит в stdin на UserPromptSubmit (поле `prompt`); из
# транскрипта достаём только запасным путём: для сессий, поднятых до этой
# правки, и на stop, если в файле ещё пусто.
#
# tool_result в type=user — это не запрос, а ответ инструмента; их отбрасываем.
# Мусор вроде toolu_… /tmp/claude-… и Compacted — тоже: иначе в списке сессий
# вместо «что спросили» оказывается служебная строка.
heredoc prompt_program <<'JQ'
def strip_md:
  gsub("`"; "")
  | gsub("\\*\\*"; "")
  | gsub("\\[(?<t>[^\\]]+)\\]\\([^)]*\\)"; .t)
  | sub("^[[:space:]]*[#>]+[[:space:]]*"; "")
  | sub("^[[:space:]]*[-*+][[:space:]]+"; "")
  | sub("^[[:space:]]*[0-9]+\\.[[:space:]]+"; "")
  | gsub("[[:space:]]+"; " ")
  | sub("^ "; "")
  | sub(" $"; "");

def unwrap:
  if test("<command-args>") then
    (capture("<command-args>(?<a>[\\s\\S]*?)</command-args>").a // .)
  elif test("<command-message>") then
    (capture("<command-message>(?<a>[\\s\\S]*?)</command-message>").a // .)
  else .
  end
  | gsub("<[^>]+>"; " ")
  | gsub("\u001b\\[[0-9;]*[A-Za-z]"; "")
  | gsub("[[:space:]]+"; " ")
  | sub("^ "; "")
  | sub(" $"; "");

def human_text:
  select(.type == "user" and .isMeta != true)
  | (.message.content // empty)
  | if type == "string" then .
    elif type == "array" then
      if any(.[]; type == "object" and .type == "tool_result") then empty
      else
        [ .[]
          | if type == "string" then .
            elif type == "object" and .type == "text" then (.text // "")
            else empty end
        ] | join("\n")
      end
    else empty end
  | select(type == "string" and length > 0);

split("\n")
| map(fromjson? // empty)
| map(human_text)
| map(unwrap | strip_md)
| map(select(length >= 3))
| map(select((test("toolu_")) or (test("/tmp/claude-"))
            or (test("Compacted \\(")) or (test("local-command-stdout"))
            or (test("This session is being continued")) | not))
| (last // "")
| if length == 0 then ""
  elif length <= 200 then .
  else ((.[0:200] | sub("[[:space:]]+[^[:space:]]*$"; "")) | sub("[[:space:][:punct:]]+$"; "")) + "…"
  end
JQ

# Тот же unwrap/обрезка, но для строки из stdin UserPromptSubmit — без разбора
# jsonl. Держим рядом с prompt_program, чтобы правила не разъехались.
heredoc normalize_prompt_program <<'JQ'
def unwrap:
  if test("<command-args>") then
    (capture("<command-args>(?<a>[\\s\\S]*?)</command-args>").a // .)
  elif test("<command-message>") then
    (capture("<command-message>(?<a>[\\s\\S]*?)</command-message>").a // .)
  else .
  end
  | gsub("<[^>]+>"; " ")
  | gsub("\u001b\\[[0-9;]*[A-Za-z]"; "")
  | gsub("[[:space:]]+"; " ")
  | sub("^ "; "")
  | sub(" $"; "");

$p | unwrap
| if length == 0 then ""
  elif length <= 200 then .
  else ((.[0:200] | sub("[[:space:]]+[^[:space:]]*$"; "")) | sub("[[:space:][:punct:]]+$"; "")) + "…"
  end
JQ

# Ход закрыт: последний ответ агента в хвосте помечен `end_turn`.
#
# Промежуточный текст посреди хода — «Теперь tasks.md:», «Дневной лог:» —
# лежит в транскрипте такой же записью type=assistant с текстовым блоком, и
# отличается от финального ответа только этим полем: у него stop_reason
# "tool_use". Для сводки внутри хода это и нужно (см. SUMMARY_TTL), а на stop —
# ровно то, что нельзя показывать: ход ещё не кончился.
heredoc turn_closed_program <<'JQ'
split("\n")
| map(fromjson? // empty)
| map(select(.type == "assistant"))
| map(select(((.message.content // []) | map(select(.type == "text") | .text)
              | join("")) != ""))
| (last // null)
| if . != null and (.message.stop_reason == "end_turn") then "1" else "0" end
JQ

# Тот же фильтр «только текст, который написал сам агент», что и у
# summary_program, — отдельно, для pr_from_transcript: ей не нужна ни
# markdown-зачистка, ни выбор последнего абзаца, только сырой текст ответов
# одним куском, чтобы поймать ссылку, если она разбита строками.
heredoc assistant_text_program <<'JQ'
split("\n")
| map(fromjson? // empty)
| map(select(.type == "assistant"))
| map((.message.content // []) | map(select(.type == "text") | .text) | join("\n"))
| map(select(length > 0))
| join("\n")
JQ

# Транскрипты бывают на мегабайты, поэтому читается хвост. Окно растёт, а не
# берётся сразу большим: замерено, что у сессии со свежими служебными записями
# (deferred_tools_delta, agent_listing_delta и подобные весом в десятки
# килобайт) в первые 64 КБ не попадает ни одного ответа, и нужен следующий шаг.
# Обычно же хватает первого.
# jq -Rs по хвосту файла: последние ОКНО байт без первой (обрезанной) строки,
# а файл не больше окна - целиком.
#   tail_jq ФАЙЛ РАЗМЕР ОКНО ПРОГРАММА
tail_jq() {
  if [ "$2" -gt "$3" ]; then
    tail -c "$3" "$1" 2>/dev/null | tail -n +2 | jq -Rs -r "$4" 2>/dev/null || true
  else
    # 2>/dev/null раньше <: файл мог пропасть после проверки, и ошибку
    # открытия bash печатает сам, до перенаправления.
    jq -Rs -r "$4" 2>/dev/null <"$1" || true
  fi
}

# Первый непустой ответ ПРОГРАММЫ по растущему окну хвоста: 64 КБ, 256 КБ, 1 МБ.
#   grow_jq ФАЙЛ ПРОГРАММА
grow_jq() {
  local file="$1" size out win
  [ -n "$file" ] && [ -f "$file" ] || return 0
  size="$(stat -c %s "$file" 2>/dev/null || echo 0)"
  for win in 65536 262144 1048576; do
    out="$(tail_jq "$file" "$size" "$win" "$2")"
    [ -n "$out" ] && { printf '%s' "$out"; return 0; }
    [ "$size" -le "$win" ] && break
  done
  return 0
}

summarize_transcript() { grow_jq "$1" "$summary_program"; }

# Та же сводка из самого ответа (`last_assistant_message` в stdin stop): ответ
# заворачивается в запись транскрипта и идёт той же программой.
summarize_answer() {
  printf '%s' "$in_answer" \
    | jq -Rs -c '{type: "assistant", message: {content: [{type: "text", text: .}]}}' 2>/dev/null \
    | jq -Rs -r "$summary_program" 2>/dev/null || true
}

turn_closed() {
  local file="$1" size out
  [ -n "$file" ] && [ -f "$file" ] || return 1
  size="$(stat -c %s "$file" 2>/dev/null || echo 0)"
  out="$(tail_jq "$file" "$size" 65536 "$turn_closed_program")"
  [ "$out" = "1" ]
}

# То же, что summarize_transcript, но с ожиданием дописи финального ответа.
# Только для stop без `last_assistant_message`: с ним сводка берётся из ответа
# (summarize_answer). По хвосту транскрипта конец ЭТОГО хода не узнать: пока
# его финальный текст не дописан, последний ответ в файле — `end_turn`
# прошлого, и ждать цикл не станет.
#
# Признак «ответ дописан» — метка end_turn у последнего ответа в хвосте
# (turn_closed). Сменившаяся сводка на эту роль не годится, и это стоило
# одной из сессий неверной строки: агент за ход успел написать «Дневной
# лог:» перед последней порцией инструментов, к моменту stop в файле лежал
# именно этот текст, от прошлой сводки он отличался — и цикл вышел на нём, не
# дождавшись «Задача закрыта». Отличие от прошлой сводки означает лишь «в
# транскрипте появился новый текст агента», а таких внутри одного хода бывает
# сколько угодно.
#
# Рост файла сам по себе тоже не признак: файл растёт и от служебных записей
# (например, attachment хука, отработавшего раньше нашего). Зато он — дешёвый
# сторож: пересчёт стоит чтения хвоста и запуска jq, поэтому дёргается он не на
# каждый шаг, а только после того, как размер сдвинулся. stat на шаг — копейки.
#
# Ожидание ограничено STOP_WAIT_MS. Метки может не быть вовсе — ход оборвали,
# упёрлись в предел токенов, — и тогда цикл отстаивает весь срок, после чего
# берётся последний текст как есть: он всё равно лучше позапрошлого.
summarize_after_turn() {
  local file="$1"
  local waited=0 size size_now closed=0
  [ -n "$file" ] && [ -f "$file" ] || return 0
  size="$(stat -c %s "$file" 2>/dev/null || echo 0)"
  if turn_closed "$file"; then closed=1; fi
  while [ "$closed" = 0 ] && [ "$waited" -lt "$STOP_WAIT_MS" ]; do
    sleep "$(printf '%d.%03d' "$((STOP_POLL_MS / 1000))" "$((STOP_POLL_MS % 1000))")"
    waited=$((waited + STOP_POLL_MS))
    size_now="$(stat -c %s "$file" 2>/dev/null || echo 0)"
    if [ "$size_now" != "$size" ]; then
      size="$size_now"
      if turn_closed "$file"; then closed=1; fi
    fi
  done
  summarize_transcript "$file"
}

normalize_prompt() {
  local raw="${1:-}"
  [ -n "$raw" ] || return 0
  jq -nr --arg p "$raw" "$normalize_prompt_program" 2>/dev/null || true
}

prompt_from_transcript() { grow_jq "$1" "$prompt_program"; }

# Ссылка на PR из хвоста транскрипта. Ищется тем же чтением, что и сводка, и
# только там же: PR агент называет в ответе, а ответы — в хвосте. Берётся
# последняя, потому что сессия за день может открыть второй PR.
#
# Раньше grep гонялся по сырому хвосту .jsonl целиком — по результатам
# инструментов, по промптам человека, по содержимому прочитанных файлов, по
# выводу `gh`. Спека прямо требует: «PR берётся только из того, что агент сам
# назвал» — тот же принцип, по которому summary_program уже отбирает
# .type == "assistant" и только текстовые блоки. Последствие шире, чем неверная
# метка: найденная ссылка уходит в общую карту prs.json (pr_map_put ниже),
# откуда её подхватывают все будущие сессии на той же ветке — одна сессия,
# один раз выполнившая `gh pr list` или прочитавшая чужое ревью, навсегда
# прикрепляла бы чужой PR к своей ветке.
pr_from_transcript() {
  local file="$1" answer="${2:-}" size=0
  [ -n "$file" ] && [ -f "$file" ] && size="$(stat -c %s "$file" 2>/dev/null || echo 0)" || file=""
  # answer — финальный ответ из stdin stop: в файле его может ещё не быть.
  { [ -z "$file" ] || tail_jq "$file" "$size" 262144 "$assistant_text_program"; printf '\n%s\n' "$answer"; } \
     | grep -oE 'https://github\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/pull/[0-9]+' \
     | tail -n 1 || true
  return 0
}

# Текущая ветка проекта. PR принадлежит ветке, а не сессии: сессия
# перезапускается под новым id, ветка остаётся, и вторая сессия на той же ветке
# должна видеть тот же PR. Кроме main и master: они общие у всех сессий репозитория,
# там карта не читается и не пишется, а PR принадлежит сессии (save_state).
git_branch() {
  local dir="$1"
  [ -n "$dir" ] && [ -d "$dir" ] || return 0
  git -C "$dir" rev-parse --abbrev-ref HEAD 2>/dev/null || true
}

# owner/repo проекта из origin, в нижнем регистре: с ним сравнивается
# owner/repo ссылки на PR (pr_repo ниже), чтобы не приписать сессии чужой PR,
# который она всего лишь упомянула в разговоре (обсуждала соседний проект,
# сослалась на чужое ревью) — см. pr_from_transcript.
#
# Форм origin две: git@github.com:owner/repo.git и
# https://github.com/owner/repo.git, «.git» на конце необязателен. Всё
# остальное — другой хост, локальный путь, origin отсутствует вовсе — пусто,
# и это не ошибка: «не знаем, чей репозиторий» ниже трактуется как «не наш»,
# а не как повод пропустить сравнение.
git_repo() {
  local dir="$1" url
  [ -n "$dir" ] && [ -d "$dir" ] || return 0
  url="$(git -C "$dir" remote get-url origin 2>/dev/null || true)"
  [ -n "$url" ] || return 0
  case "$url" in
    git@github.com:*) url="${url#git@github.com:}" ;;
    https://github.com/*) url="${url#https://github.com/}" ;;
    *) return 0 ;;
  esac
  url="${url%.git}"
  printf '%s' "$url" | tr 'A-Z' 'a-z' || true
  return 0
}

# owner/repo из ссылки на PR, тем же приведением к нижнему регистру, что и
# git_repo, — иначе сравнение в save_state ловило бы регистр вместо смысла
# (GitHub сам к нему нечувствителен, а человек в ответе может написать
# MyOrg там, где в origin myorg).
pr_repo() {
  local url="$1"
  [ -n "$url" ] || return 0
  printf '%s' "$url" \
    | sed -E 's#^https://github\.com/([^/]+)/([^/]+)/pull/[0-9]+$#\1/\2#' \
    | tr 'A-Z' 'a-z' || true
  return 0
}

# Карта «<cwd>#<branch> → PR». Общий файл на все сессии, запись атомарная, как у
# состояний. Потеря карты не страшна: следующий ответ с ссылкой её восстановит.
pr_map_get() {
  local key="$1" map="$state_dir/prs.json"
  [ -n "$key" ] && [ -f "$map" ] || return 0
  jq -r --arg k "$key" '.[$k].url // empty' "$map" 2>/dev/null || true
}

pr_map_put() {
  local key="$1" url="$2" now="$3" map="$state_dir/prs.json" tmp
  [ -n "$key" ] && [ -n "$url" ] || return 0
  tmp="$map.$$"
  if [ -f "$map" ]; then
    jq -c --arg k "$key" --arg u "$url" --argjson t "$now" \
      '.[$k] = {url: $u, updated: $t}' "$map" >"$tmp" 2>/dev/null || { rm -f "$tmp"; return 0; }
  else
    jq -nc --arg k "$key" --arg u "$url" --argjson t "$now" \
      '{($k): {url: $u, updated: $t}}' >"$tmp" 2>/dev/null || { rm -f "$tmp"; return 0; }
  fi
  mv -f "$tmp" "$map" 2>/dev/null || rm -f "$tmp" 2>/dev/null || true
  return 0
}

# Вопросы с вариантами из ответа, которым кончился ход, — JSON или null.
#
# Ответ берётся только из stdin (`last_assistant_message`). Транскрипт запасным
# путём не годится: на stop последнего ответа в нём ещё нет (см. STOP_WAIT_MS),
# и кнопки доски показали бы вопросы из прошлого. Нет текста — нет и кнопок.
#
# choices.py лежит рядом с настоящим файлом хука: сам хук запускают через
# симлинк из ~/.claude/hooks.
#
# Тем же запуском (`--free`) — второй строкой `true`/`false`: вопрос без
# вариантов (`freeQuestion`). Строк не две — разбор старый или упал, и
# вопроса без вариантов нет.
#
# И тем же запуском (`--asked $1`) — полные вопросы в файл $1, только если
# они есть (см. «<id>.asked.json» в save_state).
choices_from_answer() {
  local text="$in_answer" script out
  [ -n "$text" ] || return 0
  script="${CHOICES_PY:-$(hook_dir)/choices.py}"
  # Вывод упавшего или прерванного разбора не берём, даже если он похож на целый.
  out="$(printf '%s' "$text" | timeout 2 python3 -I "$script" --free --asked "$1" 2>/dev/null)" || return 0
  printf '%s' "$out"
}

# `<id>.answers.json` — значимые ответы хода (answers.py: вопросы из любого его
# текста и итог, помеченный `claude-wt mark important`). Живёт через ходы и
# закрытие сессии. Сбой молчит: ход важнее.
answers_history() {
  local script="${ANSWERS_PY:-$(hook_dir)/answers.py}"
  [ -n "$in_transcript" ] || return 0
  printf '%s' "$in_answer" | timeout 2 python3 -I "$script" stop --dir "$state_dir" \
    --session "$in_session_id" --transcript "$in_transcript" --turn-at "${1:-0}" >/dev/null 2>&1 || true
}

# Блоки огражденного кода из ответа, которым кончился ход (`codeBlocks`), —
# JSON-массивом в файл $1. Источник тот же, что у choices_from_answer: stdin
# (`last_assistant_message`), транскрипт на stop ещё без финального ответа.
#
# Python запускается только если в ответе вообще есть ``` или ~~~: у
# большинства ответов оград нет, и тогда сразу `[]`. Вывод упавшего или
# прерванного разбора (timeout) не берём — запись пойдёт с `[]`.
#
# Блоки уходят в jq файлом (--rawfile), а не аргументом: их до 64 КБ, и в
# JSON с экранированием они упёрлись бы в предел аргумента (128 КБ), а упавший
# jq стоил бы всей записи stop.
code_blocks_from_answer() {
  local file="$1" text="$in_answer" script
  printf '[]' >"$file" 2>/dev/null || return 0
  case "$text" in *'```'* | *'~~~'*) ;; *) return 0 ;; esac
  script="${CODEBLOCKS_PY:-$(hook_dir)/codeblocks.py}"
  if printf '%s' "$text" | timeout 2 python3 -I "$script" >"$file.new" 2>/dev/null; then
    mv -f "$file.new" "$file" 2>/dev/null || true
  fi
  rm -f "$file.new" 2>/dev/null || true
  return 0
}

# Состояние сессии для windows11-manager: по файлу на сессию, запись атомарная
# (временный файл + mv). Общий файл рвали бы друг у друга хуки параллельных
# сессий, а на V: это ещё и сетевой доступ с чужой стороны.
#
# Сохранение никогда не должно ронять хук: терминальная последовательность
# важнее файла, поэтому каждый шаг заглушён, а функция всегда возвращает 0.
# Метка `<id>.toolpending` — вызов инструмента главного потока ещё не закрыт: запрос разрешения,
# пришедший в это время, его. Agent и Task не в счёт: под foreground-субагентом спрашивает он.
# Отдельным файлом, а не полем: набор ключей state.json держат контрактные тесты.
# shortcut: Notification не говорит, кто спрашивает; точно это знает только PermissionRequest
# (agent_id), его пора регистрировать, если `question` станет залипать или пропадать.
tool_pending_mark() {
  [ -z "$in_agent_id" ] && [ -n "$in_session_id" ] && [ -d "$state_dir" ] || return 0
  local file="$state_dir/$in_session_id.toolpending"
  case "$event:$in_tool_name" in
    tool-start:Agent | tool-start:Task | tool-done:Agent | tool-done:Task) ;;
    tool-start:*) printf '%s' "$in_tool_use_id" 2>/dev/null >"$file" || true ;;
    start:* | stop:* | fail:* | tool-done:*)
      [ ! -e "$file" ] || rm -f -- "$file" 2>/dev/null || true ;;
  esac
}

# Главный поток стоит на запросе разрешения. Упавший или отклонённый вызов PostToolUse не присылает,
# но его tool_result уже в транскрипте - такая метка устарела. Ключ `tool_use_id` есть только у результатов.
permission_waits() {
  local id=""
  [ -e "$state_dir/$in_session_id.toolpending" ] &&
    [ "$(jq -r '.state' "$state_dir/$in_session_id.state.json" 2>/dev/null)" = question ] || return 1
  { read -r id <"$state_dir/$in_session_id.toolpending"; } 2>/dev/null || true
  [ -z "$id" ] || ! grep -qF "\"tool_use_id\":\"$id\"" "$in_transcript" 2>/dev/null
}

save_state() {
  local state="$1" message="${2:-}"
  local session_id transcript cwd target tmp now stamp
  printf -v now '%(%s)T' -1
  # `updated` — это «агент сказал что-то новое»: с ним пикер и менеджер
  # сравнивают отметку взгляда (seenSinceUpdate, markHolds), и всякая запись
  # со свежим `now` делает сессию непросмотренной. Событию без новостей
  # (PostCompact, уведомление о простое) прежняя отметка передаётся через
  # KEEP_UPDATED. 21.11, сессии 06ad и 1eb4: окно посмотрели, набрали
  # /compact — и через минуту оба снова мигали непросмотренными.
  stamp="$now"
  case "${KEEP_UPDATED:-}" in '' | *[!0-9]*) ;; *) [ "$KEEP_UPDATED" -gt 0 ] && stamp="$KEEP_UPDATED" ;; esac
  # Новая сессия без хода (событие `session`): нового агент не сказал ничего,
  # и `updated` 0 — «хук не писал», как без записи вовсе. Иначе свежая отметка
  # делала бы её непросмотренной до первого взгляда.
  [ "$event" = "session" ] && stamp=0

  session_id="$in_session_id"
  [ -n "$session_id" ] || return 0

  transcript="$in_transcript"
  cwd="$in_cwd"

  [ -d "$state_dir" ] || mkdir -p "$state_dir" 2>/dev/null || return 0
  target="$state_dir/$session_id.state.json"
  tmp="$target.$$"

  # Прошлая запись - одним снимком (load_snap) до новой. На tool-* он берётся
  # до сводки (нужен summaryAt), на прочих событиях - после ожидания дописи
  # ответа, там же, где её поля читались раньше. Нет файла - snap=0, и поля
  # остаются при своих начальных значениях, как и раньше без файла.
  local snap="" s_summary_at s_last_summary s_prompt s_question s_turn_at s_branch
  local s_pr_url s_turn_from s_quiet s_state s_choices s_turn_asked s_loud_at
  local s_user_input_at s_free_question s_api_error s_fresh s_turn_command s_cb_command s_model s_asked_at s_human_first
  local s_choices_fast=0
  load_snap() {
    [ -z "$snap" ] || return 0
    snap=0
    [ -f "$target" ] || return 0
    snap=1
    jq_fields "$target" \
      s_summary_at r '.summaryAt // 0' 0 \
      s_last_summary r '.lastSummary // .summary // empty' '' \
      s_prompt r '.prompt // empty' '' \
      s_question r '.question // empty' '' \
      s_turn_at r '.turnAt // 0' 0 \
      s_user_input_at r '.userInputAt // 0' 0 \
      s_human_at r '.humanAt // 0' 0 \
      s_human_first r 'if .humanFirst == true then "true" else "false" end' false \
      s_branch r '.branch // empty' '' \
      s_pr_url r '.pr_url // empty' '' \
      s_turn_from r '.turnFrom // empty' '' \
      s_quiet r 'if .quiet == true then "true" else "false" end' false \
      s_state r '.state // empty' '' \
      s_choices c '.choices // empty' '' \
      s_turn_asked r 'if .turnAsked == true then "true" else "false" end' false \
      s_loud_at r '.loudAt // 0' 0 \
      s_asked_at r '.askedAt // 0' 0 \
      s_free_question r 'if .freeQuestion == true then "true" else "false" end' false \
      s_api_error r 'if .apiError == true then "true" else "false" end' false \
      s_fresh r 'if .fresh == true then "true" else "false" end' false \
      s_turn_command r '.turnCommand | strings' '' \
      s_cb_command r '.codeBlocksCommand | strings' '' \
      s_model r '.model | strings' ''
    case " $JF_SLOW " in *" s_choices "*) s_choices_fast=0 ;; *) s_choices_fast=1 ;; esac
  }

  # Сводка считается только там, где ответ уже дописан. На tool-start и
  # tool-done она бессмысленна (ход ещё идёт), а событий этих десятки на ход —
  # чтение хвоста транскрипта на каждое стоило бы дороже всего остального
  # хука вместе взятого. В остальное время прошлая сводка переносится как есть.
  #
  # Запрос человека — наоборот: на start он уже есть в stdin (поле `prompt`),
  # и его не стираем у работающей сессии — вопрос задан, пикер показывает его
  # под карточкой рядом с ответом. Из транскрипта достаём только если в stdin
  # пусто или файл ещё без поля (сессия стартовала до правки).
  local summary="" last_summary="" prompt="" summary_at=0 prev_at=0 rescan=0
  case "$event" in
    start)
      prompt="$in_prompt_norm"
      [ -n "$prompt" ] || prompt="$(prompt_from_transcript "$transcript")"
      ;;
    stop)
      # Конец хода: финальный ответ ещё дописывается, поэтому берётся из stdin,
      # а без него читается из транскрипта с ожиданием.
      if [ -n "$in_answer" ]; then
        summary="$(summarize_answer)"
      else
        summary="$(summarize_after_turn "$transcript")"
      fi
      prompt="$(prompt_from_transcript "$transcript")"
      rescan=1
      ;;
    fail|attention)
      # fail — это StopFailure: прерывание или ошибка, финального ответа может
      # не быть вовсе, и ожидание там всякий раз выстаивалось бы впустую.
      # attention приходит через минуту после конца хода, там давно всё на месте.
      summary="$(summarize_transcript "$transcript")"
      prompt="$(prompt_from_transcript "$transcript")"
      rescan=1
      ;;
    tool-start | tool-done)
      # Ход бывает длиной в час: цикл /do, фоновый агент, ветка субагентов. Всё
      # это время stop не приходит, и сводка стоит на позапрошлом ответе, хотя
      # в транскрипт уже легли новые. Замерено на сессии shared: в списке
      # висела строка часовой давности, пока агент писал каждые полминуты.
      #
      # Отсюда срок годности вместо «только на stop». Событий этих десятки на
      # ход, но чтение хвоста — одно в SUMMARY_TTL на сессию, а не одно на
      # событие: ровно то, ради чего сводку сюда изначально не пускали.
      load_snap
      if [ "$snap" = 1 ]; then
        prev_at="$s_summary_at"
        case "$prev_at" in '' | *[!0-9]*) prev_at=0 ;; esac
      fi
      summary_at="$prev_at"
      if [ "$((now - prev_at))" -ge "$SUMMARY_TTL" ]; then
        summary="$(summarize_transcript "$transcript")"
        # Отметка ставится за попытку, а не за удачу. Пустой хвост бывает — и
        # без этого он читался бы заново на каждое следующее событие, то есть
        # ровно там, где сроку годности и место.
        summary_at="$now"
        rescan=1
      fi
      ;;
  esac
  load_snap
  if [ -n "$summary" ]; then
    summary_at="$now"
  elif [ "$snap" = 1 ]; then
    summary="$s_last_summary"
  fi
  if [ -z "$prompt" ] && [ "$snap" = 1 ]; then
    prompt="$s_prompt"
  fi

  # Вопрос, на котором сессия стоит. Берётся из аргументов AskUserQuestion на
  # PreToolUse: это самый ранний и самый дешёвый источник — stdin уже в руках,
  # транскрипт читать не нужно. Уведомление Notification для этого не годится:
  # приходит с общей фразой «Claude needs your permission» и о чём спросили не
  # сообщает.
  #
  # Источник этот не единственный. Прежде здесь стояло, что запись с вызовом
  # ложится в транскрипт не раньше ответа человека, — это неверно: 2026-08-21
  # снято живьём на ждущей сессии (2.1.234), последняя запись файла несла
  # tool_use AskUserQuestion с полным input — все вопросы, заголовки и
  # варианты. Отвеченные вызовы несут input во всех просмотренных транскриптах,
  # с 2.1.159; что запись есть и пока вызов открыт, держится на том одном
  # наблюдении. Этой дорогой — хвостом транскрипта — вопрос берёт ccfzf на
  # машинах без хуков (tail_facts).
  #
  # Без него строка ждущей сессии показывала прошлый ответ. У сессии shared это
  # была голая ссылка на PR: агент ответил ею на «какой адрес pr?», а следующим
  # ходом задал вопрос — и в списке осталась ссылка, хотя сессия стояла с
  # вопросом на экране.
  #
  # Живёт ровно между началом и концом вызова: на ответ (tool-done той же
  # команды), на новый промпт и на конец хода стирается. Иначе следующий запрос
  # разрешения — у него состояние такое же, `question`, — показал бы вопрос,
  # на который давно ответили.
  local question=""
  local tool_name=""
  tool_name="$in_tool_name"
  case "$event" in
    start | stop | fail) ;;
    tool-start)
      if [ "$tool_name" = "AskUserQuestion" ]; then
        question="$in_question_norm"
      elif [ "$snap" = 1 ]; then
        question="$s_question"
      fi
      ;;
    tool-done)
      if [ "$tool_name" != "AskUserQuestion" ] && [ "$snap" = 1 ]; then
        question="$s_question"
      fi
      ;;
    *)
      if [ "$snap" = 1 ]; then
        question="$s_question"
      fi
      ;;
  esac

  # Начало текущего хода. Двух других отметок для этого не хватает: `updated`
  # сдвигается каждым tool-*, и у работающей сессии возраст всегда «now», а
  # `started` из meta.json — возраст всей сессии, там и час, и сутки. Вопрос
  # «сколько уже работает эта команда» не отвечал никто.
  #
  # Ставится на start (UserPromptSubmit) и дальше только переносится: ход
  # кончается, но отметка остаётся жить до следующего промпта — по ней видно и
  # то, сколько последний ход занял. У сессий, поднятых до этой правки, поля
  # нет, там ноль, и показывающий откатывается на прежний возраст.
  #
  # UserPromptSubmit приходит не только от человека: отчёт субагента, доставшийся
  # простаивающей сессии, начинает новый ход и потому идёт тем же событием.
  # Замерено 2026-08-16 на сессии a973: человек спросил в 22:39, субагенты
  # отчитывались до 23:19, и отметка переезжала на каждый отчёт. Признак —
  # пустой `prompt` в stdin: у набранного человеком текст там есть всегда, а
  # у вставки поле пустое (потому же `prompt` ниже и берётся из транскрипта).
  # На всякий случай проверяется и сам текст: обёртка уведомления узнаётся
  # сразу, и на ней отметка тоже стоит на месте.
  local turn_at=0 raw_prompt=""
  raw_prompt="$in_prompt"
  case "$raw_prompt" in '<task-notification>'*) raw_prompt="" ;; esac
  if [ "$event" = "start" ] && [ -n "$raw_prompt" ]; then
    turn_at="$now"
  elif [ "$snap" = 1 ]; then
    turn_at="$s_turn_at"
    case "$turn_at" in '' | *[!0-9]*) turn_at=0 ;; esac
  fi

  # humanAt — последний промпт человека или своего head: от него ccfzf считает
  # «текущий ход» для строк субагентов. turnAt для этого не годится: его
  # сдвигает и ответ субагента (`[Subagent hand-back]`, turnFrom у него human).
  # Происхождение — сырое (`turn_origin`), а не turn_from, пониженный до
  # прошлого хода. turnFrom и turnAt этим не меняются.
  # humanFirst — этот humanAt поставил первый промпт сессии: его мог прислать
  # inbox, а не человек, поэтому присутствие по нему не считают (away.py).
  local user_input_at=0 human_at=0 human_first=false prev_human=0
  if [ "$snap" = 1 ]; then
    user_input_at="$s_user_input_at"
    case "$user_input_at" in '' | *[!0-9]*) user_input_at=0 ;; esac
    prev_human="$s_human_at"
    case "$prev_human" in '' | *[!0-9]*) prev_human=0 ;; esac
    human_first="$s_human_first"
  fi
  if [ "$event" = "start" ] && [ -n "$raw_prompt" ]; then
    case "${TURN_ORIGIN:-$(turn_origin)}" in
      head) human_at="$now" ;;
      human)
        if ! is_handback; then
          human_at="$now"
          # Продление сбрасывает только человек. Служебная точка может прийти
          # и после истечения срока строки-намерения из typed.jsonl.
          case "${raw_prompt#"${raw_prompt%%[![:space:]]*}"}" in
            . | /compact | '/compact '* | '[claude-wt mail '* | '[claude-wt wake '* | '[claude-wt bell-mail '*) ;;
            *) user_input_at="$now" ;;
          esac
        fi ;;
    esac
  fi
  if [ "$human_at" = 0 ]; then
    human_at="$prev_human"
  elif [ "$prev_human" = 0 ]; then
    human_first=true
  else
    human_first=false
  fi
  [ "$human_first" = true ] || human_first=false

  # Ветка и PR стоят столько же, сколько чтение хвоста, поэтому считаются ровно
  # там, где хвост уже прочитан. В остальное время переносятся из прошлой
  # записи — как сводка.
  local branch="" pr_url="" found_pr="" repo="" found_repo=""
  if [ "$rescan" = "1" ]; then
    branch="$(git_branch "$cwd")"
    found_pr="$(pr_from_transcript "$transcript" "$in_answer")"
    if [ -n "$found_pr" ]; then
      repo="$(git_repo "$cwd")"
      # Ссылка идёт в карту и в состояние только если её репозиторий и есть
      # репозиторий проекта. Пустой $repo (origin не github или его вовсе
      # нет) тоже отбрасывает ссылку молча — «не знаем» здесь не «наш».
      found_repo="$(pr_repo "$found_pr")"
      [ -n "$repo" ] && [ "$found_repo" = "$repo" ] || found_pr=""
    fi
    pr_url="$found_pr"
    case "$branch" in
      main | master)
        # Свою ссылку, ушедшую из хвоста, держит прошлая запись этой же сессии.
        if [ -z "$pr_url" ] && [ "$snap" = 1 ]; then pr_url="$s_pr_url"; fi
        ;;
      *)
        if [ -n "$found_pr" ] && [ -n "$branch" ]; then pr_map_put "$cwd#$branch" "$found_pr" "$now"; fi
        [ -n "$pr_url" ] || pr_url="$(pr_map_get "$cwd#$branch")"
        ;;
    esac
  elif [ "$snap" = 1 ]; then
    branch="$s_branch"
    pr_url="$s_pr_url"
  fi

  # Полей два, потому что вопросов тоже два.
  #
  # `summary` отвечает «что сессия говорит сейчас», и у работающей сессии
  # честный ответ — ничего: последний дописанный ответ относится к прошлому
  # ходу, а показывать его как текущий значит врать. `lastSummary` отвечает
  # «на чём она остановилась в прошлый раз» и не стирается никогда.
  last_summary="$summary"
  [ "$state" = "active" ] && summary=""

  # Деньги и контекст приходят не в хук, а в статуслайн: в stdin хука таких
  # полей нет вовсе. Их перехватывает claude-wt-statusline.sh и кладёт рядом,
  # отсюда они переезжают в состояние — чтобы у читателя на Windows остался
  # один файл на сессию, а не два.
  #
  # Модель (`model`, сырой model.id) — оттуда же. Нет её в status.json (файл
  # старого статуслайна, сбой чтения) — переносится прошлая из state.json:
  # запись собирается заново на каждом событии, и одно пустое чтение стёрло бы
  # букву модели у карточки до следующей перерисовки статуслайна.
  local cost_usd=0 context_pct=0 context_tokens=0 compact_pct=0 model="" status_file="$state_dir/$session_id.status.json"
  if [ -f "$status_file" ]; then
    jq_fields "$status_file" \
      cost_usd r '.costUsd // 0' 0 \
      context_pct r '.contextPct // 0' 0 \
      context_tokens r '.contextTokens // 0' 0 \
      compact_pct r '.compactPct // 0' 0 \
      model r '.model | strings' ''
  fi
  [ -n "$model" ] || model="${s_model:-}"
  # --argjson роняет всю запись на нечисловом значении, а состояние важнее
  # цифр: сомнительное превращается в ноль, то есть «данных нет».
  case "$cost_usd" in '' | *[!0-9]*) cost_usd=0 ;; esac
  case "$context_pct" in '' | *[!0-9]*) context_pct=0 ;; esac
  case "$context_tokens" in '' | *[!0-9]*) context_tokens=0 ;; esac
  case "$compact_pct" in '' | *[!0-9]*) compact_pct=0 ;; esac

  # `turnFrom` — кто начал текущий ход (turn_origin), ставится на start и
  # держится до следующего start. `quiet` — тихий конец хода (quiet_verdict):
  # считают его вызывающие на stop и на idle-уведомлении и передают через
  # QUIET; start сбрасывает в false, прочие события переносят прежнее — так
  # оно переживает и Pre/PostCompact вместе с состоянием.
  #
  # Start посреди хода (промпт субагента, вставка в идущий ход) не понижает
  # human/head: иначе ход, начатый человеком, стал бы кандидатом в quiet
  # (решение head 26.11).
  local turn_from="" quiet="false" prev_from="" prev_quiet="false" prev_state=""
  if [ "$snap" = 1 ]; then
    prev_from="$s_turn_from"
    prev_quiet="$s_quiet"
    prev_state="$s_state"
  fi
  if [ "$event" = "start" ]; then
    turn_from="${TURN_ORIGIN:-$(turn_origin)}"
    if [ "$prev_state" = "active" ]; then
      case "$prev_from:$turn_from" in
        human:human | human:head | head:human | head:head) ;;
        human:* | head:*) turn_from="$prev_from" ;;
      esac
    fi
    quiet=false
    # Итоговое происхождение — для divergence_log: файл вопросов он забирает
    # тогда же, когда здесь стирается `choices`.
    START_TURN_FROM="$turn_from"
  else
    turn_from="$prev_from"
    quiet="${QUIET:-$prev_quiet}"
  fi
  [ "$quiet" = "true" ] || quiet=false

  # Вопросы последнего ответа для кнопок доски. Сбой их стирает, простой и
  # сжатие переносят: ответа они не меняют.
  #
  # Ход решает тот, кто его начал. Человек и свой head сами отвечают на
  # вопросы: их start стирает прежние, а stop оставляет только вопросы своего
  # ответа. Ход извне (уведомление харнесса, сосед, ребёнок, отчёт субагента)
  # серию не рвёт: start переносит прежние, stop заменяет их только новыми
  # вопросами. Иначе ответ «жду ответ на вопросы выше» на idle-уведомление
  # гасил кнопки, а вопросы на экране оставались неотвеченными (решение Стаса
  # 02.12). `id` тот же, и менеджер продолжает серию с того же шага; узнаёт
  # ответ он по `marks` на экране, так что ушедшие за экран вопросы печатать
  # не станет. Длина ответа извне не важна.
  #
  # Тихий ход извне (`quiet` на stop: агент объявил `wait set --kind external`)
  # вопросы не переносит, а стирает (решение Стаса 09.12, меняет 02.12): тихий
  # ход значит «от человека ничего не нужно». Иначе сессия с висящим вопросом,
  # кончившая ход тихо, оставалась с флагом вопроса, и пикер с `includeSeen`
  # показывал её первой в ждущих (toggl-autocomplete-head, 09.12). Новые
  # вопросы этого же ответа остаются. Исключение - `--ask "-"`: так head-session
  # кончает ход без действия на notice от закрытой сессии, а вопрос Стасу мог
  # остаться открытым. Тихий без объявления (работает потомок) переносит: агент
  # не говорил, что от Стаса ничего не нужно, а вопрос ему мог остаться открытым.
  # `carry` - переносит ли ход прежние вопросы.
  #
  # Нет текста или разбор упал (пустой вывод, а не `null`) — неизвестно, были ли
  # новые вопросы: тогда null и в ходе извне.
  #
  # --argjson роняет всю запись на кривом значении, поэтому сюда проходит
  # ровно один объект, а всё остальное — null. Слишком длинный — тоже null:
  # аргумент команды не бывает больше 128 КБ.
  #
  # Проверка «ровно один объект» - jq-ом только для того, что пришло со
  # стороны: вывод choices.py и прошлое значение, прочитанное прежним вызовом.
  # Снимок (jq_fields) уже отдал `.choices` одним компактным значением, и
  # объект в нём узнаётся по первой `{`; повторный jq дал бы ту же строку.
  local choices="" external=false prev_choices="" prev_checked=0 checked=0
  local parsed="" new_free=false from_parse=false
  local asked_file="$state_dir/$session_id.asked.json"
  case "$turn_from" in notice | peer | child | wrapper | subagent) external=true ;; esac
  local carry="$external"
  if [ "$event" = stop ] && [ "$external" = true ] && [ "$quiet" = true ] \
      && [ "$(jq -r 'if .kind == "external" and .ask != "-" then "drop" else empty end' \
           "$state_dir/$session_id.wait.json" 2>/dev/null || true)" = drop ]; then
    carry=false
  fi
  if [ "$snap" = 1 ]; then
    prev_choices="$s_choices"
    prev_checked="$s_choices_fast"
  fi
  case "$event" in
    stop)
      # Вторая строка `true`/`false` — от --free; без неё вывод весь — choices,
      # и кривой (два значения и прочее) отсеивается ниже, как раньше.
      parsed="$(choices_from_answer "$asked_file.new")"
      case "$parsed" in
        *$'\n'true) choices="${parsed%$'\n'true}"; new_free=true ;;
        *$'\n'false) choices="${parsed%$'\n'false}" ;;
        *) choices="$parsed" ;;
      esac
      from_parse=true
      if [ "$choices" = "null" ] && [ "$carry" = true ]; then
        choices="$prev_choices"; checked="$prev_checked"; from_parse=false
      fi
      ;;
    start) [ "$external" = true ] && { choices="$prev_choices"; checked="$prev_checked"; } ;;
    fail) ;;
    *) choices="$prev_choices"; checked="$prev_checked" ;;
  esac
  if [ "$checked" = 1 ]; then
    case "$choices" in '{'*) ;; *) choices=null ;; esac
  else
    case "$choices" in
      '' | null) choices=null ;;
      *) choices="$(jq -cs 'if length == 1 and (.[0] | type) == "object" then .[0] else null end' \
           <<<"$choices" 2>/dev/null || true)" ;;
    esac
  fi
  [ -n "$choices" ] && [ "${#choices}" -le 32768 ] || choices=null

  # `<id>.asked.json` — те же вопросы целиком (текст, варианты, рекомендованный)
  # для журнала расхождений (divergence_log). Живёт ровно вместе с `choices`:
  # файл есть тогда и только тогда, когда итоговое `choices` не null, и `id` у
  # них один. choices.py пишет его рядом (`.new`), а на место его ставит
  # только итог: хук бывает сам обнуляет вывод разбора (кривой, длинный).
  # Ход извне без новых вопросов файл не трогает, как и `choices`. На start
  # человека или head `choices` стирается, а файл забирает divergence_log
  # после записи состояния: ему нужны вопросы, на которые отвечают.
  # Проверка — встроенным `[`: на обычном событии без файла ни одного процесса.
  if [ "$event" = stop ]; then
    if [ "$from_parse" = true ] && [ "$choices" != null ]; then
      if [ -f "$asked_file.new" ]; then
        mv -f "$asked_file.new" "$asked_file" 2>/dev/null || rm -f "$asked_file" 2>/dev/null || true
      elif [ -e "$asked_file" ]; then
        rm -f "$asked_file" 2>/dev/null || true  # старый разбор без файла: id был бы чужой
      fi
    fi
    [ -e "$asked_file.new" ] && { rm -f "$asked_file.new" 2>/dev/null || true; }
  fi
  if [ "$event" != start ] && [ "$choices" = null ] && [ -e "$asked_file" ]; then
    rm -f "$asked_file" 2>/dev/null || true
  fi
  # До записи state.json: кто увидел `review`, историю уже находит.
  [ "$event" = stop ] && { answers_history "$turn_at" || true; }

  # `freeQuestion` — ответ, которым кончился ход, спрашивает без вариантов:
  # `choices` нет, а последний абзац кончается вопросом (free_question в
  # choices.py, правило и цифры по истории — там). Живёт по правилам
  # `choices`: stop человека или head ставит его по своему ответу, ход извне
  # вопрос не снимает (ответ «принял» на уведомление вопроса на экране не
  # отменяет), кроме тихого (`carry`, см. выше), start человека и head и fail
  # снимают, прочее переносит. При `choices` всегда false: вопросы с
  # вариантами — их кнопки.
  local free_question=false prev_free=false
  [ "$snap" = 1 ] && prev_free="$s_free_question"
  case "$event" in
    stop)
      if [ "$new_free" = true ]; then free_question=true
      elif [ "$carry" = true ]; then free_question="$prev_free"; fi
      ;;
    start) [ "$external" = true ] && free_question="$prev_free" ;;
    fail) ;;
    *) free_question="$prev_free" ;;
  esac
  [ "$choices" = null ] && [ "$free_question" = true ] || free_question=false

  # Тихо кончать отложенный ход (quiet_verdict) нельзя, если ответ спрашивает: вопрос надо услышать.
  # Упавший разбор - неизвестно, есть ли вопрос, и это тоже «громко».
  if [ "$event" = stop ] && [ "$quiet" = true ] \
      && { [ "$new_free" = true ] || { [ "$from_parse" = true ] && [ "$choices" != null ]; } \
           || { [ -n "$in_answer" ] && [ -z "$parsed" ]; }; } && snooze_requested; then
    quiet=false
  fi

  # Статус задачи и метка «что делать человеку» (task_status_auto). Метку спрашивают, только если ход
  # иначе был бы громким; она ставит лишь quiet=true - `carry` уже посчитан, прежние вопросы остаются.
  # Пустой `parsed` - разбор не отработал: есть ли в ответе вопрос, неизвестно.
  if [ "$event" = stop ]; then
    local why=""
    if [ "$quiet" = true ]; then why=quiet
    elif [ -z "$parsed" ] || [ "$new_free" = true ] || { [ "$from_parse" = true ] && [ "$choices" != null ]; }; then why=question
    elif [ -e "$state_dir/$session_id.marked" ]; then why=mark
    elif [ -f "$state_dir/$session_id.wait.json" ]; then why=wait
    elif [[ $in_answer == *'```'* ]]; then why=code
    fi
    if task_status_auto "$why"; then quiet=true; fi
  fi

  # `apiError` — ход оборвался ошибкой API: StopFailure (`fail`) приходит
  # ровно на неё — перегрузка, обрыв связи, исчерпанный лимит, истёкший вход.
  # В транскрипте такой ответ помечен `isApiErrorMessage: true` (модель
  # `<synthetic>`), но на fail его в файле может ещё не быть, а событие уже
  # всё сказало. Снимают новый промпт (start любого происхождения) и
  # нормальный конец хода (stop); остальное переносит.
  local api_error=false
  case "$event" in
    fail) api_error=true ;;
    start | stop) ;;
    *) [ "$snap" = 1 ] && api_error="$s_api_error" ;;
  esac
  [ "$api_error" = true ] || api_error=false

  # `fresh` — чистая сессия: после старта, /clear или ручного /compact не было
  # ни одного хода человека или своего head. Ставят его вызывающие через
  # FRESH: SessionStart новой сессии (событие `session`) и PostCompact
  # ручного /compact над законченной сессией. Снимает start с итоговым
  # turnFrom human или head (вставка в идущий ход его не понижает, см. выше);
  # ходы извне, инструменты и конец хода переносят: уведомление или отчёт
  # субагента не делают сессию занятой. Автосжатие посреди хода и автокомпакт
  # пикера чистой сессию не делают — их PostCompact FRESH не передаёт.
  local fresh=false
  if [ -n "${FRESH:-}" ]; then
    fresh="$FRESH"
  elif [ "$event" = "start" ] && { [ "$turn_from" = human ] || [ "$turn_from" = head ]; }; then
    fresh=false
  elif [ "$snap" = 1 ]; then
    fresh="$s_fresh"
  fi
  [ "$fresh" = true ] || fresh=false
  # Фаза учёта slash-команд (dock-skills) — чистота до этого промпта.
  FRESH_BEFORE=false
  [ "$snap" = 1 ] && [ "$s_fresh" = true ] && FRESH_BEFORE=true

  # `turnAsked` — в этом ходе был вопрос человеку: запрос разрешения или
  # вопрос (attention, кроме простоя) либо вызов AskUserQuestion. Ставится
  # там же, держится до следующего start (через compact тоже — переносом).
  # Только для сведения: на quiet не влияет (решение Стаса 26.11, вопрос уже
  # отвечен — конец хода судится общим правилом).
  local turn_asked=false
  if [ "$event" != "start" ] && [ "$snap" = 1 ]; then
    turn_asked="$s_turn_asked"
  fi
  [ "$state" = "question" ] && turn_asked=true
  [ "$event" = "tool-start" ] && [ "$tool_name" = "AskUserQuestion" ] && turn_asked=true
  [ "$turn_asked" = "true" ] || turn_asked=false

  # `loudAt` — `updated` последнего законченного не тихого хода: stop, fail и
  # idle-уведомление с quiet=false ставят его равным отметке этой записи,
  # остальное (тихий конец, start, tool-*, compact) переносит прежнее.
  # Менеджер глушит мигание у quiet, только если окно смотрели после loudAt:
  # непрочитанный итог не гаснет от следующего тихого хода (решение head 26.11).
  local loud_at=0
  if [ "$snap" = 1 ]; then
    loud_at="$s_loud_at"
    case "$loud_at" in '' | *[!0-9]*) loud_at=0 ;; esac
  fi
  case "$event:$state" in
    stop:* | fail:* | attention:idle) [ "$quiet" = "true" ] || loud_at="$stamp" ;;
  esac

  # `askedAt` — последний НОВЫЙ вопрос к человеку: запрос разрешения или вопрос (переход в `question`; за
  # открытым AskUserQuestion уведомление того же вопроса), вызов AskUserQuestion, конец хода с разобранными в
  # этом ответе choices или freeQuestion. Перенос старого вопроса, idle-уведомление и compact не двигают.
  local asked_at=0
  if [ "$snap" = 1 ]; then
    asked_at="$s_asked_at"
    case "$asked_at" in '' | *[!0-9]*) asked_at=0 ;; esac
  fi
  case "$event" in
    attention) [ "$state" = question ] && [ "$prev_state" != question ] && [ -z "${s_question:-}" ] && asked_at="$now" ;;
    tool-start) [ "$tool_name" = AskUserQuestion ] && asked_at="$now" ;;
    stop) { [ "$new_free" = true ] || { [ "$from_parse" = true ] && [ "$choices" != null ]; }; } && asked_at="$now" ;;
  esac

  # `mailAt` — приход последнего письма извне, отметка шины `<id>.mail.json` (claude.mjs, mail).
  local mail_at=0 mail_line=""
  { read -r mail_line <"$state_dir/$session_id.mail.json"; } 2>/dev/null || true
  [[ $mail_line =~ \"at\":[[:space:]]*([0-9]+) ]] && mail_at="${BASH_REMATCH[1]}"

  # `codeBlocks` — блоки кода ответа, которым кончился ход (codeblocks.py):
  # клавиша доски «копир.» и «compact →» берут последний.
  #
  # Ход человека или своего head: start пишет `[]`, stop ставит блоки своего
  # ответа (нет блоков — `[]`). Ход извне (notice, peer, child, wrapper,
  # subagent): start переносит; stop с блоками в ответе пишет их, без блоков —
  # переносит прежние. Оба случая из жизни head-сессии: ответы человеку она
  # чаще всего пишет в ходах, начатых отчётом ребёнка, и блок такого ответа
  # нужен на клавише; а «Принял» на отчёт между /sdd-compact и нажатием
  # клавиши не должен её гасить (решения coord 04.12). Инструменты, простой,
  # запрос разрешения и сбой переносят. Сжатие в обе стороны пишет `[]`: у
  # /compact нет UserPromptSubmit, и без этого PostCompact вернул бы блоки
  # прошлого хода. Только в state.json: в --state и дамп ccfzf поле не идёт
  # (пикер опрашивает его раз в секунду).
  #
  # `turnCommand` — slash-команда промпта, которым человек или свой head начал
  # ход (command_program; не slash — `""`). Ставит его start человека или
  # head, остальное переносит: на stop промпта в stdin нет, а `prompt` к тому
  # времени уже может быть текстом хода извне. Служебное — из него stop берёт
  # `codeBlocksCommand`: команду хода, поставившего `codeBlocks`. Тот живёт
  # ровно вместе с блоками: пишутся блоки — пишется и он (команда хода
  # человека или head при непустых блоках, иначе `""`; у хода извне команды
  # нет), переносятся — переносится. Так клавиша `compact →` узнаёт ответ
  # /sdd-compact и после отчёта ребёнка.
  local cb_mode=keep cb_file="/dev/null" cb_has=0
  local turn_command="" cb_command=""
  if [ "$snap" = 1 ]; then turn_command="$s_turn_command"; cb_command="$s_cb_command"; fi
  case "$event" in
    start)
      if [ "$external" != true ]; then
        cb_mode=none; turn_command="$in_command"
      fi
      ;;
    stop)
      cb_file="$target.cb.$$"
      code_blocks_from_answer "$cb_file"
      if [ -f "$cb_file" ]; then
        if [ "$(head -c 2 "$cb_file" 2>/dev/null)" != "[]" ] \
           && [ "$(jq -r 'if type == "array" and length > 0 then 1 else 0 end' "$cb_file" 2>/dev/null)" = 1 ]; then
          cb_has=1
        fi
      fi
      if [ "$cb_has" = 1 ]; then
        cb_mode=new
        if [ "$external" = true ]; then cb_command=""; else cb_command="$turn_command"; fi
      elif [ "$external" != true ]; then
        cb_mode=none
      fi
      ;;
    compact) cb_mode=none ;;
    session) cb_mode=none; turn_command="" ;;
  esac
  if [ "$cb_mode" = keep ]; then
    [ -f "$target" ] && cb_file="$target" || cb_mode=none
  fi
  [ "$cb_mode" = none ] && cb_command=""

  if jq -nc \
      --arg id "$session_id" \
      --arg state "$state" \
      --arg event "$event" \
      --arg message "$message" \
      --arg summary "$summary" \
      --arg last_summary "$last_summary" \
      --arg prompt "$prompt" \
      --arg question "$question" \
      --arg branch "$branch" \
      --arg pr_url "$pr_url" \
      --arg transcript "$transcript" \
      --arg cwd "$cwd" \
      --argjson cost_usd "$cost_usd" \
      --argjson context_pct "$context_pct" \
      --argjson context_tokens "$context_tokens" \
      --argjson compact_pct "$compact_pct" \
      --arg model "$model" \
      --argjson summary_at "$summary_at" \
      --argjson turn_at "$turn_at" \
      --argjson user_input_at "$user_input_at" --argjson human_at "$human_at" \
      --argjson human_first "$human_first" \
      --argjson updated "$stamp" \
      --arg turn_from "$turn_from" \
      --argjson quiet "$quiet" \
      --argjson loud_at "$loud_at" \
      --argjson asked_at "$asked_at" \
      --argjson mail_at "$mail_at" \
      --argjson turn_asked "$turn_asked" \
      --argjson choices "$choices" \
      --argjson free_question "$free_question" \
      --argjson api_error "$api_error" \
      --argjson fresh "$fresh" \
      --arg cb_mode "$cb_mode" \
      --arg turn_command "$turn_command" \
      --arg cb_command "$cb_command" \
      --rawfile cb_raw "$cb_file" \
      '(if $cb_mode == "new" then (try ($cb_raw | fromjson) catch [])
        elif $cb_mode == "keep" then (try ($cb_raw | fromjson | .codeBlocks) catch [])
        else [] end
        | if type == "array" then . else [] end) as $code_blocks
       | {sessionId: $id, state: $state, event: $event, message: $message,
        summary: $summary, lastSummary: $last_summary, summaryAt: $summary_at,
        turnAt: $turn_at, humanAt: $human_at, userInputAt: $user_input_at, humanFirst: $human_first, turnFrom: $turn_from, quiet: $quiet,
        loudAt: $loud_at, turnAsked: $turn_asked, askedAt: $asked_at, mailAt: $mail_at,
        prompt: $prompt, question: $question, choices: $choices,
        freeQuestion: $free_question, apiError: $api_error, fresh: $fresh,
        codeBlocks: $code_blocks, codeBlocksCommand: $cb_command,
        turnCommand: $turn_command,
        branch: $branch, pr_url: $pr_url,
        costUsd: $cost_usd, contextPct: $context_pct,
        contextTokens: $context_tokens, compactPct: $compact_pct,
        transcript: $transcript, cwd: $cwd, updated: $updated}
       # Модель и её семейство — только непустые (карточка без поля букву не
       # рисует). Семейство — слово после `claude-`: opus, sonnet, haiku, fable
       # или любое другое; то же правило — model_family в ccfzf.
       | if $model == "" then . else .model = $model
         | ((first($model | capture("^claude-(?<f>[A-Za-z]+)-") | .f) // "") | ascii_downcase) as $fam
         | if $fam == "" then . else .modelFamily = $fam end end' \
      >"$tmp" 2>/dev/null; then
    # Проверка перед самым mv: Notification пишет параллельно событиям субагента.
    if [ -n "$in_agent_id" ] && { [ "$event" = tool-start ] || [ "$event" = tool-done ]; } && permission_waits; then
      HELD=1
      rm -f "$tmp" 2>/dev/null || true
    else
      mv -f "$tmp" "$target" 2>/dev/null || rm -f "$tmp" 2>/dev/null || true
    fi
  else
    rm -f "$tmp" 2>/dev/null || true
  fi
  [ "$event" = stop ] && rm -f "$target.cb.$$" 2>/dev/null || true
  # Отметку «ход с письмом», забранную stop-ом, гасит записанный конец хода.
  [ "$event" = stop ] && [ -e "$state_dir/$session_id.mailturn" ] &&
    { rm -f -- "$state_dir/$session_id.mailturn" 2>/dev/null || true; }
  return 0
}

# Файлы закрытых сессий никто не удаляет, а каталог читается целиком. Чистка
# висит на start: событие редкое (одно на промпт), в отличие от tool-*.
prune_state() {
  [ -d "$state_dir" ] || return 0
  # Карта «ветка → PR» и списки скиллов доски (dock-skills.json) из чистки
  # исключены. Про карту: это не состояние закрытой сессии, а
  # общий кэш, и его возраст ни о чём не говорит. Ветка, чей PR не называли
  # неделю, теряла бы метку молча, и вернуть её было бы некому: агент второй раз
  # ту же ссылку не произносит.
  #
  # Считается сессиями, а не файлами, и это не аккуратности ради. У сессии их
  # три, и пишут их разные хуки с разной частотой: state.json — этот, на
  # событиях агента; status.json — статуслайн, по таймеру, пока открыт
  # терминал. Открытая и молчащая неделю сессия теряла из-за этого ровно
  # state.json: он старше недели, а status.json чистку переживал, потому что
  # его всё это время переписывали. Дальше ccfzf (agent_of) на осиротевшем
  # status.json откатывался на его отметку времени и выдавал пульс статуслайна
  # за активность агента — сессия, молчащая с 1 августа, 13-го стояла первой в
  # сортировке `recent` с возрастом в секунду.
  #
  # Поэтому уходит вся тройка сразу или не уходит ничего: сессия жива, пока
  # хоть один её файл моложе недели. `! -mtime +7` — точное дополнение к
  # `-mtime +7`, а не `-mtime -7`: между ними сутки, за которые файлы не
  # попадают ни туда, ни сюда, и тройка снова разъехалась бы на день.
  local alive
  alive="$(find "$state_dir" -maxdepth 1 -name '*.json' ! -name 'prs.json' ! -name 'dock-skills.json' \
             ! -mtime +7 2>/dev/null | sed -e 's#.*/##' -e 's#\.[^.]*\.json$##' \
           | sort -u)" || true
  find "$state_dir" -maxdepth 1 -name '*.json' ! -name 'prs.json' ! -name 'dock-skills.json' \
       -mtime +7 2>/dev/null | while IFS= read -r f; do
    sid="${f##*/}"
    sid="${sid%.*.json}"
    printf '%s\n' "$alive" | grep -qxF -- "$sid" || rm -f -- "$f" 2>/dev/null || true
  done
  # Метки убитых сессий: снять их было уже некому.
  find "$state_dir" -maxdepth 1 \( -name '*.toolpending' -o -name '*.mailin' -o -name '*.mailturn' \
       -o -name '*.tgsent' -o -name '*.tgsending' -o -name '*.tgops' \) \
       -mtime +7 -delete 2>/dev/null || true
  # Временные `<цель>.json.<pid>` и `<id>.tgsent.<pid>` хуков, убитых до `mv`.
  find "$state_dir" -maxdepth 1 \( -name '*.json.[0-9]*' -o -name '*.tgsent.[0-9]*' \) -mtime +7 -delete 2>/dev/null || true
  return 0
}

# Ожидание, объявленное агентом (`claude-wt wait set`, файл `<id>.wait.json`),
# снимает ответ на него: промпт человека или сообщение своего head (turnFrom
# human / head, см. turn_origin ниже). Отчёт субагента, сообщение чужой сессии
# или потомка и прочие вставки харнесса — не ответ.
#
# Просьбу отложить сессию (`<id>.snooze.json`) снимает только человек: пикер,
# поднявшийся после его промпта, не должен применить старую.
wait_clear_on_prompt() {
  local sid file snooze origin
  sid="$in_session_id"
  [ -n "$sid" ] || return 0
  file="$state_dir/$sid.wait.json"
  snooze="$state_dir/$sid.snooze.json"
  [ -f "$file" ] || [ -f "$snooze" ] || return 0
  origin="${TURN_ORIGIN:-$(turn_origin)}"
  case "$origin" in
    human | head) rm -f -- "$file" 2>/dev/null || true ;;
  esac
  [ "$origin" = human ] && ! is_handback && { rm -f -- "$snooze" 2>/dev/null || true; }
  return 0
}

# Просьба отложиться (`claude-wt session snooze`), оставленная в этом ходе и ещё не истёкшая.
snooze_requested() {
  local file="$state_dir/$in_session_id.snooze.json"
  [ -f "$file" ] || return 1
  jq -e --slurpfile s "$state_dir/$in_session_id.state.json" \
    '.turnOver != true and (.until | type) == "number" and .until > now
     and (.at | type) == "number" and .at >= ($s[0].turnAt // 0)' "$file" >/dev/null 2>&1
}

# Просьба принадлежит ходу, в котором оставлена. Следующий ход не всегда двигает `turnAt`: отчёт
# фоновой задачи (`<task-notification>`), а пробуждение письмом (asyncRewake) не шлёт UserPromptSubmit
# вовсе. Без пометки такой ход кончился бы тихо и прождал бы до срока. Признак - событие главного
# потока после уже конченного хода (review, idle): вставка в идущий ход и возврат stop своими
# проверками (они состояние не пишут) не в счёт. Зовётся до записи: прошлое состояние ещё на месте.
snooze_turn_over() {
  local file="$state_dir/$in_session_id.snooze.json" prev tmp
  [ -f "$file" ] && [ -z "$in_agent_id" ] || return 0
  prev="$(prev_state "$in_session_id")"
  case "${prev%% *}" in review | idle) ;; *) return 0 ;; esac
  tmp="$file.$$"
  if jq -c '.turnOver = true' "$file" >"$tmp" 2>/dev/null; then mv -f -- "$tmp" "$file"; else rm -f -- "$tmp"; fi
}

# Учёт slash-команд для выученных списков доски (dock-skills.json, см.
# `ccfzf --dock-skills`): каждая команда промпта человека — строкой в журнал,
# с сырым cwd (проект считает ccfzf) и фазой: `start`, если сессия до этого
# промпта была чистой (`fresh`), иначе `done`. Только ход человека: head,
# соседи и харнесс скиллы за человека не выбирают. Команды ищутся по всему
# тексту, а не только в начале: «…\n/worklog» набирают хоткеем в конец поля.
# Тот же разбор, что dock_commands в ccfzf: `/home/x` и `a/b` — не команды.
#
# Строки дописываются одной записью (`>>`, меньше PIPE_BUF), пересчёт — в
# фоне, отвязанным от хука: submit его не ждёт.
dock_skills_log() {
  local log="${CCFZF_DOCK_SKILLS_LOG-$HOME/.ccfzf/dock-skills.jsonl}" lines phase=done ccfzf
  [ -n "$log" ] && [ "${TURN_ORIGIN:-}" = human ] && [ -n "$in_session_id" ] || return 0
  case "$in_prompt" in */*) ;; *) return 0 ;; esac
  [ "${FRESH_BEFORE:-false}" = true ] && phase=start
  lines="$(printf '%s' "$in_prompt" | jq -Rsc --arg sid "$in_session_id" --arg cwd "$in_cwd" \
      --arg phase "$phase" --argjson at "$(date +%s)" '
    [scan("(?:^|(?<=\\s))/([A-Za-z][\\w.:-]*)(?=[\\s,;!?)]|$)")] | .[] | .[0]
    | sub("[.:-]+$"; "") | select(length > 0)
    | {at: $at, sid: $sid, cwd: $cwd, cmd: ., phase: $phase}' 2>/dev/null || true)"
  [ -n "$lines" ] || return 0
  mkdir -p "$(dirname "$log")" 2>/dev/null || true
  printf '%s\n' "$lines" >>"$log" 2>/dev/null || return 0
  ccfzf="${CCFZF_BIN:-$(hook_dir)/../ccfzf}"
  [ -f "$ccfzf" ] || return 0
  (setsid bash "$ccfzf" --dock-skills </dev/null >/dev/null 2>&1 &) 2>/dev/null || true
  return 0
}

# `<id>.dialog.json` - вопросы AskUserQuestion с вариантами и текст хода, на
# котором сессия встала (dialog.py, docs/hooks.md «Dialog file»). Источник для
# кадра `dialog` менеджера и пикера: ни экран, ни `state.json` для этого не
# годятся. Файл вне state.json: тексты хода до 16 КБ раздули бы `ccfzf --state`,
# который опрашивают раз в секунды.
#
# На tool-start AskUserQuestion файл ложится сразу, из stdin, без `message`:
# текста хода в транскрипте на PreToolUse ещё нет (замерено 2026-12-09, claude
# 2.1.340 - он появляется через 0.3-0.8 с). Его дописывает догон (dialog.py
# chase), отвязанный от хука; хук его не ждёт. Живёт файл ровно как `question`:
# стирается на tool-done того же вызова, на start, stop и fail; новый вызов
# перезаписывает. Кривой tool_input файла не даёт и прежний стирает.
#
# Сбой молчит: вопрос на экране важнее файла.
dialog_write() {
  local sid="$in_session_id" file script
  [ "$event" = tool-start ] && [ "$in_tool_name" = AskUserQuestion ] && [ -n "$sid" ] || return 0
  [ -d "$state_dir" ] || return 0
  file="$state_dir/$sid.dialog.json"
  script="${DIALOG_PY:-$(hook_dir)/dialog.py}"
  printf '%s' "$input" | timeout 2 python3 -I "$script" write "$file" "$in_question_norm" 2>/dev/null || return 0
  [ -e "$file" ] && [ -n "$in_transcript" ] || return 0
  (printf '%s' "$input" | setsid python3 -I "$script" chase "$file" "$in_transcript" "$in_question_norm" \
     >/dev/null 2>&1 &) 2>/dev/null || true
  return 0
}

# Снять боковой файл сессии: dialog - start, stop, fail и tool-done самого
# AskUserQuestion; answer - start и stop с пустым ответом; attention - start.
# Проверка встроенным `[`: на обычном событии без файла ни одного процесса.
sidecar_clear() { # <dialog|answer|attention>
  local file="$state_dir/$in_session_id.$1.json"
  [ -n "$in_session_id" ] && [ -e "$file" ] || return 0
  rm -f -- "$file" 2>/dev/null || true
  return 0
}

# `<id>.answer.json` - `{text, at}`: полный текст ответа, которым кончился ход
# (`last_assistant_message`), для любого хода, не только с вопросами. Источник
# кадра `review` менеджера (готовая сессия без вопросов). Файл вне state.json:
# до 16 КБ раздули бы `ccfzf --state`, который опрашивают раз в секунды.
# `asked.json` («есть файл = есть вопросы», на нём кадр `choices`) не трогаем.
#
# `at` - секунды, тем же счётом, что `turnAt`: читатель держит файл свежим,
# только если `at >= turnAt` хода. Предел текста - 16 КБ UTF-8, как у `message`
# в asked.json (MESSAGE_MAX в choices.py); обрезанный кончается «…».
#
# Пишется до save_state на stop: кто увидел `review` в state.json, файл уже
# находит. Пустой ответ (ход кончился инструментом) файла не даёт и прежний
# стирает - иначе остался бы чужой. Сбой молчит: ход важнее файла.
answer_write() {
  local sid="$in_session_id" file at
  answer_at=""
  [ -n "$sid" ] || return 0
  file="$state_dir/$sid.answer.json"
  case "$in_answer" in
    *[![:space:]]*) ;;
    *) sidecar_clear answer; return 0 ;;
  esac
  [ -d "$state_dir" ] || mkdir -p "$state_dir" 2>/dev/null || return 0  # как save_state
  printf -v at '%(%s)T' -1
  answer_at="$at"  # им task_status_auto называет свой ответ
  # Текст - во временный файл и `--rawfile`: jq 1.7 портит многобайтные символы
  # на границах чтения из пайпа (-Rs, --rawfile /dev/stdin: U+FFFD каждые 4 КБ),
  # а аргументом он не пролезает дальше 128 КБ.
  # Обрезка: 16381 + «…» (3 байта) = 16384; срез по символам, потом добор до байт.
  if printf '%s' "$in_answer" >"$file.txt" 2>/dev/null \
    && jq -nc --rawfile t "$file.txt" --argjson at "$at" '
      def cap: if utf8bytelength <= 16384 then . else
        .[:16381] | until(utf8bytelength <= 16381; .[:-(((utf8bytelength - 16381) / 4) | ceil)]) + "…" end;
      {text: ($t | cap), at: $at}' >"$file.new" 2>/dev/null; then
    mv -f "$file.new" "$file" 2>/dev/null || true
  fi
  rm -f "$file.txt" "$file.new" 2>/dev/null || true
  return 0
}

# Длинную вставку Claude Code оборачивает в `<pasted_content id="X">…</pasted_content id="X">`.
# Обёртка в самом начале промпта — это ответ человека: PROMPT_BODY — промпт без её тегов.
# Вставка в середине — цитата, не трогаем. Только встроенные средства bash.
unwrap_paste() {
  local re='^[[:space:]]*<pasted_content id="([^"<>]*)">' open close rest
  PROMPT_BODY="$in_prompt"
  [[ "$in_prompt" =~ $re ]] || return 0
  open="${BASH_REMATCH[0]}"
  close="</pasted_content id=\"${BASH_REMATCH[1]}\">"
  rest="${in_prompt#"$open"}"
  # Замена, не `%%`/`#*`: те квадратичны — 26 с на вставке в 300 тыс. знаков.
  case "$rest" in *"$close"*) PROMPT_BODY="${rest/"$close"/}" ;; esac
}

# Журнал расхождений (divergence.py, docs/hooks.md «Divergence log»): ответ
# человека вида `1a 2c+` против рекомендованного варианта вопросов прошлого
# ответа. Вопросы — `<id>.asked.json` (его кладёт stop вместе с `choices`, см.
# save_state). Start человека или своего head забирает файл всегда, как и
# `choices`: человек — сначала пишет журнал, если промпт начинается с цифры;
# head отвечает за человека — без записи. Ход извне файл не трогает.
# Забирать ли — по итоговому turnFrom (save_state, START_TURN_FROM): вставка
# извне посреди хода человека считается его ходом и `choices` стирает. Писать
# ли — по самому промпту (TURN_ORIGIN): такую вставку набрал не человек.
#
# На обычном промпте — ни одного процесса: файл и цифра проверяются
# встроенными `[` и `[[`. Сбой журнала молчит: ход важнее строки.
divergence_log() {
  local sid="$in_session_id" asked log script
  [ -n "$sid" ] || return 0
  asked="$state_dir/$sid.asked.json"
  [ -e "$asked" ] || return 0
  case "${START_TURN_FROM:-${TURN_ORIGIN:-}}" in human | head) ;; *) return 0 ;; esac
  log="${CCFZF_DIVERGENCE_LOG-$HOME/.ccfzf/decisions/divergence.jsonl}"
  unwrap_paste
  if [ "$TURN_ORIGIN" = human ] && [ -n "$log" ] && [[ "$PROMPT_BODY" =~ ^[[:space:]]*[0-9] ]]; then
    script="${DIVERGENCE_PY:-$(hook_dir)/divergence.py}"
    printf '%s' "$PROMPT_BODY" | timeout 2 python3 -I "$script" --prompt-file - --asked "$asked" \
      --session "$sid" --cwd "$in_cwd" --log "$log" >/dev/null 2>&1 || true
  fi
  [ -e "$asked" ] && { rm -f -- "$asked" 2>/dev/null || true; }
  return 0
}

# Журнал решений (decisions.py, docs/hooks.md «Decisions journal»): вопросы
# вверх своему head, ответы head на них, вето Стаса. Сюда доходят только
# редкие события — всё прочее отсекается встроенными `[`, `case` и `[[`, без
# единого процесса. Сбой журнала молчит, stdout хука не трогает.

journal_run() { # <скрипт> <журнал> <команда> [аргументы]
  local script="$1" log="$2"
  shift 2
  timeout 2 python3 -I "$script" "$@" --session "$in_session_id" \
    --cwd "$in_cwd" --log "$log" --children "$children_dir" --heads "$heads_dir" \
    --sessions "$sessions_dir" >/dev/null 2>&1 || true
}

decisions_run() { journal_run "${DECISIONS_PY:-$(hook_dir)/decisions.py}" "$@"; }

# PostToolUse SendMessage с пронумерованными вопросами из сессии-ребёнка:
# decisions.py сам разберёт вопросы (choices.py --questions) и сверит
# адресата со своим head. Здесь — грубый отсев по сырому JSON: номер в начале
# строки текста (`\n1.`, `\n**1.**` — перевод строки в JSON экранирован — или
# первой строкой сообщения) и где-то после перевода строки вариант `a)`/`a.`/
# `a:`. Post, а не Pre: отказанный в разрешении вызов сообщения не отправил.
decisions_up() {
  local sid="$in_session_id" log
  [ "$in_tool_name" = SendMessage ] && [ -z "$in_agent_id" ] && [ -n "$sid" ] || return 0
  [ -e "$children_dir/$sid.json" ] || return 0
  case "$input" in
    *'\n'[0-9]* | *'\n**'[0-9]* | *'"message":"'[0-9]* | *'"message":"**'[0-9]* \
      | *'"message": "'[0-9]* | *'"message": "**'[0-9]*) ;;
    *) return 0 ;;
  esac
  case "$input" in *'\n'*a[.\):]*) ;; *) return 0 ;; esac
  log="$decisions_log"
  [ -n "$log" ] || return 0
  printf '%s' "$input" | decisions_run "$log" up
  return 0
}

# Start: ход своего head при ждущих вопросах (`up/<id>.json` рядом с
# журналом или `<id>.asked.json`) — его ответ; промпт человека «вето …» —
# вето. Зовётся до divergence_log: тот на ходе head забирает asked.json.
decisions_on_prompt() {
  local sid="$in_session_id" log raw dir
  [ -n "$sid" ] || return 0
  case "${TURN_ORIGIN:-}" in
    head)
      log="$decisions_log"
      [ -n "$log" ] || return 0
      # Каталог журнала — как dirname в decisions.py: путь без `/` — текущий.
      case "$log" in */*) dir="${log%/*}" ;; *) dir=. ;; esac
      [ -e "${dir:-/}/up/$sid.json" ] || [ -e "$state_dir/$sid.asked.json" ] || return 0
      printf '%s' "$in_prompt" | decisions_run "$log" answer --asked "$state_dir/$sid.asked.json"
      ;;
    human)
      unwrap_paste
      raw="${PROMPT_BODY#"${PROMPT_BODY%%[![:space:]]*}"}"
      case "$raw" in
        'вето' | 'вето'[[:space:]]* | 'Вето' | 'Вето'[[:space:]]* | 'ВЕТО' | 'ВЕТО'[[:space:]]*) ;;
        *) return 0 ;;
      esac
      log="$decisions_log"
      [ -n "$log" ] || return 0
      printf '%s' "$raw" | decisions_run "$log" veto
      ;;
  esac
  return 0
}

# Журналы исходов задач (outcomes.py, docs/hooks.md «Outcomes journals»): созданные
# PR и письма head ↔ ребёнок для `claude-wt stats outcomes`. Тот же уговор, что у
# журнала решений: python — только на редких событиях, отсев встроенными `[` и
# `case`, сбой журнала молчит, stdout хука не трогает.

outcomes_run() { journal_run "${OUTCOMES_PY:-$(hook_dir)/outcomes.py}" "$@"; }

# PostToolUse Bash, в команде есть `gh pr create`, в ответе - `/pull/` (признак in_pr_create считает
# тот же запуск jq, что разбирает событие: `case` по сырому вводу с выводом
# команды в мегабайты стоил бы ~70 мс на каждый Bash). Создан ли PR на самом деле
# (одна команда, ссылка последней строкой или gitOperation.pr), решает outcomes.py.
outcomes_pr() {
  local log
  [ "$in_tool_name" = Bash ] && [ "$in_pr_create" = 1 ] && [ -n "$in_session_id" ] || return 0
  log="${CCFZF_PRS_LOG-$HOME/.ccfzf/stats/prs.jsonl}"
  [ -n "$log" ] || return 0
  printf '%s' "$input" | outcomes_run "$log" pr
  return 0
}

# PostToolUse SendMessage вне субагента с успешным ответом, от сессии из дерева:
# у неё есть запись ребёнка (письмо вверх) или она head чьей-то записи (письмо
# вниз; у корневого head своей записи нет — отсюда grep по каталогу, один
# процесс и только на SendMessage). Пару head ↔ ребёнок проверяет outcomes.py.
outcomes_msg() {
  local sid="$in_session_id" log
  [ "$in_tool_name" = SendMessage ] && [ "$in_send_ok" = 1 ] && [ -z "$in_agent_id" ] && [ -n "$sid" ] || return 0
  [ -e "$children_dir/$sid.json" ] || grep -rqsF --include='*.json' -- "$sid" "$children_dir" || return 0
  log="${CCFZF_MESSAGES_LOG-$HOME/.ccfzf/stats/messages.jsonl}"
  [ -n "$log" ] || return 0
  printf '%s' "$input" | outcomes_run "$log" msg
  return 0
}

# Отправленное самой сессией через telegram-assistant - в <id>.tgsent, строка «<чат> <id>», последние 200.
# По нему приёмник шины выбрасывает эхо из пачки подключённого чата (cli/lib/bus/telegram-in.mjs, sentIds).
tgsent_note() {
  [ -n "$in_tg_sent" ] && [ -n "$in_session_id" ] && [ -d "$state_dir" ] || return 0
  local file="$state_dir/$in_session_id.tgsent"
  local -a lines
  # Замок на каталог: обрезка параллельной отправки не затирает дописанную строку.
  (
    umask 077
    flock -w 2 9 || true
    printf '%s\n' "$in_tg_sent" >>"$file" || exit 0
    mapfile -t lines <"$file"
    [ "${#lines[@]}" -le 200 ] || { printf '%s\n' "${lines[@]: -200}" >"$file.$$" && mv -f "$file.$$" "$file"; }
  ) 2>/dev/null 9<"$state_dir" || true
}

# Head сессии по записи claude-wt-new (`<id>.json` в children): headId или пусто.
head_of() {
  [ -n "${1:-}" ] || return 0
  jq -r '.headId // empty' "$children_dir/$1.json" 2>/dev/null || true
}

# $1 — потомок $2 на любой глубине: подъём по headId, с пределом от цикла.
is_descendant() {
  local cur="$1" root="$2" depth=0
  [ -n "$cur" ] && [ -n "$root" ] && [ "$cur" != "$root" ] || return 1
  while [ "$depth" -lt 16 ]; do
    cur="$(head_of "$cur")"
    [ -n "$cur" ] || return 1
    [ "$cur" = "$root" ] && return 0
    depth=$((depth + 1))
  done
  return 1
}

# Ответ субагента, который turn_origin считает человеком: `[Subagent
# hand-back] …` и обёртка «Another Claude session sent a message:» +
# `<agent-message` (последняя — из SERVICE_PREFIXES в cli/lib/durations-parse.mjs).
# Голый `<agent-message …>…</agent-message>` и так `wrapper`. Письмо head
# начинается с `<cross-session-message` и сюда не попадает.
is_handback() {
  local raw="$in_prompt"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  case "$raw" in
    '[Subagent hand-back]'*) return 0 ;;
    $'Another Claude session sent a message:\n<agent-message'*) return 0 ;;
  esac
  return 1
}

# Откуда пришёл промпт этого UserPromptSubmit — значение поля `turnFrom`:
#
#   subagent — в stdin есть agent_id (промпт субагента);
#   wrapper  — пустой prompt (вставка харнесса, см. turnAt) или весь текст —
#              один элемент `<tag …>…</tag>`: `<task-notification>` (отчёт
#              субагента), `<teammate-message>` и соседи;
#   notice   — уведомление харнесса голым текстом: `[Cross-session …]`
#              (`idle notice` подписки на простой, `delivery notice` и прочие),
#              рамка `[SYSTEM NOTIFICATION - NOT USER INPUT]`;
#   head / child / peer — `<cross-session-message from="uds:…/<pid>.sock" …>`:
#              pid — claude отправителя, его `~/.claude/sessions/<pid>.json`
#              называет sessionId. head — свой head (headId из
#              `~/.ccfzf/children/<id>.json`), child — потомок на любой
#              глубине, peer — кто угодно ещё, неизвестный pid тоже;
#   human    — всё остальное: текст, набранный человеком.
#
# Различается по `prompt` в stdin (замерено 2026-11-25 на 2.1.332):
# транскрипт тут не помощник — записи с промптом в нём на этот момент ещё нет.
# Человеку «[» или «<» в начале промпта по-прежнему можно: в notice попадают
# только заголовки выше, в wrapper — только закрытый элемент.
turn_origin() {
  local sid raw from pid peer parent tag
  local wrapper_re='^<([a-z][a-z0-9_-]*)[[:space:]>]'
  if [ -n "$in_agent_id" ]; then
    echo subagent; return 0
  fi
  raw="$in_prompt"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  [ -n "$raw" ] || { echo wrapper; return 0; }
  # Head, подписанный на детей, терял бы ожидание на каждом уведомлении о
  # простое, если бы notice считался человеком (замечено 2026-11-25).
  case "$raw" in
    '[Cross-session '* | '[SYSTEM NOTIFICATION - NOT USER INPUT]'*) echo notice; return 0 ;;
  esac
  if [[ "$raw" == '<cross-session-message '* ]]; then
    sid="$in_session_id"
    from="$(sed -n '1s/^<cross-session-message [^>]*from="\([^"]*\)".*/\1/p' <<<"$raw")"
    pid="${from##*/}"
    pid="${pid%.sock}"
    case "$pid" in '' | *[!0-9]*) echo peer; return 0 ;; esac
    peer="$(jq -r '.sessionId // empty' "$sessions_dir/$pid.json" 2>/dev/null || true)"
    parent="$(head_of "$sid")"
    if [ -n "$peer" ] && [ "$peer" = "$parent" ]; then echo head
    elif is_descendant "$peer" "$sid"; then echo child
    else echo peer
    fi
    return 0
  elif [[ "$raw" =~ $wrapper_re ]]; then
    tag="${BASH_REMATCH[1]}"
    if [[ "$raw" == *"</$tag>"* ]]; then echo wrapper; return 0; fi
  fi
  echo human
}

# Потомки сессии на любой глубине, по строке на id. Записи children никто не
# чистит (их сотни), поэтому каталог читается одним jq, а обход — в bash.
descendants_of() {
  local root="$1" pair h c i=0
  [ -n "$root" ] && [ -d "$children_dir" ] || return 0
  declare -A kids=()
  while IFS=' ' read -r h c; do
    [ -n "$h" ] && [ -n "$c" ] || continue
    kids[$h]+="$c "
  done < <(find "$children_dir" -maxdepth 1 -name '*.json' -exec \
             jq -r '"\(.headId // "") \(.sessionId // "")"' {} + 2>/dev/null || true)
  local -a queue=("$root")
  declare -A seen=(["$root"]=1)
  while [ "$i" -lt "${#queue[@]}" ]; do
    for c in ${kids[${queue[$i]}]:-}; do
      [ -z "${seen[$c]:-}" ] || continue
      seen[$c]=1
      queue+=("$c")
      printf '%s\n' "$c"
    done
    i=$((i + 1))
  done
  return 0
}

# Хоть один потомок работает: его state.json в `active` без открытого
# вопроса и его claude жив (запись `~/.claude/sessions/<pid>.json` с этим
# sessionId и /proc/<pid>). Без живости ребёнок, убитый без stop, навсегда
# оставался бы `active` — и глушил бы своего head (решение head 26.11).
# Ребёнок на AskUserQuestion тоже `active` (хук кладёт `question` на
# PreToolUse), но ждёт человека — он не работа.
#
# Код возврата: 0 — работающий есть; 1 — живые потомки есть, работающих нет;
# 2 — живых потомков нет вовсе (ждать гонку не за кем).
active_descendant() {
  local root="$1" kids live="" p s c any=0
  kids="$(descendants_of "$root")"
  [ -n "$kids" ] || return 2
  while IFS=' ' read -r p s; do
    case "$p" in '' | *[!0-9]*) continue ;; esac
    [ -d "/proc/$p" ] && live+="$s "
  done < <(find "$sessions_dir" -maxdepth 1 -name '*.json' -exec \
             jq -r '"\(.pid // "") \(.sessionId // "")"' {} + 2>/dev/null || true)
  while IFS= read -r c; do
    [ -n "$c" ] || continue
    [[ " $live" == *" $c "* ]] || continue
    any=1
    [ "$(jq -r 'if .state == "active" and ((.question // "") == "") then "1" else "" end' \
          "$state_dir/$c.state.json" 2>/dev/null || true)" = "1" ] && return 0
  done <<<"$kids"
  [ "$any" = 1 ] && return 1
  return 2
}

# Помечен ли этот ход (`claude-wt mark important`). Начало хода считает answers.py по транскрипту,
# как для истории ответов: `turnAt` сдвигает и вставка посреди хода.
turn_marked() {
  local sid="$in_session_id" turn_at=""
  [ -f "$state_dir/$sid.mark.json" ] && [ -n "$in_transcript" ] || return 1
  turn_at="$(jq -r '.turnAt // 0' "$state_dir/$sid.state.json" 2>/dev/null || true)"
  timeout 2 python3 -I "${ANSWERS_PY:-$(hook_dir)/answers.py}" marked --dir "$state_dir" --session "$sid" \
    --transcript "$in_transcript" --turn-at "${turn_at:-0}" >/dev/null 2>&1
}

# Тихий конец хода (поле `quiet`): позвать человека нечем, работа идёт без него.
# Помеченный `claude-wt mark important` ход громкий всегда, в том числе при ожидании `external`,
# объявленном после пометки (решения Стаса 26.12). Пометку забирает answers_history на том же stop,
# поэтому метке модели и уведомлению о простое ход оставляет `<id>.marked`. Дальше всё
# решается по положительным признакам, без них — звать, как раньше:
#   - ход начал не человек и не свой head (`turnFrom`);
#   - состояние, которым ход кончается ($1), не question и не fail;
#   - сама сессия не объявила ожидание `decision` / `review`;
#   - работа точно идёт: своё ожидание `external` или живой активный потомок.
# Отчёт ребёнка при всех потомках в idle/review, итог head без ожидания — это
# финал для человека, и тут quiet=false.
#
# $2=1 — перепроверка (только stop): head шлёт ребёнку задачу последним шагом
# хода, start-хук ребёнка приходит позже stop head. Перепроверяется лишь
# случай «всё за quiet, кроме активного потомка», и только при живых потомках:
# человеческие ходы и ходы сессий без детей (отчёт фонового субагента) не ждут.
quiet_verdict() {
  local end_state="$1" recheck="${2:-0}" sid from kind waited=0 rc
  sid="$in_session_id"
  [ -n "$sid" ] || { echo false; return 0; }
  case "$end_state" in question | fail) echo false; return 0 ;; esac
  # Сессия отложила себя в этом ходе: громкий конец тут же разбудил бы её (loudAt позже просьбы).
  # Это бьёт пометку и письмо; новый вопрос ответа вернёт громкость в save_state.
  local snoozed=false
  snooze_requested && snoozed=true
  local marked="$state_dir/$sid.marked"
  if [ "$end_state" = review ]; then
    # Второй stop того же хода (Stop-хук вернул его в работу) пометки уже не находит.
    # Ход с письмом извне громкий так же, как помеченный (решение Стаса 29.12): и при своём external.
    if turn_marked || [ -e "$state_dir/$sid.mailturn" ] || { [ -n "$in_stop_again" ] && [ -e "$marked" ]; }; then
      : >"$marked" 2>/dev/null || true
      [ "$snoozed" = true ] || { echo false; return 0; }
    elif [ -e "$marked" ]; then
      rm -f -- "$marked" 2>/dev/null || true
    fi
  fi
  # Уведомлению о простое тихо только вслед за тихим stop: ход с вопросом уже прозвенел.
  if [ "$snoozed" = true ] && { [ "$end_state" = review ] \
       || jq -e '.quiet == true' "$state_dir/$sid.state.json" >/dev/null 2>&1; }; then
    echo true; return 0
  fi
  [ "$end_state" = idle ] && [ -e "$marked" ] && { echo false; return 0; }
  # Без файла прежний вызов jq падал впустую - результат тот же, пустой.
  kind=""
  [ -f "$state_dir/$sid.wait.json" ] \
    && kind="$(jq -r '.kind // empty' "$state_dir/$sid.wait.json" 2>/dev/null || true)"
  case "$kind" in decision | review) echo false; return 0 ;; external) echo true; return 0 ;; esac
  # Уведомление о простое берёт метку этого хода (task_status_auto), Jev заново не спрашивает. Только
  # если тихим по ней кончил сам stop: опоздавшая метка прозвеневший ход не переписывает.
  if [ "$end_state" = idle ] && [ -f "$state_dir/$sid.attention.json" ] \
      && jq -e --slurpfile a "$state_dir/$sid.answer.json" --slurpfile s "$state_dir/$sid.state.json" \
           '.quiet == true and .at == $a[0].at and $s[0].quiet == true' "$state_dir/$sid.attention.json" >/dev/null 2>&1; then
    echo true; return 0
  fi
  # Своё ожидание `external` решает и в ходе человека или своего head (решение
  # Стаса 26.11): их промпт ожидание снимает (wait_clear_on_prompt), значит
  # оно объявлено в этом же ходе — агент сам сказал «от Стаса ничего не нужно,
  # работа идёт». Без объявления такой ход громкий, как раньше.
  from=""
  [ -f "$state_dir/$sid.state.json" ] \
    && from="$(jq -r '.turnFrom // empty' "$state_dir/$sid.state.json" 2>/dev/null || true)"
  case "$from" in '' | human | head) echo false; return 0 ;; esac
  # `turnAsked` здесь не смотрим (решение Стаса 26.11): на отвеченный вопрос
  # head часто отвечает «отдал задачу ребёнку», и звонок по такому концу хода
  # лишний. Открытый вопрос — состояние question, он и так громкий.
  while :; do
    rc=0; active_descendant "$sid" || rc=$?
    [ "$rc" = 0 ] && { echo true; return 0; }
    [ "$rc" = 1 ] && [ "$recheck" = "1" ] && [ "$waited" -lt "$QUIET_RECHECK_MS" ] || break
    sleep "$(printf '%d.%03d' "$((QUIET_POLL_MS / 1000))" "$((QUIET_POLL_MS % 1000))")"
    waited=$((waited + QUIET_POLL_MS))
  done
  echo false
}

# Этот /compact набрал автокомпакт пикера (`claude-wt session compact`), а не
# человек: свежая строка-намерение Enter этой сессии в журнале. Ручной и
# автоматический приходят хуку одинаково (PreCompact `trigger: manual`), а
# UserPromptSubmit у /compact нет вовсе — других признаков нет. Строки
# `session type` не в счёт: у них нет `command: "compact"`. Второй команде,
# `session extend` (точка продления кеша), — тот же признак со своим `command`.
typed_sent() {
  local sid="$1" cmd="$2"
  [ -n "$sid" ] && [ -f "$typed_log" ] || return 1
  tail -n 200 -- "$typed_log" 2>/dev/null | jq -R -e -n --arg sid "$sid" --arg cmd "$cmd" \
      --argjson now "$(date +%s)" --argjson fresh "$AUTOCOMPACT_FRESH" '
    [inputs | fromjson? | objects
     | select(.command == $cmd and .id == $sid
              and .result == "sending" and .step == "enter"
              and (.atSec | type) == "number"
              and $now - .atSec <= $fresh and .atSec - $now <= 5)]
    | length > 0' >/dev/null 2>&1
}

# Ход продления кеша (`claude-wt session extend`, решения Стаса 19.12): пикер
# пишет ребёнку живого проекта `.` вместо `/compact`. Признак — промпт ровно
# `.` и свежая строка-намерение Enter с `command: "extend"`; точка, набранная
# человеком, — обычный ход. Такой ход для читателей не существует: запись не
# меняется (состояние, `updated`, `loudAt`, wait.json, вопросы, сводка, промпт,
# начало хода), бар не трогается, журналы не пишутся. Метка
# `<id>.autoextend` (фаза `started`/`stopped`) ведёт ход до idle-уведомления;
# снимают её следующий start, уведомление и выход из тишины (вопрос,
# продолжение после stop — письмо шины будит сессию без UserPromptSubmit).
# Одно поле, которое ход всё же ставит: `quiet: true`. Звонит сам Claude Code
# (конец хода, idle-уведомление), и менеджер глушит звонок только по `quiet`
# (требование head 19.12: ни звонка, ни новой вспышки). Ставится, только если
# просмотренность от этого не меняется: пикер сравнивает взгляд с
# `min(loudAt, updated)` при `quiet`, менеджер гасит кнопку тихого хода при
# просмотренном `loudAt` — при `loudAt >= updated` оба ответа прежние.
extend_quiet() {
  local f="$state_dir/$1.state.json" tmp
  [ -f "$f" ] || return 0
  jq -e '.quiet != true and ((.loudAt // 0) >= (.updated // 0))' "$f" >/dev/null 2>&1 || return 0
  tmp="$f.$$"
  if jq -c '.quiet = true' "$f" >"$tmp" 2>/dev/null; then
    mv -f "$tmp" "$f" 2>/dev/null || rm -f "$tmp" 2>/dev/null || true
  else
    rm -f "$tmp" 2>/dev/null || true
  fi
}

# Решение по ходу продления до любой записи: 0 — событие поглощено (выйти),
# 1 — обычная обработка. Снимает метку, когда тишина кончилась.
extend_turn() {
  local sid="$in_session_id" f phase
  [ -n "$sid" ] || return 1
  f="$state_dir/$sid.autoextend"
  if [ "$event" = start ]; then
    # Промпт субагента посреди хода точки — часть этого хода.
    if [ -n "$in_agent_id" ] && [ "$(head -n1 -- "$f" 2>/dev/null)" = started ]; then
      return 0
    fi
    # Пробелы по краям не в счёт — как у агрегатора (`clean` в ccfzf).
    local bare="${in_prompt#"${in_prompt%%[![:space:]]*}"}"
    bare="${bare%"${bare##*[![:space:]]}"}"
    if [ -z "$in_agent_id" ] && [ "$bare" = "." ] && typed_sent "$sid" extend; then
      printf 'started\n' >"$f" 2>/dev/null || true
      extend_quiet "$sid" || true
      return 0
    fi
    [ ! -e "$f" ] || rm -f -- "$f" 2>/dev/null || true
    return 1
  fi
  [ -f "$f" ] || return 1
  phase="$(head -n1 -- "$f" 2>/dev/null)"
  case "$event" in
    attention)
      rm -f -- "$f" 2>/dev/null || true
      case "$in_message" in *"waiting for your input"*) return 0 ;; esac
      return 1 ;;
    tool-start | tool-done | stop | fail)
      if [ "$phase" = stopped ]; then rm -f -- "$f" 2>/dev/null || true; return 1; fi
      if [ "$event" = tool-start ] && [ "$in_tool_name" = AskUserQuestion ]; then
        rm -f -- "$f" 2>/dev/null || true; return 1
      fi
      case "$event" in stop | fail) printf 'stopped\n' >"$f" 2>/dev/null || true ;; esac
      return 0 ;;
  esac
  return 1
}

# Slash-команда промпта (`turnCommand`): `/sdd-compact args` -> `/sdd-compact`,
# обёртка `<command-name>/x</command-name>` -> `/x`, сообщение своего head —
# по первому слову внутри `<cross-session-message>`; иначе пустая строка.
# Правило слова то же, что у учёта dock-skills: буква, затем [\w.:-], хвост
# из .:- срезается.
command_program='(.prompt | strings) as $p
  | ([$p | capture("<command-name>\\s*/?(?<c>[A-Za-z][\\w.:-]*)")] | first | .c)
    // ([$p | capture("^\\s*(<cross-session-message[^>]*>\\s*)?/(?<c>[A-Za-z][\\w.:-]*)")] | first | .c)
    // ""
  | sub("[.:-]+$"; "") | if . == "" then "" else "/" + . end'

# Статус задачи в конце хода (`claude-wt task status --detect --auto`, ответ и asked.json уже на диске).
# Только при settings.atTurnEnd в claude-wt-statuses.json: выключенный стоит чтения файла, без единого процесса.
# Отвязанный процесс, ничего в stdout и stderr хука. Отказ - строкой в ~/.ccfzf/task-status.log.
# Субагент, `claude -p` (entrypoint sdk-*), пустой ответ и ответ «.» на пинг кеша не определяются.
#
# Тем же запросом к Jev - метка «что делать человеку» (<id>.attention.json). $1 - почему ход громкий или
# тихий и без неё (quiet|question|mark|wait|code), тогда она не спрашивается, а причина идёт в тот же файл.
# Пустой $1 - спросить и ждать файл этого ответа до 1 с; процесс после этого доделывает статус сам.
# Выключатель метки - `off` первой строкой ~/.ccfzf/attention-gate. Код 0 - метка велит кончить ход тихо.
# shortcut: лог не ротируется - растёт, только пока функция включена и сломана.
task_status_auto() {
  local why="${1:-}" sid="$in_session_id" conf="$HOME/.config/claude-wt-statuses.json" text="" asked=false cli
  [ -n "$sid" ] && [ -z "$in_agent_id" ] && [ -f "$conf" ] || return 1
  case "${CLAUDE_CODE_ENTRYPOINT:-}" in sdk-*) return 1 ;; esac
  read -r -d '' text <"$conf" 2>/dev/null || true
  [[ $text =~ \"atTurnEnd\"[[:space:]]*:[[:space:]]*true ]] || return 1
  [ -n "$answer_at" ] && [ -f "$state_dir/$sid.answer.json" ] || return 1
  [[ $in_answer =~ ^[[:space:]]*\.?[[:space:]]*$ ]] && return 1
  [ -e "$state_dir/$sid.asked.json" ] && asked=true
  local file="$state_dir/$sid.attention.json" gate="" label=false
  { read -r gate <"$HOME/.ccfzf/attention-gate"; } 2>/dev/null || true
  if [ "$gate" != off ]; then
    if [ -n "$why" ]; then
      printf '{"at":%s,"why":"%s"}' "$answer_at" "$why" 2>/dev/null >"$file" || true
    elif command -v node >/dev/null; then
      label=true
    fi
  fi
  cli="$(hook_dir)/../cli/claude-wt.mjs"
  (setsid bash -c '
    body="$(jq -c --argjson q "$2" --argjson at "$6" --argjson a "$7" '\''select(.at == $at and (.text | test("^\\s*\\.?\\s*$") | not)) | {text, at, questions: $q, attention: $a}'\'' "$1")" && [ -n "$body" ] || exit 0
    out="$(printf %s "$body" | node "$3" task status --session-id "$4" --detect --auto 2>&1)" && exit 0
    mkdir -p "${5%/*}" && printf "%s %s %s\n" "$(date -Is)" "$4" "${out:0:300}" >>"$5"
  ' _ "$state_dir/$sid.answer.json" "$asked" "$cli" "$sid" "$HOME/.ccfzf/task-status.log" "$answer_at" "$label" \
    </dev/null >/dev/null 2>&1 &) 2>/dev/null || true
  [ "$label" = true ] || return 1
  # CLI пишет файл одной строкой: `{"at":N,…,"quiet":true|false}` или `{"at":N,"why":…}`.
  local line="" end=$((${EPOCHREALTIME/[.,]/} + 1000000))
  while :; do
    line=""; { read -r line <"$file"; } 2>/dev/null || true
    [[ $line == "{\"at\":$answer_at,"* ]] && break
    ((${EPOCHREALTIME/[.,]/} < end)) || break
    sleep 0.05
  done
  [[ $line == "{\"at\":$answer_at,"*',"quiet":true}' ]]
}

# `stop` сессии без head (она говорит со Стасом): в ответе файл для человека
# назван путём в scratchpad — печатается решение `block`, и ход возвращается.
# Один раз на ход (`stop_hook_active`). Что считать таким путём — scratchpad.py;
# любой сбой — 1, ход кончается как обычно.
scratchpad_block() {
  local out
  [ -z "$in_stop_again" ] && [ -z "$in_agent_id" ] && [ -n "$in_session_id" ] || return 1
  case "$in_answer" in */scratchpad/*) ;; *) return 1 ;; esac
  [ -z "$(head_of "$in_session_id")" ] || return 1
  out="$(printf '%s' "$in_answer" | timeout 2 python3 -I "$(hook_dir)/scratchpad.py" 2>/dev/null)" || return 1
  [ -n "$out" ] || return 1
  printf '%s\n' "$out"
}

# Head верхнего уровня на автопилоте спросил человека мимо консультанта - вернуть ход один раз.
# $1 - "1", когда этот ход уже вернул away.py.
# Режим, журнал и один возврат на ход - в consult.py. Любой сбой - ход кончается как обычно.
consult_block() {
  local out
  [ -z "$in_agent_id" ] && [ -n "$in_session_id" ] || return 1
  jq -e --arg id "$in_session_id" '.autopilot == true and .sessionId == $id' "$heads_dir/$in_session_id.json" \
    >/dev/null 2>&1 || return 1
  [ -z "$(head_of "$in_session_id")" ] || return 1
  out="$(printf '%s' "$in_answer" | timeout 2 python3 -I "$(hook_dir)/consult.py" "$in_session_id" "$state_dir" \
    "$in_stop_again" "$1" 2>/dev/null)" || return 1
  [ -n "$out" ] || return 1
  printf '%s\n' "$out"
}

# Отметка `{open: true}`: этот ход уже вернула проверка, которой принадлежит файл.
mark_open() {
  [ -f "$1" ] && [ "$(jq -r '.open == true' "$1" 2>/dev/null)" = true ]
}

# Стас ответит не скоро - вернуть ход с вопросом один раз (away.py). Любой сбой - ход кончается как обычно.
# $1 - "1", когда этот ход уже вернул consult.py или scratchpad.py.
away_block() {
  local out re_number='[0-9]+(\*\*)?\\?[.)]' re_option='[a-zA-Z](\*\*)?[).:]'
  [ -z "$in_agent_id" ] && [ -n "$in_session_id" ] || return 1
  case "${CLAUDE_CODE_ENTRYPOINT:-}" in sdk-*) return 1 ;; esac
  # Без номеров и букв вариантов вопросов в ответе нет: python не запускаем. Кроме хода после возврата -
  # ему надо закрыть отметку.
  { [[ $in_answer =~ $re_number && $in_answer =~ $re_option ]] \
    || { [ -n "$in_stop_again" ] && [ -f "$state_dir/$in_session_id.away.json" ]; }; } || return 1
  out="$(printf '%s' "$in_answer" | timeout 2 python3 -I -S "$(hook_dir)/away.py" "$in_session_id" "$state_dir" \
    "$in_stop_again" "$1" 2>/dev/null)" || return 1
  [ -n "$out" ] || return 1
  printf '%s\n' "$out"
}

# PostToolUse Bash с telegram-assistant: строки «<чат> <id>» отправленного, для tgsent_note. Только из
# результата отправки - `is_service_command` (messages send) или `kind` (send-poll и соседи): react, edit,
# pin, transcribe и download отдают id уже существующего сообщения, по нему пропало бы сообщение человека.
# У отложенной отправки (`scheduled`) id из другой нумерации. Не распознано - придёт лишнее письмо.
heredoc tg_sent_program <<'JQ'
if .tool_name == "Bash" and ((.tool_input.command | strings) // "" | contains("telegram-assistant")) then
  [ (.tool_response | objects | .stdout | strings) | split("\n")[] | select(startswith("{"))
    | (fromjson? // empty) | objects
    | select((has("is_service_command") or has("kind")) and .scheduled != true)
    | (.telegram_chat_id | numbers) as $chat
    | ((.telegram_message_ids | arrays) // [.telegram_message_id]) | .[] | numbers | "\($chat) \(.)"
  ] | join("\n")
else "" end
JQ

# Поля stdin - одним запуском jq на всё событие (jq_fields). Запрос человека и
# вопрос AskUserQuestion приводятся (normalize_prompt) тем же запуском; где
# поле читалось прежним одиночным вызовом, приводятся отдельно, как раньше.
#
# Длиннее 16 КБ - тоже отдельно, прежним normalize_prompt: gsub в jq на сотнях
# килобайт идёт десятки секунд, а прежний вызов на тексте больше предела
# аргумента (128 КБ) падал сразу, и запрос брался из транскрипта. Так и
# остаётся.
in_session_id="" in_transcript="" in_cwd="" in_prompt="" in_tool_name="" in_agent_id="" in_tool_use_id=""
in_hook="" in_trigger="" in_message="" in_answer="" in_question="" in_command=""
in_prompt_norm="" in_question_norm="" in_source="" in_pr_create="" in_send_ok="" in_subscribe="" in_stop_again=""
in_tg_sent=""
JF_SLOW=""
answer_at=""
jq_fields "" \
  in_session_id r '.session_id // empty' '' \
  in_transcript r '.transcript_path // empty' '' \
  in_cwd r '.cwd // empty' '' \
  in_prompt r '.prompt // empty' '' \
  in_tool_name r '.tool_name // empty' '' \
  in_agent_id r '.agent_id // empty' '' \
  in_tool_use_id r '.tool_use_id // empty' '' \
  in_hook r '.hook_event_name // empty' '' \
  in_trigger r '.trigger // empty' '' \
  in_message r '.message // empty' '' \
  in_answer r '.last_assistant_message | strings' '' \
  in_question r '[.tool_input.questions[]?.question // empty] | first // empty' '' \
  in_command r "$command_program" '' \
  in_source r '.source // empty' '' \
  in_stop_again r 'if .stop_hook_active == true then "1" else "" end' '' \
  in_pr_create r 'if .tool_name == "Bash" and ((.tool_input.command | strings) // "" | test("gh\\s+pr\\s+create")) and (.tool_response | tojson | contains("/pull/")) then "1" else "" end' '' \
  in_tg_sent r "$tg_sent_program" '' \
  in_send_ok r 'if .tool_name == "SendMessage" and ((.tool_response | objects | .success) // false) == true then "1" else "" end' '' \
  in_subscribe r 'if .tool_name == "SendMessage" and (.tool_input.notify_when_idle | tostring) == "true" then ({to: .tool_input.to, at: (now | floor)} | tojson) else "" end' '' \
  in_prompt_norm n "def norm(\$p): $normalize_prompt_program; _jf_r(.prompt // empty) | if . == null or . == \"\" then . elif utf8bytelength > 16384 then null else norm(.) end" '' \
  in_question_norm n "def norm(\$p): $normalize_prompt_program; _jf_r([.tool_input.questions[]?.question // empty] | first // empty) | if . == null or . == \"\" then . elif utf8bytelength > 16384 then null else norm(.) end" '' \
  || true
case " $JF_SLOW " in *" in_prompt "*) in_prompt_norm=$'\001' ;; esac
case " $JF_SLOW " in *" in_question "*) in_question_norm=$'\001' ;; esac
[ "$in_prompt_norm" = $'\001' ] && in_prompt_norm="$(normalize_prompt "$in_prompt")"
[ "$in_question_norm" = $'\001' ] && in_question_norm="$(normalize_prompt "$in_question")"

# Idle notice, в котором нет нового, гасится (notices.py решает и пишет журнал). Выход отсюда — до
# любой записи: ход не начнётся, stop не придёт. Метка `<id>.notice` велит следующему уведомлению о
# простое запись не трогать. Это уведомление Claude Code всё равно озвучит сам, поэтому, как на ходу
# продления, ставится `quiet` (только если просмотренность от этого не меняется).
notice_gate() {
  local out
  [ "$event" = start ] && [ -z "$in_agent_id" ] && [ -n "$in_session_id" ] || return 1
  case "$in_prompt" in '[Cross-session idle notice] '*) ;; *) return 1 ;; esac
  out="$(printf '%s' "$input" | timeout 3 python3 -I "${NOTICES_PY:-$(hook_dir)/notices.py}" 2>/dev/null)" || return 1
  [ -n "$out" ] || return 1
  printf '%s\n' "$out"
  : 2>/dev/null >"$state_dir/$in_session_id.notice" || true
  extend_quiet "$in_session_id" || true
}

# Подписка на простой (`notify_when_idle`) — строкой в `<id>.subs.json`: подписка без текста в журнал
# писем не попадает, а notice после неё ждут (notices.py, `subscribed_later`).
subscribe_log() {
  [ -n "$in_subscribe" ] && [ -z "$in_agent_id" ] && [ -n "$in_session_id" ] && [ -d "$state_dir" ] || return 0
  printf '%s\n' "$in_subscribe" 2>/dev/null >>"$state_dir/$in_session_id.subs.json" || true
}

notice_gate && exit 0
extend_turn && exit 0

# Ход без UserPromptSubmit (письмо шины будит сессию из Stop-хука) тоже кончает тишину после гашения:
# иначе метка проглотила бы уведомление о простое уже после настоящей работы.
case "$event" in
  tool-start | stop | fail)
    if [ -z "$in_agent_id" ] && [ -f "$state_dir/$in_session_id.notice" ]; then
      rm -f -- "$state_dir/$in_session_id.notice" 2>/dev/null || true
    fi ;;
esac

# Раньше метки: приёмник шины, увидев, что вызов закрыт, читает .tgsent.
tgsent_note || true
tool_pending_mark || true
case "$event" in
  compact)
    # Автосжатие приходит и после конца хода: PreCompact/PostCompact без
    # следующего stop оставляли сессию зелёной (active) навсегда — 16.11, на
    # дочерней сессии. Поэтому законченное состояние (review/idle/question)
    # запоминается на PreCompact и возвращается на PostCompact.
    hook="$in_hook"
    sid="$in_session_id"
    #
    # Вместе с состоянием запоминается и `updated`: сжатие — не новость, и
    # возвращённое состояние не должно выглядеть непросмотренным (см.
    # KEEP_UPDATED в save_state). Ручное (`trigger: manual`, набранный
    # /compact) сверх того кладёт законченную сессию в idle: сжимают то, с
    # чем уже разобрались, — звать после этого нечем. Вопрос остаётся
    # вопросом: агент на нём по-прежнему стоит.
    #
    # Автокомпакт пикера (typed_sent compact) — тоже `trigger: manual`, но он
    # состояние просмотра не меняет ни в какую сторону (решение head 27.11,
    # 4a): review остаётся review, `updated` и `loudAt` прежние, ход тихий
    # (`quiet: true` — менеджер глушит звонок WezTerm; мигание непрочитанного
    # итога он оставляет по loudAt). Решается на PreCompact, пока строка
    # журнала свежая: PostCompact приходит через минуты, и кладётся вместо
    # `manual` словом `autocompact`.
    #
    # Файл — «состояние updated trigger» одной строкой; прежний формат (одно
    # слово) читается тоже: остальные поля тогда пустые.
    # Счётчики контекста после сжатия обнулены до следующего запроса к API, а
    # status.json ещё держит процент до сжатия: пересчитать по транскрипту до
    # save_state, который перенесёт его в state.json (claude-wt-statusline.sh,
    # context_estimate).
    if [ "$hook" = "PostCompact" ] && [ -n "$sid" ]; then
      CLAUDE_WT_STATE_DIR="$state_dir" bash \
        "$(hook_dir)/claude-wt-statusline.sh" \
        --compact "$sid" "$in_transcript" </dev/null >/dev/null 2>&1 || true
    fi
    keep="$state_dir/$sid.precompact"
    if [ "$hook" = "PreCompact" ] && [ -n "$sid" ]; then
      prev="$(prev_state "$sid")"
      trigger="$in_trigger"
      if [ "$trigger" = "manual" ] && typed_sent "$sid" compact; then trigger=autocompact; fi
      case "${prev%% *}" in
        review|idle|question) printf '%s %s' "$prev" "$trigger" >"$keep" 2>/dev/null || true ;;
        *) rm -f -- "$keep" 2>/dev/null || true ;;
      esac
    elif [ "$hook" = "PostCompact" ] && [ -n "$sid" ] && [ -s "$keep" ]; then
      read -r prev prev_updated trigger <"$keep" 2>/dev/null || true
      rm -f -- "$keep" 2>/dev/null || true
      if [ "$trigger" = "manual" ] && [ "$prev" = "review" ]; then prev=idle; fi
      quiet_keep=""
      if [ "$trigger" = "autocompact" ]; then
        case "$prev" in review | idle) quiet_keep=true ;; esac
      fi
      # Ручной /compact над законченной сессией — начало новой задачи (Стас
      # часто сжимает и стартует следующую): сессия снова чистая (`fresh`).
      # Автосжатие (`auto`) и автокомпакт пикера — нет: работа шла или идёт
      # дальше, а кнопки «сделано» не должны пропадать раньше, чем их нажали.
      fresh_keep=""
      [ "$trigger" = "manual" ] && fresh_keep=true
      FRESH="$fresh_keep" QUIET="$quiet_keep" KEEP_UPDATED="${prev_updated:-}" save_state "$prev" || true
      # Уведомление о простое после сжатия перевело бы review в idle и
      # пересчитало бы quiet по ходу человека (громко, со звонком). Метка
      # велит первому такому уведомлению запись не трогать; снимает её и
      # start следующего хода.
      if [ "$trigger" = "autocompact" ] && [ "$prev" = "review" ]; then
        : >"$state_dir/$sid.autocompact" 2>/dev/null || true
      else
        rm -f -- "$state_dir/$sid.autocompact" 2>/dev/null || true
      fi
      if [ "$prev" = "question" ]; then emit "$BAR_ASK"
      else emit "$BAR_OFF"; fi
      exit 0
    fi
    save_state active || true
    emit "$BAR_BUSY"
    ;;

  start|tool-start|tool-done)
    # Во время работы всегда показываем залитый на 100% бар (state 1 = normal).
    # compact — это Pre/PostCompact: сжатие идёт посреди хода, сессия занята,
    # и без этого события хук свалился бы в `unknown` с серым баром.
    # Происхождение промпта считается один раз: им пользуются и turnFrom, и
    # снятие ожидания.
    if [ "$event" = "start" ]; then
      TURN_ORIGIN="$(turn_origin || true)"
      sid="$in_session_id"
      # Проверка встроенным `[`: на обычном промпте снимать нечего, и rm не запускается.
      [ -n "$sid" ] && { [ -e "$state_dir/$sid.autocompact" ] || [ -e "$state_dir/$sid.notice" ] || [ -e "$state_dir/$sid.marked" ]; } \
        && rm -f -- "$state_dir/$sid.autocompact" "$state_dir/$sid.notice" "$state_dir/$sid.marked" 2>/dev/null || true
    fi
    # Файл диалога снимается до записи состояния: догон, увидевший, что файла
    # нет, не воскресит его.
    if [ "$event" = start ] || { [ "$event" = tool-done ] && [ "$in_tool_name" = AskUserQuestion ]; }; then
      sidecar_clear dialog || true
    fi
    if [ "$event" = start ]; then
      sidecar_clear answer || true
      sidecar_clear attention || true
    fi
    [ "$event" != tool-done ] && { snooze_turn_over || true; }
    save_state active || true
    [ "$event" = "tool-start" ] && { dialog_write || true; }
    if [ "$event" = "start" ]; then
      prune_state || true; wait_clear_on_prompt || true; dock_skills_log || true
      decisions_on_prompt || true
      divergence_log || true
    fi
    [ "$event" = "tool-done" ] && { decisions_up || true; outcomes_pr || true; outcomes_msg || true; subscribe_log || true; }
    # Запись `question` придержана — и жёлтая полоса вкладки остаётся.
    [ -n "${HELD:-}" ] || emit "$BAR_BUSY"
    ;;

  session)
    # SessionStart, переданный из claude-wt-agent-state.sh (он уже стоит на
    # этом событии): новая сессия — запуск или /clear, у которого свой новый
    # id, — получает запись сразу, а не на первом промпте, чтобы доска знала,
    # что сессия чистая (`fresh`). Только если записи ещё нет: первый промпт,
    # успевший раньше, не перетирается. resume и compact здесь не пишут ничего
    # (сжатие ведёт PostCompact). Состояние idle с `updated` 0 — «ждёт ввода,
    # нового не сказано»: не мигает и непросмотренной не становится.
    sid="$in_session_id"
    source_kind="$in_source"
    if [ -n "$sid" ] && [ "$in_hook" = "SessionStart" ] && [ ! -f "$state_dir/$sid.state.json" ]; then
      case "$source_kind" in
        startup | clear) FRESH=true QUIET=false save_state idle || true ;;
      esac
    fi
    exit 0
    ;;

  attention)
    # Хук Notification приходит как на реальные запросы (разрешение/вопрос),
    # так и на простой («Claude is waiting for your input») через ~60с после
    # завершения работы. Во втором случае жёлтый не нужен — статус обычный.
    msg="$in_message"
    case "$msg" in
      *"waiting for your input"*)
        # Простой. Считается «проверено»: других сигналов о том, что человек
        # посмотрел на результат, у хуков нет, а это уведомление приходит уже
        # после того, как окно постояло законченным.
        #
        # Новостей в нём нет, поэтому `updated` остаётся от прошлой записи:
        # иначе взгляд на окно между концом хода и уведомлением терялся бы, и
        # сессия снова выглядела бы непросмотренной. Уже idle — не трогаем
        # запись вовсе: там нечего менять, а event `compact` после ручного
        # /compact превратился бы в `attention` и снова позвал бы.
        sid="$in_session_id"
        # Первое уведомление после погашенного idle notice (метка notice_gate):
        # ни записи, ни бара.
        if [ -n "$sid" ] && [ -f "$state_dir/$sid.notice" ]; then
          rm -f -- "$state_dir/$sid.notice" 2>/dev/null || true
          exit 0
        fi
        prev="$(prev_state "$sid")"
        # Первое уведомление после автокомпакта из review (метка с PostCompact)
        # — тоже мимо записи: автокомпакт состояние просмотра не меняет.
        if [ -n "$sid" ] && [ -f "$state_dir/$sid.autocompact" ]; then
          rm -f -- "$state_dir/$sid.autocompact" 2>/dev/null || true
          if [ "${prev%% *}" = "review" ]; then
            emit "$BAR_OFF"
            exit 0
          fi
        fi
        if [ "${prev%% *}" = "idle" ]; then
          emit "$BAR_OFF"
          exit 0
        fi
        keep_at=""
        [ "${prev%% *}" = "review" ] && keep_at="${prev#* }"
        KEEP_UPDATED="$keep_at" QUIET="$(quiet_verdict idle)" save_state idle "$msg" || true
        emit "$BAR_OFF"          # простой → обычный
        ;;
      *)
        QUIET=false save_state question "$msg" || true
        emit "$BAR_ASK_BELL"     # внимание → жёлтый + bell
        ;;
    esac
    ;;

  stop)
    # Письмо, с которым шёл этот ход (шина, `<id>.mailin`), забираем сразу: пришедшее, пока хук работает, -
    # уже следующему ходу. Возвращённый ход отметку не гасит.
    [ -n "$in_session_id" ] && [ -f "$state_dir/$in_session_id.mailin" ] &&
      { mv -f -- "$state_dir/$in_session_id.mailin" "$state_dir/$in_session_id.mailturn" 2>/dev/null || true; }
    # Возвращённый ход не кончился: ни записи, ни бара, ни звонка.
    if scratchpad_block; then
      { mkdir -p "$state_dir" && echo '{"open":true}' >"$state_dir/$in_session_id.scratch.json"; } 2>/dev/null || true
      exit 0
    fi
    # Подсказка о долгом ответе не добавляет ходу второго возврата. Отметки читаем до их снятия.
    held="" held_away=""
    if [ -n "$in_stop_again" ]; then
      mark_open "$state_dir/$in_session_id.away.json" && held_away=1
      { [ -f "$state_dir/$in_session_id.scratch.json" ] || mark_open "$state_dir/$in_session_id.consult.json"; } && held=1
    fi
    [ -f "$state_dir/$in_session_id.scratch.json" ] && rm -f -- "$state_dir/$in_session_id.scratch.json" 2>/dev/null
    consult_block "$held_away" && exit 0
    away_block "$held" && exit 0
    snooze_turn_over || true
    # Работа закончена, результат ещё никто не смотрел. Тихий ли это конец
    # (quiet), решается до записи: менеджер звонит и мигает по первой же
    # версии review, переправлять её поздно.
    sidecar_clear dialog || true
    answer_write || true
    QUIET="$(quiet_verdict review 1)" save_state review || true
    emit "$BAR_OFF"
    ;;

  fail)
    # Звоним в bell для внимания, но прогресс-бар сразу гасим,
    # чтобы статус не «висел» после прерывания/ошибки.
    # Для списка сессий это тот же «ждёт проверки»: агент встал, к нему надо
    # вернуться — тем более после ошибки.
    sidecar_clear dialog || true
    QUIET=false save_state review || true
    emit "$BAR_FAIL"
    ;;

  *)
    save_state unknown || true
    emit "$BAR_UNKNOWN"
    ;;
esac
