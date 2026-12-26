# Session Task Status Implementation Plan (этап 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Статус живёт в файле сессии, определяется в конце хода агента и виден в списке пикера.

**Architecture:** `claude-wt task status` хранит результат в `~/.claude/claude-wt/<sid>.task-status.json`; хук конца хода зовёт его в фоне; `ccfzf --state` отдаёт поле `taskStatus`; пикер рисует его в списке одним из трёх видов.

**Tech Stack:** Node, Python, bash-хук (ccfzf); фронтенд без зависимостей (ccfzf-picker).

**Spec:** `Статус задачи из Answer - head.md`, раздел «Этап 3» (в вольте home, `Notes/claude-wt/`). Виды: `~/tmp/claude/list-status-1-широкий.png`, `-2-узкий.png`, `-3-светлый.png`, варианты A, C, D.

## Global Constraints

- Всё из «Global Constraints» планов ccfzf и пикера остаётся.
- Хук конца хода не задерживает ход: определение - отдельным фоновым процессом, ошибка молчит (в журнал, не в stdout и не в окно агента).
- Выключенная `atTurnEnd` не стоит ничего: node не запускается.
- `state.json` не трогать: его целиком переписывает хук.

## Review Focus

- Агент начал новый ход, пока Jev отвечал на прошлый ответ, - запоздалый статус не выдаётся за свежий. Задача 5.
- Хук конца хода и открытие в Answer определяют один ответ одновременно - один вызов Jev, ручной выбор не затёрт. Задача 5.
- Файл настроек прежнего вида, без `settings`, - умолчания, список статусов цел. Задача 5.
- Старый пикер с новым ccfzf и наоборот - без ошибок, поля просто нет. Задачи 6, 7.
- Название статуса на 40 знаков в узком окне - имя сессии не исчезает. Задача 7.

---

### Task 5 (ccfzf): Настройки, файл сессии, режим `--auto`

**Files:** Modify `cli/lib/task-status/statuses.mjs`, `cli/lib/commands/task-status.mjs`, `cli/lib/commands/task-statuses.mjs`, `docs/claude-wt.md`, `docs/hooks.md`; хук `hooks/wt-progress.sh`; Test: те же файлы тестов и тест хука.

**Produces:**
- В `claude-wt-statuses.json` и ответе `task statuses` - `settings: {atTurnEnd: false, onlyLinked: false, skipQuestions: true, autoWrite: false, minConfidence: 0.6}`; `--save` принимает `settings` целиком или без него (тогда прежние остаются).
- `task status --detect --auto`, stdin `{text, questions: boolean}`: применяет `settings`. `onlyLinked` и задачи нет → `detected: null`, `skipped: "not-linked"`. `questions` и `skipQuestions` → статус `decide` без Jev, `confidence: null` (нет `decide` в списке → `skipped: "questions"`). Запись в `tasks.md` - только при `autoWrite`. `--auto` не сочетается с `--force`, `--write`, `--min-confidence`.
- Файл `~/.claude/claude-wt/<sid>.task-status.json` вместо `~/.ccfzf/task-status/`; прежние файлы не переносить, каталог удалить не требуется.
- Память действительна, пока последний ответ сессии тот же, и для хука, и для пикера: текст у них собран по-разному, поэтому одного sha256 текста мало - иначе каждое открытие в Answer звало бы Jev второй раз. Чем опознать ответ, выбрать по коду хука; `turnAt` из `state.json` не годится (ход от task-notification его не двигает, `hooks/answers.py`, докстринг).
- Хук на stop: `atTurnEnd` включена → фоном `claude-wt task status --session-id <sid> --detect --auto`, текст последнего ответа и признак вопросов - в stdin. Форк-уточнение (`CLAUDE_WT_CLARIFY`) и `claude -p` пропускаются.

