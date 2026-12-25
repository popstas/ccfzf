# Task Status (ccfzf) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `claude-wt task ...` определяет статус задачи по последнему ответу агента через TypeSafe Jev и пишет его строкой `Статус:` в `tasks.md`.

**Architecture:** Три модуля в `cli/lib/task-status/`: список статусов, задача в файле, запрос к Jev. Поверх - три команды группы `task`. Пикер зовёт их по ssh; ответ - одна строка JSON в stdout.

**Tech Stack:** Node (встроенные `fetch`, `node:test`), без новых зависимостей.

**Spec:** `/home/popstas/projects/text/obsidian/home/Notes/claude-wt/Статус задачи из Answer - head.md`, раздел «Дизайн, версия 3». Копию этого плана положить в `docs/superpowers/plans/2026-12-26-task-status.md` и закоммитить с первой задачей.

## Global Constraints

- Модель `jev-1.16.0`, закреплена; `jev-latest` не использовать.
- `POST https://api.typesafe.ai/v1/systemone`, `Authorization: Bearer <ключ>`, тело `{model, state: <текст>, questions: {status: {type: "choice", instructions, criteria}}}`; ответ `answers.status.{choice, probabilities, confidence}`, `usage.input_tokens`. Таймаут 10 с. Адрес подменяется `CLAUDE_WT_JEV_URL` (для тестов).
- Ключ: `~/.config/claude-wt-jev.env`, строка `TYPESAFE_API_KEY=...`, права 600. Никогда не в argv, stdout, stderr, журнале.
- Текст перед отправкой маскируется: `(?i)((?:token|токен|пароль|password|api[_-]?key|secret)\s*[:=]\s*)\S+` → `$1***`; `\b[A-Za-z0-9_\-]{32,}\b` → `***`.
- Текст ответа агента не пишется ни в журнал, ни в память: только sha256.
- В `tasks.md` меняется или добавляется ровно одна строка. Остальные байты, включая концы строк, прежние.
- Тесты не ходят в сеть и не трогают настоящие вольты: `CCFZF_VAULTS_CONFIG`, `HOME` из `legacyWorld()`, поддельный http-сервер.
- Комментарии - по-русски, вывод и справка - по-английски, как в соседних файлах.

## Review Focus

- `tasks.md` изменился между чтением и записью (Obsidian, syncthing) - правка ложится на новое содержимое, чужая строка не теряется. Задача 2.
- Имя сессии - начало другого имени (`kb` и `kb-head`), имя в обратных кавычках - не та задача не меняется. Задача 2.
- Подпись `Сессия <имя>` лежит в закрытой `- [x]` задаче или в двух открытых - файл не меняется, причина названа. Задача 2.
- Jev вернул 401, 429, HTML или молчит - файл прежний, причина текстом, ключа в ней нет. Задача 3.
- Повторный вызов на то же сообщение после ручного выбора - выбор остаётся. Задача 4.

---

### Task 1: Список статусов и ключ

**Files:**
- Create: `cli/lib/task-status/statuses.mjs`, `cli/lib/task-status/jev-key.mjs`, `cli/lib/commands/task-statuses.mjs`, `cli/lib/commands/task-jev-key.mjs`
- Modify: `cli/claude-wt.mjs` (справка, `LEGACY`, `LEGACY_FLAGS`, `LEGACY_BOOL_FLAGS`), `docs/claude-wt.md`
- Test: `tests/cli/task-statuses.test.mjs`

**Interfaces - Produces:**
- `DEFAULTS: {owner: string, statuses: Status[]}`; `Status = {id, name, turn: 'you'|'agent'|'nobody'|'unclear'|'done', when, detail, date: 'name'|'detail'|null}`
- `loadStatuses(env) -> {owner, statuses, custom: boolean}`: файл `~/.config/claude-wt-statuses.json`; нет файла - `DEFAULTS`; битый - бросает ошибку с путём, умолчания молча не подставляет
- `saveStatuses(env, {owner, statuses})`: проверка, атомарная запись
- `readKey(env) -> string|null`, `saveKey(env, key)`, `keyTail(key) -> string` (последние 4 знака)

