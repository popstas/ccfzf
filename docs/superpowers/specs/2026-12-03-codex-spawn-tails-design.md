# Хвосты session spawn --agent codex - короткий дизайн

Решение Стаса 03.12 («2a»): один PR на sonnet с четырьмя правками; блокировки `linkSpawn`/`appendAtomic` переносятся в задачу шины (блокировка без flock); окно codex в реестре менеджера остаётся в backlog (сторона windows11-manager).

## Зачем

Хвосты v0.21.3 (PR #61, #63-#66), отложенные 02.12 в `docs/TODO.md`: head получает от spawn ответ, по которому ждёт не то имя; скилл head-session не узнаёт один из отказов; `session close` падает на гонке; после отказа close копятся файлы.

## Правки

1. **Ответ spawn про имя.** `cli/lib/commands/session-spawn.mjs:637-646`: `next` сейчас велит ждать `${opened}` в `msg members`. Шина может выдать другое имя (`freeName`, `cli/lib/bus/members.mjs:210-220`, суффикс `-2`, `-3`). Сказать честно: ждать по `agentId` из записи ребёнка `~/.ccfzf/children/<sessionId>.json`, имя не гарантировано; путь записи - полем ответа (например `childRecord`). Тесты `tests/cli/session-spawn.test.mjs` (~:906, :928) - обновить.
2. **Фраза в отказе.** `session-spawn.mjs:328`: `'--agent: claude-wt-new is not in PATH, cannot check that it starts codex'` - добавить фразу «не умеет `--agent`», как в отказе старой обёртки (:330), чтобы скилл head-session (раздел Codex, «Отказ "не умеет `--agent`"») узнавал оба. Тест :888-904 - добавить проверку фразы.
3. **ESRCH в `session close`.** `cli/lib/commands/session-close.mjs:32-42`, `stop()`: `process.kill(pid,'SIGTERM')` (:33) и SIGKILL (:37) без try/catch. Процесс вышел между проверкой pid и сигналом - необработанная ошибка, `runLegacy` (`cli/lib/legacy.mjs:49-55`) её пробрасывает, падение вместо ответа. ESRCH = уже вышел: дальше как успешное закрытие (`dropSide`, `leaveBus`). Чинит обе ветки, codex (:145) и Claude (:94). Нужен тест: шов для `process.kill` или подмена.
4. **Спутники при отказе.** `dropSide` (:43, список `SIDE` :22) идёт только после успешной остановки. Удалять спутники `<sid>.*` и при отказе «не запущен» / «процесса нет» (codex :142, Claude :69). Не удалять при «codex ещё не вступил в шину» (:122) и подобных: codex может ещё стартовать, `claude-wt-new` мог не прочитать `<sid>.md`. Тесты `session-close.test.mjs` (:363-373) - проверить файлы.

## Не цели

- Блокировки `linkSpawn` (`cli/lib/bus/adapters/codex.mjs:145-165`) и `appendAtomic` (`session-spawn.mjs:398-414`) - в задаче шины.
- Окно codex в `claude-wt tree` и реестре менеджера - backlog, windows11-manager.

## Анти-цели

- Изменить ответ spawn/close для Claude-детей сверх правок 3-4.
- Удалить спутники ребёнка, который ещё стартует.

## Проверка

CLI-набор и pytest зелёные; новые тесты на 2-4 падают на старом коде. Скиллы `~/.claude/skills/head-session/SKILL.md` и `session-spawn/SKILL.md` сверить с новым ответом spawn и текстом отказа; если поле ответа новое - в PR перечислить, что поправить в скиллах (скиллы правит head).
