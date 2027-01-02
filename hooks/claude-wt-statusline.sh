#!/usr/bin/env bash
# Стоимость сессии и заполненность контекста для windows11-manager / claude-wt.
#
# Хуку такого не дают: в его stdin есть session_id, transcript_path, cwd,
# permission_mode, effort — и ни одного поля про токены, деньги или время.
# Статуслайну дают всё: context_window (включая размер окна) и cost приходят
# готовыми. Размер окна принципиален — из транскрипта его не вычислить, а без
# него проценты не посчитать: у одной сессии окно 200k, у соседней миллион.
#
# Поэтому вход статуслайна перехватывается здесь и кладётся рядом с состояниями
# сессий, а wt-progress.sh на своём следующем событии складывает эти числа в
# <id>.state.json. Читателю на Windows по-прежнему один файл на сессию, и
# лишних сетевых чтений не появилось.
#
# Регистрируется в settings.json как statusLine.command вместо самого
# ccstatusline — тот запускается отсюда и получает нетронутый вход.

set -uo pipefail

# Форк-уточнение (`claude-wt session clarify`): сессия не настоящая, по ней не пишем ничего.
[ "${CLAUDE_WT_CLARIFY:-}" = 1 ] && { cat >/dev/null 2>&1 || true; exit 0; }

input="$(cat 2>/dev/null || true)"
state_dir="${CLAUDE_WT_STATE_DIR:-$HOME/.claude/claude-wt}"

# Статуслайн вызывается на каждое событие сессии и вдобавок по таймеру
# refreshInterval — много чаще, чем меняется целый процент или целый доллар.
MIN_AGE=5

# jq ... > ЦЕЛЬ атомарно: вывод во временный файл и rename; jq упал -
# временный файл убирается, ЦЕЛЬ не тронута.
#   jq_replace ЦЕЛЬ АРГУМЕНТЫ_JQ...
jq_replace() {
  local target="$1" tmp="$1.$$"
  shift
  if jq "$@" >"$tmp" 2>/dev/null; then
    mv -f "$tmp" "$target" 2>/dev/null || rm -f "$tmp" 2>/dev/null || true
  else
    rm -f "$tmp" 2>/dev/null || true
  fi
}

