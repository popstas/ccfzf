# Autoextend (часть ccfzf) — план

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `claude-wt session extend` печатает `.` в простаивающую сессию Claude, и ход от этой `.` не виден никому: ни хуку состояния, ни агрегатору, кроме сдвига `cacheAt`.

**Architecture:** Команда — близнец `session compact` на общем `typeSession` (cli/lib/type-session.mjs), отличаются текст, `command` журнала и отказ не-Claude. Признак хода — строка-намерение `command: "extend"` в `~/.ccfzf/typed.jsonl` плюс промпт ровно `.`; хук по нему ставит метку `<id>.autoextend`, в записи меняет одно поле `quiet: true` (как автокомпакт: менеджер глушит звонок Claude Code после хода) и до конца хода больше ничего не пишет, агрегатор по тем же строкам журнала прячет пару `.` из начала хода, «чем занята», счёта промптов и засева доски.

**Tech Stack:** Node без зависимостей (`node:`), bash + jq (хук), python3 stdlib внутри `ccfzf`.

**Spec:** `docs/superpowers/specs/2026-12-19-autoextend-design.md` (дизайн, решения Стаса, контракт команды).

**База:** origin/main после мержа #138, #140, #141 (стек «таблица агентов»). До мержа реализацию не начинать; после — `git rebase origin/main` ветки `feat/autoextend`.

## Global Constraints

- CLI — только `node:`-модули; python — stdlib. Комментарии в коде и коммиты по-русски, README и `docs/*.md` по-английски. Коммиты conventional.
- Текст команды — ровно `.`; текст вступления — ровно «`.` - продление кеша, ответь `.` и ничего не делай».
- Журнал: `command: "extend"`, строка `result: "sending"`, `step: "enter"`, `atSec`, `minIdle` (когда задан) — до Enter.
- Слаги `reason`, коды 0/1/2/3, поля `--json` — как у `session compact` (таблица в docs/claude-wt.md, раздел `session compact`). Новый слаг только `not-claude` (см. «Отступления»).
- Окно свежести строки журнала для хука — 120 с (как `AUTOCOMPACT_FRESH`).
- После #138 в `cli/` нельзя писать литералы `'codex'`/`'agy'` вне `cli/lib/agents.mjs` (сторож `tests/cli/agents-guard.test.mjs`), в python — вне `AGENTS` (`tests/test_agent_guard.py`).
- Репозиторий публичный: имён машин и приватных данных в код, доки и тесты не класть.

## Review Focus

- Человек сам набрал `.` (журнала extend нет, строка чужая, старше 120 с или `command: "compact"`) — обычный ход, громкий, с `turnAt`/`prompt`. Тест в Task 2 и Task 3.
- Ребёнок без нового вступления на `.` работает: вызывает инструменты, пишет длинный ответ — ход всё равно тихий; но `AskUserQuestion` или запрос разрешения ломают тишину: это вопрос человеку, он должен прозвенеть. Тест в Task 2.
- `.` пришла в сессию в `review` с непросмотренным громким результатом, с `wait.json` (`external` и `question`) — после хода и idle-уведомления в записи изменилось только `quiet` (стало `true`), `updated`/`loudAt` прежние, `wait.json` на месте. Тест в Task 2.
- Письмо шины будит сессию после `stop` `.`-хода без UserPromptSubmit (приёмник `claude-wt msg hook claude` стоит на Stop) — продолжение уже не продление: хук пишет его как обычно. Тест в Task 2.
- Несколько периодов подряд (`.`→`.`, `.`→`.`), потом настоящий промпт — агрегатор отдаёт `turnAt` и `doing` настоящего хода, `cacheAt` — от последнего ответа; хук после настоящего хода работает как обычно. Тест в Task 2 и Task 3.
- Отказ после строки `sending` (Enter не дошёл, `unknown`) и человек в течение 120 с набрал `.` — ход тихий по ошибке. Принимается (узкое окно, только при тексте ровно `.`); тест не нужен, строка в docs/hooks.md.

