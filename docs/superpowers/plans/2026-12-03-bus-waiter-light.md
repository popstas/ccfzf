# Лёгкий приёмник шины - план

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** приёмник шины Claude-участника запускается только когда есть чего ждать, ждёт событий (`fs.watch`, таймер срока, редкая страховка) вместо опроса раз в секунду и уходит, когда ждать нечего; `linkSpawn` и `appendAtomic` пишут под `flock`.

**Architecture:** общая проверка `worthWaiting(bus, id)` в `waiter.mjs` - её зовут хук (Stop, SessionStart) и сам приёмник после прохода. Проход `serve` прежний, между проходами вместо `sleep(pollMs)` - `wait(ms)`: по умолчанию наблюдатель каталогов шины (и файлов состояния, пока письмо придерживается), срок ожидания - `min(до ближайшего dueAt, страховка)`. Блокировки - `withLock` шины (`children` для `linkSpawn`, `codex-config` для доверия и правила codex).

**Tech Stack:** Node.js ESM, `node:fs` `watch`, `node --test`, `flock` через `store.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-03-bus-waiter-light-design.md`

## Global Constraints

- Своя блокировка вместо `flock` не делается; блокировки - нынешний `withLock`/`tryLock` из `store.mjs`.
- Не менять адаптер codex (кроме `linkSpawn`), формат писем, сроков, участников; без отдельного бинарника и `inotifywait`.
- Логика прохода `serve` (`standing`, `dueExpects`, `letterIds`, `hold`, `prepare`, `confirm`) и коды выхода (`0 | 2`) не меняются.
- Не прочитали (участники, ящик, сроки, процесс) - считать «есть чего ждать».
- Страховка - 15 с (`SAFETY_MS = 15000`), срок приходит не позже 30 с.
- Хук Stop без условий: код 0, stdout и stderr пусты, процесса приёмника нет.
- Захват `waiter-*` и takeover (`TAKEOVER_STEP_MS`) - как сейчас.
- Зона: `waiter.mjs`, `adapters/claude.mjs`, `adapters/codex.mjs` (`linkSpawn`), `session-spawn.mjs` (`appendAtomic`/`codexTrust`/`codexBusRule`), тесты, `docs/claude-wt.md`. `expect.mjs` вне зоны: строгое чтение сроков - в `waiter.mjs` через `listDir({strict})` и `readOnce`.

## Review Focus

1. Письмо пришло между последней проверкой и выходом приёмника: `send` должен честно сказать `stored ('no receiver')`, а не `pending` - выход идёт через «удалить запись приёмника → проверить ещё раз → выйти или вернуть запись» (тест в Task 2).
2. Каталог `mail/<id>` появился или исчез во время ожидания (первое письмо, `moveBox`, `removeMember`): наблюдатель перевзводится, письмо доходит без страховки (тест в Task 2).
3. Чужие сессии часто пишут свои `*.state.json` в `stateDir`: приёмник не просыпается от них (фильтр по имени `<id>.`), а файлы состояния смотрит только пока письмо придерживается (тест в Task 2).
4. Процесс хука после выхода приёмника завершается: все наблюдатели и таймеры закрыты (проверка `process.getActiveResourcesInfo()` в Task 2).
5. Нечитаемая чужая запись участника, ящик или каталог сроков: хук всё равно запускает приёмник, приёмник не уходит (тесты в Task 1 и Task 2).

Не дыра (проверено по коду): head на Stop раньше, чем codex вступил в шину. Писем от codex до первого письма head не бывает: intro codex отвечает READY в своём окне, задачу head шлёт `msg send` только после вступления codex (`next` у `session spawn`), а к следующему Stop head codex уже живой участник.

---

### Task 1: `worthWaiting` и запуск приёмника по условию

**Files:**
- Modify: `cli/lib/bus/waiter.mjs` (новая экспортируемая функция)
- Modify: `cli/lib/bus/adapters/claude.mjs:107-182` (`stop`, `sessionStart`)
- Test: `tests/cli/msg-hook-claude.test.mjs`

**Interfaces:**
- Produces: `worthWaiting(bus, id) -> {go: boolean, nextDue: number | null}` из `waiter.mjs`. `go` - есть свой срок (`expect/*.json`, `owner === id`, любой `dueAt`), или письма в `mail/<id>` (`letterIds`), или живой участник `tool !== 'claude'`, `id !== id`, без `movedTo`, `processState !== 'gone'`; любая ошибка чтения - `go: true`. `nextDue` - самый ранний `dueAt` своих сроков или `null`. Не бросает, без блокировок, ничего не пишет (без карантина `.bad`, без журнала).

