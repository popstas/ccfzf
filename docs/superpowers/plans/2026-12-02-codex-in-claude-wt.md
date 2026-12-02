# Codex в связке claude-wt: план

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** codex-участники шины видны в пикере, на панели и в HA с пометкой вендора, их окна привязываются менеджером по имени в шине, закрытый codex продолжается из пикера с прежними правами, у проектов и сессий есть «Открыть в codex».

**Architecture:** ccfzf добавляет третий источник сессий. Список берётся из журнала codex-сессий, который пишет SessionStart-хук шины. Состояние берётся из хвоста rollout-файла. Строки получают `vendor: "codex"`. Обёртка `claude-wt agent codex` ставит окну заголовок с именем в шине. `ccfzf --session` умеет продолжать codex. Менеджер и пикер читают новые поля и отправляют новые команды. Тела существующих команд для Claude не меняются.

**Tech Stack:**
- ccfzf: bash + встроенный Python (`ccfzf`), Node ESM (`cli/`); тесты `pytest tests/` и `node --test tests/cli/`.
- windows11-manager: Node, `vitest run`.
- ccfzf-picker: Tauri 2, фронт в `frontend-src/`; тесты `node --test` в `test/`.

**Spec:** `docs/superpowers/specs/2026-12-02-codex-in-claude-wt-design.md` (ccfzf)

## Global Constraints

- Показываются только codex-участники шины (решение Стаса 02.12, 1a). `codex exec` и codex, запущенный руками, не показываются.
- Новых хуков codex нет. Состояние берётся из rollout (2a).
- Закрытый codex продолжается с флагами запуска из журнала. Нет записи о флагах — отказ, а не права из конфига (4a). В глобальном конфиге codex стоит `danger-full-access`.
- «Открыть в codex» не передаёт контекст (3a). Codex открывается с правами из конфига.
- Сессии Claude не меняются: те же строки `--state` и дампа, та же привязка окон, тела команд менеджера те же.
- Поле вендора называется `vendor`, значение `"codex"`. У строк Claude поля `vendor` в дампе нет, в HA — `claude`.
- Запись файлов только атомарно (временный файл + rename), журнал — дописыванием под блокировкой, как в `cli/lib/bus/store.mjs`.
- Мерж и выкатка только по оку Стаса через head.

## Review Focus

- Codex из журнала без поля `flags`, вступивший до этой работы, продолжается: ожидается отказ с понятным текстом, codex не запускается (тест в Task 4).
- Rollout пропал, повреждён или его последняя строка дописана наполовину: строка codex всё равно в списке, `agent` пустой или `unknown`, `--state` не падает (тест в Task 3).
- `/clear` в codex: в журнале новый id с теми же флагами, в списке только конец цепочки `movedTo` (тесты в Tasks 1 и 3).
- Карточка codex с `pid`: пикер не предлагает reptyr и takeover (тест в Task 7).
- `--state` на каждом опросе пикера перечитывает rollout: ожидается кэш по mtime (тест в Task 3, по образцу `test_facts_cache.py`).

---

## ccfzf (исполнитель 1, ветка `feat/codex-in-state`)

### Task 1: журнал codex-сессий с флагами запуска

**Files:**
- Modify: `cli/lib/commands/agent.mjs`, `cli/lib/bus/adapters/codex.mjs` (`afterRegister`, `cleanEnv`)
- Create: `cli/lib/bus/codex-sessions.mjs`
- Test: `tests/cli/msg-codex.test.mjs`, тест `agent codex` (найти по `FIRST_PROMPT` в `tests/cli/`)

**Interfaces:**
- Produces:
  - (coord 03.12, ревью C1: каталог шины открыт песочному codex через `--add-dir`, он мог бы подделать флаги) `~/.ccfzf/codex-sessions.jsonl` (тесты: `CCFZF_CODEX_SESSIONS_FILE`), вне каталога шины; `--session` берёт cwd, имя и флаги только из журнала, отказ при `--dangerously-*`/`danger-full-access`/`--yolo`, которых не было в первой записи цепочки. Строка `{id, name, cwd, flags: string[], spawnId: string|null, at}`, последняя строка по `id` главная;
  - `readCodexSessions(bus) -> Map<id, record>`;
  - переменная `CLAUDE_WT_AGENT_FLAGS` (JSON-массив флагов после `--`), которую `agent codex` передаёт codex.

