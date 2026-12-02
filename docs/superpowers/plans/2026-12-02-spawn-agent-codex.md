# session spawn --agent codex Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** head/coord одной командой `claude-wt session spawn --agent codex` открывает codex в окне claude-wt ребёнком head, codex сам вступает в шину, `session close` закрывает его.

**Architecture:** файл-спутник `<sid>.agent` рядом с промптом; `claude-wt-new` по нему запускает `claude-wt agent codex` вместо `claude`. Менеджер окон не меняется. SessionStart-хук codex дописывает свой id в запись ребёнка по `CLAUDE_WT_SPAWN_ID`; `session close` находит процесс через запись участника шины.

**Tech Stack:** Node ESM (`cli/`), bash (`claude-wt-new`), тесты `node --test tests/cli/*.test.mjs` и `pytest tests/`.

**Spec:** `docs/superpowers/specs/2026-12-02-spawn-agent-codex-design.md`

## Global Constraints

- `--agent` принимает только `codex`.
- Codex-ребёнок запускается с `--sandbox workspace-write -a never` (решение Стаса 02.12, 1a). Полный доступ - никогда.
- Отказ старой обёртки: текст содержит `не умеет \`--agent\`` - его ждёт скилл head-session.
- Имя по умолчанию `<slug(task)>-codex`, без точки впереди; `--name` - как есть.
- Менеджер (windows11-manager) не трогать; тело `POST /claude-wt/session-new` не меняется.
- Писать `children/<sid>.json` - только атомарно (временный файл + rename).
- Мерж, деплой - только по оку Стаса (через head).

## Review Focus

- Старый `claude-wt-new` на машине агентов (без `$sid.agent`): spawn отказывает, а не открывает обычного Claude под именем `*-codex`.
- `claude-wt-new` с `<sid>.agent` и одновременно `<sid>.model`/`.effort`/`.fork` (файлы руками): ошибка аргумента, codex не стартует с флагами Claude.
- `CLAUDE_WT_SPAWN_ID` протекает (codex-ребёнок сам запускает `claude-wt agent codex`, resume другого треда в том же окне): уже записанный другой `agentId` не переписывается.
- `session close` по spawn-id до вступления codex (`agentId` нет) или после его смерти: отказ/«not running», ни один процесс не убит наугад.
- `session close` по spawn-id чужого head: отказ, как у Claude-детей.

---

### Task 1: `session spawn --agent codex`

**Files:**
- Modify: `cli/lib/commands/session-spawn.mjs` (`sideArgs`, `spawnChild`, новый `requireAgentSupport`)
- Modify: `cli/claude-wt.mjs` (справка: `--agent codex`)
- Test: `tests/cli/session-spawn.test.mjs`, `tests/cli/help.test.mjs`

**Interfaces:**
- Produces: файл `~/.ccfzf/prompts/<sid>.agent` с содержимым `codex\n`; ответ spawn `{ok, sessionId, name, agent: 'codex', agentFile, taskFile, next}`.

- [ ] **Step 1: тесты (dry-run и с фейковым менеджером, по образцу тестов `--effort`)**
  - `agent codex: dry-run пишет name "<slug>-codex" и agent в выводе` - `--task review-x --agent codex --dry-run` → `nameRequested === 'review-x-codex'`, `out.agent === 'codex'`.
  - `agent codex: --name берётся как есть`.
  - `agent unknown: отказ` - `--agent gemini` → code 1, error содержит `codex`.
  - `agent codex несовместим с флагами Claude` - для каждого из `--fork`, `--model sonnet`, `--effort medium`, `--mcp-config f`, `--dev-channels server:x`, `--permission-mode auto` → code 1, файлов в promptsDir нет.
  - `agent codex: обёртка без $sid.agent - отказ` → error содержит `не умеет \`--agent\``.
  - `agent codex: успешный запуск пишет <sid>.agent = "codex\n"`, отказ менеджера его удаляет (`dropCopies`).
  - help: строка `--agent codex` в справке.