- [ ] **Step 1: тесты хука (падают на старом коде)**
  В `msg-hook-claude.test.mjs`, мир прежний (живой `fake` A на процессе 10), `runWaiter` - шпион через `ctx.runWaiter`:
  - `Stop без сроков, писем и живого не-Claude: код 0, приёмника нет, вывода нет` - `procs.delete(10)`, участник X записан, hook(stopEv(X)) → `{code: 0, text: ''}`, шпион не вызван, `w.writes` пуст.
  - то же для SessionStart (`startEv(X,'startup')`) - запись создана, шпион не вызван.
  - `Stop: каждое из условий запускает приёмник` - три случая при мёртвом 10: срок `expectReply({owner: X, minutes: 60})` (ещё не наступил); письмо в `mail/X`; живой участник `tool: 'codex'` (своя запись на живом процессе) - шпион вызван один раз.
  - `Stop: мёртвый codex и codex с movedTo - не условие` - шпион не вызван.
  - `Stop: нечитаемая чужая запись участника / ящик не перечислить / каталог expect не перечислить - приёмник запускается` (`breakFile`/`chmod 000`, пропуск под root через `isRoot`).
  - Подпроцессом настоящего CLI (как имеющиеся «быстрые выходы»): Stop без условий - код 0, stdout и stderr пусты, процесс завершился за < 5 с.

- [ ] **Step 2: прогнать на `4b451be`-коде, записать, как упали**
  Run: `node --test tests/cli/msg-hook-claude.test.mjs`
  Expected: новые тесты FAIL (шпион вызван / подпроцесс висит до срока `noPolls`-нет); вывод сохранить в scratchpad для отчёта.

- [ ] **Step 3: `worthWaiting` в `waiter.mjs`; в `stop()` - после `mine(rec)` и до `withLock('members')`; в `sessionStart()` - после успешного `arrive`, до `startWaiter`. `go: false` → `{code: 0}` без журнала.**
  Сроки - `listDir(bus, join(bus.dir,'expect'), {strict: true})` и `readOnce` каждого `<msgId>.json` (форма: `owner` строка, `dueAt` конечное); `why: 'error'` → `go: true`, `bad`/`gone` - пропустить.

- [ ] **Step 4: весь файл зелёный**
  Run: `node --test tests/cli/msg-hook-claude.test.mjs tests/cli/bus-identity.test.mjs`
  Expected: PASS.

- [ ] **Step 5: commit** `feat(bus): приёмник запускается, только когда есть чего ждать`

### Task 2: ожидание без опроса и уход, когда ждать нечего

**Files:**
- Modify: `cli/lib/bus/waiter.mjs` (`serve`, `runWaiter`, новый наблюдатель)
- Modify: `cli/lib/bus/adapters/claude.mjs` (`holdWatch`)
- Test: `tests/cli/bus-waiter.test.mjs`, правка швов в `msg-hook-claude.test.mjs`, `bus-identity.test.mjs`

**Interfaces:**
- Consumes: `worthWaiting` (Task 1).
- Produces: `runWaiter(bus, member, {write, wait, safetyMs = 15000, takeoverMs, sleep, waiterPid, waitMs})`. `wait(ms) -> Promise<void>` - вернуться, когда что-то могло измениться или прошло `ms`; по умолчанию наблюдатель; `sleep` остаётся только для takeover. `pollMs` удаляется.
- Produces: у адаптера необязательный `holdWatch(member, env) -> [{dir, prefix}]`; у claude - `[{dir: stateDir, prefix: `${id}.`}]` (`state.json` и `wait.json` там же).

- [ ] **Step 1: перевести швы старых тестов на `wait`**
  `bus-waiter.test.mjs` `w.run`: `wait: w.sleep` (счёт `polls`/`onPoll` прежний), `pollMs` убрать; тесты takeover, которые подменяют `sleep`, - не трогать. `msg-hook-claude.test.mjs`: `waiter: {waiterPid: W, wait: noPolls}` и в тестах 432/603/626 `sleep` ожидания → `wait`. `bus-identity.test.mjs:506,605,629,646` - то же по смыслу. На старом коде это не меняет поведения (лишняя опция).

