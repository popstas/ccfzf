# Подсказки агенту: план

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** агент узнаёт из хуков, что пятичасовой лимит кончается и что Стас ответит не скоро, а `deploy claim` не ставит в очередь к стенду, когда свободен соседний.

**Architecture:** `claude-wt-bot` раз в минуту считает уровни лимитов и отложенные сессии и пишет файлы; bash-хук трёх агентов читает файл уровня; Stop-хук Claude Code возвращает ход с вопросом один раз (`hooks/away.py` рядом с `consult.py`); проверка второго стенда - внутри `deploy claim`.

**Tech Stack:** Node (только `node:`-модули), Python stdlib, bash + jq + flock; в windows11-manager - Node ESM, vitest.

**Spec:** `docs/superpowers/specs/2026-12-30-agent-hints-design.md`

## Global Constraints

- Пороги остатка 5h: codex 15, agy 10, claude 2 (процентов, «не больше порога»). Недельное окно не читать.
- `until` = сброс + 60 с. Хук не верит файлу уровня старше 5 минут. Данные остатка старше 15 минут и выше порога - уровня нет.
- Сбой подсказки не держит и не роняет сессию: пустой вывод (у agy `{}`), код 0. Хук лимитов без уровня - до 20 мс.
- Один ход возвращается не больше одного раза; возврат - не чаще раза в час на сессию.
- `~/.ccfzf/hints.conf`: строки `limits=on`, `away=on`; нет файла или ключа - `on`; любое другое значение - `off`.
- Только `node:`-модули и Python stdlib. Запись JSON атомарная (tmp рядом + rename), JSONL - через `append_locked` / `appendJsonl` или одним `>>` короче PIPE_BUF.
- Комментарии, коммиты - по-русски; `docs/`, README, USAGE - по-английски. Основной checkout живой, работать в worktree.
- Форк `CLAUDE_WT_CLARIFY=1` - хук выходит сразу.
- Каталоги для тестов: `CCFZF_LIMITS_DIR` (`~/.ccfzf/limits`), `CCFZF_HINTS_DIR` (`~/.ccfzf/hints`), `CCFZF_USAGE_DIR` (`~/log`), `CCFZF_HINTS_CONF` (`~/.ccfzf/hints.conf`).

## Review Focus

1. Время сброса плавает на секунды между замерами: второй подсказки в том же окне нет (задача 1, `keeps until`).
2. Бот перезапущен посреди окна: файл уровня и `waiting` подхватываются, письмо уходит одно (задача 2).
3. Стас сам написал остановленной сессии до сброса: письма нет (задача 2).
4. Письмо шины или отчёт фоновой задачи поднял ход, и `stop_hook_active` стоит без возврата: вопрос всё равно проверяется (задача 4).
5. Ноутбук спит, файл трекера старый: отложенные сессии считаются по сроку, а не по свежести файла (задача 3).

## Файлы и ветки

| PR | Репо, ветка | Задачи |
|---|---|---|
| A | ccfzf, `feat/agent-hints` (эта) | 1-5 |
| B | ccfzf, `feat/claim-free-stand` от `origin/main` | 6 |
| C | windows11-manager, `feat/tracker-snoozed` | 7 |

A, B и C независимы. A без C работает: видит только `<id>.snooze.json`. ADR 0013 уже лежит в ветке A.

---

### Task 1: Уровень лимита (чистый расчёт)

**Files:**
- Create: `cli/lib/limits.mjs`
- Test: `tests/cli/limits.test.mjs`

**Interfaces:**
- Produces:
  - `THRESHOLDS = { claude: 2, codex: 15, agy: 10 }`
  - `readUsage(json, now) -> { left, resetsAt, at } | null` - `left` в процентах, `resetsAt` и `at` в секундах; сброс прошёл (`resetsAt <= now`) - `left: 100`; нет чисел - `null`
  - `addSample(samples, usage) -> samples` - новый замер только при новом `at`; при `resetsAt`, ушедшем больше чем на 600 с, список начинается заново; старше 30 минут отбрасываются
  - `limitLevel({ agent, usage, samples, now, prev }) -> { level: 'stop' | 'soon', left, resetsAt, until } | null`
  - `limitTexts(agent, verdict) -> { text, textAlone }`