**Команды:**
- `claude-wt task statuses` → `{ok:true, owner, statuses, custom, keyTail: string|null, orphans: [{name, count}]}`; `orphans` - названия из строк `Статус:` открытых задач, которых нет в списке
- `claude-wt task statuses --table` → markdown-таблица «Чей ход | Название | Что писать после тире», без `done`
- `claude-wt task statuses --save` → stdin `{owner, statuses}`; `--reset` → удалить файл, вернуть умолчания. Ответ обеих - как у команды без флагов
- `claude-wt task jev-key --save` → stdin - ключ; ответ `{ok:true, keyTail}`; `--test` → один запрос с текстом `ping`, `{ok:true, ms}`

Умолчания (порядок = приоритет). В `when` подставляется `{owner}`; `DEFAULTS.owner` - `the user`. Проба 26.12 на 45 ответах: с настоящим именем верно 38-40, с `the user` 33-36, поэтому имя - настройка, а тексты ниже не «улучшать» без повторной пробы.

| id | name | turn | date | when | detail |
|---|---|---|---|---|---|
| `decide` | Решить | you | - | `{owner} has to answer a question, approve something (ok) or review a finished result before work can continue. Any open numbered question with options a, b addressed to {owner}.` | вопрос, ок или что посмотреть |
| `write` | Написать человеку | you | - | `{owner} has to send a message to a person: a ready draft or a text for a colleague, client or vendor is waiting to be sent by {owner}.` | кому и где текст |
| `hands` | Сделать руками | you | - | `{owner} has to do a manual action that an agent cannot do: enter a token or password, log in, click something, show a document to someone.` | токен, вход, действие, которое агент не может |
| `run` | Можно запускать | agent | - | `Everything is known and an agent could start, but nobody is working on it now.` | что нужно от Стаса: ничего или ок в конце |
| `working` | В работе | agent | - | `An agent, executor or coordinator is working right now, or the session waits for its own child session, a pull request, tests, a deploy or an assignment from another session.` | имя сессии |
| `wait_reply` | Ждём ответа | nobody | detail | `The question or request has ALREADY been sent to a person other than {owner}, and nothing can be done until that person replies.` | `<кто> до YYYY-MM-DD` |
| `check` | Осталась проверка | nobody | detail | `The work itself is done; the only thing left is a check on a set future date or after a future event.` | `бот до YYYY-MM-DD` |
| `later` | Отложена | nobody | name | `Real work is still left, but it is postponed until a set date.` | что делать в этот день |
| `unsorted` | Не разобрана | unclear | - | `It is unclear who should do it and what the first step is.` | что неясно |
| `done` | Готово | done | - | `Everything is finished, nothing is left to do by anyone.` | |

- [ ] **Step 1: тесты.** Имена и проверки:
  - `без файла - десять умолчаний в порядке таблицы, custom:false`
  - `--save сохраняет порядок и owner, --reset возвращает умолчания`
  - `--save отказывает и не трогает файл`: пустое или повторное `name` (без учёта регистра), `name` с переводом строки или ` - `, пустой `when`, незнакомый `turn`, нет ровно одного `turn: 'done'`, меньше двух статусов; `error: 'invalid'`, `why` называет статус
  - `новому статусу без id даётся custom-<n>, занятый id не повторяется`
  - `битый файл: ok:false, why содержит путь, файл цел`
  - `orphans: переименовал "Решить" - {name:"Решить", count:2}; закрытые задачи не считаются`
  - `ключ: файл 0600 и у существующего файла с 0644; stdout не содержит ключ, keyTail - 4 знака; пустой stdin - отказ, прежний ключ цел`
- [ ] **Step 2:** `node --test tests/cli/task-statuses.test.mjs` - падает: unknown command.
- [ ] **Step 3:** реализовать модули и две команды. Регистрация - по образцу `session clarify`; для группы `task` поле `error` - перечисление, как у него.
- [ ] **Step 4:** тот же прогон и `node --test tests/cli/help.test.mjs` - зелёные.
- [ ] **Step 5:** коммит `feat(task): список статусов задач и ключ Jev`.

### Task 2: Задача и её строка `Статус:`

**Files:**
- Create: `cli/lib/task-status/task-file.mjs`
- Modify: `cli/lib/durations.mjs` - только если `vaultList` нужно вынести; сейчас она уже экспортируется, брать как есть
- Test: `tests/cli/task-file.test.mjs`

