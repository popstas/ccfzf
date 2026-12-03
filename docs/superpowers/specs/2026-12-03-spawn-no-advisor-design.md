# `session spawn --no-advisor`: дизайн

Дата: 2026-12-03. Затрагивает только `ccfzf`. Менеджер окон (`windows11-manager`)
не меняется: боковые файлы он не читает. Скиллы правятся после мержа и выкатки,
отдельной командой.

## Зачем

Решение Стаса 03.12: advisor (Fable 5.2) - 56-57% расхода исполнителя (тест
effort 01.12). Выключать его надо у конкретного ребёнка, а не глобально: у head,
coord и остальных детей advisor остаётся.

## Цели

- `claude-wt session spawn --no-advisor` открывает ребёнка, у которого нет
  инструмента `advisor`.
- Ребёнок не может молча запуститься с advisor: либо выключатель дошёл до
  `claude`, либо запуск отклонён с причиной (как `--effort`).
- Без флага команда запуска и окружение claude прежние до байта.

Не-цели: выключать advisor у уже запущенных и привязанных (`head adopt`) сессий;
менять `~/.claude/settings.json` (`/advisor off` при части условий пишет туда
`advisorModel` - это глобально); выбирать модель advisor.

## Как выключается advisor

Claude Code 2.1.335. Оба способа проверил head 03.12, здесь перепроверена
переменная. Проба
`claude -p --model haiku "Is there a tool named exactly \"advisor\" in your tool list? Answer only YES or NO."`
отвечает YES без выключателя и NO с каждым из двух:

1. **Переменная `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` (выбрана).** Проверено и в
   форме обёртки: `zsh -ic 'export CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1 && claude -p …'`
   - NO.
2. `claude --settings '{"advisorModel":""}'`. Отвергнут: из нескольких
   `--settings` claude берёт последний (проверено здесь: `--settings
   '{"advisorModel":""}' --settings '{}'` - YES, в обратном порядке - NO), а
   `CCFZF_CLAUDE_COMMAND` или алиас из rc могут нести свой. Сейчас ни то, ни
   другое `--settings` не несёт, но один перекрыл бы другой. Переменная ни с чем в argv не сталкивается и
   убирает сам инструмент, а не настройку модели.

Обёртка запускает claude через интерактивный `$SHELL -ic`, и rc-файл мог бы
переменную тронуть. Поэтому она ставится как у `CLAUDE_WT_SPAWN_ID` для codex:
`export CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1 && claude …` внутри строки `-ic`, то
есть после rc, и не префиксом присваивания (он не дал бы раскрыться алиасу).
Цикл, снимающий унаследованные `CLAUDE_CODE_*`, идёт раньше и её тоже снимает:
переменная head не просачивается к ребёнку без флага.

Следствия:

- Всё, что ребёнок запускает из Bash (`claude -p` и т. п.), наследует переменную
  и тоже работает без advisor.
- Внуки через `claude-wt-new` её не наследуют (цикл снимает): каждому нужен свой
  `--no-advisor`.
- Действует только на этот запуск: после закрытия и `claude --resume` (пикер,
  снимок раскладки) advisor вернётся. Как у `--effort`.

## CLI и обёртка

- `session spawn --no-advisor`. Флаг без значения: `--no-advisor <слово>` - exit 1,
  как у `--fork` (разбор съел бы слово значением). `--no-advisor=1`,
  `-no-advisor` и `"--no-advisor"` внутри одного слова - exit 1 (иначе разбор
  молча пропустил бы флаг, и ребёнок стартовал бы с advisor); проверка как у
  `--effort`. С `--agent codex` - отказ (`CLAUDE_ONLY`).
- Если `claude-wt-new` нет в `PATH` или он не читает `$sid.no-advisor` - отказ до
  записи файлов и запроса (`requireNoAdvisorSupport`, как `requireEffortSupport`).
- Файл `~/.ccfzf/prompts/<sessionId>.no-advisor`, права 0600. Важно только
  наличие; внутри строка `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` для человека.
  Ответ и `--dry-run` показывают `noAdvisor: true` и `noAdvisorFile`. Если запуск
  точно не состоялся, файл удаляется вместе с остальными; после `unknown`
  остаётся. Тело `session-new` не меняется.
- `claude-wt-new`: файл рядом с промптом. Обычный читаемый файл - переменная
  экспортируется перед claude; каталог, битая ссылка, нечитаемый файл - exit 2,
  ничего не записано и не запущено (условие запуска, как `.effort`, не пожелание,
  как `.model`). Рядом с `.agent` - exit 2, как остальные файлы Claude.
- `session close` удаляет `<sessionId>.no-advisor` вместе с остальными.

## Файлы и проверки

- Код: `claude-wt-new`, `cli/claude-wt.mjs` (справка),
  `cli/lib/commands/session-spawn.mjs`, `cli/lib/commands/session-close.mjs`.
- Документация: `docs/children.md`, `docs/claude-wt.md`.
- Тесты: `tests/cli/help.test.mjs`, `tests/cli/session-spawn.test.mjs`,
  `tests/cli/session-close.test.mjs`, `tests/test_claude_wt_new.py`.

Тесты обёртки смотрят итоговый запуск через подставной claude: argv и значение
переменной. Без файла argv и окружение прежние; переменная, унаследованная от
родителя, без файла до claude не доходит; с файлом - `1`, argv прежний; вместе с
`.fork`, `.model`, `.effort`; каталог и битая ссылка - отказ; рядом с `.agent` -
отказ.

Вживую (coord, после PR): ребёнок через менеджер окон с `--no-advisor` и без,
проба на инструмент `advisor` в каждом. Интерактивный режим до неё не проверен.