- [ ] **Step 1: Тесты уровней**

```js
const NOW = 1_800_000_000;
const u = (left, resetIn = 3600, age = 60) => ({ left, resetsAt: NOW + resetIn, at: NOW - age });
const level = (agent, usage, samples = [], prev = null) => limitLevel({ agent, usage, samples, now: NOW, prev })?.level ?? null;

test('порог включительно, у каждого агента свой', () => {
  assert.equal(level('codex', u(15)), 'stop');
  assert.equal(level('codex', u(16)), null);
  assert.equal(level('agy', u(10)), 'stop');
  assert.equal(level('agy', u(11)), null);
  assert.equal(level('claude', u(2)), 'stop');
  assert.equal(level('claude', u(3)), null);
});
test('старые данные: ниже порога верны до сброса, выше - неизвестно', () => {
  assert.equal(level('codex', u(5, 3600, 7200)), 'stop');
  assert.equal(level('codex', u(20, 3600, 901), FAST), null);
});
test('keeps until: сброс сдвинулся на секунды - until прежний', () => {
  const prev = { until: NOW + 3660 };
  assert.equal(limitLevel({ agent: 'codex', usage: u(5, 3603), samples: [], now: NOW, prev }).until, NOW + 3660);
  assert.equal(limitLevel({ agent: 'codex', usage: u(5, 3600 + 700), samples: [], now: NOW, prev }).until, NOW + 3600 + 700 + 60);
});
```

  `FAST` - три замера `{left, at}` за 20 минут: 40, 30, 20 (темп 1% в минуту). Ещё: `level('codex', u(20), FAST) === 'soon'` (5% при 1% в минуту - через 5 минут); сброс через 4 минуты - `null`; два замера, три замера за 9 минут и нулевой рост - `null`; `readUsage` с прошедшим сбросом - `left: 100`; без `fiveHour` - `null`.

- [ ] **Step 2: Запустить, увидеть падение:** `node --test tests/cli/limits.test.mjs`

- [ ] **Step 3: Реализация.** Темп = `(первый.left - последний.left) / минуты между ними`, не меньше 3 замеров и 10 минут между крайними. `soon` - `(left - порог) / темп <= 30` минут и это раньше сброса. `until` берётся из `prev.until`, если отличается от нового меньше чем на 600 с.

- [ ] **Step 4: Тест текстов и реализация.** Время - местное `ЧЧ:ММ`. `stop` для codex и agy, `text` дословно (числа подставить):

> Лимит codex на исходе: осталось 12% пятичасового окна, сброс в 22:30. Останови работу и жди до 22:31: новых команд и детей не запускай, своё незакоммиченное закоммить в рабочую ветку, выполни `claude-wt wait set --kind external --ask "лимит codex до 22:31"` и закончи ход. В 22:31 тебя разбудит письмо, тогда продолжай с этого места.

  `textAlone` (вне шины): последняя фраза - «Сам ты не проснёшься: скажи Стасу, что продолжить можно после 22:31.» У claude `text`: последняя фраза - «До этого поставь себе разовый CronCreate на 22:31 с текстом «Лимит вернулся, продолжай с места остановки», `textAlone` = `text`. `soon` у всех: «Лимит codex кончится примерно в 21:40, сброс в 22:30. Новую большую работу не начинай, доведи текущий шаг до коммита.» Для этого `limitLevel` при `soon` отдаёт ещё `hitAt` (секунды).

- [ ] **Step 5: Тесты зелёные, коммит** `feat(limits): уровень лимита по остатку и темпу`

---

### Task 2: Обход в боте: файлы уровней и пробуждение

**Files:**
- Create: `cli/lib/limits-sweep.mjs`
- Modify: `cli/lib/commands/bot.mjs` (цикл `sweeper`)
- Test: `tests/cli/limits-sweep.test.mjs`

