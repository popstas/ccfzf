# `<id>.dialog.json` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** на tool-start AskUserQuestion хук пишет `<state_dir>/<id>.dialog.json` с вопросами и вариантами из `tool_input`, а фоновый догон дописывает в него `message` - текст хода.

**Architecture:** новый `hooks/dialog.py` (stdlib) с двумя режимами. `write` кладёт файл сразу из stdin хука, без `message`. `chase` запускается хуком отвязанно (`setsid nohup … &`), опрашивает хвост транскрипта до потолка и атомарно дописывает `message`, только если файл ещё есть и в нём тот же `toolUseId`. `wt-progress.sh` вызывает `write`/`chase` на tool-start AskUserQuestion и стирает файл по правилам `question`.

**Tech Stack:** bash + jq (хук), python3 stdlib, pytest.

**Spec:** сообщение head «Задача B1» + «вариант 1a» (09.12), нота «Текст хода в кадре dialog - разбор» (вариант 1). Живая проверка: на PreToolUse text-блока и tool_use этого хода в транскрипте НЕТ, они ложатся пачкой через 0.3-0.8 с.

## Global Constraints

- Файл: `<state_dir>/<session_id>.dialog.json`, запись атомарная (`.new` + `os.replace`/`mv`), права как у `asked.json` (umask хука).
- Содержимое: `{"question": <ровно значение state.json.question на этом событии, in_question_norm>, "toolUseId"?: <stdin.tool_use_id, если есть>, "message"?: <текст хода, не больше 16 КБ UTF-8, «…» при обрезке; пусто - поля нет>, "questions": [{"header","question","multiSelect","options":[{"label","description"}]}]}`. Порядок вкладок сохранён.
- Потолки: поле до 2000 знаков, вариантов в вопросе до 20, вопросов до 10. Кривой `tool_input` (нет списка вопросов, пустой `question`) - файл не писать, хук не падает.
- `.asked.json` не трогать (инвариант «файл есть ⇔ choices»). Файл вне `state.json`: `ccfzf --state` не раздувается.
- Стирание: tool-done AskUserQuestion, start, stop, fail. Новый tool-start AskUserQuestion перезаписывает.
- Догон: отвязан от хука; потолок `DIALOG_WAIT_MS` (1500), опрос `DIALOG_POLL_MS` (100); перезапись только если файл есть и `toolUseId` тот же (без id - файл без `toolUseId` и те же `questions`); стёртый файл не воскрешать.
- `message` - text-блоки ассистента после последнего промпта человека (правило `is_human_message` из `ccfzf`) и до tool_use с этим `toolUseId`, склеены пустой строкой. Без id догон сверяет по записи AskUserQuestion в хвосте с теми же `questions`; не нашёл - не дописывает.
- Хук только на Linux; CLI и python - stdlib.

## Review Focus

- Файл стёрт (tool-done/start/stop) раньше догона: не появляется заново.
- Чужой `toolUseId` в файле (новый вызов успел перезаписать): догон его не трогает.
- Text-блок так и не пришёл за потолок: файл остаётся без `message`, процесс завершается.
- Промпт человека посреди хвоста и `tool_result`-записи `user`: граница только на промпте человека.
- Транскрипт огромный или без перевода строки в конце: читается хвост окном, не весь файл.

---

### Task 1: `hooks/dialog.py`

**Files:**
- Create: `hooks/dialog.py`
- Test: `tests/test_dialog.py`

**Interfaces:**
- Produces: `questions_of(tool_input) -> list | None` (None - кривой), `build(stdin: dict, question: str) -> dict | None`, `turn_text(rows: list[dict], tool_use_id: str, questions: list) -> (str, bool) | None` (None - вызов в хвосте не найден; bool - дошли до промпта человека, иначе окно растёт), `chase(path, transcript, expected: dict, wait_ms, poll_ms) -> bool`, CLI `dialog.py write <file> <question>` и `dialog.py chase <file> <transcript> <question>` (stdin - JSON хука; интервалы из `DIALOG_WAIT_MS`/`DIALOG_POLL_MS`).