# Токены контекста по транскрипту — для времени, когда статуслайну их не дают.
# После /compact и --resume Claude Code обнуляет счётчики в context_window до
# следующего запроса к API, и процент падал в ноль: пикер показывал 0% у сессии,
# где /context насчитывал 91.8k. В хвосте транскрипта (последний мегабайт) ищется
# самое позднее из двух:
#   - ответ основной ветки с usage (возобновлённая сессия) — его счёт и есть
#     настоящий;
#   - граница сжатия (compact_boundary) — тогда compactMetadata.postTokens
#     (сводка и сохранённые сообщения) плюс постоянная часть: системный промпт,
#     инструменты, память, скиллы. Её в транскрипте нет, и она выводится из
#     запросов (запрос — ответ основной ветки с usage; строки с одним message.id
#     — один запрос; синтетический ответ Claude Code с нулями — не запрос):
#       - была прошлая граница и запрос после неё — его счёт минус её
#         postTokens: та же сессия, те же инструменты. Берётся самая поздняя
#         такая граница; разность не больше нуля (postTokens тоже оценка) —
#         граница пропускается;
#       - иначе меньший из первых двух запросов сессии: первый часто раздут
#         списком инструментов до подключения MCP (p90 ошибки +42%).
#     Прошлая граница обычно далеко от хвоста, поэтому здесь файл читается
#     весь, но через grep -F только по строкам с границей или usage: 180 МБ
#     дают ~12 МБ и ~0.2 с. Путь «последнее — ответ» читает только хвост.
# Это оценка: /context считает сам. Замер на реальных сжатиях —
# cli/scripts/compact-estimate-eval.py. Похожая логика (без прошлых границ) —
# в claude-statusline-todo (transcriptContextTokens), откуда пришла.
#
# $2 = boundary — годится только граница сжатия: на PostCompact последний ответ
# с usage — ещё досжатый, и вместо оценки уехало бы прежнее число.
context_estimate() {
  local tp="$1" need="${2:-}" last
  [ -n "$tp" ] && [ -f "$tp" ] || return 0
  last="$(tail -c 1048576 "$tp" 2>/dev/null | jq -Rsr --arg need "$need" '
      def reply: .type == "assistant" and (.isSidechain | not)
                 and (.message.usage | type) == "object";
      last(split("\n")[] | fromjson? | objects
           | select(reply or (.type == "system" and .subtype == "compact_boundary"))) as $x
      | if $x == null then empty
        elif $x.type == "assistant" then
          if $need == "boundary" then empty
          else $x.message.usage
               | (.input_tokens // 0) + (.cache_creation_input_tokens // 0)
                 + (.cache_read_input_tokens // 0) + (.output_tokens // 0) end
        else "boundary" end' 2>/dev/null)" || true
  [ "$last" = boundary ] || { [ -n "$last" ] && printf '%s\n' "$last"; return 0; }
  # grep -a: строку с байтом не из UTF-8 grep без него выбрасывает («binary
  # file matches»), и за ответ после границы шёл следующий.
  # .cur — последняя граница: postTokens и первый запрос после неё; .base —
  # постоянная часть по самой поздней годной прошлой; .first — первые два запроса.
  grep -aF -e '"compact_boundary"' -e '"usage"' "$tp" 2>/dev/null \
    | jq -Rnr '
      def toks: (.input_tokens // 0) + (.cache_creation_input_tokens // 0)
                + (.cache_read_input_tokens // 0);
      reduce (inputs | fromjson? | objects) as $r ({first: [], ids: []};
        if $r.type == "system" and $r.subtype == "compact_boundary" then
          (if .cur.r != null and (.cur.pt | type) == "number" and .cur.r > .cur.pt
           then .base = .cur.r - .cur.pt else . end)
          | .cur = {pt: $r.compactMetadata.postTokens, r: null}
        elif $r.type == "assistant" and ($r.isSidechain | not)
             and ($r.message.usage | type) == "object"
             and $r.message.model != "<synthetic>" then
          ($r.message.usage | toks) as $t
          | (if .cur != null and .cur.r == null then .cur.r = $t else . end)
          | if (.first | length) < 2 and (($r.message.id // null) as $id
                | $id == null or (.ids | index([$id]) | not))
            then .first += [$t] | .ids += [$r.message.id // null] else . end
        else . end)
      | (.cur.pt | numbers) + (.base // (.first | min) // 0)' 2>/dev/null || true
}

# Доля до автокомпакта (compactPct) при токенах $t по прошлой записи: прошлые
# токены $pt и доля $pc дают коэффициент. Прошлого нет - 0, «граница неизвестна».
JQ_RESCALE='def rescale($t; $p):
  (($p.contextTokens | numbers | select(. > 0) | floor) // 0) as $pt
  | (($p.compactPct | numbers | select(. > 0) | floor) // 0) as $pc
  | if $pt > 0 and $pc > 0 then ([($t * $pc / $pt | round), 100] | min) else 0 end;'

save_status() {
  command -v jq >/dev/null 2>&1 || return 0

  local id target prev now tokens transcript model est="" line="" last="" proc="" stat="" fields=() gone=""
  # Разделитель \x1f, а не таб: таб для read — пробельный, и пустое поле
  # посередине схлопнулось бы, сдвинув транскрипт на место токенов.
  #
  # `model` — сырой model.id (claude-sonnet-5-5, claude-opus-5-5[1m]): по нему
  # карточки исполнителей рисуют букву модели. Статуслайн перерисовывается и
  # после /model, так смена модели по ходу сессии доезжает сама. Хуку модели не
  # дают, и `--hook`/`--compact` ниже её не трогают.
  IFS=$'\x1f' read -r id tokens transcript model < <(jq -r '[(.session_id // ""),
      (.context_window.total_input_tokens // "" | tostring),
      (.transcript_path // ""),
      ((.model | objects | .id) // "" | strings | gsub("[\u0000-\u001f\"\\\\]"; ""))] | join("\u001f")' \
      <<<"$input" 2>/dev/null) || true
  [ -n "$id" ] || return 0

  mkdir -p "$state_dir" 2>/dev/null || return 0
  target="$state_dir/$id.status.json"

  # Признак процесса claude для переноса расхода: pid и время старта (22-е поле
  # /proc/<pid>/stat — один pid после перезагрузки повторяется). Чтение средствами
  # bash, без новых процессов. Нет CLAUDE_PID или /proc не читается — пусто,
  # перенос не пересчитывается.
  if [[ ${CLAUDE_PID:-} =~ ^[0-9]+$ ]]; then
    { read -r stat <"/proc/$CLAUDE_PID/stat"; } 2>/dev/null || true
    # comm в скобках бывает с пробелами: поля считаются после последней `)`.
    read -ra fields <<<"${stat##*) }"
    [ -z "${fields[19]:-}" ] || proc="$CLAUDE_PID:${fields[19]}"
  fi

  now="$(date +%s)"
  prev="$(stat -c %Y "$target" 2>/dev/null || echo 0)"
  if [ $((now - prev)) -lt "$MIN_AGE" ]; then
    # Свежий файл не переписывается — кроме двух случаев. Смена процесса: перенос
    # расхода считается по первому показанию нового, а к следующей перерисовке в
    # нём уже был бы новый расход. Смена модели: /model перерисовывает строку один
    # раз, и без исключения новая модель ждала бы следующей перерисовки
    # (refreshInterval). Проверка без запуска процессов: jq -c пишет поля ровно
    # так, `"costProc":"<pid:старт>"` и `"model":"<id>"`.
    IFS= read -r line <"$target" 2>/dev/null || true
    if [ -z "$proc" ] || [[ $line == *"\"costProc\":\"$proc\""* ]]; then
      [ -n "$model" ] || return 0
      case "$line" in *"\"model\":\"$model\""*) return 0 ;; esac
    fi
  fi

  # Округление здесь, а не у того, кто показывает: доллары нужны с точностью до
  # доллара, проценты — до процента, и число, которое дёргается на каждую
  # копейку, заставляло бы панель перерисовывать строку без всякого повода.
  #
  # Знаменатель — context_window_size из того же объекта, а не константа: 200k
  # и 1M дают на одних и тех же токенах впятеро разный процент. И не
  # used_percentage: тот считается от окна автосжатия (400k у модели на 1M).
  # Размер кладётся в файл и сам (contextSize): по нему режим --compact считает
  # процент, когда входа статуслайна под рукой нет.
  #
  # `costUsdExact` — те же деньги с центами, для суммы по дереву head
  # (ccfzf tree_cost): десять сессий по $0.4 в целых долларах дают $0.
  # `costUsd` остаётся целым — его читают пикер, сортировка и windows11-manager.
  # В state.json точное поле не едет: wt-progress.sh переносит только costUsd.
  #
  # `total_cost_usd` — счётчик процесса, а не сессии. После --resume он берётся
  # из записи `cost-state` транскрипта, а та пишется только при чистом выходе:
  # после kill или отключения питания счётчик откатывается к последнему чистому
  # выходу, без него — к нулю. Поэтому при смене процесса один раз запоминается
  # `costCarry` = прежняя сумма − первое показание (не меньше 0; обе в центах,
  # иначе хвост округления копился бы с каждым перезапуском), и `costUsd`,
  # `costUsdExact` — уже счётчик плюс перенос. Перенос не накапливается, а
  # выводится из прежней суммы: два вызова разом получают одно и то же.
  #
  # Ноль токенов при известном окне — не пустой контекст, а счётчики, которые
  # Claude Code обнулил до следующего запроса (см. context_estimate).
  [ "$tokens" = 0 ] && est="$(context_estimate "$transcript")"
  [ -f "$target" ] && last="$(<"$target")"
  # Прежний процесс вышел - его перенос не уменьшается: чистый выход восстанавливает
  # в счётчике и расход после последней записи статуслайна, а прежняя сумма его не
  # видела. Жив - две claude на одной сессии, и такой перенос рос бы на каждой смене.
  if [[ $last =~ \"costProc\":\"([0-9]+):([0-9]+)\" ]]; then
    stat=
    { read -r stat <"/proc/${BASH_REMATCH[1]}/stat"; } 2>/dev/null || true
    read -ra fields <<<"${stat##*) }"
    [ "${fields[19]:-}" = "${BASH_REMATCH[2]}" ] || gone=1
  fi
  # Атомарно, как и всё остальное в этом каталоге: читатель на стороне
  # Windows никогда не увидит половину записи.
  #
  # `contextTokens` - те же токены, что идут в contextPct; `compactPct` - доля до
  # автокомпакта, `used_percentage` самого Claude Code. Он null или 0 после
  # /compact и --resume - тогда доля пересчитывается по прошлой записи.
  jq_replace "$target" -c --argjson now "$now" --arg est "$est" --arg model "$model" \
    --arg last "$last" --arg proc "$proc" --arg gone "$gone" "$JQ_RESCALE"'
      (.context_window // {}) as $c
      | (($c.context_window_size // 0)) as $size
      | (($c.total_input_tokens // 0) + ($c.total_output_tokens // 0)) as $used
      | (if $used == 0 then ($est | tonumber? // 0) else $used end) as $used
      | ((($c.used_percentage | numbers | select(. > 0)) // 0) | round | [., 100] | min) as $up
      | (($last | fromjson? | objects) // {}) as $p
      | (($p.costUsdExact | numbers) // ($p.costUsd | numbers) // 0) as $was
      | (((.cost // {}).total_cost_usd | numbers) // null) as $cost
      | (($p.costProc | strings) // "") as $wasproc
      | (if $proc != "" and $proc != $wasproc and $cost != null
         then {proc: $proc, carry: (([($was * 100 | round) - ($cost * 100 | round), 0,
                if $gone == "1" then ($p.costCarry | numbers) * 100 | round else empty end] | max) / 100)}
         else {proc: $wasproc, carry: (($p.costCarry | numbers) // 0)} end) as $k
      | (if $cost == null then $was else $cost + $k.carry end) as $total
      | {
          sessionId: (.session_id // ""),
          costUsd: ($total | round),
          costUsdExact: ($total * 100 | round / 100),
          costCarry: $k.carry,
          contextPct: (if $size > 0 then ($used / $size * 100 | round) else 0 end),
          contextSize: $size,
          contextTokens: $used,
          compactPct: (if $up > 0 then $up else rescale($used; $p) end),
          updated: $now
        }
      | if $k.proc != "" then .costProc = $k.proc else . end
      | if $model != "" then .model = $model else . end' <<<"$input"
  return 0
}

# Тот же скрипт висит на UserPromptSubmit и PreToolUse:Skill. Перехвата
# состояния там нет: во входе хука нет ни cost, ни context_window, и save_status
# записал бы нули поверх чисел статуслайна — а wt-progress.sh следом перенёс бы
# их в state.json. Рендерить статуслайн в этих вызовах тоже вредно дважды:
# показывать его некому, а stdout хука уходит в контекст модели вместе с ANSI-
# кодами (~500 символов на каждый промпт и каждый вызов скилла).
#
# Но передать вход дальше всё же надо: виджет "skills" в ccstatusline читает не
# stdin статуслайна, а свой кэш ~/.cache/ccstatusline/skills/skills-<id>.jsonl,
# который пишется только из `ccstatusline --hook`. Раз hook-команды в
# settings.json (в том числе с _tag: ccstatusline-managed) указывают сюда, без
# проброса кэш не пополняется и список скиллов всегда пуст.
# --compact <id> <транскрипт>: зовёт wt-progress.sh на PostCompact. Тот сразу
# переносит status.json в state.json, а статуслайн после сжатия ещё не
# перерисовывался — без пересчёта в state.json (его читают док и Home
# Assistant через windows11-manager) уезжал процент до сжатия и стоял до
# следующего события сессии. Окно берётся из contextSize прошлой записи;
# нет его или нет границы сжатия в хвосте — файл не трогается.
compact_status() {
  command -v jq >/dev/null 2>&1 || return 0
  local id="$1" transcript="$2" target est
  [ -n "$id" ] || return 0
  target="$state_dir/$id.status.json"
  [ -f "$target" ] || return 0
  est="$(context_estimate "$transcript" boundary)"
  [ -n "$est" ] || return 0
  jq_replace "$target" -c --argjson est "$est" "$JQ_RESCALE"'
      if (.contextSize | type) == "number" and .contextSize > 0
      then (.contextPct = ($est / .contextSize * 100 | round)
            | .compactPct = rescale($est; .)
            | .contextTokens = $est)
      else error("no size") end' "$target"
  return 0
}

if [ "${1:-}" = "--compact" ]; then
  compact_status "${2:-}" "${3:-}" || true
  exit 0
fi

if [ "${1:-}" = "--hook" ]; then
  if command -v ccstatusline >/dev/null 2>&1; then
    printf '%s' "$input" | ccstatusline --hook >/dev/null 2>&1 || true
  fi
  exit 0
fi

save_status || true

# Статуслайн важнее перехвата: что бы ни случилось выше, вход уходит дальше
# нетронутым, а сюда возвращается его вывод как есть.
#
# Прямой вызов, а не `npx -y ccstatusline@latest`: спецификатор latest обязан
# резолвиться в реестре заново на каждый запуск, и это давало ~1.7 с на вызов —
# при том, что дёргается statusLine по refreshInterval. npx оставлен запасным
# путём для машины, где пакет не стоит глобально.
if command -v ccstatusline >/dev/null 2>&1; then
  printf '%s' "$input" | ccstatusline
else
  printf '%s' "$input" | npx -y ccstatusline@latest
fi
