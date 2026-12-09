# Доводка кадра review: хук и `session end` - план

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** часть ccfzf доводки кадра review пикера: тихий ход извне стирает старые вопросы (п. 5 спеки) и команда `claude-wt session end` для `w`/`ц` пикера (п. 3).

**Architecture:** хук `hooks/wt-progress.sh`, `save_state`: на `stop` хода извне с `quiet=true` перенос `choices`/`freeQuestion` выключается (кроме `wait set --ask "-"`); `asked.json` уходит вслед за `choices` уже существующей строкой. `session end` - legacy-команда рядом с `session close`; общие сигнал, ожидание, сверка pid, отметка закрытия и выход из шины выносятся в `cli/lib/session-signal.mjs`.

**Tech Stack:** bash + jq (хук), pytest; Node без зависимостей (`node:`-модули), `node --test`.

**Spec:** `/home/popstas/projects/text/obsidian/home/Notes/claude-wt/Кадр review - доводка - дизайн.md`, пункты 3 и 5.

## Global Constraints

- Не меняется: правила отбора ждущих в windows11-manager, закрытие детей head через `session close` (вывод, коды, тесты).
- `session end`: без метки head и без проверки родства; сверка pid (pid + время старта процесса), отказ на работающую, SIGTERM, ожидание до 15 с, JSON-ответ.
- Тексты для человека - английские; комментарии в коде - русские.
- Синхрон: `USAGE` в `cli/claude-wt.mjs`, `docs/claude-wt.md`, README (список команд скиллов), `docs/hooks.md` (перенос вопросов).
- ADR не писать; кандидатов - coord одной строкой.

## Контракт `session end` (согласовать с B до Task 2)

```
claude-wt session end --session-id <uuid>
```

Ответ - всегда одна строка JSON на stdout.

| Исход | JSON | exit |
|---|---|---|
| вышла | `{ok:true, sessionId, pid, ended:true, waitedMs}` | 0 |
| нет/кривой `--session-id` | `{ok:false, error:"usage", why}` | 1 |
| процесса нет, транскрипт есть | `{ok:false, error:"not-running", sessionId, why}` | 1 |
| процесса нет и транскрипта нет | `{ok:false, error:"unknown-session", sessionId, why}` | 1 |
| работает (`claude agents` status `busy`) | `{ok:false, error:"busy", sessionId, pid, why}`, ничего не тронуто | 1 |
| pid не сходится с реестром | `{ok:false, error:"pid-mismatch", sessionId, pid, why}` | 1 |
| `claude agents` не ответил | `{ok:false, error:"unavailable", why}` | 1 |
| не вышла за 15 с | `{ok:false, error:"timeout", sessionId, pid, waitedMs, why}` | 3 |

- Только сессии Claude Code (codex-окна в `claude agents` нет - для них `not-running`/`unknown-session`).
- После выхода - как у `session close`: спутники `~/.ccfzf/prompts/<sid>.*` удалены, `~/.claude/claude-wt/<sid>.closed.json` (`by: "human"`), сессия ушла из шины. Запись `children` не трогается.
- Процесс вышел между проверкой и сигналом (ESRCH) - успех.
- SIGKILL нет.

## Review Focus

- Сессия ждёт ответа на вопрос (`AskUserQuestion`, status не `busy`) - закрывается, не `busy`. Тест в Task 2.
- pid переиспользован чужим процессом (procStart не совпал) - `pid-mismatch`, сигнала нет. Тест в Task 2.
- ESRCH на SIGTERM - `ok:true`. Тест в Task 2.
- Тихий ход извне с новыми вопросами в этом же ответе - новые вопросы остаются (стирается только перенос старых). Тест в Task 1.
- `session close` после выноса кода - прежний вывод: все тесты `tests/cli/session-close.test.mjs` зелёные без правок. Проверка в Task 2.

---

### Task 1: хук - тихий ход извне стирает вопросы

**Files:**
- Modify: `hooks/wt-progress.sh` (`save_state`, блоки `choices` и `freeQuestion`, ~855-990)
- Modify: `tests/test_quiet_hook.py` (`World.wait(kind, ask="x")`)
- Test: `tests/test_choices_hook.py`
- Modify: `docs/hooks.md` (где описан перенос вопросов)

**Interfaces:**
- Produces: в `save_state` локальная `carry` (true/false): переносит ли этот ход прежние `choices`/`freeQuestion`. `carry=$external`, кроме `stop` с `quiet=true` и `ask` из `<id>.wait.json` не равным `-` - тогда false.

- [ ] **Step 1: тесты** в `tests/test_choices_hook.py`:
  - `test_quiet_external_turn_drops_questions`: `asked(w)`; `w.wait("external")`; `w.start(IDLE_NOTICE)`; `st = stop(w, "Принял.")` → `st["quiet"] is True`, `st["choices"] is None`, `st["freeQuestion"] is False`, `asked.json` нет.
  - `test_quiet_external_turn_drops_free_question`: ход человека кончился свободным вопросом (`freeQuestion` true) → тихий ход извне → `freeQuestion` false.
  - `test_loud_external_turn_keeps_questions`: то же без `wait` → `quiet` false, `choices == want`, `asked.json` на месте.
  - `test_quiet_external_turn_with_dash_ask_keeps_questions`: `w.wait("external", ask="-")` → `quiet` true, `choices == want`, `asked.json` на месте.
  - `test_quiet_external_turn_with_new_questions_keeps_them`: тихий ход извне, ответ `ASK2` → `choices` - новые (n=2).