- [ ] **Step 2: прогнать - падают.** `node --test tests/cli/session-spawn.test.mjs tests/cli/help.test.mjs`
- [ ] **Step 3: реализовать.** В `sideArgs` - `agent` (только `'codex'`) и проверка несовместимых флагов; `requireAgentSupport(env)` - как `requireEffortSupport`, ищет `$sid.agent` в тексте обёртки; имя без `CHILD_MARK`, суффикс `-codex`; `agentFile` в `sideOut` и `dropCopies`; `next` для codex - про `claude-wt msg members --json` и `msg send --to <name> --file <taskFile>`. Проверка `bypassPermissions` для codex не нужна (флаг режима отклонён выше), но режим head в тело не передавать.
- [ ] **Step 4: прогнать - проходят**, плюс весь `node --test tests/cli/`.
- [ ] **Step 5: коммит** `feat(spawn): session spawn --agent codex пишет спутник <sid>.agent`

### Task 2: `claude-wt-new` запускает codex по `<sid>.agent`

**Files:**
- Modify: `claude-wt-new` (разбор спутников, запись ребёнка, команда запуска, шапка-комментарий)
- Test: `tests/test_claude_wt_new.py`

**Interfaces:**
- Consumes: `<sid>.agent` из Task 1.
- Produces: `children/<sid>.json` с `"agent": "codex"`; запуск `claude-wt agent codex --name <name> -- --sandbox workspace-write -a never` с `CLAUDE_WT_SPAWN_ID=<sid>`.

- [ ] **Step 1: тесты (фейковые `claude`/`claude-wt` в PATH, как в существующих тестах)**
  - `test_agent_codex_runs_claude_wt_agent` - argv фейкового `claude-wt` равен `agent codex --name <name> -- --sandbox workspace-write -a never`, в его окружении `CLAUDE_WT_SPAWN_ID=<sid>`; фейковый `claude` не вызван.
  - `test_agent_codex_record_has_agent` - запись ребёнка содержит `agent: "codex"`, остальные поля как у Claude-ребёнка.
  - `test_agent_bad_value` - `<sid>.agent` = `gemini` → код 2, ничего не записано.
  - `test_agent_with_claude_sidecars` - `.agent` + любой из `.model`/`.effort`/`.fork`/`.mcp.json`/`.channels` → код 2.
  - `test_agent_head_check_still_applies` - без метки head → код 3.
- [ ] **Step 2: прогнать - падают.** `pytest tests/test_claude_wt_new.py -q`
- [ ] **Step 3: реализовать.** Бинарник `claude-wt` - `${CCFZF_CLAUDE_WT_COMMAND:-claude-wt}` (для тестов). Промпт-файл для codex не передаётся (первый промпт ставит `claude-wt agent`). Сигналы и коды выхода - общие с веткой Claude.
- [ ] **Step 4: прогнать - проходят**, весь `pytest tests/ -q`.
- [ ] **Step 5: коммит** `feat(claude-wt-new): спутник <sid>.agent запускает codex в шине`

### Task 3: хук codex связывает spawn-id с id codex

**Files:**
- Modify: `cli/lib/bus/adapters/codex.mjs` (`sessionStart`/`afterRegister`, `cleanEnv`), `cli/lib/commands/agent.mjs` (пробросить `CLAUDE_WT_SPAWN_ID` в `runEnv`)
- Test: `tests/cli/msg-codex.test.mjs`

**Interfaces:**
- Consumes: `CLAUDE_WT_SPAWN_ID`, `children/<sid>.json` с `agent: "codex"` (Task 2).
- Produces: в той же записи поле `agentId: <id codex>`; константа `SPAWN_ENV = 'CLAUDE_WT_SPAWN_ID'` в `codex.mjs`.

