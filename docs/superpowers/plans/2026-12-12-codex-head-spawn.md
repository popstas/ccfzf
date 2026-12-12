# Codex head spawn Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Из home-codex открыть одно окно Codex и получить проверяемый ответ.

**Architecture:** Общий модуль определяет родителя через реестр Claude или шину Codex. Существующий запуск Codex сохраняет связь между sessionId окна и agentId треда.

**Tech Stack:** Node.js, ESM, node:test, claude-wt, Markdown.

**Spec:** docs/superpowers/specs/2026-12-12-codex-head-spawn-design.md

## Global Constraints

Работать в ccfzf-codex-head-spawn. Сохранить Claude → Claude и Claude → Codex. Codex → Claude исключён. Сохранить настройки запуска и ограничения флагов. Не закрывать окно без согласия Стаса.

## Review Focus

- Конфликт переменных двух агентов должен остановить запуск.
- Чужой участник с тем же именем не подтверждает ID.
- После выхода head его старая метка недействительна.
- Явный пустой --agent не должен включать значение по умолчанию.
- При задержке регистрации или stored исключить дубли.

---

### Task 1. Определение head

**Files:** создать cli/lib/current-head.mjs, изменить cli/lib/commands/head-mark.mjs и tests/cli/head-mark.test.mjs.

**Interfaces:** async currentHead(env: NodeJS.ProcessEnv) → Promise<{tool: 'claude'|'codex', headId: string, name: string, cwd: string}>. Ошибки через legacy exit(1).

- [ ] В legacyWorld изолировать переменные вызывающей оболочки. В тесте «Codex mark» зарегистрировать живого участника через openBus по образцу session-spawn.test.mjs. Проверить `assert.equal(r.json.sessionId, env.CODEX_THREAD_ID)`, имя, cwd и `assert.equal(second.json.createdAt, r.json.createdAt)`. Для конфликта, чужого ID с тем же именем, другого tool и gone проверить `assert.equal(r.code, 1)` и отсутствие метки.
- [ ] Запустить `node --test tests/cli/head-mark.test.mjs`, подтвердить отказ на живом Codex.
- [ ] Реализовать currentHead через существующий API шины по точному CODEX_THREAD_ID, tool=codex и state=alive. Для Claude сохранить чтение PID и реестра. Использовать результат в head-mark, сохранив JSON и атомарную запись.
- [ ] Повторить тесты до нуля ошибок. Закоммитить модуль, команду и тесты по путям.

### Task 2. Выбор ребёнка и проверка метки

**Files:** cli/lib/commands/session-spawn.mjs, tests/cli/session-spawn.test.mjs, docs/claude-wt.md, docs/children.md.

**Interfaces:** currentHead(env) из задачи 1 → существующие sideArgs(args, positional), requireHead и формирование ответа spawn.

- [ ] Добавить тест «Codex default and explicit» для пустого списка флагов агента и --agent codex без prompt-file. Проверить `assert.equal(r.code, 0)`, `assert.equal(r.json.headId, env.CODEX_THREAD_ID)` и тип codex в записи ребёнка при запуске через тестовый HTTP-сервер. Для отсутствующей метки, gone после mark, --agent claude, --agent без значения и --model sonnet проверить `assert.equal(r.code, 1)` и ноль HTTP-запросов.
- [ ] Запустить `node --test tests/cli/session-spawn.test.mjs`, подтвердить падение Codex default.
- [ ] Подставлять codex до sideArgs только при отсутствующем agent у Codex. Заменить head(p, env) вызовом currentHead, сверить метку по headId, сохранить проверку живого реестра Claude. Описать матрицу и оба ID в документации.
- [ ] Выполнить `node --test tests/cli/head-mark.test.mjs tests/cli/session-spawn.test.mjs` и `node --test 'tests/cli/**/*.test.mjs'`. После зелёных тестов закоммитить файлы задачи по путям.

### Task 3. Общие скиллы и живая проверка

**Files:** в ~/.claude/skills изменить head-session/SKILL.md, head-session/codex.md и session-spawn/SKILL.md.

**Interfaces:** sessionId и childRecordFile из spawn → agentId из записи → msg members → msg send.

- [ ] Проследить инструкции для Codex-head и зафиксировать недоступные шаги ListAgents и SendMessage. Проверить dry-run CLI из worktree.
- [ ] Описать раннюю ветку Codex-head для прямого запуска с --agent codex без Claude-флагов, coord и переименования. Сохранить путь Claude. Проверить сценарии задержки и stored по тексту правил — ровно один spawn и одна отправка.
- [ ] Из home-codex выполнить `node cli/claude-wt.mjs head mark` в worktree, затем там же `node cli/claude-wt.mjs session spawn --agent codex --task spawn-check --cwd /home/popstas/projects/shell/ccfzf-codex-head-spawn` один раз. Проверять agentId и alive раз в 10 секунд до двух минут. При таймауте сообщить этап и ID, остановиться.
- [ ] Отправить на agentId запрос cwd и строки SPAWN-CHECK-OK. При stored ждать без повтора. Сверить from, reply-to, cwd и строку. Записать результат и оба ID, оставить окно открытым.
- [ ] Проверить git diff --check в обоих репозиториях. Закоммитить только изменения скиллов по путям. Отдельно указать, что установленный CLI смотрит на main.