- [ ] **Step 1: тесты**
  - `agent codex передаёт флаги`: `agent codex --name x -- --sandbox workspace-write -a never` → в окружении codex `CLAUDE_WT_AGENT_FLAGS === '["--sandbox","workspace-write","-a","never"]'`; без `--` → `'[]'`.
  - `journal: регистрация codex дописывает запись` с `flags` из переменной, `spawnId` из `CLAUDE_WT_SPAWN_ID` или `null`.
  - `journal: переменной нет — запись без поля flags` (не `[]`).
  - `journal: /clear (новая регистрация того же окна) — новая запись с теми же flags`.
  - `journal: сбой записи — строка журнала шины, регистрация успешна`.
  - `cleanEnv снимает CLAUDE_WT_AGENT_FLAGS`.
- [ ] **Step 2: прогнать — падают.**
- [ ] **Step 3: реализовать.** Запись после успешного `register`, в том числе в ветке повтора, рядом с `linkSpawn`.
- [ ] **Step 4: прогнать весь `node --test tests/cli/`.**
- [ ] **Step 5: коммит** `feat(bus): журнал codex-сессий с флагами запуска`

### Task 2: заголовок окна codex = имя в шине

**Files:**
- Modify: `cli/lib/commands/agent.mjs`
- Test: тест `agent codex`

- [ ] **Step 1: проба вживую.** Запустить codex 0.172 с `-c 'tui.terminal_title=[]'` в окне WT и проверить, что заголовок, поставленный до старта, держится при старте, при ходе и после `/clear`. Не держится — подобрать значение. Ничего не подходит — вопрос coord, обходной путь не выбирать.
- [ ] **Step 2: тесты.** `agent codex ставит заголовок`: stdout начинается с `\x1b]0;<итоговое имя>\x07`, в argv codex есть `-c` и найденное значение `tui.terminal_title`. С `--resume` то же. Имя с номером, потому что запрошенное занято, тоже попадает в заголовок.
- [ ] **Step 3: реализовать, прогнать, коммит** `feat(agent): окно codex называется именем в шине`

### Task 3: строки codex в `--state` и дампе

**Files:**
- Modify: `ccfzf` (Python: новый источник рядом с `picked + extra` в режимах state и dump, `DUMP_OPTIONAL`, `state_record`)
- Test: `tests/test_codex_sessions.py` (новый, на `tests/harness.py`), `tests/test_dump_shape.py`

**Interfaces:**
- Consumes: журнал из Task 1; `~/.ccfzf/bus/members/<id>.json`; `~/.ccfzf/children/*.json` (`agent`, `agentId`, `headId`, `head`); rollout-файлы `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl` (`CODEX_HOME`, по умолчанию `~/.codex`).
- Produces:
  - `codex_sessions(now) -> list[dict]` — строки по форме Claude: `id`, `title`, `cwd`, `projectCwd`, `projectType`, `live`, `kind: "interactive"`, `vendor: "codex"`, `agent`, `mtime`, `activityAt`, `head`, `headId`;
  - `codex_tail_facts(path) -> dict` с кэшем по mtime;
  - в дампе у строк codex дополнительно `vendor` и `agent: {state, summary, turnAt, contextPct}`.
  - (coord 02.12, по `validateState` пикера) у живой строки codex `pid` — настоящий pid процесса codex, числом; у закрытой `live: false` без pid. Если у строки есть `agent`, у него всегда числовой `agent.updated` (секунды, mtime rollout). Иначе уже стоящие пикеры выбросят весь опрос.

