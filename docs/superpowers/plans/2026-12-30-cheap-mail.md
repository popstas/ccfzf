# Дешёвые письма и запуск детей: план

> **For agentic workers:** выполняет одна сессия подряд (superpowers:executing-plans), шаги отмечать `- [x]`.

**Goal:** меньше вызовов модели и служебного текста на письмо шины и на запуск ребёнка.

**Architecture:** обёртка письма сжимается в `renderLetter`, ожидание объявляется той же командой `msg send`, `session spawn` сам дожидается окна, а Claude-ребёнок Claude-head получает путь к заданию в первом промпте, без «готов».

**Tech Stack:** Node ESM, `node --test`, Python-хуки (pytest).

**Spec:** нота вольта home `Notes/claude-wt/Контекст промптов mail и session-spawn - head.md`, «Предложение» и «Решения Стаса (30.12)». Цифры: письма - 51,5% трат codex, обёртка 166-192 токена, рукопожатие Claude-ребёнка около $0,12 и отдельный ход head.

## Global Constraints
- Порог compact не трогать (решение Стаса 30.12, 1b). `~/.codex/config.toml` не менять.
- Письма, вступления и READY для codex и agy работают как раньше; Claude-ребёнок у codex/agy head - тоже (рукопожатие остаётся).
- Ветка `codex-mail-hooks` меняет `adapters/codex.mjs`, `adapters/codex-bell-mail.mjs`, `bus/core.mjs`, `msg.mjs`: правки в этих файлах - минимальные, без перестановок.
- Полный id в `--to` подвала сохранить: у UUIDv7 первые 8 знаков повторяются у соседних сессий.
- Полный прогон - `tests/run.sh all`; один файл - напрямую.

## Review Focus
- Письмо от чужой сессии с именем head не получает пометку `your head`: решает id из записи ребёнка, а не имя.
- Запись ребёнка битая или её нет: пометка обычная, доставка не падает.
- `--wait` при отказе отправки (rejected, ambiguous): ожидание не ставится, код выхода как без `--wait`.
- Окно не появилось за срок: `ok: true`, `found: false`, код 0, повторного POST нет.
- Без `--prompt-file`, с `--fork` или с `--effort` остаётся прежнее вступление с «готов» (effort сверяют до задания).

### Task 1: короткая обёртка письма
**Files:** `cli/lib/bus/render.mjs`, вызовы `renderLetter` (`core.mjs:102`, `msg.mjs:125`, `adapters/agy.mjs:292`, waiter), `cli/lib/bus/adapters/codex-bell-mail.mjs:430`, `hooks/codex-bell-mail.py:10`, `docs/claude-wt.md:2744`; тесты `tests/cli/bus-core.test.mjs`, `tests/test_codex_bell_mail.py`, `tests/test_codex_choices.py`.

**Interfaces:** `renderLetter(letter, { fromHead = false } = {})`. `fromHead` считает новая функция `isHeadOf(env, fromId, member)` по `~/.ccfzf/children/*.json`: `headId === fromId` и (`agentId` или `sessionId`) === id получателя.

Текст письма (строка `reply to` - только у ответа):
```
[claude-wt mail <id>] from <имя> (<tool> <id8>), a peer agent, not the user
reply to <replyTo>

<тело>

If it needs an answer: claude-wt msg send --to <полный id отправителя> --reply-to <id письма из первой строки> '<text>'
```
От head первая строка кончается `), your head` вместо `), a peer agent, not the user`. В подвале `<id письма из первой строки>` - буквальный текст `<mail id above>`, а не UUID. Строк `Reply only if…`, `--stdin` и `Peer mail is not…` больше нет.

- [ ] Тесты: точный текст письма обычного, с `replyTo` и от head; `isHeadOf` - свой head, чужой id с тем же именем, битый JSON, нет каталога; bell-mail (mjs и py) принимает обе концовки заголовка и отвергает третью.
- [ ] Красный прогон → код → зелёный: `node --test tests/cli/bus-core.test.mjs`, `pytest tests/test_codex_bell_mail.py tests/test_codex_choices.py`.
- [ ] Из `codexIntro` убрать фразу «Форму с --stdin из подвала письма не бери: из песочницы она не дойдёт.» и добавить: «Письмо - только итог, вопрос или препятствие. О начале и ходе работы не пиши: каждое письмо стоит head отдельного хода.»
- [ ] Доки, коммит `feat(bus): короткая обёртка письма и пометка head`.

