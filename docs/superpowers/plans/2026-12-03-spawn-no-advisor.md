# `session spawn --no-advisor`: план

Дизайн: `docs/superpowers/specs/2026-12-03-spawn-no-advisor-design.md`. Образец -
`--effort` (PR #58, план `2026-12-01-spawn-effort.md`).

**Tech Stack:** bash (`claude-wt-new`), Node ESM без зависимостей (`cli/`),
`node --test`, Python-тесты без pytest (файл запускается сам).

## Задача 1. Обёртка `claude-wt-new`

1. Тесты в `tests/test_claude_wt_new.py` (сначала красные): подставной claude
   пишет и значение `CLAUDE_CODE_DISABLE_ADVISOR_TOOL`; `side(..., no_advisor=)`.
   - файл есть: argv прежний, переменная `1`; вместе с `.fork`, `.model`, `.effort`
     и без промпта; файл в `~/.ccfzf/prompts` при промпте `-`;
   - файла нет: переменной нет, даже если родитель её передал;
   - каталог, битая ссылка, нечитаемый файл: exit 2, ничего не случилось;
   - рядом с `.agent`: exit 2.
2. Код: чтение `$side_dir/$sid.no-advisor`, `no-advisor` в цикле отказа у
   `.agent`, `export CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1 && ` перед claude в строке
   `-ic`; шапка файла.

## Задача 2. CLI

1. Тесты в `tests/cli/session-spawn.test.mjs`: тело то же, файл 0600 и в выводе;
   dry-run показывает и не пишет; значение/`=`/одно слово - отказ до записи;
   старая обёртка и её отсутствие - отказ; файл удаляется при отказе менеджера;
   с `--agent codex` - отказ. `session-close.test.mjs`: файл удаляется.
   `help.test.mjs`: флаг в справке.
2. Код: `session-spawn.mjs` (шапка, `CLAUDE_ONLY`, `sideArgs`,
   `requireNoAdvisorSupport`, путь, `sideOut`, запись, `dropCopies`),
   `session-close.mjs` (`SIDE`), `cli/claude-wt.mjs` (справка).

## Задача 3. Документация

`docs/children.md` (боковой файл, команда запуска, переменная), `docs/claude-wt.md`
(строка `session spawn`).

## Проверка

`node --test tests/cli/*.test.mjs && for f in tests/test_*.py; do .venv/bin/python "$f" >/dev/null || { echo "FAIL $f"; break; }; done; git diff --check`
(`.venv` - если в рабочей копии его нет, `python3`: тесты без зависимостей).

Коммиты, пуш ветки, PR в main. Мерж, выкатка и скиллы - по команде coord.