**Interfaces - Consumes:** `Status` из Task 1, `vaultList(env, home)`.
**Produces:**
- `sessionNames(env, sid) -> string[]`: текущее имя и прежние (записи `custom-title` транскрипта), кроме имён, которые сейчас носит другая живая сессия
- `findTask(vaults, names, statuses) -> {task: Task|null, why: null|'none'|'many'}`; `Task = {file, title, status: {name, id|null, detail, line}|null}`. Ищет только открытые `- [ ]` верхнего уровня в `tasks.md`; строка подписи - подпункт `- Сессия <имя>`, граница имени - как регулярка в `vaultLabels`. Одна и та же задача, найденная по двум именам, - одна
- `futureDate(text, now) -> 'YYYY-MM-DD'|null`: первая дата от сегодня включительно до 180 дней вперёд из `YYYY-MM-DD`, `DD.MM.YYYY`, `DD.MM`; `DD.MM` не берётся внутри версии или числа (`1.16.0`, `10.12.5`)
- `statusLine(status, {session, at, date}) -> string` без отступа
- `writeStatus(task, names, line) -> {previous: string|null, line: string}`: перечитать файл, найти задачу заново, заменить строку (нет её - вставить после последней из `Сессия`, `Задача`, `Проект`), записать во временный файл рядом и `rename`, сохранив права. Содержимое изменилось между чтением и `rename` - повторить, до 3 раз, потом ошибка `busy`. На весь вызов - замок, чтобы вызовы с nb и мака шли по одному (образец замков - `~/.ccfzf/locks`)

Строка: `working` → `Статус: В работе - <сессия>`; `date:'name'` → `Статус: Отложена до <дата> - см. ответ <сессия> дд.мм чч:мм` (без даты - сегодня + 7 дней); `check` с датой → `Статус: Осталась проверка - бот до <дата>, см. ответ ...`; `wait_reply` с датой → `Статус: Ждём ответа - до <дата>, см. ответ ...`; прочие и ожидания без даты → `Статус: <название> - см. ответ <сессия> дд.мм чч:мм`.

- [ ] **Step 1: тесты.**
  - `меняется одна строка: diff файла - ровно одна замена; файл с CRLF и без последнего перевода строки остаётся таким`
  - `нет строки Статус - вставлена после Сессия/Задача/Проект с тем же отступом`
  - `имя kb не находит задачу "Сессия kb-head"; имя в обратных кавычках находится`
  - `подпись в закрытой задаче - none; в двух открытых, в том числе разных вольтов, - many; файлы не тронуты`
  - `подпись только в projects.md или в чужом подпункте глубже второго уровня - none`
  - `прежнее имя сессии находит задачу; имя, которое носит другая сессия, - нет`
  - `файл изменён между чтением и записью (подмена через хук-параметр теста) - обе правки на месте`
  - `futureDate`: `до 28.12` при now 2026-12-26 → `2026-12-28`; `05.01` → `2027-01-05`; `jev 1.16.0` и `20.12` → null
  - `"Отложена до 2026-12-30 - x" читается как name "Отложена", detail "x"`
- [ ] **Step 2:** прогон - падает.
- [ ] **Step 3:** реализация.
- [ ] **Step 4:** прогон зелёный.
- [ ] **Step 5:** коммит `feat(task): найти задачу сессии и заменить строку Статус`.

### Task 3: Запрос к Jev

**Files:** Create `cli/lib/task-status/jev.mjs`; Test `tests/cli/jev.test.mjs`.

**Produces:** `detect(env, text, {owner, statuses}) -> {id, confidence, top: [{id, p}] (3 по убыванию p), tokens, ms}`; `confidence` = наибольшая вероятность из `probabilities` (порог 0.6 подобран по ней, не по полю `confidence`). Ошибки - `JevError` с `error`: `no-key`, `key-refused` (401, 403), `limit` (402, 429), `timeout`, `failed`.

`instructions`: `This is the last message an AI agent wrote at the end of its turn. {owner} is the user, the owner of the tasks. What is the next move on this task? If several fit, the option listed first wins.`

Последнюю фразу проба не проверяла в паре с именем: прежняя была `If several fit, a move by {owner} wins, then a move by an agent, then waiting.` Перед коммитом прогнать обе (Step 4) и взять лучшую; при равенстве - новую, она следует порядку из GUI.