**Interfaces:**
- Consumes: всё из задачи 1; `put` (`bus/mailbox.mjs`), `deliver` (`bus/core.mjs`), `currentMember` (`bus/members.mjs`), `heldPeer` (`bot/peer.mjs`)
- Produces:
  - `limitsDir(env)`, `hintsDir(env)`, `usageFiles(env) -> { claude, codex, agy }` (`claude-usage.json`, `codex-usage.json`, `agy-usage/agy-gemini-usage.json` в `CCFZF_USAGE_DIR`)
  - `createLimits(env, { now, wake, log }) -> { sweep(): Promise<void> }`; `wake(rec) -> Promise<{ ok, reason? }>` по умолчанию `wakeByLetter(env)`
  - файл `limits/<agent>.json`: `{ level, until, resetsAt, left, text, textAlone, at }`
  - файл `limits/waiting/<sessionId>.json`: `{ agent, until, at }` (пишет хук, задача 3)

- [ ] **Step 1: Тесты** (`env` с временными каталогами, `wake` - шпион):
  - остаток 12% codex - `limits/codex.json` с `level: 'stop'`; остаток стал 40% - файла нет; нет файла остатка или битый JSON - файла уровня нет, остальные агенты посчитаны;
  - `at` обновляется каждым обходом, `until` при сдвиге сброса на 3 с прежний, в том числе у нового `createLimits` (перезапуск бота читает прежний файл);
  - `waiting` до `until` - `wake` не зван; после `until`, остаток выше порога - `wake` один раз, записи нет; второй обход - `wake` не зван;
  - после `until` остаток всё ещё ниже порога в новом окне - запись остаётся с новым `until`;
  - `humanAt` в `<id>.state.json` позже `at` - запись удалена, `wake` не зван; то же при `state: 'active'` после `until`; то же, если `heldPeer` вернул `live: false`; при `live: 'unknown'` - запись остаётся;
  - `wake` ответил `{ ok: false }` - запись остаётся до следующего обхода, старше 24 часов - удаляется со строкой лога;
  - битая запись `waiting` удаляется.

- [ ] **Step 2: Падение,** `node --test tests/cli/limits-sweep.test.mjs`

- [ ] **Step 3: Реализация.** Письмо - `put(bus, { id: 'limit-<sha256(sid/until), 32 hex>', from: null, to: member.id, notice: true, body })`, затем `deliver(bus, member)`: `id` постоянный, поэтому повтор после падения не даёт второго письма. Тело: «[claude-wt] Лимит <agent> вернулся. Выполни `claude-wt wait clear` и продолжай с места остановки.» `ok` - письмо в ящике (`put` принял), доставка дальше - дело шины.

- [ ] **Step 4: Встроить в `bot.mjs`:** в `sweeper` после `sweep()` - `limits.sweep()` и `snoozed.sweep()` (задача 3) не чаще раза в 60 с, в своём `try/catch` с событием `limits-failed`; сбой лимитов не мешает очереди `held`. С `--once` - один раз.

- [ ] **Step 5: Прогнать** `node --test tests/cli/limits-sweep.test.mjs tests/cli/bot-cli.test.mjs tests/cli/bot-held.test.mjs`, коммит `feat(bot): уровни лимитов и письмо после сброса`

---

### Task 3: Хук лимитов у трёх агентов и список отложенных

**Files:**
- Create: `hooks/claude-wt-hints.sh`, `cli/lib/snoozed.mjs`
- Modify: `hooks/install.sh` (`FILES`, фрагменты Claude, Codex `hooks.json`, agy `~/.gemini/config/hooks.json`)
- Test: `tests/test_hints_hook.py`, `tests/cli/snoozed.test.mjs`

