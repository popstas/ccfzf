# `<id>.answer.json` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** хук `wt-progress.sh` на конце хода (stop) пишет `<state_dir>/<id>.answer.json` `{"text", "at"}` с последним ответом агента для любого хода; на start следующего хода и на stop с пустым ответом файл стирается.

**Architecture:** две функции в `hooks/wt-progress.sh`: `answer_write` (stop) и `answer_clear` (start), рядом с `dialog_write`/`dialog_clear`. Вызываются до `save_state`, чтобы читатель, увидевший `review` в state.json, уже находил файл. `asked.json`, `choices` и `divergence_log` не трогаются.

**Tech Stack:** bash + jq (хук), pytest.

**Spec:** `~/projects/text/obsidian/home/Notes/claude-wt/Проверка готовых сессий в пикере - дизайн.md` (раздел «ccfzf: текст последнего ответа») и контракт A↔B из задания co-review-frame.

## Global Constraints

- Путь: `<state_dir>/<session_id>.answer.json` (тот же каталог, что `<id>.asked.json`).
- Содержимое: `{"text": <last_assistant_message>, "at": <целые секунды epoch>}`. `at` - тот же счёт, что `turnAt` в state.json (`printf '%(%s)T'`), поэтому `at >= turnAt` текущего хода.
- Предел `text` - 16 KiB UTF-8, как `message` в asked.json (`MESSAGE_MAX` в `hooks/choices.py`); при обрезке по границе символа в конец `…`.
- Запись атомарная: `<file>.new` + `mv -f`. Права - как у остальных файлов каталога (umask хука, читает www-data через группу); chmod не делать.
- Пустой (или из одних пробелов) ответ - файла нет, прежний стирается.
- Стирание: start (любого происхождения), stop с пустым ответом. Новый stop перезаписывает.
- Бюджет: на обычном событии без файла ни одного процесса (`[ -e ]` встроенным); jq - только на stop с непустым ответом. Текст в jq через stdin (`-Rs`), не аргументом (предел 128 КБ).
- Сбой молчит и не роняет хук (`|| true`, `return 0`).
- `asked.json` («есть файл = есть вопросы»), `choices`, `divergence_log` не менять.

## Review Focus

- Ответ длиннее 16 КиБ из многобайтных символов: обрезка не рвёт символ, итог ≤ 16384 байт и кончается `…`.
- Ответ из пробелов/переводов строк: файла нет.
- Кавычки, `\`, переводы строк, юникод и не-BMP в тексте: файл валидный JSON, `text` совпадает.
- Прежний файл не переживает start и пустой stop (чужой ответ не выдаётся за свежий).
- Ответ с вопросами (`asked.json` есть): оба файла на месте, `asked.json` не изменён.

---

### Task 1: хук пишет и стирает `answer.json`

**Files:**
- Modify: `hooks/wt-progress.sh` (функции после `dialog_clear`, ~1257; вызовы в ветках `start|tool-start|tool-done` ~1710 и `stop` ~1790)
- Test: `tests/test_answer_hook.py` (новый; каркас - `Home`, `transcript`, `SID`, `SUPPORTED` из `tests/test_hooks.py`, как в `tests/test_dialog_hook.py`)

**Interfaces:**
- Produces: `answer_write()` - читает `$in_answer`, `$in_session_id`, `$state_dir`; `answer_clear()` - стирает файл. Файл читает windows11-manager (кадр `review`).

- [ ] **Step 1: тесты (падают)** в `tests/test_answer_hook.py`, класс-хелпер `Answer(Home)` с `fire(event, **stdin)` и `data()`:
  - `test_stop_writes_answer`: stop с `last_assistant_message="Готово.\n\nСделал «X»"` → файл есть, `text` совпадает, `isinstance(at, int)`, `at >= state["turnAt"]` и `abs(at - time.time()) < 5`.
  - `test_start_removes_answer`: после stop - start человека → файла нет.
  - `test_empty_stop_removes_answer`: stop с ответом, затем stop с `last_assistant_message=""` (и ещё вариант `"  \n"`) → файла нет; stop без поля - тоже нет.
  - `test_second_stop_replaces`: два stop подряд с разными ответами → в файле второй.
  - `test_answer_mode_matches_state`: `stat -c %a` answer.json == у `<id>.state.json`; `.new` не остался.
  - `test_long_answer_is_cut`: ответ из `"я"*20000` (2 байта на символ) → `len(text.encode()) <= 16384`, `text.endswith("…")`, валидный UTF-8; ответ ровно ≤ 16384 байт - без изменений и без `…`.
  - `test_awkward_text_roundtrips`: ответ с `"`, `\`, табом, переводами строк, `😀` → `text` равен входному.
  - `test_answer_with_questions_keeps_asked`: stop с `ASK` (из `test_hooks.py`) → есть и `asked.json`, и `answer.json`; start людей `1a` стирает `answer.json` и забирает `asked.json` (поведение `divergence_log` прежнее).
  - `test_no_extra_process_without_file`: start без файла не падает и stderr пуст (процессы не считаем; проверка - код-ревью по комментарию в хуке).

