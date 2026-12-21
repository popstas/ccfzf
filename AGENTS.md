Перед правкой области прочитай решения в `docs/adr/`. Видишь новое крупное решение - предложи ADR head или пользователю, сам не пиши

## Каждая задача

- Основной checkout `~/projects/shell/ccfzf` живой: `~/bin/ccfzf` и `~/bin/claude-wt` смотрят на него. Правь в git worktree, не в основной папке.
- Решай задачу минимальным полным изменением: сначала переиспользуй существующий код, потом стандартную библиотеку, потом пиши новое. Когда исправление готово и проверено, остановись.
- Тесты (README, раздел Tests):
  - `.venv/bin/python -m pytest -n auto --dist loadfile tests` - Python, ~70 с; один файл - та же команда с его путём;
  - `node --test 'tests/cli/**/*.test.mjs'` - CLI, ~95 с.
- Линтера нет. Известных падений на `main` нет (2026-12-17: pytest 1381, node 2196).

## Где что описано

Факты и правила - `claude-wt kb search <что>`, карта - `claude-wt kb toc`; команды нет - читай файлы из таблицы.

| Задача касается | Прочитай |
|---|---|
| пикера, проектов, переменных `CCFZF_*` | `README.md` |
| `--state` и `--if-changed` | `docs/state.md` |
| дампов для windows11-manager и HA | `docs/dumps.md` |
| хуков `hooks/`, `~/.claude/claude-wt/` | `docs/hooks.md` |
| маркера `●`, поля `live` | `docs/live-detection.md` |
| режима киоска | `docs/kiosk.md` |
| команд и флагов `claude-wt`, шины писем, Telegram-бота | `docs/claude-wt.md`, ADR 0001, 0004 |
| дочерних сессий, `claude-wt-new` | `docs/children.md` |
| `deploy claim` | `docs/claude-wt.md` (`deploy`), ADR 0002, 0003 |
| `stats` | `docs/claude-wt.md` (`stats *`), ADR 0005 |
| ревью между агентами, `claude-wt review` | `docs/agent-review.md`, `docs/claude-wt.md` (`review`) |
| базы знаний `claude-wt kb` | `docs/claude-wt.md` (`kb`), ADR 0008 |

## Для ревьюера

### Что это за проект

`ccfzf` - bash-скрипт со встроенным python3: fzf-пикер проектов и сессий Claude Code, а `--state` и дампы - машинный ответ о сессиях для других программ. `claude-wt` (`cli/claude-wt.mjs`) - команда агента: окна своих сессий, дочерние сессии, шина писем (`~/.ccfzf/bus/`), захват выкатки (ADR 0002), Telegram-бот (ADR 0001). Хуки из `hooks/` пишут состояние агента в `~/.claude/claude-wt/`. Пользователь один - Стас, всё крутится на pc-virt.

### Как выглядит настоящая поломка

Почти весь вывод читают другие программы, поэтому хуже падения - молча неверный ответ:
- `--state` или дамп теряет сессию, отдаёт не тот статус или чужую сессию, ломает JSON или UTF-8;
- хук пишет не тот `<id>.*.json`, падает так, что мешает самой сессии Claude Code, или зависает;
- шина: письмо потеряно или выдано дважды, ложный `handed`, битая запись участника, запись без `flock`/fsync там, где они положены;
- `session open`/`spawn` поднимает второй claude на ту же сессию, `type` печатает не в то окно;
- `deploy claim` пропускает выкатку при чужом живом захвате;
- путь пикера начинает читать `~/.claude/projects/**/*.jsonl` целиком - список проектов должен быть за ~0.05 с (README, раздел Why).

### Радиус поражения

- `~/bin/ccfzf` и `~/bin/claude-wt` - симлинки на основной checkout pc-virt (README, `hooks/install.sh`): ветка, выкаченная туда, сразу работает для всех сессий.
- Хуки стоят во всех сессиях Claude Code на pc-virt.
- `--state` читает ccfzf-picker на ноутбуке и маке; дамп и `state.json` - windows11-manager, дальше MQTT, Home Assistant, панель openHASP, доска (docs/dumps.md, docs/hooks.md). Переименованное или пропавшее поле ломает их, хотя тесты здесь зелёные.
- head и исполнители держатся на `session spawn/find/type` и шине: поломка рвёт работу всех агентов разом.
- Клиентских данных нет. Потеря данных здесь - транскрипты в `~/.claude/projects`, письма шины, записи детей в `~/.ccfzf/children/`, захваты в `~/.ccfzf/deploy/`.

### Планка severity

- critical - потеря или порча данных из списка выше; сломан основной путь: пикер не открывается, `--state` не разбирается, хук ломает сессию Claude Code, шина не доставляет.
- major - неверный результат (не тот статус, не та сессия, не то окно), сломан второстепенный путь (бот, озвучка, `stats`, дампы для HA).
- minor - всё остальное.
- Гонка с узким окном, без потери данных и с исправлением на следующем опросе - не выше major.
- Неточность документации никогда не critical/major.

### Что не дефект

- CLI на голом Node без зависимостей: только `node:`-модули, `package.json` нет (docs/claude-wt.md, Install). Python - stdlib, кроме `tts/requirements.txt`.
- README и `docs/` - по-английски; ADR, AGENTS.md, комментарии в коде и коммиты - по-русски. Коммиты - conventional (`cliff.toml`).
- `hooks/install.sh` не правит `~/.claude/settings.json` и `~/.codex/config.toml`, а печатает фрагмент; из git worktree ставить отказывается.
- Хуки только для Linux: на Windows и macOS состояние берётся из хвоста транскрипта, без cost и context.
- У списка проектов нет кеша - сознательно (README, Why). Сессия приписывается ближайшей метке, а не любому предку (README, How sessions map to projects).
- CI гоняет только релиз (`.github/workflows/release.yml`); тесты (pytest, `node --test`) запускают локально. Отсутствие CI-прогона тестов - не находка.
- Новые ADR пишет head или Стас, не исполнитель (строка выше).

### Что держать в синхроне

- Поля `--state` и дампов - с `docs/state.md` и `docs/dumps.md`. Отпечаток `--if-changed` перечисляет исключения, а не поля: новое поле обязано менять отпечаток, если его видит читатель.
- Команды и флаги `claude-wt` - `USAGE` в `cli/claude-wt.mjs`, README и `docs/claude-wt.md`.
- Что пишет каждый хук - таблица в `docs/hooks.md`; переменные `CCFZF_*` - таблица Configuration в README.
- Решения из `docs/adr/` - с кодом области, которую они описывают.

## GitHub

- `gh pr edit` в ccfzf падает на GraphQL Projects (classic): base и title менять через `gh api -X PATCH repos/popstas/ccfzf/pulls/<N> -f base=main`.