**Interfaces:**
- Consumes: `limits/<agent>.json` из задачи 2
- Produces:
  - `hooks/claude-wt-hints.sh <claude|codex|agy>`, вход - stdin хука
  - `hints/<sessionId>.json`: `{ "stop": <until>, "soon": <until> }` - что уже сказано
  - `~/.ccfzf/stats/hints.jsonl`: `{ at, sessionId, agent, hint: "limit", level, data: { until, left } }`
  - `createSnoozed(env, { now }) -> { sweep() }` пишет `hints/snoozed.json`: `{ "<sessionId>": { "until": sec, "seen": sec } }`

- [ ] **Step 1: Тесты хука** (по образцу `tests/test_neighbors_hook.py`):
  - нет файла уровня - пусто (agy: `{}`), код 0;
  - `stop` для claude на UserPromptSubmit и на PostToolUse - `{"hookSpecificOutput":{"hookEventName":<событие>,"additionalContext":<text>}}`; второй вызов - пусто; `until` дальше на 5 с - пусто; `until` дальше на 5 часов - снова текст;
  - сначала `soon`, потом `stop` - оба по разу; после `stop` `soon` того же окна молчит;
  - codex: то же, без `CLAUDE_WT_AGENT=codex` - пусто; запись `limits/waiting/<sid>.json` появилась; нет `bus/members/<sid>.json` - `textAlone` и записи нет;
  - agy (`conversationId`, событие PreInvocation): `{"injectSteps":[{"systemMessage":{"systemMessage":<text>}}]}`; `ANTIGRAVITY_ROOT_CONVERSATION_ID`, отличный от id, - `{}`;
  - claude: `waiting` не пишется; `agent_id` во входе, `CLAUDE_CODE_ENTRYPOINT=sdk-cli`, `CLAUDE_WT_CLARIFY=1` - пусто;
  - `at` старше 300 с, битый JSON, `until` в прошлом, `limits=off` - пусто;
  - 10 параллельных запусков - текст ровно один раз;
  - `session_id` со знаками вне UUID - пусто, файлов вне каталога нет.

- [ ] **Step 2: Падение,** `.venv/bin/python -m pytest tests/test_hints_hook.py`

- [ ] **Step 3: Реализация.** Порядок ради 20 мс: форк-уточнение → `[ -f limits/<agent>.json ]` → `hints.conf` чтением bash → `cat` входа → id и событие регуляркой из части до `"tool_input"`, как в `claude-wt-neighbors.sh` → `jq` по файлу уровня. Отметка под `flock` на `hints/<sid>.lock` пишется до вывода текста. То же окно - `until` отличается меньше чем на 600 с.

- [ ] **Step 4: Время без уровня:** `for i in {1..50}; do …; done` со входом 100 КБ, среднее в отчёт, норма до 20 мс.

- [ ] **Step 5: Отложенные.** Тесты `createSnoozed`: `<id>.snooze.json` с `until` в будущем - попал; карта `snoozed: { id: untilSec }` из `~/.ccfzf/windows/*.json` - попал и при `generated` часовой давности; срок прошёл или снят - `seen` больше не растёт, запись живёт 7 дней; два источника - берётся больший `until`; кривое значение пропускается.

- [ ] **Step 6: `install.sh`** печатает фрагменты для трёх агентов; тест, что `claude-wt-hints.sh` в списке ссылок. Живые `settings.json`, `~/.codex/hooks.json` и `~/.gemini` не трогать.

- [ ] **Step 7: Коммит** `feat(hooks): подсказка о лимите у claude, codex и agy`

---

### Task 4: «Стас ответит не скоро»

**Files:**
- Create: `hooks/away.py`
- Modify: `hooks/wt-progress.sh` (`stop`, `save_state`), `hooks/divergence.py`, `hooks/answers.py:290-292`
- Test: `tests/test_away_hook.py`, `tests/test_divergence.py`, `tests/test_answers_history.py`

