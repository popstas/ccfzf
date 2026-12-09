# Скрытие сессий по имени Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** служебные сессии (`srb-app-*` по времени, пробы, `morning-time*`) не попадают в `--state`, `--dump`, `claude-wt waiting`, `stats spend` и `stats advisor`, но остаются адресуемыми.

**Architecture:** шаблоны и сравнение живут только в `ccfzf`. Фильтр - последним шагом перед выдачей, поэтому `leaf`, стоимость дерева и захваты считаются по всем сессиям. `claude-wt` берёт адреса из `--state` с `CCFZF_SHOW_HIDDEN=1` (дамп при этом всё равно без скрытых), а статистика спрашивает скрытые id новым режимом `ccfzf --hidden <id>...`.

**Tech Stack:** bash + python3 stdlib (`fnmatch`), node без зависимостей.

**Spec:** нота «Хвосты claude-wt - head», «Дизайн», пункт 2; решения coord 1a 2a.

## Global Constraints

- Конфиг как у досочных списков: `~/.ccfzf/hide-config.json` `{"names": [...]}`, путь `CCFZF_HIDE_CONFIG`, пустой - не прятать; умолчания в коде: `srb-app-[0-9]*`, `srb-app-*-check`, `morning-time*`.
- Сравнение - `fnmatchcase` по тому же `title`, что отдаёт `--state`.
- Адрес не отбирается: `--session <имя>`, `session find/open/type`, окна, дерево, дети, захваты работают по скрытой сессии как раньше.
- Статистика не теряет молча: в отчёте сказано, сколько скрыто.

## Review Focus

- `claude-wt` вызвал `--state` при протухшем дампе: в дампе скрытых нет.
- Битый конфиг - умолчания, а не падение `--state`; `names: []` - ничего не прятать.
- Сбой `ccfzf --hidden` - отчёт с предупреждением и всеми сессиями, не отказ.
- Скрытый ребёнок видимого head: `leaf` и `treeCostUsd` head не меняются.
- Отпечаток `--if-changed` считается по тому ответу, что отдан.

---

### Task 1: ccfzf - шаблоны, `--state`, `--dump`, `--hidden`

**Files:** Modify `ccfzf`; Test `tests/test_hidden_sessions.py`; Docs `README.md` (Configuration), `docs/state.md`, `docs/dumps.md`.

**Interfaces:**
- Produces: `hide_patterns() -> list[str]`, `is_hidden(title, patterns) -> bool`; строки `--state` под `CCFZF_SHOW_HIDDEN` несут `hidden: true`; `ccfzf --hidden <id>...` печатает JSON-массив скрытых id.

- [ ] **Step 1:** тесты: `--state` и `--dump` без `srb-app-1207-1435`, с `srb-app-head`; под `CCFZF_SHOW_HIDDEN=1` строка есть с `hidden: true`, дамп без неё; конфиг `names` заменяет умолчания, пустой `CCFZF_HIDE_CONFIG` выключает, битый - умолчания; `--hidden a b` отдаёт только скрытый id.
- [ ] **Step 2:** запустить - падают.
- [ ] **Step 3:** реализация.
- [ ] **Step 4:** весь pytest зелёный.
- [ ] **Step 5:** документация, коммит `feat: скрытие сессий по шаблонам имени`.

### Task 2: claude-wt - адреса, waiting, stats

**Files:** Modify `cli/lib/sources.mjs`, `cli/lib/commands/waiting.mjs`, `cli/lib/spend.mjs`, `cli/lib/advisor-usage.mjs`, `docs/claude-wt.md`; Test `tests/cli/hidden.test.mjs`.

**Interfaces:**
- Consumes: `ccfzf --hidden`, `CCFZF_SHOW_HIDDEN`.
- Produces: `readHidden(env, ids) -> Set<string>`; `stats spend --json` `hidden: {sessions, usd}`; `stats advisor --json` `hidden: <сессий>`.

- [ ] **Step 1:** тесты: `readState` просит скрытые; `waiting` их не показывает; spend и advisor не считают скрытую сессию и называют, сколько скрыто; сбой `--hidden` - предупреждение.
- [ ] **Step 2:** запустить - падают.
- [ ] **Step 3:** реализация.
- [ ] **Step 4:** `node --test 'tests/cli/**/*.test.mjs'` зелёный.
- [ ] **Step 5:** документация, коммит `feat(claude-wt): stats и waiting без скрытых сессий`.