- [ ] **Step 2: новые тесты (падают на старом коде)**
  - `просыпается от письма без опроса` - настоящий наблюдатель (`wait` не передан), `safetyMs: 600000`, `sleep: noPolls`; через 50 мс `w.put('letter-1')` → код 2 за < 5 с, `w.writes` = [renderLetter].
  - `первое письмо создаёт mail/<id> во время ожидания` - каталога ящика нет до старта; дальше как выше.
  - `срок по таймеру` - `bus.now = Date.now`, `expectReply(owner A, minutes: 0.005)` (300 мс), настоящий наблюдатель, `safetyMs: 600000` → уведомление (renderNotice) за < 5 с.
  - `уходит, когда ждать нечего` - живые не-Claude только S и U: после старта `procs.delete(10); procs.delete(90)`, `wait` - счётчик → код 0, строка журнала `waiter-exit` с `reason: 'nothing to wait'`, `waiters/A.json` удалён.
  - `письмо во время выхода` - `wait` после удаления процессов кладёт письмо в момент между `dropOwn` и повторной проверкой (подмена через `onPoll`/шпион на `unlinkSync` записи приёмника) → приёмник не уходит, письмо отдано, код 2.
  - `чужой state.json не будит; свой - будит, пока hold` - настоящий наблюдатель, `hold` держит письмо по `w.hold`; запись `other.state.json` в `holdWatch`-каталоге не вызывает прохода (счётчик вызовов `hold` не растёт за 200 мс), запись `<A>.state.json` с снятым hold → письмо отдано.
  - `нечитаемый список участников - не уходит` - мёртвые S, U, битая чужая запись → после N вызовов `wait` приёмник жив; починка + письмо → код 2.
  - `после выхода нет наблюдателей и таймеров` - сравнить `process.getActiveResourcesInfo()` до и после `runWaiter` с настоящим наблюдателем (нет лишних `FSEvent`/`Timeout`).

- [ ] **Step 3: прогнать на старом коде, записать, как упали**
  Run: `node --test tests/cli/bus-waiter.test.mjs`
  Expected: новые FAIL (опрос через `sleep`, приёмник не уходит, `wait` не вызывается).

- [ ] **Step 4: код**
  - `serve`: вместо `await w.sleep(w.pollMs)` - `await w.wait(timeout)`, где `timeout = min(safetyMs, max(0, nextDue - bus.now()))` (`nextDue` из `worthWaiting`). Когда отдавать нечего: `worthWaiting.go === false` → `dropOwn`, ещё раз `worthWaiting` → снова `go: false` - `left(w, 'nothing to wait')` и выход 0; иначе записать запись приёмника снова и продолжить без ожидания. Уходить только при `go: false` (ошибки чтения дают `go: true`).
  - Наблюдатель (`watchBus(w)` → `{wait(ms), arm(), close()}`): `fs.watch` на `bus.dir` (имена `mail`, `expect`, `members` - перевзвести их), `mail/` (имя `id` - перевзвести `mail/<id>`), `mail/<id>`, `expect/`, `members/`; `holdWatch` - только пока последний проход кончился `hold`, с фильтром `prefix`. Каталоги не создавать: нет - смотреть родителя. На каждый watcher - `'error'` → закрыть, пометить к перевзводу, разбудить. Событие во время прохода - флаг, следующий `wait` возвращается сразу. `arm()` - перед каждым проходом. `close()` - в `finally` `runWaiter`.
  - Комментарии про «опрос раз в секунду» (`quiet`, шапка `serve`) - переписать.

- [ ] **Step 5: CLI-набор зелёный**
  Run: `node --test 'tests/cli/**/*.test.mjs'`
  Expected: PASS.

- [ ] **Step 6: commit** `perf(bus): приёмник ждёт событий вместо опроса и уходит, когда ждать нечего`

### Task 3: `linkSpawn` под блокировкой `children`

**Files:**
- Modify: `cli/lib/bus/adapters/codex.mjs:145-176,216-218`
- Test: `tests/cli/msg-codex.test.mjs`

**Interfaces:**
- Produces: `async linkSpawn(bus, spawnId, id)`; чтение, проверка и запись записи ребёнка - внутри `withLock(bus, 'children', …)`; `afterRegister` - `await linkSpawn(...)`. Сбой блокировки (`lock timeout`) - `spawn-link-failed`, регистрация успешна.

- [ ] **Step 1: тест** `spawn link: читает и пишет под блокировкой children` - тест держит `withLock(bus,'children')`, запускает хук, ждёт `lockWaiters(bus,'children') > 0` (срок 3 с), под блокировкой пишет в запись `agentId: Y`, отпускает → запись с `agentId: Y`, журнал `spawn-link-skipped`.
- [ ] **Step 2: на старом коде FAIL** (`lockWaiters` не дождаться). Записать.
- [ ] **Step 3: код** по Interfaces.
- [ ] **Step 4:** `node --test tests/cli/msg-codex.test.mjs` - PASS.
- [ ] **Step 5: commit** `fix(bus): linkSpawn пишет запись ребёнка под блокировкой`