**Interfaces:**
- Consumes: `hints/snoozed.json`, `hints/<sid>.json` (`stop`), `hints.conf`
- Produces:
  - в `state.json` поле `humanFirst: bool` - `humanAt` поставлен первым промптом сессии; следующий промпт человека делает `false`, прочие события переносят
  - в `divergence.jsonl` поля `askedAt` (секунды, mtime файла `--asked`) и `snoozed: true` (`seen` сессии в `snoozed.json` не раньше `askedAt`)
  - `hooks/away.py <sid> <state_dir> <stop_hook_active> <consult_returned>`, stdin - ответ, stdout - решение Stop или пусто
  - `<id>.away.json`: `{ open, at, returned }`; `away.returned(state_dir, sid)` - как у `consult.py`
  - строка `hints.jsonl`: `hint: "away"`, `level: "gone" | "backlog" | "repeat"`, `data: { idleMin | waitMin, waiting, consult: bool }`

- [ ] **Step 1: Тесты журнала:** строка несёт `askedAt`; `snoozed` стоит только при `seen >= askedAt`; без `snoozed.json` поля нет; прежние поля не изменились.

- [ ] **Step 2: Тесты `humanFirst`** через `wt-progress.sh`: первый промпт - `true`; ход, вопрос, письмо - `true` держится; второй промпт человека - `false`.

- [ ] **Step 3: Тесты `away.py`** (класс по образцу `Gate` из `test_consult_gate.py`, ответ с `**1.** …?` и вариантами):
  - `gone`: последний `lastInputAt` и `humanAt` прочих сессий старше 30 минут - возврат; `lastInputAt` 10 минут назад - нет; `humanAt` 10 минут назад у сессии без head - нет; то же с `humanFirst: true` или у ребёнка (`children/<id>.json` с `headId`) - возврат;
  - нет ни одной отметки ввода и ни одного `humanAt` - не возвращать (данных нет);
  - `backlog`: три последних сообщения (`askedId`) ждали 20, 36, 50 минут и ждут 2 другие сессии - возврат, в тексте «36 минут» и «ещё 2»; ждёт одна - нет; два сообщения с `askedAt` за 12 часов - нет; одно сообщение с тремя номерами считается один раз; строка `snoozed: true` в медиану не идёт;
  - ждущая сессия не считается: процесс мёртв, есть `headId`, отложена, `choices: null`, вопрос старше 12 часов, `source` codex или agy, это сама спрашивающая;
  - вопрос с ` (ок)` - тоже возврат; ответ без вопросов - нет;
  - консультант: head (`heads/<sid>.json` с этим `sessionId`) с вопросами 1 (ок) и 2 без метки - в тексте «Вопрос 2 без « (ок)» сначала задай консультанту»; только оки, есть строка `Консультант: …` или сессия без метки head - этой фразы нет, возврат есть;
  - сессия, для которой в `divergence.jsonl` нет ни одной строки, - нет (первые вопросы);
  - второй Stop того же хода проходит (`open`), второй возврат за час - нет, через 61 минуту - да;
  - `stop_hook_active=1` без нашего `open` (ход поднят письмом) - проверка идёт как обычно; `consult_returned=1` - нет;
  - ребёнок head, `CLAUDE_CODE_ENTRYPOINT=sdk-cli`, субагент, `away=off`, действующий `stop` в `hints/<sid>.json` - нет;
  - возвращённый ответ не попал в `answers.json`; битые файлы - ход кончается как обычно.

- [ ] **Step 4: Падение,** `.venv/bin/python -m pytest tests/test_away_hook.py tests/test_divergence.py`