---

### Task 1: команда `session extend`

**Files:**
- Create: `cli/lib/commands/session-extend.mjs`
- Modify: `cli/lib/commands/session-compact.mjs` (вынести разбор и проверки в общую функцию)
- Modify: `cli/claude-wt.mjs` (USAGE ~строка 36, описание `--min-idle`/`--dry-run` ~238/252, таблица команд ~364)
- Modify: `README.md` (если там есть список команд `session *`), `docs/claude-wt.md` (синопсис ~32, новый раздел после `session compact` ~326, таблица кодов ~1574, упоминания ~2206/2386)
- Test: `tests/cli/session-extend.test.mjs` (по образцу `tests/cli/session-compact.test.mjs`), `tests/cli/help.test.mjs`

**Interfaces:**
- Produces: `export function idleType(spec, args, opts, env)` в `cli/lib/commands/session-compact.mjs`; `spec = { name: 'compact'|'extend', text: string, refuse?: (row) => {reason, error}|null }`. Тело — нынешнее `sessionCompact`, с `spec.name` в USAGE/ошибках и в `entry.command`, `spec.refuse` проверяется в `before` после `disabled`. `sessionCompact = (a, o, e) => idleType({ name: 'compact', text: TEXT }, a, o, e)`.
- Produces: `cli/lib/commands/session-extend.mjs`: `export const TEXT = '.'`, `export default (args, opts, env) => idleType({ name: 'extend', text: TEXT, refuse: notClaude }, args, opts, env)`.
- `notClaude(row)`: `agentOf(row.vendor).key !== 'claude'` → `{ reason: 'not-claude', error: \`${label} sessions are not extended\` }` (`agentOf` из `cli/lib/agents.mjs` после #138; пустой `vendor` — Claude).
- Журнал: строки `{command: 'extend', minIdle?, id, name, host, text: '.', result, step?, atSec, ...}` — их пишет `typeSession`.

- [ ] **Step 1: тесты** в `tests/cli/session-extend.test.mjs`, мир — копия `setup()` из session-compact.test.mjs с `['session', 'extend', ...]`, `GOOD.text = [sent('.')]`:
  - `ok`: `r.o` = `{code:0, ok:true, result:'ok'}`; вызовы ssh `probe`, `text` с `payload.text === '.'`, `enter`; в журнале строка `{command:'extend', result:'sending', step:'enter'}` записана до вызова `enter` (`calls[2].logged` больше числа строк до неё) и итоговая `{command:'extend', result:'ok', text:'.'}`; `--min-idle 52` → `minIdle: 52` в обеих.
  - `autoCompact: false` → `disabled`, без ssh.
  - строка с `vendor: 'codex'` → `not-claude`, код 1, без ssh; то же с `vendor: 'agy'`.
  - `--min-idle 60` при простое 58 мин → `min-idle`; нет `cacheAt` → `min-idle`.
  - поле не пусто до печати (`screen('.')`) → `input-busy`; после `text` поле пусто (`sent('')`) → `not-landed`, Enter не нажат.
  - `--dry-run` → `result:'dry-run'`, только `probe`, журнал пуст.
  - лишний аргумент, `--kind x` → `usage`.
  - `help.test.mjs`: `claude-wt --help` содержит `session extend <session> [--min-idle <min>] [--dry-run]`.
- [ ] **Step 2:** `node --test tests/cli/session-extend.test.mjs` — FAIL (нет команды).
- [ ] **Step 3:** `idleType` в session-compact.mjs, session-extend.mjs, регистрация `'session extend': cmd('session-extend')`, USAGE и строки флагов (`--min-idle`/`--dry-run`: «session compact, session extend»).
- [ ] **Step 4:** `node --test tests/cli/session-extend.test.mjs tests/cli/session-compact.test.mjs tests/cli/help.test.mjs` — PASS (compact не сломан).
- [ ] **Step 5: доки.** docs/claude-wt.md: раздел `### session extend: the picker's cache extension` — что печатает, зачем (дети живого проекта не сжимаются, кеш продлевается), «те же гейты и таблица reason, что у `session compact`, плюс `not-claude`», журнал `command: "extend"` и ссылка на hooks.md#auto-extend; одна строка о проверке поля: поле до печати обязано быть пустым, поэтому вхождение `.` после вставки однозначно (`boxHasText`). Таблица кодов: `session extend` never resend (`reason: unknown`), как compact.
- [ ] **Step 6: коммит** `feat(claude-wt): session extend — точка в поле ввода для продления кеша`.

Проба поля для одного символа (проверено чтением `cli/lib/type.mjs`): `checkText('.')` пропускает; `inputBox` снимает бледную заглушку, поэтому пустое поле — `''`; до печати поле обязано быть пустым (`input-busy` иначе), значит `boxHasText(box, '.')` (`squash(box).includes('.')`) после вставки даёт истину только от нашей `.`. Менять `boxHasText` не нужно; тест `not-landed` выше это закрепляет.

### Task 2: тихий ход в хуке

**Files:**
- Modify: `hooks/wt-progress.sh` — `autocompact_sent` (~1671) обобщить, ветки `start|tool-start|tool-done` (~1807), `attention` (~1853), `stop` (~1896), `fail` (~1906)
- Modify: `docs/hooks.md` — таблица файлов (строка `wt-progress.sh`: `<id>.autoextend`), новый раздел `## Auto-extend` после `## Auto-compact`
- Test: `tests/test_autoextend_hook.py` (мир — `World` из `tests/test_quiet_hook.py`, журнал — как `CompactWorld.journal` с `command: "extend"`, `text: "."`)

**Interfaces:**
- Produces: `typed_sent <sid> <command>` — бывшая `autocompact_sent` с параметром `command`; вызов в PreCompact становится `typed_sent "$sid" compact`. Окно `AUTOCOMPACT_FRESH` (120) общее.
- Produces: метка `$state_dir/<id>.autoextend`, одна строка — фаза `started` или `stopped`; её ставит `start`, `stop` переводит в `stopped`, снимают следующий не-extend `start`, idle-уведомление и выход из тишины.

Правила (в этом порядке, до любой записи):
1. `start`: stdin без `agent_id`, `.prompt` ровно `.`, `typed_sent "$sid" extend` → записать метку `started`, в `<id>.state.json` (если он есть) поставить `quiet: true` атомарно (jq во временный файл + `mv`), все прочие поля байт в байт — только если `quiet` уже `true` или `loudAt >= updated` (тогда расчёт «просмотрено» у пикера `min(loudAt, updated)` и у менеджера `quietHidesButton` не меняется; иначе `quiet` не трогать: неизменность просмотренности главнее звонка), и `exit 0`: без `save_state`, без `wait_clear_on_prompt`, `answer_clear`, `dialog_clear`, `prune_state`, `dock_skills_log`, `decisions_on_prompt`, `divergence_log`, без снятия `<id>.autocompact` и без `emit` (бар не трогается). Иначе — снять метку и дальше как сейчас.
1а. Метка `started`, `start` с `agent_id` (промпт субагента) → `exit 0` (уточнено финальным ревью); пробелы вокруг `.` не в счёт, как у агрегатора.
2. Метка `started`, `tool-start` с `AskUserQuestion` → снять метку, дальше как сейчас (вопрос человеку). Метка `started`, любой другой `tool-start`/`tool-done` → `exit 0`.
3. Метка `started`, `stop` или `fail` → метка становится `stopped`, `exit 0` (её ждёт idle-уведомление).
3а. Метка `stopped`, любое `tool-start`/`tool-done`/`stop`/`fail` → снять метку, дальше как сейчас: ход продолжило письмо шины (asyncRewake приёмника на Stop), это новость.
4. Метка есть, `attention` с `waiting for your input` → снять метку, `exit 0`. Метка есть, любое другое `attention` (разрешение, вопрос) → снять метку, дальше как сейчас (`question` и звонок).
5. `compact`, `session` — без изменений (сжатие посреди `.`-хода сохраняет прежнюю запись само: `KEEP_UPDATED`).

- [ ] **Step 1: тесты** (`state.json` сравнивается сырым текстом до и после):
  - `test_extend_turn_only_sets_quiet`: `finished(w)` (review, громкий), журнал extend, `start` с prompt `.`, `stop`, idle-уведомление → запись равна прежней с `quiet: true` (сравнение словарей, `updated` и `loudAt` прежние), `<id>.autoextend` нет после уведомления; ни одного вывода OSC 9;4 у хука.
  - `test_extend_mutes_bell_of_an_unseen_loud_result`: громкий `review` (`loudAt == updated`, окно не смотрели) → после хода `quiet: true`, `updated`, `loudAt`, `state` прежние (требование head 19.12: ни звонка, ни новой вспышки; звонок глушит менеджер по `quiet` без оглядки на `loudAt`).
  - `test_extend_does_not_set_quiet_when_it_would_change_seen`: запись с `quiet: false` и `loudAt < updated` → после хода запись байт в байт прежняя.
  - `test_extend_keeps_external_and_question_waits`: два прогона — `wait.json` с `kind: external`, затем с `kind: question` → после хода файл байт в байт тот же.
  - `test_extend_from_idle_stays_idle`: запись `idle` → после хода и уведомления та же, кроме `quiet: true`.
  - `test_extend_turn_with_tools_is_still_quiet`: между `start` и `stop` — `tool-start`/`tool-done` `Bash` → запись та же, кроме `quiet`.
  - `test_continuation_after_extend_stop_is_written`: ход extend до `stop`, затем `tool-start` `Bash` и `stop` без `start` → state `review`, `updated` новый, метки нет.
  - `test_a_question_during_extend_is_loud`: `tool-start` `AskUserQuestion` → state `question`, метки нет; и отдельно `attention` с текстом разрешения → state `question`, `quiet` false.
  - `test_next_real_prompt_ends_extend_mode`: ход extend, затем `w.turn("сделай Y")` → `review`, `turnFrom: human`, `prompt` = «сделай Y», метки нет.
  - `test_dot_without_journal_is_a_human_turn`: без журнала; журнал чужого `id`; старше 120 с; `command: "compact"`; строка `result: "ok"` без `sending` → обычный ход (`state` review, `prompt` `.` или прежний, `turnAt` сдвинут, `wait.json` снят).
  - `test_extend_prompt_must_be_exactly_a_dot`: журнал extend, prompt `. ` с текстом после или `..` → обычный ход.
  - `test_compact_still_uses_its_own_journal_line`: строка extend не делает PreCompact автокомпактом (`trigger` остаётся `manual`, review → idle).
- [ ] **Step 2:** `.venv/bin/python -m pytest -n auto --dist loadfile tests/test_autoextend_hook.py` — FAIL.
- [ ] **Step 3:** реализация по правилам 1–5 в `hooks/wt-progress.sh`; проверка метки — одна функция `extend_mode <sid>` (есть ли файл), вызываемая в начале каждой ветки.
- [ ] **Step 4:** `.venv/bin/python -m pytest -n auto --dist loadfile tests/test_autoextend_hook.py tests/test_autocompact_hook.py tests/test_quiet_hook.py tests/test_hook_contract.py tests/test_hooks.py` — PASS.
- [ ] **Step 5: аудит остальных хуков** (сделан при планировании по живому `~/.claude/settings.json`; при реализации сверить, вывод — в docs/hooks.md): UserPromptSubmit — `claude-wt-statusline.sh --hook` (кеш скиллов статуслайна), `session-name-from-branch.sh` (вне репо; у детей выходит сразу, промпт не читает), `pending-title-hook.sh` скилла session-rename (вне репо; применяет очередь переименования на любом промпте, текст не читает — нейтрально); Stop — `claude-wt msg hook claude` (приёмник шины; его продолжение хода ловит правило 3а). Сводка, decisions, dock skills, ответы/вопросы (`answer.json`, `choices`, `dialog.json`, `asked.json`), divergence, тихие дети head (`quiet_verdict` головы смотрит на `state.json` ребёнка, `state` в нём не меняется) — внутри `wt-progress.sh`, выключены ранним выходом. Озвучка — только явный `claude-wt say` агента, хуки её не зовут.
- [ ] **Step 6: доки** `## Auto-extend` в docs/hooks.md: признак (промпт ровно `.` + строка `sending`/`extend`/`enter` этого `id` не старше 120 с), метка и её жизнь, что не меняется (state, `updated`, `wait.json`, `loudAt`, `quiet`, вопросы, `summary`, `prompt`, `answer.json`, `turnAt`/`humanAt`/`turnFrom`, бар), выход из тишины на вопросе, узкое окно ложной тишины (человек набрал `.` в те же 120 с после отказа Enter).
- [ ] **Step 7: коммит** `feat(hooks): ход от точки session extend тихий`.

### Task 3: агрегатор не видит пару `.`

**Files:**
- Modify: `ccfzf` (python): `_autocompact_marks` (~7133), `tail_facts.pick` (~1759–1933), `count_prompts` (~4124), `dock_seed_file`/`dock_seed` (~7150/7226)
- Modify: `docs/state.md` (у `cacheAt` и начала хода — строка про extend)
- Test: `tests/test_extend_transcript.py` (харнесс — как `tests/test_cache_at.py`: `harness.load()`, `_human`, `_answer`)

**Interfaces:**
- Produces: `_typed_marks(typed_log, command) -> {sid: [atSec]}` (бывшая `_autocompact_marks`, вызовы dock_seed → `_typed_marks(typed_log, "compact")`); читает только строки, где в сырых байтах есть `"command"` и нужное слово, до `json.loads`.
- Produces: `extend_marks() -> {sid: [atSec]}` — лениво, один раз за процесс, из `os.environ.get("CLAUDE_WT_TYPED_LOG") or ~/.ccfzf/typed.jsonl`.
- Produces: `is_extend_prompt(o, sid, marks) -> bool`: `is_human_message(o)`, текст записи (`text_of(content_of(o))`) после `strip()` равен `.`, и `stamp_of(o)` в `[at - 5, at + 120]` для какого-то `at` из `marks.get(sid)`.

Правило (уточнено финальным ревью): записи от extend-промпта до ответа основной цепочки с `end_turn` включительно или до более ранней записи нового хода (реплика человека, письмо другой сессии или уведомление — `user` с `origin`) — «ход продления». В нём `pick` считает только `cache_at` (через `cache_stamp`); для `doing`, `turn_at`, `stop`, `pending`, `peek/pre`, `closed` таких записей нет. Журнал читается только если в хвосте есть подстрока `"."` (дёшево для всех остальных сессий: путь списка проектов не дорожает). `count_prompts` не считает extend-промпт. `dock_seed_file` не снимает `fresh` из-за extend-промпта (как для автокомпакта).

- [ ] **Step 1: тесты**:
  - `test_extend_pair_moves_cache_at_only`: человек «сделай X» (T0) → ответ «готово» (T1, кеш) → extend `.` (T2, строка журнала `atSec = T2 - 1`) → ответ `.` (T3, кеш). `tail_facts`: `doing == "готово"`, `turn_at == T0`, `agent["state"] == "review"`, `agent["cacheAt"] == T3`.
  - `test_two_extend_periods`: две пары подряд → то же, `cacheAt` от второго ответа.
  - `test_real_prompt_after_extend`: пара, затем «сделай Y» (T4) и ответ → `turn_at == T4`, `doing` — новый ответ.
  - `test_dot_without_journal_is_a_turn`: та же пара без строки журнала (и со строкой чужого `id`, и с `atSec` на 10 минут раньше) → `turn_at == T2`, `doing == "."` (как сейчас).
  - `test_extend_prompt_not_counted`: `count_prompts` по файлу с «сделай X» и extend `.` → 1.
  - `test_dock_seed_extend_keeps_fresh`: свежий файл, extend `.`, затем `/sdd-compact` от человека → фаза `start`.
  - `test_extend_after_compaction_keeps_compact_at`: `compact_boundary`, затем пара extend → `agent["compactAt"]` прежний (state `idle`), `cacheAt` от ответа на `.`.
  - `test_state_turn_at_of_hooked_session`: `--state` и дамп хуковой сессии (как в `test_cache_at.py::test_обе_дороги`): `state.json` после extend-хода (как его оставляет Task 2: прежний, `quiet: true`) и транскрипт с парой extend → в `agent` прежние `state`, `updated`, `summary`/`lastSummary`, `prompt`, `turnAt`, `doing` строки дампа, `quiet: true`; `cacheAt` (в `agent` и в дампе) — от ответа на `.`. На `agent.updated` и `state` держатся гашение предков и выбор кандидата пикером.
- [ ] **Step 1а: прочие читатели транскрипта** (поручение head 19.12). Найти всех, кто берёт последнюю реплику или последний промпт мимо `tail_facts.pick`: кадр ответов пикера (`answer.json` и его запасной путь), бот claude-wt (`cli/lib/bot/`), сводки (`summary_program`/`prompt_program`/`assistant_text_program` хука, `summarize_transcript` на `fail`/`attention`), `last_message_at`, `outcomes-history.mjs`, `advisor-usage.mjs`, codex/agy-пути не в счёт. Каждый, кто отдаёт текст или время последнего ответа/промпта человеку или читателю `--state`, — в фильтр через `is_extend_prompt` (python) или его JS-близнеца рядом с читателем; список и решение по каждому — в отчёт head. Не нашлось — так и написать.
- [ ] **Step 2:** `.venv/bin/python -m pytest -n auto --dist loadfile tests/test_extend_transcript.py` — FAIL.
- [ ] **Step 3:** реализация. В `pick` — предварительный прямой проход по разобранным записям хвоста, только когда в данных есть `"."` и у `sid` есть метки: множество индексов «хода продления»; в обратном цикле запись из множества проходит только через `cache_at`.
- [ ] **Step 4:** `.venv/bin/python -m pytest -n auto --dist loadfile tests/test_extend_transcript.py tests/test_cache_at.py tests/test_compact_boundary.py tests/test_turn_from_transcript.py tests/test_prompt_count.py tests/test_facts_cache.py tests/test_state_mode.py` и тесты доски (`grep -l dock_seed tests/*.py`) — PASS.
- [ ] **Step 5: доки** docs/state.md: «the reply to a `session extend` dot moves `cacheAt`; the dot itself and its reply do not move the turn start, `doing` or the prompt count» (рядом с `cacheAt`, ~436).
- [ ] **Step 6: коммит** `feat(ccfzf): пара точки session extend не ход`.

### Task 4: строка во вступлении

**Files:**
- Modify: `cli/lib/commands/session-spawn.mjs` — `intro(me, cwd, fork)` (~238; после #138 выбирается через `INTROS`)
- Modify: `docs/children.md` или `docs/claude-wt.md` (где описано вступление Claude-ребёнка)
- Test: существующий тест вступления в `tests/cli/` (`grep -l "дочерняя сессия" tests/cli`)

- [ ] **Step 1: тест**: вступление обычного и `--fork` ребёнка (Claude) содержит строку ``'`.` - продление кеша, ответь `.` и ничего не делай.'``; вступления codex и agy её не содержат.
- [ ] **Step 2:** FAIL → **Step 3:** строка отдельным абзацем перед `reply` в обоих ветвях `intro` → **Step 4:** PASS.
- [ ] **Step 5: коммит** `feat(spawn): вступление объясняет точку продления`.

### Task 5: прогон, ревью, PR (по команде head)

- [ ] `.venv/bin/python -m pytest -n auto --dist loadfile tests` и `node --test 'tests/cli/**/*.test.mjs'` — всё зелёное (число тестов — в отчёт).
- [ ] `claude-wt review`: exit 2 с `codex limit` — без ревью, строка в описание PR; CRITICAL/MAJOR проверить и поправить; итог — в описание PR.
- [ ] Пуш `feat/autoextend`, PR в `main`. Мерж и деплой не делать.

## Решения head (19.12)

Звонок: ход от `.` не звенит и не даёт новой вспышки даже при непросмотренном громком результате (заменяет прежнее 1a; механика — в спеке); 2a — вопрос посреди `.`-хода громкий; 3a — слаг `not-claude`; tool-done без статистики — принято; ADR — передан head, пока хватает docs/hooks.md. Исполнение — inline (superpowers:executing-plans), после мержа #138/#140/#141 и команды head.

## Отступления от контракта и открытое (для head)

1. **Новый слаг `not-claude`** (код 1) для codex/agy. Сейчас такая сессия получила бы `not-running` (у неё нет записи `~/.claude/sessions`) — неверная причина в журнале пикера. Пикер codex/agy и так не выбирает; `session compact` не трогаю.
2. **Вопрос посреди `.`-хода громкий**: `AskUserQuestion` или запрос разрешения снимают тишину (иначе ребёнок без нового вступления, полезший в инструменты, повиснет невидимым). Спека говорит «вопросы не меняются» — я читаю это как «прежние вопросы»; нужно подтверждение.
3. **Не трогаю `last_message_at` и `mtime` строки** (возраст в списке проектов, `activityAt` дампа, запасной `agent.updated` при нуле в `state.json`): пара `.` их двигает. Затемнение пикера от этого не зависит: `lastActivity` = `agent.updated` (ccfzf-picker `session-agent.js` `lastActivityAt`), к `mtime` откат только при `updated` 0, а у продлеваемого ребёнка (контекст >= 16%) запись хука есть и `updated` не двигается. Замкнутого продления нет; фильтр в `last_message_at` стоил бы чтения журнала на горячем пути.
4. **Журнал целиком**: агрегатор читает `typed.jsonl` весь (сейчас 91 КБ), но только когда в хвосте транскрипта есть `"."`, и лениво раз за процесс. Ротации у журнала нет; расти будет на ~100 строк в день от extend.
5. **`quiet: true` вместо «запись не трогать»**: звонит сам Claude Code, менеджер глушит по `quiet` (без `loudAt`). Не глушится: окно с явным «непросмотрено» (`agentUnread`, Mark unread новее фокуса — так решил менеджер) и запись с `quiet: false` при `loudAt < updated` (ставить `quiet` там — сменить просмотренность). Средствами ccfzf это не закрыть; гонка: ключ ложится за ≤2 с после `quiet`, а звонок в конце `.`-хода — через секунды после `start` (проверить вживую по журналу WezTerm `bell mute (quiet)`).
6. **Статистика под меткой**: `tool-done` внутри `.`-хода не пишет `decisions_up`, `outcomes_pr`, `outcomes_msg` — ребёнок без нового вступления, сделавший на `.` реальную работу, теряет строки статистики. Принимаю (такой ход — сбой, вступление его запрещает).
7. **ADR?** «Служебный ход по строке-намерению в typed.jsonl» теперь у двух команд (compact, extend) и у хука, и у агрегатора. Предлагаю ADR от head, сам не пишу.
8. **Порядок**: Task 1 зависит от `agentOf` из #138, Task 4 — от `INTROS` из #138; #140/#141 мои файлы не трогают (ccfzf python — блоки агентов, не разбор транскрипта). Начну после мержа стека и rebase.
