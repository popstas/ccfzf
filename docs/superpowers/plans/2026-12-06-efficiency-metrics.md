# Метрики эффективности claude-wt Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Учёт codex и ревью, стоимость Claude за любой период, исходы задач по PR - журналы и отчёты `claude-wt stats codex|review|spend|outcomes`.

**Architecture:** Смешанный сбор (дизайн, подход 3a): журнал пишется только там, где событие больше нигде не остаётся (`reviews.jsonl`, `prs.jsonl`, `messages.jsonl`), остальное отчёты читают из первоисточников - rollout-файлы codex, Loki claude-otel, `gh`, транскрипты, `spawn-models.jsonl`. Три PR в ccfzf (части 1, 2, 3 по порядку) плюс правка yml claude-otel в ansible-server-config.

**Tech Stack:** Node ESM (`cli/`, тесты `node --test` в `tests/cli/`), Python 3 хуки (`hooks/`, `python3 -I`, тесты pytest в `tests/`), Bash (`hooks/wt-progress.sh`), LogQL (Loki HTTP API), `gh`.

**Spec:** `docs/superpowers/specs/2026-12-06-efficiency-metrics-design.md`.

## Global Constraints

- Журналы - `~/.ccfzf/stats/<имя>.jsonl`, одна строка JSON на событие, запись `O_APPEND`; сбой записи молчит (предупреждение в выводе CLI, тишина в хуке). Путь переопределяется env (`CCFZF_REVIEWS_LOG`, `CCFZF_PRS_LOG`, `CCFZF_MESSAGES_LOG`), как `CCFZF_DECISIONS_LOG`.
- В журналах нет текстов сообщений, промптов и находок - только счётчики, id, пути, ветки, номера PR.
- `project` - `projectOf(cwd)` из `cli/lib/stats.mjs` (склейка worktree как в `stats models`).
- `at` - ISO UTC; дни в отчётах - `localDate()` из `cli/lib/stats.mjs` (Europe/Belgrade).
- Отчёты: `--since YYYY-MM-DD`, `--by <разрез>`, `--json`, `--file <path>` где один журнал; вид таблиц - как `stats models` / `stats decisions`.
- Строки истории - с `backfill: true`; повторный прогон истории не дублирует строки.
- Хуки: `python3 -I`, `timeout 2`, ошибки молчат, грубый отсев - встроенными проверками bash до запуска python (как `decisions_up`).
- Тесты - на копиях каталогов во временной папке (`tests/cli/tmp.mjs`, `tests/harness.py`), не на живых `~/.ccfzf`, `~/.codex`, Loki, `gh`.
- Loki: URL по умолчанию `http://127.0.0.1:33100`, переопределяется `CCFZF_LOKI_URL`; деньги - событие `api_request`, поле `cost_usd`, метка `session_id`, `{service_name="claude-code"}`.
- Хост - только pc-virt. `originator: codex_cli_rs` - вид `tui`.
- Доки - `docs/claude-wt.md` (команды), `docs/hooks.md` (хуки), usage в `cli/claude-wt.mjs`.

## Review Focus

- Сброс окна квоты codex посередине запуска (`used_percent` в конце меньше, чем в начале) - расход «неизвестен», не ноль и не отрицательный. Тест - Task 1.
- Ревью упёрлось в лимит codex (exit 2) - строка журнала `code: 2, reason: "limit"`, в `stats review` не считается чистым и показывается отдельно. Тест - Task 2, Task 5.
- Loki недоступен (порт закрыт, таймаут) - `stats cost` работает как раньше по `status.json` с предупреждением, `stats spend` и `outcomes` - код 0, деньги `?`, предупреждение. Тест - Task 7, Task 8.
- Rollout-файл недописан (codex ещё работает, последняя строка обрезана) - строка пропускается, остальное читается, без исключения. Тест - Task 1.
- `gh pr create` упал (в выводе нет ссылки на PR) или `SendMessage` отказан - строки журнала нет, ход не тормозит. Тест - Task 9.

## Поправки head перед раздачей (06.12, обязательны для всех задач)

