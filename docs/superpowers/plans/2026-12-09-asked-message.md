# `message` в asked.json Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** `<id>.asked.json` несёт полный текст последнего ответа без блока вопросов - пикер покажет его под вопросами.

**Architecture:** `hooks/choices.py` запоминает номера строк, из которых взял номер и варианты каждого вопроса, и в `analyze()` вырезает ровно их. `wt-progress.sh` не меняется: файл пишет сам разбор.

**Tech Stack:** python3 stdlib, pytest.

**Spec:** нота «Хвосты claude-wt - head», раздел «Дизайн», пункт 1b.

## Global Constraints

- Контракт: asked.json = `{id, questions, message?}`; `message` - строка; после вырезания пусто - поля нет.
- Не больше 16 КБ в байтах UTF-8 вместе с «…», символ посередине не режется.
- Нет вопросов - файл не появляется, как раньше.
- Вырезается тем же разбором, что находит вопросы; блоки кода и цитаты не трогаются.
- `choices`, `--questions`, stdout хука не меняются.

## Review Focus

- Вариант открывает блок кода (`- a) ```sh`): ограда остаётся, markdown не разваливается.
- Повтор номера: режется только тот вопрос, что нарисован выше (последний).
- Буква-ссылка на уже бывший вариант и пояснения под вопросом остаются в тексте.
- Сбой вырезания не лишает файла: `questions` пишутся без `message`.
- Длинный кириллический ответ: байты, а не символы.

---

### Task 1: вырезание и поле

**Files:**
- Modify: `hooks/choices.py`
- Modify: `docs/hooks.md` (раздел «Divergence log», таблица хуков)
- Test: `tests/test_choices.py`

**Interfaces:**
- Produces: `without_questions(text: str, questions: list[Question]) -> str`; `Question.rows() -> set[int]` (номера строк `text.splitlines()`); `MESSAGE_MAX = 16 * 1024`; `asked(text, id)["message"]`.

- [ ] **Step 1:** тесты в `tests/test_choices.py`: вырезаны строка номера и варианты (свои строки, `1a`, в строке вопроса, абзацем под номером); пояснения, код и цитаты остались; `- a) ```` оставляет ограду; повтор номера; только вопросы - нет ключа `message`; обрезка по байтам кончается «…».
- [ ] **Step 2:** `python3 -m pytest tests/test_choices.py -q` - новые падают на `KeyError: 'message'`.
- [ ] **Step 3:** `numbered_lines(text)` отдаёт `(i, line)`, `visible_lines` строится из него; `Question` копит номера строк; `without_questions` и обрезка в `analyze`.
- [ ] **Step 4:** `python3 -m pytest tests/test_choices*.py tests/test_divergence*.py tests/test_decisions*.py -q` - зелёные.
- [ ] **Step 5:** docs/hooks.md и докстринг, коммит `feat(hooks): message в asked.json - ответ без блока вопросов`.