- [ ] **Step 5: Реализация.** Дешёвые отказы первыми: `hints.conf`, вопросы (`choices.questions` + `consult.is_choice`), час, `stop`; потом журнал и `state.json`. Из `state.json` открывать только файлы с mtime за последние 12 часов (в каталоге их больше тысячи). Присутствие по `humanAt` - только у сессий Claude Code (без `source`): у codex и agy первый промпт и письма head от человека не отличить. Живость - `~/.claude/sessions/<pid>.json`: `sessionId`, `procStart` равен полю 22 в `/proc/<pid>/stat`. `consult_returned` считает `wt-progress.sh` до `consult_block`: `in_stop_again` и `open == true` в `<id>.consult.json`. Вызов - сразу после `consult_block`, `timeout 2`.

  Тексты (`reason`), начало - по причине, конец общий:
  - `gone`: «Стас ответит не скоро: его нет 47 минут.»
  - `backlog`: «Стас ответит не скоро: последние три вопроса ждали 36 минут, перед твоим ещё 3.» (число минут - медиана)
  - консультант, только при условии из теста: «Вопрос 2 без « (ок)» сначала задай консультанту (head-session, слова.md, «Слово consult»; кроме режима no-consult): ответит - работай дальше без Стаса.» Номеров несколько - «Вопросы 2, 3». Признак строки - `consult.ASKED`
  - `Этот ответ он не увидел.` стоит сразу после начала, фраза о консультанте - после неё
  - конец: «Этот ответ он не увидел. Есть работа, которая от ответа не зависит, - сделай её сейчас, потом повтори вопрос целиком. Нет - повтори ответ как есть.»

- [ ] **Step 6: Время Stop** с живым каталогом состояний (только чтение, `CCFZF_HINTS_DIR` и `state_dir` записи - временные): в отчёт, норма до 200 мс.

- [ ] **Step 7: Прогнать** `tests/test_away_hook.py tests/test_consult_gate.py tests/test_divergence.py tests/test_divergence_hook.py tests/test_answers_history.py tests/test_hooks.py tests/test_hook_contract.py`, коммит `feat(hooks): вопрос подождёт, когда Стас ответит не скоро`

---

### Task 5: Документация и живая проверка лимитов и ожидания

**Files:**
- Modify: `docs/hooks.md` (таблица хуков, разделы `Limit hint` и `Reply hint` после `Consultant gate`, `Divergence log`, `Install`), `docs/claude-wt.md` (раздел бота), `docs/state.md` или `docs/hooks.md` - поле `humanFirst`, `README.md` (таблица Configuration - четыре переменные)

- [ ] **Step 1: Документация,** коммит `docs: подсказки о лимите и ожидании ответа`
- [ ] **Step 2: Полный прогон** `tests/run.sh all`, PR A.
- [ ] **Step 3: Живьём, до мержа, Claude Code:** отдельная сессия с `CCFZF_LIMITS_DIR`, `CCFZF_HINTS_DIR` во временном каталоге и `--settings` с хуками из worktree; поддельный `claude.json` уровня `stop`. Ждём: сессия коммитит, ставит `CronCreate`, кончает ход; второй раз текста нет.
- [ ] **Step 4: Живьём, после выкатки, codex и agy:** сессии с теми же переменными и поддельным уровнем, `until` через 3 минуты; `createLimits(env).sweep()` с этими каталогами и настоящей шиной запускается разово из `node`. Ждём: остановка, письмо, сессия продолжила. Проверить, что у agy текст дошёл рядом с выводом `claude-wt msg hook agy` на том же PreInvocation. Codex - только при живом лимите.

---

### Task 6: Свободный стенд в `deploy claim`

**Files:**
- Modify: `cli/lib/commands/deploy.mjs` (`claimAs`, `claimStand`), `cli/claude-wt.mjs` (USAGE, флаг `--here`), `docs/claude-wt.md` (`deploy`)
- Test: `tests/cli/deploy-stand.test.mjs`

**Interfaces:**
- Produces: `standBlock(env, target, me, ctx) -> null | { target, reason, … }` - проверка стенда без захвата: `unreachable`, `connected`, `error`, `screen`, `held`, `queue`; `claimStand` берёт причины отсюда же. Поле ответа `free: "<машина>:<репо>"`.