- [ ] **Step 1: тесты**
  - `live member, task_started последним` → `live: True`, `agent.state` — то же значение, что `from_tail` ставит идущему ходу; `vendor == "codex"`, `title == имя участника`.
  - `task_complete последним` → значение законченного хода; `agent.summary` — первая строка последнего сообщения агента; `agent.contextPct` из последнего `token_count`.
  - `цепочка movedTo` → в списке только конец.
  - `процесс участника мёртв или не тот (pidStarted)` → `live: False`, строка есть.
  - `id из журнала, участника нет` → закрытая строка с `cwd` из `session_meta`.
  - `rollout нет / битый / недописанная последняя строка` → строка есть, `--state` код 0.
  - `запись ребёнка с agentId == id` → `head`, `headId`.
  - `rollout codex_exec, которого нет в журнале` → строки нет.
  - `кэш`: второй вызов без изменения mtime не читает файл.
  - дамп: у строк Claude ни `vendor`, ни `agent`; набор полей строк Claude совпадает с прежним.
- [ ] **Step 2: прогнать — падают.**
- [ ] **Step 3: реализовать.** Живость — та же сверка pid, `pidStarted` и `boot`, что в `session close`.
- [ ] **Step 4: весь `pytest tests/ -q`.**
- [ ] **Step 5: коммит** `feat(state): codex-участники шины в --state и дампе`

### Task 4: `ccfzf --session` для codex и новый codex в каталоге

**Files:**
- Modify: `ccfzf` (`session_target`, ветка `--session`, новый флаг), `docs/claude-wt.md`, `README.md`
- Test: `tests/test_session_open.py`

**Interfaces:**
- Consumes: `readCodexSessions` / журнал (Task 1), записи детей.
- Produces:
  - `ccfzf --session <codexId|spawnId> [--kiosk]` → в `cwd` записи `claude-wt agent codex --resume <id> --name <name> -- <flags...>`;
  - `ccfzf --codex-new <dir> [--kiosk]` → в `<dir>` `claude-wt agent codex` без флагов. Имя флага окончательное: его используют Tasks 6 и 7.

- [ ] **Step 1: тесты** (фейковый `claude-wt` в PATH)
  - `--session codex id` → argv как выше, флаги из журнала.
  - `--session spawn-id ребёнка` → находит `agentId`, тот же argv.
  - `запись без flags` → код 1, текст про отсутствие сохранённых прав, `claude-wt` не вызван.
  - `flags: []` → запуск без `--`.
  - `--codex-new <dir>` → `claude-wt agent codex` в `<dir>`; несуществующий каталог → код 1.
  - `--session <claude id>` → прежний путь, argv тот же.
  - (coord 02.12) `--session` у живого codex → код 1 «уже запущен», `claude-wt` не вызван; процесс, который выходит в течение ~3 с, → продолжение.
- [ ] **Step 2–4: прогнать, реализовать, весь набор ccfzf.** Доки: `--session` для codex, `--codex-new`, `vendor` в `--state` и дампе, журнал.
- [ ] **Step 5: коммит, пуш, PR.**

## windows11-manager (исполнитель 2, ветка `feat/codex-sessions`, параллельно с Task 3 по форме из Interfaces)

### Task 5: состояние, HA и панель для codex

**Files:**
- Modify: `src/claude-wt/sessions.js` (`loadSessionIndex`: сохранить `vendor`, `agent` строки дампа), `src/claude-wt/progress.js` / `progress-helpers.js` (запасной путь), `src/claude-wt/ha/entities.js` (`vendor`, `slotText`)
- Test: `progress-helpers.test.js`, `ha/export.test.js`, `ha/session-slots.test.js`, `sessions-helpers.test.js`

- [ ] **Step 1: тесты**
  - `codex без state.json берёт agent из дампа` → статус и сводка слота как у Claude с тем же состоянием.
  - `state.json есть — дамп не перебивает`.
  - HA: атрибут `vendor` — `codex` у строки с `vendor`, `claude` у остальных.
  - `slotText` у codex начинается со своей метки, у Claude текст прежний.
  - привязка: заголовок `bus-smoke-codex` (и с глифом впереди) находит строку codex в индексе.