- [ ] **Step 1: тесты**: `файл без settings - умолчания`; `--save без settings не сбрасывает их`; `--auto: onlyLinked без задачи - Jev не звали`; `--auto с вопросами: decide, Jev не звали`; `--auto и autoWrite: пишет от порога`; `хук определил, потом --auto с другим текстом того же ответа - второго вызова нет`; `новый ответ - вызов есть, ручной выбор на прошлый ответ не держит`; `два одновременных --auto - один запрос к серверу`; `хук: выключено - процесс не запущен; включено - ход завершился до ответа сервера, который молчит 5 с`.
- [ ] **Step 2-4:** падает, реализация, зелёный. **Step 5:** коммит `feat(task): статус в файле сессии и определение в конце хода`.

### Task 6 (ccfzf): Поле `taskStatus` в `--state`

**Files:** Modify `ccfzf`, `docs/state.md`; Test `tests/test_task_status_state.py`.

**Produces:** у сессии `taskStatus: {name, turn, confidence, manual, at}`; `name` и `turn` - из списка статусов по `id`. Файла списка нет - поля нет. Поля нет также, когда агент работает, ответ сессии новее статуса, `id` не из списка, уверенность ниже `minConfidence` при `manual: false`.

- [ ] **Step 1: тесты** на каждое «поля нет» и на полный случай; переименованный статус отдаётся новым названием; битый файл сессии не роняет `--state`; дамп `CCFZF_SESSIONS_FILE` не меняется.
- [ ] **Step 2-4:** падает, реализация, зелёный; `--state` до и после - замер, разница в пределах шума. **Step 5:** `tests/run.sh all`, коммит `feat(state): поле taskStatus у сессии`.

### Task 7 (ccfzf-picker): Список и настройки

**Files:** Modify `frontend-src/session-list.js` (нормализация), `frontend-src/session-glyph.js` (разметка), `frontend-src/session-info.js` (строка `task status` в карточке), `sessions.html` (стили, места), `frontend-src/task-status.js`, `frontend-src/config-shape.js`, `frontend-src/settings-form.js`, `settings.html`, доки; Test рядом с существующими.

**Отдельный PR после мержа PR этапа 2.** **Меняет сделанное там:** `taskStatusSkipQuestions`, `taskStatusAutoWrite`, `taskStatusMinConfidence` из `config.yaml` уходят в `settings` на ssh-машине (`task_statuses`), подписи прежние; старые ключи в `config.yaml` просто не читаются, переноса нет. `autoMode` - только `taskStatusShow`, `taskStatusAuto`, `canDetect`; автовызов шлёт `--detect --auto` и `questions` = кадр `choices` или `dialog`. Порог для строки Answer - из ответа `task statuses` или `minConfidence` в ответе команды, что проще. Строка Answer рисуется из `taskStatus` сессии сразу, до ответа по ssh.

**Produces:** `taskStatusList`: `name` | `answer` | `bar`, умолчание `name`, мусор → `name`.
- `name`: метка в рамке после имени и `?`, до задачи; не сжимается, при названии длиннее 20 знаков обрезается многоточием.
- `answer`: цветное название и ` · ` перед последним ответом; у строки без ответа (сжатый ребёнок) - первым в строке колонок.
- `bar`: полоса 4px слева, `title` - название; у ребёнка тоже у края списка.
- Во всех трёх - `title` с названием и уверенностью; цвет по `turn`, как в строке Answer.

Вкладка Task status: `Detect at the end of every agent turn`, под ней `Only sessions linked to a task` (действует и на автовызов при открытии), выбор `Status in the session list`.

- [ ] **Step 1: тесты**: три вида × (обычная строка, ребёнок, `task title`, без ответа); нет `taskStatus` - разметка строки прежняя байт в байт; html в названии экранирован; настройки ssh-машины сохраняются через `task_statuses`, а не `save_config`; без связи - галочки ssh-машины недоступны, причина видна.
- [ ] **Step 2-4:** падает, реализация, `npm test`, `cargo test`. **Step 5:** снимки трёх видов, 900×640 и широкий, обе темы, `~/tmp/claude/task-status-list-*.png`; коммит `feat(list): статус задачи в списке сессий`.