- [ ] **Step 1: Тесты:**
  - minipc держит B, popstas-pc свободен, `claim --target minipc:ccfzf-picker --branch feat/y --wait` - код 1 сразу, `free: 'popstas-pc:ccfzf-picker'`, очереди и захватов нет, ошибка дословно: `minipc:ccfzf-picker is held by beta (…); popstas-pc:ccfzf-picker is free: deploy claim --stand ccfzf-picker --branch feat/y (or add --here to wait for minipc)`;
  - зеркально: занят popstas-pc, свободен minipc;
  - без `--wait` - тот же отказ и `free`;
  - `--here --wait` встаёт в очередь как раньше; `--here` со `--stand` - отказ;
  - без подсказки, как сейчас: ветка `main` и `master`; цель `nb:ccfzf-picker`; свободен только nb; второй стенд занят, с очередью, недоступен, с подключённым человеком, экран у чужой сессии; `qwinsta` не ответил;
  - цель свободна - захват без единого ssh; держатель - своя сессия или потомок - как сейчас; держатель мёртв - как сейчас;
  - второй стенд уже захвачен этой же сессией - как сейчас, в очередь.

- [ ] **Step 2: Падение,** `node --test tests/cli/deploy-stand.test.mjs`
- [ ] **Step 3: Реализация.** Проверка в `claimAs` после `whoCalls`, до `step` и `waitLoop`; ssh - только когда цель занята чужой живой сессией или её очередью. Отказ пишет в журнал обычный `refused`.
- [ ] **Step 4: Прогнать** `node --test 'tests/cli/deploy*.test.mjs'`, затем `tests/run.sh cli`; USAGE и `docs/claude-wt.md`.
- [ ] **Step 5: Коммит, PR B** `feat(deploy): claim подсказывает свободный стенд`

---

### Task 7: Отложенные сессии в файле трекера (windows11-manager)

**Files:**
- Create: `src/claude-wt/snooze-wakes.js`, `src/claude-wt/snooze-wakes.test.js`
- Modify: `src/claude-wt/index.js` (~558), `src/claude-wt/windows-file-helpers.js` (`buildWindowsFile`, `windowsFingerprint`), `src/mqtt/service.js:90` (путь по умолчанию оттуда же)
- Test: `src/claude-wt/windows-file-helpers.test.js`

**Interfaces:**
- Produces: `snoozedUntil(file = snoozeWakesFile(), nowSec) -> { [sessionId]: untilSec }` - чтение `data/snooze-wakes.json` (`{ from: { id: at | { at, unread } } }`) по образцу `backgroundIds`: один `statSync` на тик, разбор при новом mtime; больший `at` из наборов; прошедшие не отдаются. В файле трекера верхнего уровня - `snoozed: { id: untilSec }`, ключа нет, когда пусто.

- [ ] **Step 1: Тесты:** два отправителя - больший `at`; число и `{at}`; прошедший срок; нет файла и битый JSON - `{}`; `buildWindowsFile` кладёт `snoozed` и не кладёт пустой; новый или снятый id меняет `windowsFingerprint`, порядок ключей - нет; `signalPrint` прежний.
- [ ] **Step 2: Падение, реализация, зелёные** (vitest этих файлов, потом весь набор).
- [ ] **Step 3: Коммит, PR C** `feat(claude-wt): отложенные сессии в файле трекера`

---

## Приёмка и выкатка (coord, после ока Стаса на мерж)

1. A, B - `pc-virt:ccfzf` через `claude-wt deploy`, затем `systemctl --user restart claude-wt-bot`; журнал службы без `limits-failed`.
2. C - стенд, затем nb через `claude-wt deploy`; отложить тестовую сессию в пикере - id появился в `~/.ccfzf/windows/popstas-nb.json`, затем в `hints/snoozed.json`.
3. Хуки: `hooks/install.sh`, записи в `~/.claude/settings.json`, `~/.gemini/config/hooks.json`, `~/.codex/hooks.json` с бэкапом каждого; чужие записи не менять. Codex: Стас один раз подтверждает хук в `/hooks`.
4. Задача 5, шаг 4.
5. Скилл `claude-wt`: `--here` и новый отказ `claim`; в тот же день.

Откат: `limits=off`, `away=off` в `~/.ccfzf/hints.conf`, без выкатки.