- [ ] **Step 2:** `.venv/bin/pytest tests/test_choices_hook.py -q` - новые падают (кроме loud/new-questions).
- [ ] **Step 3:** в `save_state` после вычисления `external` и `quiet`: `carry`; в `stop`-ветках `choices` и `free_question` заменить `external` на `carry`. `ask` читать одним `jq -r '.ask // empty'` только когда `event=stop`, `external=true`, `quiet=true`. Комментарий у ветки: решение 02.12 и его изменение 09.12 (тихий ход = «от человека ничего не нужно», исключение `--ask "-"`).
- [ ] **Step 4:** `.venv/bin/pytest tests/test_choices_hook.py tests/test_choices_hook_external.py tests/test_quiet_hook.py tests/test_divergence_hook.py tests/test_dock_state_hook.py -q` - зелёные.
- [ ] **Step 5:** `docs/hooks.md` - строка про перенос вопросов; коммит `fix(hooks): тихий ход извне стирает вопросы прошлого хода`.

### Task 2: `claude-wt session end` и общий модуль

**Files:**
- Create: `cli/lib/session-signal.mjs`
- Create: `cli/lib/commands/session-end.mjs`
- Modify: `cli/lib/commands/session-close.mjs` (импорт общего вместо своих копий)
- Modify: `cli/claude-wt.mjs` (`LEGACY['session end']`, `USAGE`)
- Test: `tests/cli/session-end.test.mjs` (мир и подставной процесс - `legacy-world.mjs`: `legacyWorld`, `liveProcess`, `runAsync`)
- Modify: `docs/claude-wt.md`, `README.md`

**Interfaces:**
- Produces (`cli/lib/session-signal.mjs`):
  - `SIDE: string[]`, `dropSide(p, sessionId): void`
  - `registry(p): object[]` - записи `~/.claude/sessions/*.json`
  - `pidMatches(p, sessionId, pid): boolean` - запись реестра с этим pid и, если есть `procStart`, тот же старт в `/proc/<pid>/stat`
  - `stop(pid, {wait = 15, kill = false}): Promise<{closed, signal, why}>` - как прежний `stop` в session-close
  - `markClosed(env, p, sessionId, by): void` - `<sid>.closed.json`, сбой глотается
  - `leaveBus(env, sessionId): Promise<void>`

- [ ] **Step 1: вынос** - перенести функции из `session-close.mjs` в `session-signal.mjs` без изменения логики; `node --test tests/cli/session-close.test.mjs` зелёный без правок теста. Коммит `refactor(cli): сигнал и сверка pid сессии - в session-signal.mjs`.
- [ ] **Step 2: тесты** `tests/cli/session-end.test.mjs` (подставной `sleep`, не живая сессия):
  - idle → `code 0`, `{ok:true, ended:true, pid}`, `waitedMs` число, процесс мёртв, `closed.json` с `by:"human"`, спутники удалены; работает без `CLAUDE_CODE_SESSION_ID` и без метки head; чужой ребёнок или не ребёнок - тоже закрыт.
  - status `waiting` (вопрос) → закрыт.
  - `busy` → `code 1`, `error:"busy"`, процесс жив, `closed.json` нет.
  - pid в реестре другой / procStart другой → `pid-mismatch`, процесс жив.
  - нет в `claude agents`, транскрипт `~/.claude/projects/x/<sid>.jsonl` есть → `not-running`; нет транскрипта → `unknown-session`.
  - без `--session-id` / не uuid → `usage`.
  - `claude agents` падает → `unavailable`.
  - процесс игнорирует SIGTERM (`trap '' TERM`) и `SESSION_END_WAIT_MS` малый → `code 3`, `error:"timeout"`.
  - ESRCH на SIGTERM → `ok:true`.
- [ ] **Step 3:** `node --test tests/cli/session-end.test.mjs` - падают.
- [ ] **Step 4:** `session-end.mjs` по контракту; ожидание 15 с, тестам - `SESSION_END_WAIT_MS` из env (только для тестов, в доки не идёт). Подключить в `LEGACY`, строка в `USAGE`.
- [ ] **Step 5:** `node --test tests/cli/` - зелёные.
- [ ] **Step 6:** `docs/claude-wt.md` (список команд, таблица legacy-команд, раздел `session end` с контрактом), README; коммит `feat(cli): session end - закрыть сессию из пикера`.

### Task 3: проверка и PR

- [ ] `.venv/bin/pytest -q -n auto` и `node --test tests/cli/` - зелёные.
- [ ] Пуш, PR. Мерж и выкатку не делать: ждать coord.