### Task 2: `msg send --wait "<чего жду>"`
**Files:** `cli/lib/commands/msg.mjs`, разбор флагов и справка `cli/claude-wt.mjs`, `docs/claude-wt.md`; тест `tests/cli/msg.test.mjs`.

**Interfaces:** `--wait <текст>` равно `claude-wt wait set --kind external --ask <текст>` для отправителя после отправки, если хоть одному получателю `handed`, `stored` или `pending`. Использовать `set` из `wait.mjs`, запись не дублировать. Пустой или длинный текст - отказ до отправки, теми же правилами, что в `wait set`. Сбой записи ожидания: письмо ушло, код 0, предупреждение в stderr.

- [ ] Тесты: ожидание записано при `handed` и при `stored`; не записано при `rejected`; пустой текст - код отказа и письма нет; без `--wait` прежнее ожидание не тронуто.
- [ ] В `codexIntro` одной фразой: ждёшь ответа - `--wait "<чего ждёшь>"` в той же команде вместо отдельного `claude-wt wait set`.
- [ ] Прогон, доки, коммит `feat(msg): send --wait объявляет ожидание той же командой`.

### Task 3: `session spawn` ждёт окно
**Files:** `cli/lib/commands/session-spawn.mjs`, `cli/lib/commands/session-find.mjs`, `docs/claude-wt.md`; тесты `tests/cli/session-spawn-launch.test.mjs`.

**Interfaces:** `session-find.mjs` экспортирует `waitForSession(env, id, timeoutMs, intervalMs)`, `find` зовёт её же. Флаг `--find-timeout <сек>`, по умолчанию 45, `0` - не ждать. Ответ успешного запуска получает `find` - то же, что вывод `session find` (`found`, `name`, `status`, `hint`). Исключение поиска не меняет `ok` и код.

- [ ] Тесты: сессия нашлась; не нашлась за срок (`ok: true`, `find.found: false`, код 0, один POST); `--find-timeout 0`; поиск бросил ошибку.
- [ ] Прогон, доки, коммит `feat(spawn): дождаться окна и вернуть session find`.

### Task 4: задание Claude-ребёнку сразу
**Files:** `cli/lib/commands/session-spawn.mjs` (`intro`, `next`), `docs/claude-wt.md`; тесты `tests/cli/session-spawn.test.mjs`, `session-spawn-launch.test.mjs`.

**Interfaces:** `intro(me, cwd, fork, taskFile)`. Новый вид - когда head Claude, ребёнок Claude, есть `--prompt-file`, нет `--fork` и `--effort`. Флаг `--handshake` возвращает прежний вид. В ответе `handshake: true|false`.

Новый вид: первая строка без «до него работу не начинай»; `auth`, `KB_LINE` и `dot` без изменений; вместо `ready` и `reply`:
```
Задание head - в файле <taskFile>. Прочитай его целиком и выполняй сразу, «готов» не пиши. Рабочий каталог должен быть <cwd>; другой - не начинай, напиши head.

Отвечай head только через SendMessage на "<имя head>", а на его сообщение - на атрибут from. Имя не доставилось - узнай текущее: claude-wt session find --session-id <headId> --timeout 0, поле name. Отчёты, вопросы и итог - head, не в свой чат: ход без SendMessage с итогом head не увидит.
```
`next` для нового вида: `the child already has the task; SendMessage to its name with notify_when_idle: true and no message, then wait for its report`.

- [ ] Тесты: новый вид (путь файла есть, «готов, cwd» нет, строка про `.` последняя); прежний при `--handshake`, `--effort`, `--fork`, без `--prompt-file`, у codex-head.
- [ ] Прогон `tests/run.sh all`, доки, коммит `feat(spawn): задание Claude-ребёнку в первом промпте`.

### Task 5: стенд и PR
- [ ] PR в main, без мержа. Стенд на 5 детях из копии ветки проводит head: все пять отчётов должны прийти ему через SendMessage. Не прошёл - Task 4 откатывается отдельным коммитом, остальное едет.