- [ ] **Step 2–4: прогнать, реализовать, `vitest run`.** Метку выбирает исполнитель: короткая, различимая, в стиле имеющихся глифов. Вид согласовывает coord.
- [ ] **Step 5: коммит** `feat(claude-wt): codex-сессии в слотах и HA`

### Task 6: «Открыть в codex»

**Files:**
- Modify: `src/commands/claude-commands.js`, `src/http-server.js` (если нужен маршрут), `src/claude-wt/project.js`, `config.example.yaml`
- Test: `src/commands/claude-commands.test.js`

**Interfaces:**
- Consumes: `ccfzf --codex-new <dir> --kiosk` (Task 4).
- Produces: команда менеджера для пикера (MQTT `<base>/windows/claude-codex-new` и http `/claude-wt/codex-new`, тело `{cwd, cursor?, noAutoplace?}` — ключи размещения верхнего уровня, как в `claude-session-open`; coord 02.12). Отклониться от этой формы можно только по решению coord и с правкой Task 7.

- [ ] **Step 1: тесты.** `codex-new открывает окно с launch-шаблоном, где ccfzf --codex-new <cwd> --kiosk`. Каталог берётся из тела, проходит экранирование как `{id}`. Тело `claude-session-open` и его поведение прежние.
- [ ] **Step 2–4: прогнать, реализовать, `vitest run`.**
- [ ] **Step 5: коммит, пуш, PR.**

## ccfzf-picker (исполнитель 3, ветка `feat/codex-sessions`, параллельно)

### Task 7: метка, Enter, меню

**Files:**
- Modify: `frontend-src/state-shape.js`, `session-list.js`, `session-glyph.js`, `open-strategy.js` (оба места с `claude --resume`), `session-actions.js`, `src-tauri/src/main.rs` / `mqtt.rs` / `manager_http.rs` (команда `codex-new`)
- Test: `test/` (новые файлы рядом с имеющимися)

**Interfaces:**
- Consumes: `vendor`, `kind`, `cwd` строки `--state` (Task 3); команда менеджера `codex-new` (Task 6); `ccfzf --session <id> --kiosk`.

- [ ] **Step 1: тесты**
  - `codex-строка получает метку вендора`, у Claude метки нет.
  - `resume для codex` → `ccfzf --session <id> --kiosk` (флаги подставляет ccfzf), для Claude прежний `claude --resume <id>`.
  - `codex с pid` → в стратегиях нет reptyr и takeover.
  - (coord 02.12) auto_compact явно пропускает `vendor == "codex"`.
  - (coord 02.12) живой codex без окна: Enter ничего не запускает (ни `--session`, ни перехват), только подсказка; «Продолжить» только у закрытого codex.
  - меню: у проекта и у сессии Claude с ssh-источника есть «Открыть в codex» → `codex-new` с `cwd` строки; у локальных строк nb и мака пункта нет; у codex вместо него «Продолжить».
- [ ] **Step 2–4: прогнать, реализовать, `node --test`.**
- [ ] **Step 5: коммит, пуш, PR.**

## Выкатка и живая проверка (coord, после ока Стаса)

### Task 8

- [ ] ccfzf: мерж, релиз по правилам репо, pull на pc-virt. Затем windows11-manager на nb, затем пикер на nb и мак параллельно (скилл claude-wt).
- [ ] Пункты 1–7 раздела «Проверка» спеки, по каждому что видно. Окно codex в зоне ребёнка, заголовок равен имени, ребёнок под head в `claude-wt tree`.
- [ ] (coord 02.12) Между выкаткой ccfzf и пикера старые пикеры видят codex-строки как Claude (Enter → `claude --resume <codexId>`, перехват). Окно выкатки держать коротким: пикер сразу за ccfzf и менеджером.
- [ ] Хвост из `docs/TODO.md` ccfzf «окно codex не в реестре менеджера» закрыть.
