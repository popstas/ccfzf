# Transcript Search Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** строка `*слова` в ccfzf-picker находит сессии Claude по тексту реплик.

**Architecture:** `ccfzf --search` (python-блок `ccfzf`) держит индекс SQLite FTS5 и дочитывает его перед запросом. Пикер зовёт команду по ssh отдельной командой Tauri, не через опрос `--state`, и рисует результат обычными строками с фрагментом.

**Tech Stack:** Python stdlib (`sqlite3`, `fcntl`), bash; Tauri 2 (Rust), JS без зависимостей.

**Spec:** `docs/superpowers/specs/2026-12-22-transcript-search-design.md` (ccfzf)

## Global Constraints

- Задачи 1-2 - репо ccfzf, 3-5 - ccfzf-picker. Общее между ними - только контракт ниже: репо делаются параллельно.
- Новых зависимостей нет. `--state` и `--dump` индекс не открывают и не создают.
- Запрос едет через stdin, никогда аргументом (`ssh host cmd` склеивает аргументы в строку шелла).
- Индекс `~/.ccfzf/search.db`, права 600; путь меняет `CCFZF_SEARCH_DB`.
- Текст для человека в пикере - по-английски, комментарии в коде - по-русски.

### Контракт `ccfzf --search`

stdin: строка 1 - запрос; строка 2, необязательная - тот же запрос в другой раскладке, слов столько же. Слово N ищется как `строка1[N] ИЛИ строка2[N]`; число слов разное - строка 2 не учитывается.

stdout, код 0:

```json
{"results":[{"id":"<uuid>","title":"price-import-head","cwd":"/home/u/p","at":1797000000,
"role":"user","snippet":"…почему \u0002парсер\u0003 теряет…","missing":true}],"more":false}
```

`role` - `user` или `agent`; `at` - epoch реплики, целое; `\u0002`/`\u0003` - начало и конец совпадения; `missing` только при `true` - каталога нет; `more` - сессий больше 50. Пустой запрос или запрос без букв и цифр - `{"results":[],"more":false}`. Сбой - код 1, причина в stderr.

## Review Focus

1. Кавычки и операторы FTS5 в запросе (`"`, `-`, `OR`, `claude-wt`, `C:\x`) ищутся как текст, без ошибки синтаксиса.
2. Транскрипт дописывается во время чтения: неполная последняя строка не теряется, а попадает в индекс следующим запросом.
3. Два запроса сразу (человек печатает дальше): реплики не дублируются, второй ждёт первого.
4. Ответ на старый запрос пришёл позже нового: пикер его отбрасывает.
5. `<script>` или `&` во фрагменте показываются текстом.

---

### Task 1: индекс (ccfzf)

**Files:** Modify: `ccfzf` (python-блок, рядом с `is_human_message`). Test: `tests/test_search.py` (загрузка блока - `tests/harness.py`).

**Interfaces - Produces:**
- `search_text(o) -> (role, text) | None` - реплика из записи транскрипта
- `search_sync(db, projects_dir) -> None` - догнать индекс
- `search_open(path) -> sqlite3.Connection` - создать или открыть, права 600

Схема: `files(path primary key, sid, offset)` и `msgs` - FTS5 `(text, sid unindexed, role unindexed, at unindexed)`, `tokenize='unicode61'`.

- [ ] **Step 1: тесты `search_text`.** Человек: `is_human_message` и не пусто после вырезания `<system-reminder>…</system-reminder>`; у слэш-команды остаются имя и `<command-args>`. Агент: `type: assistant`, только блоки `text`. `None`: `tool_result`, `thinking`, `isMeta`, `isSidechain`, `isCompactSummary`, `entrypoint` с началом `sdk-`.
- [ ] **Step 2: тесты `search_sync`** на временном каталоге `<proj>/<uuid>.jsonl`:
  - второй вызов без изменений не добавляет строк; дописанная реплика добавляет ровно одну;
  - строка без `\n` в конце не читается, а после дописывания хвоста попадает в индекс один раз;
  - файл стал короче `offset` - его реплики перечитаны заново; файл удалён - его реплик нет;
  - битая JSON-строка пропущена, соседние на месте; `<proj>/<uuid>/subagents/*.jsonl` не читаются.
- [ ] **Step 3: увидеть падение:** `.venv/bin/python -m pytest tests/test_search.py -q`
- [ ] **Step 4: написать функции.** `*/*.jsonl` через glob, `stat`, чтение с `offset` до последнего `\n`. До `json.loads` - отсев строк по байтам (`"type":"user"`, `"type":"assistant"`), иначе сборка на 11 ГБ идёт минутами. `flock` на `<db>.lock` на весь догон; коммит после каждого файла, чтобы прерванная сборка продолжилась.
- [ ] **Step 5: тесты зелёные, коммит** `feat(search): индекс реплик транскриптов`

### Task 2: `ccfzf --search` (ccfzf)

**Files:** Modify: `ccfzf` (разбор флагов по образцу `--comment`; режим `search`; `USAGE` в шапке), `_ccfzf`, `README.md`, `docs/state.md` (ссылка) и новый `docs/search.md`. Test: `tests/test_search.py`.

**Interfaces - Consumes:** Task 1. **Produces:** контракт выше; `search_query(line1, line2) -> str` - выражение FTS5 или `""`.

