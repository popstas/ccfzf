# Статистика выбора модели: план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** `session spawn` пишет строку в `~/.ccfzf/stats/spawn-models.jsonl`, `claude-wt stats models` строит по журналу отчёт, разовый скрипт заполняет журнал с 2026-12-01.

**Architecture:** общий модуль `cli/lib/stats.mjs` (путь журнала, `projectOf`, `statLine`, `appendStat`, разбор журнала и сводка); spawn зовёт его в трёх местах исхода; команда `stats` - обычная (не legacy) команда CLI; бэкфилл - отдельный скрипт с тем же `statLine`/`projectOf`.

**Tech Stack:** Node.js ESM без зависимостей, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-04-model-stats-design.md`

## Global Constraints

- Журнал: `<HOME>/.ccfzf/stats/spawn-models.jsonl`, HOME из `legacyPaths(env).home` / `env.HOME`, никогда `os.homedir()` в обход env.
- Поля строки: `at, ok, sessionId, name, headId, project, cwd, role, model, noAdvisor, effort, fork`; бэкфилл добавляет `backfill: true`.
- `role`: `codex` (агент) > `coord` (имя начинается с `co-`) > `executor`.
- Значение с `?` в конце (`opus?`, `high?`) - «выбор неизвестен», в «с --model» / «с --effort» не входит.
- Сбой журнала не меняет код и ответ spawn, только `statWarning` + stderr.
- Тесты не трогают живой `:9722` и живой `~/.ccfzf`.
- Полный прогон: `node --test 'tests/cli/**/*.test.mjs'` и pytest из `.venv`.

## Review Focus

- Бросок из записи журнала после открытия окна превратил бы успех в `ok:false` и повторный spawn - второе окно. Тест: `.ccfzf/stats` - обычный файл, spawn с моком → код 0, `ok: true`, `statWarning`.
- Исход `unknown` (код 3) пишет строку `ok: "unknown"`; отказ 403 и ECONNREFUSED - не пишут. Тесты на оба.
- `--since` и `--by day` зависят от часового пояса: тесты с `TZ=UTC` и временем в полдень.
- Битая строка в журнале (обрыв записи) не роняет отчёт: пропуск и предупреждение. Тест.
- Форк в бэкфилле: модель head из скопированной истории не должна попасть в строку ребёнка. Тест на фикстуре с двумя вступлениями.

---

### Task 1: `cli/lib/stats.mjs` - `projectOf` и `statLine`

**Files:**
- Create: `cli/lib/stats.mjs`
- Test: `tests/cli/stats.test.mjs`

**Interfaces:**
- Produces:
  - `statsFile(home: string): string` → `<home>/.ccfzf/stats/spawn-models.jsonl`
  - `projectOf(cwd: string, { recall?: Record<string,{main:string}> } = {}): string` - алгоритм `_worktree_at()` из `ccfzf` (ссылка в комментарии); `recall` - содержимое `worktrees.json`, только когда gitdir worktree пропал.
  - `roleOf({ name, agent }): 'codex'|'coord'|'executor'`
  - `statLine({ at, ok, sessionId, name, headId, cwd, agent, model, noAdvisor, effort, fork, project? }): object` - порядок ключей как в Global Constraints, `model`/`effort` → `null` при отсутствии, булевы → `!!`.
  - `appendStat(home: string, line: object): string|undefined` - mkdir 0700 + appendFileSync; ошибку не бросает, возвращает текст предупреждения.

- [x] **Step 1: тесты `projectOf`** - порт случаев `tests/test_worktree_owner.py`: обычный клон (`.git` каталог) → basename корня репо, и из подкаталога тоже; worktree (`.git` файл `gitdir:`, `commondir` → `../..`) → basename основного репо; подмодуль (gitdir без `commondir`) → basename каталога подмодуля; голый общий каталог (`repo.git`) → basename worktree; gitdir пропал + `recall` → basename `main`, без `recall` → basename корня worktree; без git → basename `cwd`; несуществующий cwd → basename. Тесты `roleOf`: `{name:'co-x'}` → coord, `{name:'co-x',agent:'codex'}` → codex, `{name:'.t'}` → executor.
- [x] **Step 2:** `node --test tests/cli/stats.test.mjs` - FAIL (нет модуля).
- [x] **Step 3:** реализовать функции.
- [x] **Step 4:** тесты PASS.
- [x] **Step 5:** commit `feat(stats): projectOf и строка журнала spawn-models`.

### Task 2: spawn пишет журнал

**Files:**
- Modify: `cli/lib/commands/session-spawn.mjs` (`spawnChild`: строка до ветки dry-run, запись в успехе и обоих `unknown()`)
- Test: `tests/cli/session-spawn.test.mjs`

**Interfaces:**
- Consumes: `statLine`, `appendStat`, `projectOf`, `statsFile` из Task 1.
- Produces: ответ spawn с `statLine` (только dry-run) и `statWarning` (только при сбое записи).

- [x] **Step 1: тесты** (мок менеджера из файла, `wtNew()` для флагов):
  - `stats: sonnet + no-advisor` - строка `{role:'executor', model:'sonnet', noAdvisor:true, effort:null, fork:false, ok:true, sessionId:SID, headId:e.me.sessionId}`, `at` - ISO.
  - `stats: без флагов` - `model:null, noAdvisor:false, effort:null`.
  - `stats: --name co-x` → `role:'coord'`; `--agent codex` → `role:'codex'`.
  - `stats: worktree cwd` - временный репо + worktree (`git init`, `git worktree add`), `--cwd <wt>` → `project` = basename основного.
  - `stats: 403 и ECONNREFUSED не пишут` - файла нет.
  - `stats: unknown пишет ok:"unknown"` - мок, который не отвечает, `--timeout 1` → код 3, строка с `ok:'unknown'`.
  - `stats: сбой записи` - `.ccfzf/stats` обычный файл → код 0, `ok:true`, `statWarning` матчит `spawn-models`, stderr тоже.
  - `stats: dry-run` - файла нет, `r.json.statLine.model === 'sonnet'`, `ok: true`.
- [x] **Step 2:** FAIL.
- [x] **Step 3:** реализовать; запись - внутри try/catch `appendStat`, исход spawn не зависит от неё.
- [x] **Step 4:** PASS + весь `session-spawn.test.mjs`.
- [x] **Step 5:** commit `feat(spawn): журнал spawn-models.jsonl`.

### Task 3: `claude-wt stats models`

**Files:**
- Modify: `cli/lib/stats.mjs` (`readStats`, `summarize`)
- Create: `cli/lib/commands/stats.mjs` (`models(rest, opts, env)`)
- Modify: `cli/claude-wt.mjs` (`GROUP_FLAGS.stats = {value:['--since','--by','--file']}`, `COMMANDS['stats models']`, USAGE)
- Test: `tests/cli/stats.test.mjs`, `tests/cli/help.test.mjs`

**Interfaces:**
- Produces: `readStats(file): {rows, bad, missing}`; `summarize(rows): Summary` с полями из спеки (`launches, executors, withModel, withModelShare, models, noAdvisor, noAdvisorShare, withEffort, effort, coord, coordModels, codex, unknown, backfill`); ключ модели `null` → `default`.

- [x] **Step 1: тесты** на журнал-фикстуру (`TZ=UTC`, времена 12:00): 4 исполнителя (sonnet+no-advisor, null, `opus?` backfill, haiku+effort low), 1 coord sonnet, 1 codex, 1 `ok:"unknown"`, 1 битая строка:
  - `--json` → `executors 4, withModel 2, withModelShare 0.5, models {sonnet:1, default:1, 'opus?':1, haiku:1}, noAdvisor 1, withEffort 1, coord 1, coordModels {sonnet:1}, codex 1, backfill 1`, предупреждение про 1 строку.
  - `--since` отрезает строки раньше даты; `--since 2026-13-01` → код 1.
  - `--by day` → `groups` по датам, ключи `YYYY-MM-DD`; `--by project` → по `project`; `--by x` → код 1.
  - текст без `--json` содержит `executors`, `with --model`, `50%`.
  - нет файла → код 0, `executors 0`, предупреждение.
  - `help.test.mjs`: USAGE упоминает `stats models`.
- [x] **Step 2:** FAIL.
- [x] **Step 3:** реализовать; таблица `--by` - выравнивание `padEnd`/`padStart`.
- [x] **Step 4:** PASS.
- [x] **Step 5:** commit `feat(stats): claude-wt stats models`.

### Task 4: бэкфилл

**Files:**
- Create: `cli/scripts/spawn-models-backfill.mjs`
- Test: `tests/cli/spawn-models-backfill.test.mjs`

**Interfaces:**
- Consumes: `statLine`, `projectOf`, `roleOf`; `createdAtMs` из `session-spawn.mjs`.
- Produces: файл `--out`, JSON-сводка на stdout `{out, records, written, skipped: {reason: n}}`.

- [x] **Step 1: тесты** во временном HOME (`settings.json` `{model:'opus', effortLevel:'high'}`):
  - sonnet-ребёнок с advisor и effort high → `model:'sonnet', noAdvisor:false, effort:'high?', backfill:true, at` = createdAt.
  - opus без advisor, effort low → `model:'opus?', noAdvisor:true, effort:'low'`.
  - форк: транскрипт с вступлением head (opus) и позже `Ты НЕ head…` и sonnet → `model:'sonnet', fork:true`.
  - codex-запись → `role:'codex'`, без транскрипта не пропускается.
  - нет транскрипта / нет `api-request-shape` → пропуск, `skipped`.
  - `adopted: true` и `createdAt` до `--since` - пропуск.
  - без `--out` → код 1, ничего не написано.
- [x] **Step 2:** FAIL. **Step 3:** реализовать. **Step 4:** PASS.
- [x] **Step 5:** commit `feat(stats): бэкфилл spawn-models с 2026-12-01`.

### Task 5: доки, полный прогон, живая проверка

- [x] `docs/claude-wt.md`: строка `stats models` в «What each command does», журнал в описании `session spawn`, `CCFZF`-пути в Environment.
- [x] `node --test 'tests/cli/**/*.test.mjs'` и `.venv/bin/python -m pytest -n auto --dist loadfile tests` - всё зелёное.
- [x] Бэкфилл в scratchpad, `stats models --file <out>` и `--by project`; сверка с `~/.ccfzf/prompts/<sid>.model` живых детей.
- [x] commit доков, push `-u origin feat/model-stats`, PR в `main`.