### Task 4: доверие и правило codex под блокировкой `codex-config`

**Files:**
- Modify: `cli/lib/commands/session-spawn.mjs:398-413,570-584`
- Test: `tests/cli/session-spawn.test.mjs`

**Interfaces:**
- Produces: после `--dry-run` - `await withLock(openBus(env), 'codex-config', () => {codexTrust заново; writeTrust; codexBusRule заново; appendAtomic})`; результат для `trustOut` - из повторной проверки. Ранние `codexTrust`/`codexBusRule` (отказы до спутников и запроса, dry-run) остаются. `git rev-parse` повторяется под блокировкой - он дешёвый, но вне блокировки только ранняя проверка.

- [ ] **Step 1: тест** `trust: чтение, проверка и запись под одной блокировкой` - `runAsync` spawn в подпроцессе, тест держит `withLock` шины `codex-config` (тот же `CCFZF_BUS_DIR`), ждёт `lockWaiters > 0` (3 с), под блокировкой дописывает в `config.toml` блок `/other` и строку в `default.rules`, отпускает → в `config.toml` оба блока, в `rules` и чужая строка, и BUS_RULE.
- [ ] **Step 2: на старом коде FAIL.** Записать.
- [ ] **Step 3: код** по Interfaces.
- [ ] **Step 4:** `node --test tests/cli/session-spawn.test.mjs` - PASS.
- [ ] **Step 5: commit** `fix(spawn): доверие и правило codex - под блокировкой codex-config`

### Task 5: документация, прогоны, PR

- [ ] `docs/claude-wt.md`: где описан приёмник (`waiters/<id>.json`) - когда он запускается и уходит, страховка 15 с, блокировки `children` и `codex-config` в `locks/`.
- [ ] 5 полных прогонов подряд: `node --test 'tests/cli/**/*.test.mjs'` и `~/projects/shell/ccfzf/.venv/bin/python -m pytest -n auto --dist loadfile tests/`; результаты каждого записать.
- [ ] Ручная проверка в песочнице `CCFZF_BUS_DIR=$(mktemp -d)`: Stop без условий - процесса нет, код 0; с живым не-Claude - процесс есть, после его смерти уходит ≤ 15 с; RSS/CPU приёмника в ожидании (`ps -o rss,pcpu`).
- [ ] PR в `main`: чек-лист живой проверки, `bus-stop-status` (`pending`/`stored`) - смысл не меняется, но `stored ('no receiver')` теперь бывает и у живой сессии без условий; «Что поправить в скиллах»; `claude-wt-new`/`head-adopt` пишут записи детей без блокировки - вне зоны.

## Итог и отступления от плана

- **Условие «живой не-Claude» - через `nativePeer`.** `bus-core.test.mjs` запрещает имена агентов в `cli/lib/bus/*.mjs`, поэтому `worthWaiting` считает живым участником без своего канала того, у чьего адаптера `nativePeer` пуст (адаптера нет - тоже). Сегодня это ровно codex.
- **Строгое чтение сроков** - `ownDues` в `waiter.mjs` (`listDir({strict})` и `readFileSync`), без карантина и журнала: `expect.mjs` вне зоны. Битый JSON сроком не считается (его переименует `dueExpects` приёмника).
- **Наблюдатель:** сбой `fs.watch` не из-за отсутствия каталога (лимит inotify, права) - строка `watch-failed` (одна на код) и паузы не дольше 1 с, пока каталог не взведён: иначе takeover после clear ждал бы страховку дольше `takeoverMs`.
- **Тесты:** тест «сроки не прочитать» кончается уходом после починки (ждать действительно нечего), а не письмом. В тесте повтора с takeover `sleep` остался швом takeover, `wait: noPolls` добавлен. `bus-identity.test.mjs` не менялся: его `sleep: async () => {}` прошёл и так.
- **Добавлено по ревью:** takeover и leave с настоящим наблюдателем, сбой `fs.watch` (ENOSPC), отказ spawn при занятой `codex-config`, характеристика «ушёл - участник вернулся - stored/no receiver».
- **Принятое ограничение (п.3 дизайна):** приёмник ушёл (codex закрыт), потом codex снова жив (`--resume` руками, другая сессия) и пишет простаивающему head - письмо `stored ('no receiver')`, head разбудит следующий Stop или SessionStart.