- [ ] **Step 1: тесты `search_query`:** `выкатк claude-wt` → `("выкатк"*) AND ("claude-wt"*)`; вторая строка → `("rjl"* OR "код"*)`; `"` удваивается; слова без букв и цифр выброшены; `""` для `*** -`.
- [ ] **Step 2: тесты команды** (настоящий запуск скрипта, `HOME` и `CCFZF_SEARCH_DB` временные): слова в разных репликах одной сессии - не найдена, в одной - найдена; фрагмент из самой свежей реплики; порядок по `at`; 51 сессия → 50 и `more: true`; `missing` у удалённого каталога; скрытые по `CCFZF_HIDE_CONFIG` не отдаются; `OR`, `"`, `C:\x` - код 0; два запуска разом - без дублей; права файла 600; `--state` файла индекса не создаёт.
- [ ] **Step 3: увидеть падение, написать.** Свежая реплика сессии - `select sid, max(at), rowid from msgs where msgs match ? group by sid order by 2 desc limit 51`; фрагмент - `snippet(msgs, 0, char(2), char(3), '…', 24)` вторым запросом по `rowid` (вместе с `group by` SQLite отвечает ошибкой). Имя - `facts_for(...)["title"]`, скрытые - `is_hidden`, каталог - `dir_cwd`.
- [ ] **Step 4: тесты зелёные; живой прогон** на настоящих транскриптах с `CCFZF_SEARCH_DB` во временном каталоге: записать время первой сборки, второго запроса и размер. Второй запрос дольше 1 с - найти причину до PR.
- [ ] **Step 5: полный прогон `tests/run.sh all`, доки, коммит** `feat(search): ccfzf --search`

### Task 3: вызов из Rust (ccfzf-picker)

**Files:** Modify: `src-tauri/src/state_source.rs` (рядом с `set_comment`), `src-tauri/src/main.rs` (команда и `invoke_handler`).

**Interfaces - Produces:** `#[tauri::command] async fn search_transcripts(source: String, query: String, alt: String) -> Result<serde_json::Value, String>`; stdin - `query\nalt\n`, переводы строк внутри значений заменены пробелом.

- [ ] **Step 1: тест** `search_args(&Source::Ssh(..))` == `["ccfzf", "--search"]` и сборки stdin (перевод строки в запросе не даёт третьей строки).
- [ ] **Step 2: написать; `cargo test` зелёный; коммит** `feat(search): команда search_transcripts`

### Task 4: режим и данные (ccfzf-picker)

**Files:** Modify: `frontend-src/picker-mode.js`, `frontend-src/picker-filter.js` (экспорт `puntoRu`, если его нет). Create: `frontend-src/transcript-search.js`. Test: `test/picker-mode.test.js`, `test/transcript-search.test.js`.

**Interfaces - Produces:**
- режим `transcripts` в `PREFIXES`: `text: '*'`, `re: /^\s*\*\s*/`
- `TranscriptSearch.request(query) -> {query, alt} | null` - `null` до 3 знаков
- `TranscriptSearch.rows(results, stateSessions) -> row[]` - сессия есть в `--state` - берётся её строка (окно, живость, источник), иначе строка собирается из ответа; к обеим добавлены `found: {at, role, snippet}` и `missing`
- `TranscriptSearch.snippetHtml(snippet) -> string` - экранирование, затем `\u0002…\u0003` → `<mark>…</mark>`

- [ ] **Step 1: тесты.** `*парсер`, ` * парсер` → `{mode:'transcripts', query:'парсер'}`; `a*b`, `/h *x` - не этот режим; `withPrefix('*x','history')` → `/h x`; `request('аб')` → `null`; `alt` для `gfhcth` - `парсер`; `snippetHtml('<b>&\u0002x\u0003')` → `&lt;b&gt;&amp;<mark>x</mark>`; `rows` сохраняет порядок ответа и окно живой сессии.
- [ ] **Step 2: увидеть падение, написать, `npm test` зелёный, коммит** `feat(search): режим * и разбор ответа`

### Task 5: экран (ccfzf-picker)

**Files:** Modify: `sessions.html`, `frontend-src/picker-sections.js` (секция режима), `README.md`, `README_ru.md`, `docs/interface.md`, `docs/rules/filtering.md`, справочник клавиш `frontend-src/key-reference.js`.

- [ ] **Step 1: тесты** секции: в режиме `transcripts` одна секция из строк ответа, отсевы и `filterSessions` её не трогают; текстовый сторож по образцу `test/row-contract.test.js`: номер запроса сверяется до показа ответа.
- [ ] **Step 2: написать.** Из `onSearchInput` - таймер 400 мс и номер запроса; ответ с чужим номером отбрасывается, выход из режима снимает таймер и поднимает номер. Прежние строки стоят до нового ответа. Источник - ssh-хост конфига; его нет - `Transcript search needs a remote source`. Тексты: `Type at least 3 characters`, `Searching transcripts…`, `Nothing found in transcripts.`, `More than 50 sessions, add a word`; ошибка - в общую строку ошибки.
- [ ] **Step 3: `missing`:** строка бледная, Enter → `Cannot open "<name>": its directory is gone (<cwd>)`; живая сессия с окном поднимается как обычно.
- [ ] **Step 4: `npm test`, `cargo test`, снимок окна 900×640** с длинным фрагментом и длинным именем.
- [ ] **Step 5: доки, коммит** `feat(search): поиск по транскриптам в списке`

### Task 6: выкатка и живая проверка

- [ ] ccfzf первым: ветка на pc-virt через `claude-wt deploy claim`, затем `echo test | ccfzf --search`, чтобы построить индекс до пикера. `ccfzf --state` по времени не изменился (замер до и после).
- [ ] Пикер: ветка на nb и mac.
- [ ] Вживую на nb: `*` и слово из сессии старше 500 новейших - найдена, Enter открывает именно её; время от последней буквы до ответа записано; сессия с удалённым каталогом даёт сообщение; стёртый `*` возвращает список; обычный поиск работает.
- [ ] Мерж обоих PR, цели обратно на `main`/`master`, индекс обновляется запросом с основной ветки.