- **Фикстуры - только синтетические.** Репо ccfzf публичное (`gh repo view` → PUBLIC). В реальных rollout-файлах есть `creator_user_id`, `creator_account_id`, промпты и код, в транскриптах - переписка. Фикстуры собирать вручную по формату, без реальных id, email, промптов и путей вольтов.
- **Лимит codex (Task 2).** Сейчас `judge()` лимит не различает: это просто `codex exited with N`. Нужно добавить признак: строка stderr `ERROR: You’ve hit your usage limit` (апостроф U+2019, допускать и `'`) → `reason: "limit"`. В rollout лимит виден как `"error":{"message":"You’ve hit your usage limit...`, это нужно для истории. Фикстура `fake-codex` с таким stderr и ненулевым выходом. Таймаут → `timeout`, пустой diff → `empty-diff`, остальные сбои → `failed`.
- **Ещё один источник истории ревью (Task 3).** В `/tmp/claude-wt-review-*/` лежат `codex.stdout`, `codex.stderr`, `prompt.md`, сейчас 29 каталогов. Там видны лимит и вердикт прогонов, у которых rollout неполный. Использовать как запасной источник, дедуп по времени и `cwd`.
- **Loki проверен head (Task 6).** Сумма по `session_id` за сутки совпала с `costUsdExact` до цента ($5.43). За 30 дней 1160 сессий (лимит `max-query-series` - 5000), запрос идёт ~2 с. У `api_request` есть метки `project`, `model`, `effort`, `query_source`. Изнутри docker-сети Loki отвечает на `http://loki:3100`. До выкатки Task A можно проверять из контейнера: `docker exec claude-otel-grafana wget -qO- 'http://loki:3100/loki/api/v1/query?query=...'`. Для `--by day` за длинный период - запрос на каждый день (или `query_range` с шагом 1d).
- **Общие файлы.** Логика каждого отчёта - в своём модуле (`cli/lib/codex-usage.mjs`, `cli/lib/review-stats.mjs`, `cli/lib/spend.mjs`, `cli/lib/outcomes.mjs`). В `cli/lib/commands/stats.mjs`, `cli/claude-wt.mjs` и `docs/claude-wt.md` - только тонкие экспорты, строки usage и разделы доков: так конфликты PR 1/2/3 остаются в паре строк.
- **Ветки и порядок.** PR 1 и PR 2 - параллельно от `main`. PR 3 - от ветки, в которую влиты обе (`feat/outcomes` стартует после готовности PR 1 и PR 2, `git merge` обеих). Мерж по оку Стаса: PR 1 → PR 2 → PR 3 (перед мержем перебазировать на `main`).
- **Приёмка кругов (Task 11).** После истории на живых данных coord сверяет `rounds` по 3-4 PR, про которые точно известно, что их возвращали (по нотам `Notes/claude-wt/`, например ccfzf #86, #100), и по 3-4 чистым. Если метрика их не различает, отчёт не выпускать, вопрос идёт head.
- **План в вольте.** Если `claude-wt review --plan` откажется от пути вне репо, coord копирует план и дизайн в рабочую копию (`docs/superpowers/`), как в Task 1.
- **ADR 0005** (номер - следующий свободный в `docs/adr` на момент коммита) - в PR 1, текст в задании coord.

## Поправки по ревью плана codex (прогон 1, 06.12)

Codex: 0 CRITICAL, 20 MAJOR, 2 MINOR. Проверено по коду: все настоящие или принимаемые без вреда. Поправки по задачам:

**Общее (Global Constraints)**
- Дедупликация - на чтении, по стабильным ключам, а не на записи: `O_APPEND` не делает «проверил ключ + дописал» атомарным, два писателя дадут дубль. Отчёты и бэкфиллы схлопывают строки по ключу (`reviews`: `codexSession`, иначе `at+cwd+headSha`; `prs`: `url`; `messages`: `sessionId+toolUseId`); приоритет живой строки над `backfill: true`. Дописывающая запись не должна склеиваться с оборванным хвостом: если файл не кончается `\n`, сначала дописать `\n`. Тест: два писателя, оборванный хвост.
- `--until YYYY-MM-DD` (исключительно) у всех новых отчётов и у `stats cost`: без него закрытую прошлую неделю не получить, два `--since` дают пересекающиеся выборки. Дни - `localDate()` в `Europe/Belgrade` (сейчас он берёт зону процесса: в отчётах задавать `TZ`/`Intl` явно, тест на полночь и переход на летнее время).
- Загрузка кодекс-каталога: `rolloutsDir` учитывает `CODEX_HOME` (`$CODEX_HOME/sessions`), как `session-spawn.mjs:391`.
- Доки: README (команды `stats codex|review|spend|outcomes`, переменные `CCFZF_REVIEWS_LOG`, `CCFZF_PRS_LOG`, `CCFZF_MESSAGES_LOG`, `CCFZF_LOKI_URL`) - в тех же PR, что код (AGENTS.md, «Что держать в синхроне»); `docs/claude-wt.md`, раздел `stats cost` - про источник денег (Loki) и смысл `--since`.
- Task 1: фикстуры собираются вручную из синтетических данных (строка про «урезанные реальные файлы» неверна, действует правило head).

**Task 1/2 (PR 1)**
- `review()` не доходит до codex при `empty-diff` (`branchTarget` отдаёт ошибку раньше), поэтому `run()` пишет строку и там: журналируемые исходы - 0, 1, 2 (`limit|timeout|empty-diff|failed`), 127 (`reason: "not-found"`); ошибка аргументов - строки нет. `judge()` и `review()` отдают наружу `marker` и `reason` (сейчас в результат попадают только `counts` и `findings`). Тест на каждый исход: пустой diff, нет codex, таймаут, ошибка аргументов.
- `findRolloutFor`: codex запускается из корня репо (`cwd: top`), не из `cwd` вызова - искать по `top`; связь только если ровно один кандидат (`originator: codex_exec`, старт в окне прогона); неоднозначность - `codexSession: null`. Тесты: параллельный `codex exec` в том же репо, запуск из подкаталога, нестандартный `CODEX_HOME`.
- `Rollout` возвращает ещё `error: 'limit' | string | null` (запись `"error":{"message":"You’ve hit your usage limit..."}`) и `lastAgentText` целиком - бэкфилл восстанавливает `reason: limit` из rollout.

**Task 3 (PR 1)**
- Вердикт истории - по тем же правилам, что `judge()`: только MINOR или маркер = `code 0`; MAJOR/CRITICAL = 1; лимит или ошибка = 2; нет ни находок, ни маркера = 2. Фикстуры: только MINOR, лимит, ошибка при наличии текста.
- Три источника: живая строка (`codexSession` или `at+cwd+headSha`) > rollout > `/tmp/claude-wt-review-*/`. `/tmp` - только запасной: старый `codex.stdout` без записи о коде выхода успеха не подтверждает, поэтому строка из `/tmp` пишется, лишь когда rollout этого прогона нет, `code` - по stdout (маркер или находки), без них - `2, reason: failed`. Сверка с rollout - по `cwd` и окну времени; неоднозначные пары не склеивать. Тесты: пересечение источников, два параллельных ревью в одном `cwd`, повторный импорт.

**Task 5 (PR 1) и доля fix-PR**
- В Task 5 - только `runsToClean` (прогонов на ветку до первого `code 0`) и `reviewsByBranch`. Доля fix-PR у PR с ревью и без - в Task 11 (PR 3), раздел в `stats review`; соединение ревью с PR - по `repo + branch + времени`, не по одному имени ветки (имена повторяются в разных репо). Прогоны «до открытия PR» - тоже там.

**Task 6/8 (PR 2): Loki**
- Лимит `max-query-series` 5000: период режется на сегменты по суткам (instant-запрос на конец каждых суток), суммируются без двойного учёта границ; сегмент, отвергнутый по лимиту, делится пополам. Тест: длинный запрос отклонён, короткие дают полную сумму.
- Task 6 отдаёт не только `Map<sessionId, usd>`, а `Map<sessionId, { usd, project, model }>`: запрос `sum by (session_id, project, model)`; для `--by model` берётся фактическая модель из Loki (в `spawn-models` стоит запрошенная или `null`). Роль - по `spawn-models`/`heads`. Тесты: сессия не из журнала, смена модели, `sum(groups) == total`.

**Task 7 (PR 2)**
- При `costs` пересчитать из одного источника не только строки, но и итоги `totalUsd`, `missing`, `lowerBound`, `counted`. Границы телеметрии: корень - деньги за период, потомок - деньги за период независимо от даты создания (старый потомок с расходом внутри периода должен попасть). Тесты: старый потомок, сессия без `status.json`, fallback без Loki.

**Task 9 (PR 3)**
- `Tree.is_head_address()` (`hooks/decisions.py:203`) разрешает только ребёнок → head и по живому реестру `~/.claude/sessions`. Вынести разбор адреса (имя с ` [ref]`, `uds:`) в общую функцию; сопоставление в обе стороны (`down`: head → его ребёнок по `children/*.json`). Неоднозначная пара (одинаковые имена) - строки нет.
- Отказ `SendMessage` (нет `success`/ошибка в `tool_response`) - строки нет; вызовы с `agent_id` не пишутся. Тест: отказ, успех, недоступный журнал - код выхода хука 0 и JSON хука целы.
- Ключ строки `messages` - `sessionId + toolUseId` (поле `toolUseId` в строке).

**Task 10 (PR 3)**
- Граница форка - как в `spawn-models-backfill.mjs:65` (`FORK_INTRO`): события до якоря форка - чужие, не писать. Транскрипты субагентов (`subagents/`) исключить. Фикстуры - по обе стороны границы.
- Ключ `messages` - `sessionId + toolUseId` (парой `tool_use` с успешным `tool_result`), не `fromId+toId+at`. Две отправки в одну секунду не сливаются; живые строки хука и история сходятся.
- Исторический `uds:`-адресат: подтверждать по `children/*.json` и `heads/*.json` (`uds:` из записи ребёнка/head), иначе строку не писать.
- Исторический `branch` у удалённого worktree - из `git` в транскрипте/`gh` (`headRefName` из `ghPr`), не из `cwd`; проект - по сохранённому `cwd`.
- Покрытие истории запусков: перед отчётом проверить `spawn-models.jsonl` с 01.12; пробелы - `spawn-models-backfill.mjs --out <файл>` (живой журнал он не пишет), объединять с живым журналом по `sessionId`, живой приоритетнее.

**Task 11 (PR 3)**
- `rounds` - одна пара «`up` без вопросов от исполнителя → следующий `down` ему до `mergedAt`» = один круг; два отчёта подряд перед одним заданием - один круг; штатное «готов, cwd ...» перед первым заданием и ответы на вопросы (`questions: true`) не считаются; несколько PR одного исполнителя - круги по окну между его `openedAt` и `mergedAt`. Тесты: оба случая.
- `ghPr` отдаёт ещё `createdAt`, `headRefName`, `url`; для `fixPr` - отдельный вызов `ghMergedAfter(repo, mergedAt)` (список смерженных PR репо за 7 дней, `gh pr list --state merged`, полный список файлов каждого, кеш списка не кладётся для открытого окна). PR, чьё семидневное окно ещё открыто (`mergedAt + 7d > now`), помечается `windowOpen: true` и в долю fix-PR не входит. Тесты: кандидат за пределами первой страницы `gh`, fix-PR появился после заполнения кеша исходного PR.
- `buildOutcomes` получает `children` (записи `~/.ccfzf/children/*.json`): стоимость - исполнитель и все потомки по `spawn-models.headId` и `children`. `apiErrors` - по записи транскрипта `isApiErrorMessage: true`, не по тексту `API Error` (текст встречается в обсуждениях). Тесты: потомок только из `children`, упоминание ошибки в тексте, настоящий сбой API.
- Знаменатель: исполнители с `ok: true`; `ok: "unknown"` - отдельной строкой «запуск не подтверждён», в `noPr` не попадают.

**После мержа**
- Выкатка main в основной checkout pc-virt - через захват: `claude-wt deploy claim --target pc-virt:ccfzf --branch main` (ADR 0002), при занятости - `--wait` по очереди (ADR 0003), `release` после проверки выкачанного `main`. Скилл claude-wt, «Деплой после правок».
- Блок weekly-report: каждая неделя - свой запуск с `--since` и `--until` (закрытая прошлая неделя), не вычитание итогов.

Решения head по выборам coord (06.12, автопилот): `--until` - да (1a); доля fix-PR с ревью и без - в Task 11, раздел `stats review` (2a); незакрытое окно fix-PR - `windowOpen`, вне доли (3a).

**Прогон 2 ревью плана (06.12):** 0 CRITICAL / 20 MAJOR / 1 MINOR. Уточнения реализации - раздел «Поправки по ревью плана codex (прогон 2)» ниже. Среди них: `--until` ещё и у `stats decisions`, запись журналов под `flock`, `codexSession` из строки `session id:` в stderr codex, история пар head ↔ ребёнок по `<cross-session-message>` в транскриптах (неразрешённые - `unresolved`), стоимость PR по окнам времени.

## Поправки по ревью плана codex (прогон 2, 06.12) - действуют поверх плана и прогона 1; coord добавляет их в задания исполнителей

0 CRITICAL, 20 MAJOR, 1 MINOR. Проверено по коду: `stats decisions` не знает `--until` (`cli/claude-wt.mjs:227`, `stats.mjs:173`), `deploy claim` требует `--target` и `--branch`, `children/*.json` не хранят `uds:` (поля `sessionId name head headId cwd createdAt`), `worktrees.json` есть. Правки:

**Общее**
- `--until` (исключительно) - ещё и у существующего `stats decisions` (PR 1): общий разбор периода `[since, until)` в одном хелпере в `cli/lib/stats.mjs`, используют все отчёты и `stats cost`. Тест: две соседние недели, событие ровно на границе, полночь `Europe/Belgrade`, сутки перехода на летнее время.
- Запись в журнал: разделитель и строка - одним `O_APPEND`-вызовом (если файл не кончается `\n`, перед строкой идёт `\n` в том же `write`; проверка последнего байта и запись - под `flock` на `<журнал>.lock`, как `Lock` в `hooks/decisions.py`). Предыдущая формулировка «сначала дописать» отменяется. Тест: короткая запись между действиями двух писателей.
- Деплой: `claude-wt deploy claim --target pc-virt:ccfzf --branch main --wait`, `claude-wt deploy release --target pc-virt:ccfzf` после проверки выкачанного `main` (прежняя форма с позиционным аргументом неверна).
- Язык: публикуемые копии дизайна и плана в `docs/superpowers/` остаются по-русски, как все tracked-планы там (замечание про перевод - отклонено прецедентом).

**Task 1**
- Квота: сброс окна определяется по смене `resets_at` у `primary`/`secondary` отдельно (а не только по `end < start`): другой `resets_at` в конце = `used: null`. Тест: процент после сброса вырос выше стартового.
- Rollout отдаёт `git.repository_url` из `session_meta` (для `owner/repo` в истории).

**Task 2**
- В строку ревью - канонический `repo` (`owner/repo`) из `git remote get-url origin` корня репо; для истории - из `session_meta.git.repository_url`.
- `codexSession` в живой записи: из заголовка `session id: <id>` в stderr codex (он есть у ревью-прогонов), подтверждать по `session_meta.id` rollout. Только `findRolloutFor` по cwd/времени не использовать: один чужой `codex exec` в репо не должен связываться. Нет подтверждения - `codexSession: null`. Тесты: единственный чужой rollout, rollout ревью ещё нет.

**Task 3**
- `/tmp/claude-wt-review-*/` - запасной источник: код 0/1 восстанавливается только при подтверждённом успешном завершении; в каталоге нет кода выхода, поэтому строка из `/tmp` без rollout получает `code: null, reason: "unconfirmed"` (в `stats review` - отдельной графой, не чисто и не сбой), кроме лимита по stderr (`code: 2, reason: "limit"`). Фикстура: маркер в stdout и ненулевой выход (по `judge()` - сбой).
- Rollout-источник: `code` по правилам `judge()`; ненулевой выход с находками - сбой.
- Для строк с `codexSession` берётся `session id:` из `codex.stderr` каталога, дедуп с rollout по нему.

**Task 5 и доля fix-PR (перенос в Task 11)**
- `reviewsByBranch` отдаёт не свёрнутую карту, а список прогонов: `{ at, mode, code, repo, branch, headSha }`. PR «с ревью» - есть завершённое branch-ревью (`mode: branch`, `code` 0 или 1) по `repo + branch` в окне до `mergedAt`; лимит, таймаут, 127, `--plan`, `unconfirmed` группу не меняют. Тест: одно ревью-лимит, одно `--plan`, одноимённые ветки в двух репо, повторное использование ветки.

**Task 6/8 (PR 2): Loki**
- Окно запроса - полуоткрытый интервал `[since, until)`: instant-запрос покрывает `(t-range, t]`, поэтому границы сдвигать на 1 нс/1 мс или считать запросом `query_range`; тест: событие ровно на полночь, стык двух сегментов, сутки перехода на летнее время.
- Клиент хранит все строки `(session_id, project, model)`: `costBySession` отдаёт `rows[]` и свёрнутые `byId: Map<id, usd>` для `cost`/`outcomes`; `spend --by model|project` - по строкам. Тест: одна сессия с двумя моделями, сумма моделей = сумма сессии = итог.

**Task 7 (PR 2)**
- Дерево для Loki - из обоих источников: `children/*.json` + `spawn-models.jsonl` (`headId`), конфликт родителей - приоритет `children`. Потомок только из `spawn-models` попадает в сумму. Если `readTreeCost` (ccfzf) строит только по `children` - расширить в `cost`, не в `ccfzf`.
- Fallback при сбое Loki: открытый диапазон (только `--since`) - как сейчас по `status.json`; закрытый (`--until`) - сумма `?` с предупреждением (в `status.json` накопленная стоимость и фильтр по дате создания, закрытый период он не даёт). `renderReport` получает источник стоимости и пишет `head for all time` только для `status.json`. Тест: текст и JSON для обоих источников; существующие CLI-тесты `stats cost` изолировать от живого Loki (`CCFZF_LOKI_URL` на закрытый порт).

**Task 9 (PR 3)**
- PR из хука: подтверждать конкретный PR структурированным выводом: в `tool_response` stdout `gh pr create` - последняя строка вида `https://github.com/<owner>/<repo>/pull/<N>`, команда одна (составные `a && gh pr create ...` допустимы, если ссылка одна и команда `gh pr create` успешна); ветка - `headRefName` из GitHub (в хуке - `gh pr view <url> --json headRefName` с `timeout 2`, при неудаче - из `git branch --show-current` в `cwd`, но запись помечается `branchSource: "git"`). Тесты: составная команда, `--repo`/`--head`, ошибка с чужой ссылкой в выводе, создание из другого каталога.

**Task 10 (PR 3)**
- `uds:`-адресаты: в записях детей и head адресов нет. Историческая пара восстанавливается так: `up` - ребёнок шлёт SendMessage адресату, имя или сокет которого встречается в приходивших ему `<cross-session-message from=...>`/`from-name` (вступление велит отвечать на `from`), или имя head из записи ребёнка; `down` - head шлёт адресату с именем ребёнка из записи (`name`, переименования - по транскрипту через `session-find`-данные нет, берём имя из записи). Неразрешённые события не пишутся, но считаются; бэкфилл печатает `unresolved N`. Тест: закрытая пара с обменом через `uds:`.
- Проект для удалённого worktree: `worktrees.json` как `recall` в `projectOf` (как `spawn-models-backfill.mjs`); без воспоминания - канонический репо из GitHub (`repo` из PR). Тест: один проект - живой и удалённый worktree.
- Покрытие `spawn-models`: у `outcomes` есть вход `--spawns-extra <файл>` (по умолчанию нет), строки из него объединяются с живым журналом по `sessionId`, живая приоритетнее; отчёт показывает `spawns skipped: N (причина...)`, если пропуски были (в прогоне истории `spawn-models-backfill.mjs --out` пропущенные дети с причинами - в его выводе). Тест: пробел в живом журнале.

**Task 11 (PR 3)**
- Круги: ответ head на вопрос (`down` после `up` с `questions: true`) гасит ожидающую пару, а не создаёт круг по прежнему отчёту; последовательность `отчёт → вопрос → ответ → мерж` = 0 кругов. Окна нескольких PR одного исполнителя не перекрываются и включают работу от spawn (первый PR) или от прошлого мержа (следующие) до `mergedAt`; доработка до открытия PR входит в круги первого PR. Тесты: обе последовательности, два PR одного исполнителя.
- Стоимость PR: расход исполнителя и потомков с метками времени (`query_range`/запросы по окнам): PR получает расход за окно [spawn или прошлый мерж, `mergedAt`]; расход после последнего мержа - в строку «после мержа / без PR». Тест: два PR одной сессии, запросы до, между и после мержа.
- `gh`: таймаут, неполная выдача (нет второй страницы) или повреждённый кеш = `fixPr: unknown`, исключается из доли с предупреждением; различать «подтверждённо нет» и «неизвестно». Кеш пишется только полным ответом: временный файл и атомарное переименование. Тест: отказ на второй странице, повреждённый кеш.
- Модель: выбранная (`spawn-models.model`, может быть `null` или `opus?`) и фактическая (из Loki `model`, семейство `opus|sonnet|haiku`): разбивка по фактической, если Loki есть, иначе по выбранной с `?`. Эскалация - только между подтверждёнными семействами (`opus?` → `opus` эскалацией не считается). Тест: `null`, `opus?` → `opus`, `sonnet` → `opus`.

---

## PR 1 - часть 1: codex и ревью (ветка `feat/codex-stats`)

### Task 1: Чтение rollout-файлов codex

**Files:**
- Create: `cli/lib/codex-rollouts.mjs`
- Test: `tests/cli/codex-rollouts.test.mjs`, фикстуры `tests/cli/fixtures/codex-rollouts/` (3-4 урезанных реальных файла: `codex_exec` ревью, `codex_exec` прочий, `codex-tui`, файл без `rate_limits`, файл с обрезанной последней строкой)

**Interfaces:**
- Produces: `rolloutsDir(env) -> string` (`env.CODEX_SESSIONS_DIR ?? ~/.codex/sessions`); `listRollouts(dir, { sinceMs }) -> string[]` (по дате в пути `YYYY/MM/DD`, не по mtime); `readRollout(file) -> Rollout | null`, где `Rollout = { id, originator, cwd, model, effort, startAt, endAt, durationMs, tokens: { input, cached, output, reasoning }, quota: { primary: { start, end, used }, secondary: { start, end, used } } | null, isReviewPrompt: boolean, lastAgentText: string | null }`; `used` = `end - start` или `null`, если `end < start` (сброс окна).

- [ ] **Step 1: Тесты** `readRollout` на каждую фикстуру: `originator`, `cwd`, модель `gpt-6.2-astra`/`gpt-6.2-sol`, `tokens.input === total_token_usage.input_tokens` последнего `token_count`; `quota.primary.used === 89 - <начало>`; при `end < start` - `used === null`; без `rate_limits` - `quota === null`; обрезанная строка - результат не `null`, поля из целых строк; `isReviewPrompt` true только у ревью (маркер `NO ISSUES FOUND` в первом пользовательском сообщении). `listRollouts` с `sinceMs` отбрасывает каталоги дней раньше.
- [ ] **Step 2:** `node --test tests/cli/codex-rollouts.test.mjs` - FAIL (модуля нет).
- [ ] **Step 3:** Реализовать. Чтение построчно, `JSON.parse` в `try`; модель и effort - из `turn_context` (запасной путь - `session_meta`).
- [ ] **Step 4:** Тест - PASS.
- [ ] **Step 5:** Коммит, вместе с копиями дизайна и плана в `docs/superpowers/`.

### Task 2: Журнал `reviews.jsonl` из `claude-wt review`

**Files:**
- Create: `cli/lib/review-log.mjs`
- Modify: `cli/lib/commands/review.mjs` (`review()` и `run()`)
- Test: `tests/cli/review.test.mjs` (подставной codex `fixtures/fake-codex.mjs` уже есть)

**Interfaces:**
- Consumes: `listRollouts`, `readRollout` (Task 1); `projectOf` (`cli/lib/stats.mjs`).
- Produces: `reviewsFile(env) -> string` (`env.CCFZF_REVIEWS_LOG ?? ~/.ccfzf/stats/reviews.jsonl`); `appendReview(env, line) -> { ok, warning? }`; поля строки - дизайн, «Журнал ревью»: `at, durationMs, mode, sessionId, cwd, project, branch, base, headSha, plan, model, effort, code, reason, critical, major, minor, marker, codexSession, backfill`; `reason` ∈ `limit | timeout | empty-diff | failed | null`; `findRolloutFor({ cwd, startMs, endMs }, dir) -> string | null` (id rollout с `originator: codex_exec`, тем же `cwd` и стартом в окне прогона).

- [ ] **Step 1: Тесты:** прогон с фикстурой «чисто» пишет одну строку `code: 0, critical: 0, marker: true`; с MAJOR - `code: 1, major: 1`; фикстура лимита codex - `code: 2, reason: "limit"`; пустой diff - `code: 2, reason: "empty-diff"`; ошибка аргументов (`--timeout 0`) - строки нет; `--plan` - `mode: "plan"`, `plan` = путь; журнал в каталоге без прав на запись - команда отдаёт свой код, в выводе предупреждение.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3:** Реализовать: запись в `run()` после `review()`, если codex запускался; `reason` - из `judge()` и stderr (тот же признак лимита, что уже есть в `judge`). `sessionId` - `env.CLAUDE_CODE_SESSION_ID ?? null`.
- [ ] **Step 4:** PASS; весь `node --test tests/cli/review.test.mjs` зелёный.
- [ ] **Step 5:** Коммит; раздел про журнал - в `docs/claude-wt.md`, «review».

### Task 3: История ревью с 25.11

**Files:**
- Create: `cli/scripts/reviews-backfill.mjs` (по образцу `cli/scripts/spawn-models-backfill.mjs`)
- Test: `tests/cli/reviews-backfill.test.mjs`

**Interfaces:**
- Consumes: Task 1, `parseFindings()` (`review.mjs`), `appendReview` (Task 2).
- Produces: `node cli/scripts/reviews-backfill.mjs [--since 2026-11-25] [--dry-run] [--file <path>] [--sessions <dir>]` - печатает `added N, skipped M`.

- [ ] **Step 1: Тесты:** по фикстурам добавлена строка только для ревью-rollout, `backfill: true`, `codexSession` = id файла, `code` 1 при MAJOR, 0 при маркере, 2 без маркера и находок; повторный прогон - `added 0`; `--dry-run` журнал не трогает.
- [ ] **Step 2:** FAIL. **Step 3:** Реализовать (дедуп по `codexSession`). **Step 4:** PASS. **Step 5:** Коммит.

### Task 4: `claude-wt stats codex`

**Files:**
- Create: `cli/lib/codex-usage.mjs`
- Modify: `cli/lib/commands/stats.mjs` (новый `export async function codex(args, opts, env)`), `cli/claude-wt.mjs` (usage, `'stats codex': cmd('stats', 'codex')`)
- Test: `tests/cli/stats-codex.test.mjs`

**Interfaces:**
- Consumes: Task 1; `reviewsFile` (Task 2); `~/.ccfzf/codex-sessions.jsonl` (поле `id`).
- Produces: `classify(rollout, { reviewIds: Set, childIds: Set }) -> 'review' | 'child' | 'exec' | 'tui'`; `summarizeCodex(rollouts) -> { runs, byKind: { [kind]: { runs, tokens, quota5h, quotaWeek, durationMs } }, quotaUnknown }`.

- [ ] **Step 1: Тесты:** `classify`: id в `reviewIds` → `review`; без журнала, но `isReviewPrompt` → `review`; id в `codex-sessions.jsonl` → `child`; прочий `codex_exec` → `exec`; `codex-tui` и `codex_cli_rs` → `tui`. Отчёт: строки по видам, расход квоты с `≈`, запуски со сбросом окна - в `quotaUnknown`, не в сумме; `--by day|project|kind`; `--json` содержит `byKind`.
- [ ] **Step 2:** FAIL. **Step 3:** Реализовать. **Step 4:** PASS. **Step 5:** Коммит; `docs/claude-wt.md`.

### Task 5: `claude-wt stats review`

**Files:**
- Modify: `cli/lib/commands/stats.mjs` (`export async function review(args, opts, env)`), `cli/claude-wt.mjs`
- Test: `tests/cli/stats-review.test.mjs`

**Interfaces:**
- Consumes: `reviewsFile`, `readJsonl` (`cli/lib/decisions.mjs`), Task 1 (квота прогона по `codexSession`).
- Produces: `summarizeReviews(rows) -> { runs, issues, issuesShare, clean, failures: { limit, timeout, emptyDiff, failed }, avgDurationMs, quotaPerRun, branches: { runsToClean } }`. Для части 3 - экспорт `reviewsByBranch(rows) -> Map<"project:branch", { runs, worst: 'CRITICAL'|'MAJOR'|'MINOR'|null }>`.

- [ ] **Step 1: Тесты:** доля с CRITICAL/MAJOR считается только по `code` 0/1; `code 2, reason: limit` - в `failures.limit`, не в `clean`; `runsToClean` - прогонов на ветку до первого `code 0`; `--by day|project`; `--file`.
- [ ] **Step 2:** FAIL. **Step 3:** Реализовать. **Step 4:** PASS, весь `tests/cli` зелёный. **Step 5:** Коммит; PR 1.

---

## PR 2 - часть 2: стоимость из Loki (ветка `feat/cost-loki`)

### Task 6: Клиент Loki

**Files:**
- Create: `cli/lib/loki.mjs`
- Test: `tests/cli/loki.test.mjs`

**Interfaces:**
- Produces: `lokiUrl(env) -> string` (`env.CCFZF_LOKI_URL ?? 'http://127.0.0.1:33100'`); `async costBySession({ url, fromMs, toMs, fetchImpl = fetch, timeoutMs = 5000 }) -> { ok: true, costs: Map<sessionId, usd> } | { ok: false, error }`. Запрос - instant query `/loki/api/v1/query` в момент `toMs`, диапазон `[toMs - fromMs]`: `sum by (session_id) (sum_over_time({service_name="claude-code"} | event_name="api_request" | unwrap cost_usd [<range>s]))`.

- [ ] **Step 1: Тесты** с подставным `fetchImpl`: разбор ответа `resultType: vector` в Map; HTTP 500, таймаут, отказ соединения → `ok: false` с текстом; `CCFZF_LOKI_URL` переопределяет адрес.
- [ ] **Step 2:** FAIL. **Step 3:** Реализовать. **Step 4:** PASS. **Step 5:** Коммит.

### Task 7: `stats cost` из Loki

**Files:**
- Modify: `cli/lib/tree-cost.mjs` (`buildReport` принимает `costs`), `cli/lib/commands/stats.mjs` (`cost`)
- Test: `tests/cli/stats-cost.test.mjs`

**Interfaces:**
- Consumes: `costBySession` (Task 6).
- Produces: `buildReport(tree, { titles, live, costs?: Map })` - при `costs` деньги сессии берутся оттуда, `≈`/`≥` из-за чистки `status.json` не ставятся; без `costs` - как сейчас.

- [ ] **Step 1: Тесты:** сессия без `status.json`, но с деньгами в Loki - в сумме, без `≥`; Loki недоступен - вывод как до правки плюс предупреждение `loki unavailable: ...`, код 0.
- [ ] **Step 2:** FAIL. **Step 3:** Реализовать. **Step 4:** PASS. **Step 5:** Коммит.

### Task 8: `claude-wt stats spend`

**Files:**
- Modify: `cli/lib/commands/stats.mjs` (`export async function spend`), `cli/claude-wt.mjs`
- Test: `tests/cli/stats-spend.test.mjs`

**Interfaces:**
- Consumes: Task 6; `readStats(statsFile(home))` (роль и модель по `sessionId`); `readChildren`/`readHeads` (`cli/lib/sources.mjs`) для head.
- Produces: `summarizeSpend(costs, { roles, models, projects }) -> { total, groups }`; `--by day|project|model|role`, `role` ∈ `head | coord | executor | codex | other`. Для `--by day` - запрос на каждый день периода. `project` сессии без журнала - по `cwd` из Loki-метки `project`, иначе `?`.

- [ ] **Step 1: Тесты:** роли по `spawn-models` (coord для `co-*`), head - по `~/.ccfzf/heads/`, прочие - `other`; сумма групп = `total`; Loki недоступен - код 0, `total: null`, предупреждение.
- [ ] **Step 2:** FAIL. **Step 3:** Реализовать. **Step 4:** PASS, весь `tests/cli` зелёный. **Step 5:** Коммит; `docs/claude-wt.md`; PR 2.

### Task A: Порт Loki на 127.0.0.1 (отдельный исполнитель, ansible-server-config)

**Files:**
- Modify: `~/projects/ansible/ansible-server-popstas/ansible-server-config/hosts/pc-virt.popstas.pro/projects/claude-otel.pc-virt.popstas.pro.yml` - сервису `loki` порт `127.0.0.1:33100:3100`.

- [ ] **Step 1:** Правка по скиллу `ansible-project`, сухой прогон генерации compose: в `docker-compose.yml` у `loki` появился `ports: ["127.0.0.1:33100:3100"]`, остальное без изменений.
- [ ] **Step 2:** Коммит в ветку, до PR. Выкатка (`aproject`) - только по оку Стаса в конце, вместе с мержами ccfzf.
- [ ] **Step 3 (после выкатки):** `curl -s 'http://127.0.0.1:33100/ready'` → `ready`; снаружи pc-virt порт закрыт.

---

## PR 3 - часть 3: исходы задач (ветка `feat/outcomes`)

### Task 9: Хук: журналы `prs.jsonl` и `messages.jsonl`

**Files:**
- Create: `hooks/outcomes.py`
- Modify: `hooks/wt-progress.sh` (функции `outcomes_pr`, `outcomes_msg` рядом с `decisions_up`; вызов на PostToolUse)
- Test: `tests/test_outcomes_hook.py`

**Interfaces:**
- Consumes: из `decisions.py` - разбор адресата `SendMessage` (имя с ` [ref]` или сокет) и распознавание пронумерованных вопросов (`choices.py --questions`); вынести общее в импортируемые функции, не копировать.
- Produces: `outcomes.py pr --session <id> --cwd <cwd> --log <prs.jsonl>` < stdin хука: строка `{at, sessionId, headId, project, cwd, branch, repo, number, url}`; `outcomes.py msg --session <id> --cwd <cwd> --log <messages.jsonl> --children <dir> --heads <dir>` < stdin: строка `{at, fromId, toId, dir: "down"|"up", questions: bool}` только для пары head ↔ ребёнок.

- [ ] **Step 1: Тесты:** Bash `gh pr create ...` с `https://github.com/popstas/ccfzf/pull/101` в `tool_response` → строка `number: 101, repo: "popstas/ccfzf"`; без ссылки (ошибка gh) → ничего; `SendMessage` ребёнка своему head с `**1.**`/`- a)` → `dir: up, questions: true`; отчёт без вопросов → `questions: false`; head своему ребёнку → `dir: down`; сообщение чужой сессии → ничего; `bash -n hooks/wt-progress.sh`; хук на не-подходящем инструменте не запускает python (проверка по `DECISIONS_PY`-подобной подмене `OUTCOMES_PY`).
- [ ] **Step 2:** FAIL. **Step 3:** Реализовать. **Step 4:** `pytest tests/test_outcomes_hook.py tests/test_decisions_hook.py -q` - PASS. **Step 5:** Коммит; `docs/hooks.md`.

### Task 10: История PR и переписки с 01.12

**Files:**
- Create: `cli/scripts/outcomes-backfill.mjs`
- Test: `tests/cli/outcomes-backfill.test.mjs`, фикстуры транскриптов `tests/cli/fixtures/transcripts/`

**Interfaces:**
- Consumes: формат строк Task 9.
- Produces: `node cli/scripts/outcomes-backfill.mjs [--since 2026-12-01] [--dry-run] [--projects <~/.claude/projects>] [--children <dir>]` → `prs added N, messages added M`; дедуп PR по `url`, сообщений - по `fromId+toId+at`.

- [ ] **Step 1: Тесты:** транскрипт ребёнка с `gh pr create` и ссылкой в `tool_result` → строка PR с `backfill: true`; `SendMessage` head → ребёнку → `down`; повторный прогон добавляет 0.
- [ ] **Step 2:** FAIL. **Step 3:** Реализовать. **Step 4:** PASS. **Step 5:** Коммит.

### Task 11: `claude-wt stats outcomes`

**Files:**
- Create: `cli/lib/outcomes.mjs`
- Modify: `cli/lib/commands/stats.mjs` (`export async function outcomes`), `cli/claude-wt.mjs`
- Test: `tests/cli/stats-outcomes.test.mjs` (подставной `gh` в PATH, как `fake-codex.mjs`; подставной `fetchImpl` Loki)

**Interfaces:**
- Consumes: `prs.jsonl`, `messages.jsonl` (Task 9), `reviewsByBranch` (Task 5), `costBySession` (Task 6), `readStats` (spawn-models), транскрипты (поиск `API Error`).
- Produces: `buildOutcomes({ prs, messages, spawns, reviews, costs, gh, transcripts }) -> { rows: OutcomeRow[], noPr: { executors, cost }, totals }`, `OutcomeRow = { url, project, executor, model, noAdvisor, effort, spawnAt, openedAt, mergedAt, cost, rounds, reviewRuns, reviewWorst, fixPr: url|null, escalated: boolean, apiErrors }`; `ghPr(repo, number, { cacheDir }) -> { state, mergedAt, files[], headRefName, title }` с кешем смерженных PR в `~/.ccfzf/stats/cache/gh-pr-<repo>-<n>.json`.
- `rounds` - число `up` с `questions: false` от исполнителя, за которыми до `mergedAt` следует `down` ему (дизайн, решение head 4).
- `fixPr` - смерженный в том же репо за 7 дней после `mergedAt` PR, у которого ветка или заголовок начинаются с `fix`, и хотя бы один общий файл.
- `escalated` - в `spawn-models.jsonl` позже есть запуск с тем же `cwd` и другой моделью.
- Знаменатель - исполнители (`role: executor`) из `spawn-models.jsonl` за период; без строки в `prs.jsonl` - в `noPr`.

- [ ] **Step 1: Тесты:** круги: отчёт → `down` → отчёт → `down` → мерж = 2; вопрос (`questions: true`) → ответ = 0; `down` после мержа не считается; fix-PR: `fix/...` через 3 дня с общим файлом - найден, через 8 дней - нет, без общего файла - нет; исполнитель без PR - в `noPr`; Loki недоступен - `cost: null`, код 0, предупреждение; `--by day|project|model`; повторный вызов не дёргает `gh` для смерженного PR (кеш).
- [ ] **Step 2:** FAIL. **Step 3:** Реализовать. **Step 4:** PASS; весь `tests/cli` и `pytest -q` зелёные. **Step 5:** Коммит; `docs/claude-wt.md`; PR 3.

---

## После мержа (head)

- История в живые журналы: `reviews-backfill.mjs`, `outcomes-backfill.mjs` (coord, после выкатки).
- Живая проверка: `claude-wt stats codex|review|spend|outcomes --since 2026-11-25` - цифры сходятся с ручным пересчётом по 2-3 строкам (head).
- `.workspace/skill-overrides.md` вольта home - раздел `## weekly-report`, блок «Эффективность»: эта неделя и прошлая по `stats decisions`, `stats spend --by role`, `stats codex`, `stats review`, `stats outcomes --by model`.
- head-session, «Выбор модели под задачу» - строка про новые отчёты.
