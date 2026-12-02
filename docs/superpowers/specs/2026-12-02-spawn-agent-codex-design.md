## session spawn --agent codex

Дизайн 2026-12-02. Решения Стаса - с пометкой, остальное - предложение head.

### Зачем

Coord (режим `head-session auto coord`) сама зовёт codex для второго мнения, проверки или работы другим
агентом, без Стаса (решение Стаса 02.12). Сейчас codex открывает только человек: `claude-wt agent codex` в
своём терминале. Скилл `head-session`, раздел "Codex", уже описывает `session spawn --agent codex` как
существующую команду.

### Цели

- `claude-wt session spawn --agent codex --task <суть> --cwd <репо> [--name <имя>]` из head или coord открывает
  codex в окне claude-wt на машине трекера, ребёнком этого head.
- Codex вступает в шину сам (SessionStart-хук, как у `claude-wt agent codex`), head пишет ему `claude-wt msg send`.
- `claude-wt session close --session-id <spawn-id>` закрывает такого ребёнка.

### Не цели

- Codex в агрегаторе `ccfzf --state`, пикере, панели, HA - отдельный подпункт задачи.
- Заголовок окна = имя в шине для окон, открытых человеком, и resume из пикера - отдельный подпункт.
- Правки windows11-manager.
- Другие агенты, кроме codex.

### Анти-цели

- Codex-ребёнок с полным доступом. Для детей Claude запрещён `bypassPermissions`, у codex в конфиге
  `sandbox_mode = "danger-full-access"`.
- Spawn, после которого codex молча не в шине (head ждёт письма, которых не будет).

### Подходы

- **A. Файл-спутник у `claude-wt-new`** - выбран Стасом 02.12. Spawn кладёт `<sid>.agent` рядом с промптом, обёртка
  вместо `claude` запускает `claude-wt agent codex`. Менеджер не меняется: тот же `session-new`, окно, раскладка.
  Так уже сделаны `--fork`, `--model`, `--effort`.
- B. Свой шаблон запуска в менеджере (`launchAgent`) и отдельная обёртка: два репо, выкатка на nb, вторая копия
  проверок head.
- Запуск в обход менеджера (локальный терминал pc-virt) отпал: окна на nb не будет.

### Решения Стаса

- 02.12: подход A.
- 02.12: права codex-ребёнка - `--sandbox workspace-write` (вариант 1a). Пишет только в своём репо.
- 02.12 (ранее): нет окна codex - сказать пользователю запустить `claude-wt agent codex`; `codex:rescue` остаётся.

### Как устроено (предложение head)

**`session spawn --agent codex`** (`cli/lib/commands/session-spawn.mjs`):
- `--agent` принимает только `codex`; другое слово - отказ.
- С `--agent codex` несовместимы `--fork`, `--model`, `--effort`, `--mcp-config`, `--dev-channels`,
  `--permission-mode`: отказ до записи файлов (это флаги Claude; молча проглотить - ребёнок не тот, что просили).
- Имя по умолчанию - `<slug(task)>-codex`, без точки (так в скилле). `--name` - как есть.
- Проверка поддержки обёрткой - как `requireModelSupport`: `claude-wt-new` не читает `$sid.agent` - отказ
  "этот claude-wt-new не умеет `--agent`" (эту фразу ждёт скилл).
- Пишет `<sid>.agent` (`codex\n`), промпт `<sid>.md` и `taskFile` как обычно. Промпт-вступление Claude для codex не
  нужен: первый промпт codex - `FIRST_PROMPT` из `claude-wt agent`. Задачу head шлёт письмом: `msg send --file
  <taskFile>`.
- Ответ: `ok`, `sessionId` (spawn-id, uuid), `name`, `agent: "codex"`, `taskFile`, `next` - ждать
  `msg members --json` (name, `tool: codex`, `state: alive`), потом `msg send --to <name> --file <taskFile>`.

**`claude-wt-new`**:
- Читает `<sid>.agent`: только `codex`, иначе ошибка аргумента (код 2), как у `.effort`.
- Запись ребёнка `children/<sid>.json` - как обычно, плюс `"agent": "codex"`.
- Запускает в том же интерактивном `$SHELL -ic` после `cd`:
  `claude-wt agent codex --name <name> -- --sandbox workspace-write -a never`, с `CLAUDE_WT_SPAWN_ID=<sid>` в окружении.
  `-a never`: спросить разрешения у агента-отправителя письма некого.
- Проверки head, корня cwd, коды выхода и сигналы - без изменений.

**Связь spawn-id и id codex**:
- SessionStart-хук codex (`cli/lib/bus/adapters/codex.mjs`, `sessionStart`) после успешной регистрации, если в
  окружении есть `CLAUDE_WT_SPAWN_ID` и есть `children/<spawn-id>.json` с `agent: codex`, дописывает туда
  `agentId: <id codex>` (атомарно, через временный файл, как пишет обёртка). Сбой записи - строка журнала, не срыв
  регистрации.
- `CLAUDE_WT_SPAWN_ID` не должна протечь дальше: `cleanEnv` её снимает у запусков из хука.

**`session close --session-id <spawn-id>`** (`cli/lib/commands/session-close.mjs`):
- Запись ребёнка с `agent: codex` и своим `headId` - ветка codex: процесс - по `agentId` из записи участника шины
  (pid + время старта, проверка, что процесс тот же). SIGTERM, ждать `--wait`, `--kill` - как у Claude.
- Признака "занят" у codex нет - проверку занятости ветка codex не делает (в выводе `busy: "unknown"`).
- Боковые файлы `<sid>.*` удаляются, включая `.agent`. Запись участника шины уходит штатно (уход codex).
- `agentId` ещё нет (codex не вступил) - отказ с причиной, без убийства наугад.

### Проверить вживую

- Заголовок окна: менеджер ищет окно по заголовку = имени. Если codex перебивает заголовок, окно не встанет в зону
  ребёнка. Проверить на nb; перебивает - зафиксировать в TODO, решение в подпункте "Окна codex" (не здесь).
- Полный путь из coord: spawn → `msg members` alive → `msg send` → письмо codex пришло ходом → `session close`.
- `--sandbox workspace-write` реально в силе: codex не пишет вне cwd.

### Оставлено исполнителю

- Тесты по образцу существующих для `--model`/`--effort` и `claude-wt-new`.
- Тексты отказов (кроме фразы про "не умеет `--agent`").
- Обновить `docs/claude-wt.md` (spawn, close), справку `cli/claude-wt.mjs`, `docs/TODO.md`.