- [ ] **Step 1: тесты** на поддельном сервере: `тело запроса: model jev-1.16.0, criteria в порядке списка с подставленным owner`; `маска: "token: abc" и строка из 40 знаков уходят как ***`; `401 → key-refused, 429 → limit, HTML с кодом 200 → failed, молчание → timeout`; `ни одна ошибка не содержит ключ`; `незнакомый choice → failed`.
- [ ] **Step 2:** прогон - падает. **Step 3:** реализация; таймаут подменяется `CLAUDE_WT_JEV_TIMEOUT_MS`.
- [ ] **Step 4:** прогон зелёный; затем живая проба: выборка `/tmp/claude-1000/s/108288754145/scratchpad/sample.json` (45 ответов), верные метки - массив `M` в `ExpertizeMe/Notes/2026/12/task-statuses/jev-probe.py`, owner `Stas`, ключ из `~/tmp/s.txt`. Ожидание: не ниже 38 из 45 хотя бы у одной фразы. Меньше цента. Выборку и её тексты в репо не класть.
- [ ] **Step 5:** коммит `feat(task): статус ответа через TypeSafe Jev`.

### Task 4: `claude-wt task status`

**Files:** Create `cli/lib/commands/task-status.mjs`; Modify `cli/claude-wt.mjs`, `docs/claude-wt.md`; Test `tests/cli/task-status.test.mjs`.

**Interfaces - Consumes:** всё выше. **Produces (контракт пикера):**

`claude-wt task status --session-id <uuid> [--detect [--force] [--write] [--min-confidence <0..1>] | --set | --undo]`, stdin всегда JSON: `{text}`; у `--set` - `{text, name}`. Режимы:
- без флага - прочитать задачу; память о `text` вернуть, если она есть; Jev не звать;
- `--detect` - результат из памяти, если этот `text` уже определён, иначе Jev. `--force` - Jev заново. `--write` - записать, если `confidence >= min-confidence` (по умолчанию 0.6), статус не `done`, задача одна и ручного выбора на этот `text` нет;
- `--set` - записать `name`, пометить `manual`; `done` - отказ `usage`;
- `--undo` - вернуть прежнюю строку, если в файле всё ещё стоит записанная нами; иначе отказ `changed`.

Ответ, код 0:
```json
{"ok":true,"session":"kb-head",
 "task":{"title":"...","vault":"home","status":{"name":"В работе","turn":"agent","detail":"kb-head"}},
 "taskWhy":null,
 "detected":{"name":"Решить","turn":"you","confidence":0.93,"manual":false,"top":[{"name":"Решить","turn":"you","p":0.93}]},
 "written":true,"canUndo":true,"previous":"Осталась проверка"}
```
`task`, `status`, `detected`, `previous` бывают null; `taskWhy` - `none`, `many` или null; `status.turn` - null у названия не из списка. Отказ, код 1: `{ok:false, error, why}`, `error`: `usage`, `unknown-session`, `no-key`, `key-refused`, `limit`, `timeout`, `busy`, `changed`, `failed`. При отказе Jev в том же ответе есть `task` и `taskWhy`.

Память - `~/.ccfzf/task-status/<sid>.json`: `{hash, id, confidence, top, at, manual, line, previous}`, только последнее сообщение. Журнал - `~/.ccfzf/stats/task-status.jsonl`: `{at, sid, mode, id, confidence, top, written, manual, was}`, без текста и названия задачи.

- [ ] **Step 1: тесты.**
  - `--detect без --write: файл прежний, written:false`
  - `--detect --write: 0.93 пишет, 0.59 - нет, done - нет, тот же статус - строка не тронута и written:false`
  - `второй --detect на тот же текст не ходит в Jev; --force ходит`
  - `--set, потом --detect --force --write на тот же текст: выбор остаётся, detected.manual true; новый текст - пишет`
  - `--undo возвращает строку байт в байт; строку правили после нас - changed, файл цел; строку мы вставляли - удаляет`
  - `нет ключа: ok:false, error no-key, task заполнен`
  - `Jev отказал - следующий --detect спрашивает снова, память не пишется`
  - `журнал не содержит text и title`
  - `сессия Codex с настоящим id: задача находится по текущему имени`
- [ ] **Step 2-4:** прогон падает, реализация, прогон зелёный.
- [ ] **Step 5:** `docs/claude-wt.md`: раздел `task` с контрактом выше. Весь набор - `tests/run.sh all`. Коммит `feat(task): claude-wt task status`.
- [ ] **Step 6: живая проверка** на копиях: временный `CCFZF_VAULTS_CONFIG` с копией `home/tasks.md`, сессия `672e8262-28ac-442d-b3e5-3d3c147b2354`, `--detect --write`, затем `--undo`; `cmp` с исходником - совпал. Настоящие `tasks.md` не менять.