- [ ] **Step 2:** `.venv/bin/python -m pytest tests/test_answer_hook.py -q` - ожидается FAIL (файла нет).

- [ ] **Step 3: `answer_write` и `answer_clear` в `hooks/wt-progress.sh`.** `answer_write`: выход, если нет `$in_session_id` или `$state_dir`; пустой/пробельный `$in_answer` (`case … *[![:space:]]*`) → `answer_clear`; иначе `printf '%s' "$in_answer" | jq -Rsc --argjson at "$at"` строит `{text, at}`; обрезка в jq: если `utf8bytelength > 16384`, срез по символам и цикл `until(utf8bytelength <= 16383 …)` с шагом `ceil(excess/4)` символов, затем `+ "…"` (учесть 3 байта `…`: цель ≤ 16381); писать в `$file.new`, затем `mv -f`; при сбое jq - `rm -f "$file.new"` и выход 0. `at` из `printf -v at '%(%s)T' -1`. `answer_clear`: `[ -e "$file" ] && rm -f` (встроенный `[`, без процессов). Комментарий-шапка по образцу `dialog_write` (зачем файл вне state.json: до 16 КБ раздули бы `ccfzf --state`).

- [ ] **Step 4: вызовы.** В ветке `start|tool-start|tool-done`: рядом с `dialog_clear` при `event = start` - `answer_clear`. В ветке `stop`: `answer_write || true` до `QUIET=… save_state review`. Fail не трогаем (файл уже стёрт на start этого хода).

- [ ] **Step 5:** `.venv/bin/python -m pytest tests/test_answer_hook.py -q` - PASS; затем все тесты репо: `.venv/bin/python -m pytest tests -q -x` (и `node --test cli/` по `AGENTS.md`/README, если хук-тесты их не включают) - зелёные.

- [ ] **Step 6: Commit** `feat(hooks): <id>.answer.json - полный текст последнего ответа`.

### Task 2: документация

**Files:**
- Modify: `docs/hooks.md` (строка таблицы про `wt-progress.sh` ~12 + раздел «Answer file» рядом с «Dialog file»), `docs/claude-wt.md` (если там перечислены файлы `~/.claude/claude-wt` - строка про `answer.json`)

- [ ] **Step 1:** в таблицу `docs/hooks.md` добавить `<id>.answer.json`; раздел «Answer file» на английском: путь, поля, `at` в секундах как `turnAt`, предел 16 KiB и `…`, когда пишется и стирается, что `asked.json` не затронут, что файл вне state.json (размер `--state`).
- [ ] **Step 2:** `grep -n "asked.json\|dialog.json" docs/claude-wt.md docs/state.md README.md` - везде, где перечислены файлы каталога, добавить `answer.json`.
- [ ] **Step 3:** Commit `docs(hooks): <id>.answer.json`.

### Task 3: PR

- [ ] Все тесты зелёные; `git push -u origin feat/answer-hook`; `gh pr create` (что сделано, тесты, как проверить: после конца хода любой сессии `~/.claude/claude-wt/<id>.answer.json` есть, на новом промпте исчез). Мерж и выкатку не делать - ждать команды co-review-frame.