- [ ] **Step 1: тесты**
  - `spawn link: регистрация дописывает agentId в запись ребёнка`.
  - `spawn link: записи нет / agent не codex - ничего не пишет, регистрация успешна`.
  - `spawn link: agentId уже другой - не переписывает` (resume другого треда с той же переменной), строка журнала `spawn-link-skipped`.
  - `spawn link: сбой записи - строка журнала, регистрация успешна`.
  - `cleanEnv снимает CLAUDE_WT_SPAWN_ID` у запусков из хука; `agent codex` пробрасывает её codex.
- [ ] **Step 2: прогнать - падают.** `node --test tests/cli/msg-codex.test.mjs`
- [ ] **Step 3: реализовать** после успешного `register` (и в ветке повтора регистрации): чтение записи, проверка, атомарная запись. Каталог детей - тот же, что у `legacyPaths(env).childrenDir`.
- [ ] **Step 4: прогнать - проходят**, весь `node --test tests/cli/`.
- [ ] **Step 5: коммит** `feat(bus): codex-ребёнок записывает свой id в запись spawn`

### Task 4: `session close` для codex-ребёнка

**Files:**
- Modify: `cli/lib/commands/session-close.mjs`
- Test: `tests/cli/session-close.test.mjs`

**Interfaces:**
- Consumes: запись ребёнка `{agent: 'codex', agentId, headId}` (Tasks 2-3); запись участника шины `{pid, pidStarted, boot}` (`cli/lib/bus/members.mjs`, сверка процесса - как `sameProc`).
- Produces: вывод `{ok, sessionId, name, agent: 'codex', agentId, closed, busy: 'unknown'}`.

- [ ] **Step 1: тесты**
  - `close codex: SIGTERM процессу из записи участника, closed: true, спутники <sid>.* удалены` (включая `.agent`).
  - `close codex: нет agentId - отказ "codex has not joined the bus yet", никто не убит`.
  - `close codex: процесс участника не тот (pidStarted иной) или мёртв - "session is not running"`.
  - `close codex: чужой headId - отказ, как у Claude`.
  - `close codex: --kill после --wait - SIGKILL`.
- [ ] **Step 2: прогнать - падают.** `node --test tests/cli/session-close.test.mjs`
- [ ] **Step 3: реализовать** ветку до поиска в `liveAgents`: запись ребёнка с `agent: 'codex'` → своя цель; проверка занятости пропускается (`busy: 'unknown'`).
- [ ] **Step 4: прогнать - проходят**, весь набор `node --test tests/cli/` и `pytest tests/ -q`.
- [ ] **Step 5: коммит** `feat(close): session close закрывает codex-ребёнка`

### Task 5: доки, PR, живая проверка

**Files:**
- Modify: `docs/claude-wt.md` (spawn `--agent codex`, close для codex), `docs/TODO.md` (итог проверки заголовка окна)

- [ ] **Step 1:** доки по факту реализации; `node --test tests/cli/help.test.mjs` зелёный.
- [ ] **Step 2:** пуш ветки, PR. Мерж - только по команде head (ок Стаса).
- [ ] **Step 3 (после мержа, coord):** живой путь из head-сессии на pc-virt с окном на nb: `session spawn --agent codex --task bus-smoke --cwd ~/projects/shell/ccfzf` → окно открылось → `msg members --json` показал `bus-smoke-codex` `tool: codex` `state: alive` ≤ 2 мин → `msg send --to bus-smoke-codex --stdin` («ответь pong») → письмо codex пришло ходом → в записи ребёнка есть `agentId` → `session close --session-id <spawn-id>` → `closed: true`.
- [ ] **Step 4:** проверить вживую, что окно встало в зону ребёнка (заголовок = имя). Нет - строка в `docs/TODO.md` для подпункта «Окна codex».
- [ ] **Step 5:** проверить sandbox: codex на просьбу создать `~/x-outside-codex` (вне cwd) получает отказ sandbox.