- [ ] **Step 1:** тесты `tests/test_dialog.py` (модуль грузится через `importlib` по пути): `build` держит порядок вкладок, режет поля по 2000, варианты по 20, вопросы по 10; кривой `tool_input` (`"строка"`, `{"questions": "?"}`, `{"questions": [{}]}`) - None; `toolUseId` опущен без id; `turn_text`: несколько text-блоков с tool_use между ними склеены `\n\n`; граница на промпте человека, `tool_result` и `isMeta` границей не служат; text-блоки после нужного tool_use не берутся; нет вызова - None; ограничение 16 КБ по байтам с «…»; `chase`: дописал `message`, файл стёрт - не появился, чужой `toolUseId` - не тронут, текста нет за потолок - без `message`.
- [ ] **Step 2:** `.venv/bin/python -m pytest tests/test_dialog.py -q` (или `python3 -m pytest`) - падает на отсутствии модуля.
- [ ] **Step 3:** реализовать `hooks/dialog.py`. Хвост транскрипта читается окном (64 КБ, удвоение до 8 МБ, пока не найден промпт человека или начало файла); нецелая первая строка окна отбрасывается. Запись - `.new` + `os.replace`; ошибки записи молча, код выхода 0.
- [ ] **Step 4:** тесты зелёные, коммит `feat(hooks): dialog.py - файл вопросов AskUserQuestion и догон текста хода`.

### Task 2: проводка в `wt-progress.sh`

**Files:**
- Modify: `hooks/wt-progress.sh` (диспетчер событий в конце: `start|tool-start|tool-done`, `stop`, `fail`)
- Test: `tests/test_dialog_hook.py`

**Interfaces:**
- Consumes: `dialog.py write|chase`; `in_tool_name`, `in_question_norm`, `in_transcript`, `$input`.
- Produces: функции `dialog_write`, `dialog_clear` в хуке; переменные `DIALOG_PY` (подмена пути, как `CHOICES_PY`), `DIALOG_WAIT_MS`, `DIALOG_POLL_MS`.

- [ ] **Step 1:** тесты `tests/test_dialog_hook.py` через `World`/`Home`: tool-start AskUserQuestion пишет файл без `message`, `question` совпадает с `state.json`, `toolUseId` из stdin; после дописи транскрипта (text + tool_use) файл получает `message`; tool-done AskUserQuestion, start, stop, fail стирают; tool-start другого инструмента файла не пишет и чужой не стирает; tool-done другого инструмента файл не трогает; кривой `tool_input` - файла нет, `state.json` как раньше; вывод хука и `state.json` не содержат `message`/`questions` (файл вне state.json); потолок (`DIALOG_WAIT_MS=300`): текста нет - файл без `message`, процесс завершился.
- [ ] **Step 2:** запустить - падают.
- [ ] **Step 3:** `dialog_write` на tool-start AskUserQuestion после `save_state`: `python3 -I dialog.py write` синхронно (быстро), затем `setsid nohup python3 -I dialog.py chase … </dev/null >/dev/null 2>&1 &`. `dialog_clear` (`[ -e ] && rm -f`, без процессов) на start/stop/fail и tool-done AskUserQuestion.
- [ ] **Step 4:** весь набор хуков: `python3 -m pytest tests -q -k "hook or dialog"`; зелёный. Коммит `feat(hooks): <id>.dialog.json на tool-start AskUserQuestion`.

### Task 3: документация

**Files:**
- Modify: `docs/hooks.md` (строка таблицы `wt-progress.sh`, раздел рядом с `asked.json`), `README.md` только если там перечислены файлы хука.

- [ ] **Step 1:** описать `<id>.dialog.json`: поля, жизнь файла, «на первом чтении может быть без `message`, на следующем уже с ним», `DIALOG_WAIT_MS`/`DIALOG_POLL_MS`, почему так (текст хода ложится в транскрипт через 0.3-0.8 с после PreToolUse).
- [ ] **Step 2:** коммит `docs(hooks): <id>.dialog.json`, пуш, PR в main.
