Дизайн проекта [[Метрики эффективности claude-wt]]. 2026-12-06, head `review-stats-head`. Код - ccfzf (`~/projects/shell/ccfzf`), кроме блока в weekly-report (вольт home).

## Зачем

Стас 06.12: квота codex конечна, а окупаемость `claude-wt review` не видна; считать все вызовы codex; «нужно собирать больше данных по эффективности». Сейчас считаются стоимость Claude (`stats cost`, 7 дней), решения (`stats decisions`) и выбор модели (`stats models`). Не считаются codex, исходы задач и стоимость старше 7 дней.

Успех: в `weekly-report` есть блок «Эффективность», по которому видно неделю к неделе - окупается ли ревью codex, сколько стоит PR на sonnet и на opus, сколько кругов доработки и fix-PR после мержа. По нему Стас решает, держать ли ревью и слово `codex` по умолчанию и как выбирать модели.

## Цели, не-цели, анти-цели

- Цели: (1) журнал прогонов `claude-wt review` и учёт всех вызовов codex с токенами и % квоты, история с 25.11; (2) стоимость Claude за любой период; (3) исходы задач по PR; отчёты командами CLI; блок в `weekly-report`.
- Не цели: Grafana (отдельная задача в `tasks-future.md`, после журналов; журналы должны легко агрегироваться по дням, как `claude_decisions`); отчёт в пикере и на доске; классификация причин возврата; учёт «исправлено / отклонено» по каждой находке codex.
- Анти-цели: метрика, которая зависит от того, не забыла ли модель вызвать команду; хуки, которые замедляют ход (ошибки журнала молчат, ход важнее); тексты сообщений, промптов и находок в журналах (только счётчики, id, пути, номера PR).

## Подходы

Сбор данных (Стас 06.12, 3a - смешанный):
- **a) Выбран.** Журнал пишется только там, где событие больше нигде не остаётся: вердикт `review`, связь «сессия → PR», переписка head ↔ ребёнок. Остальное отчёт считает из первоисточников: файлы codex, Loki, `gh`, транскрипты, `spawn-models.jsonl`. История восстанавливается из тех же источников.
- b) Всё в журналы, как `spawn-models`. Отвергнут: вдвое больше хуков, дубли данных codex и Loki.
- c) Без новых журналов. Отвергнут: теряются код выхода ревью и связь с PR (worktree удаляется после мержа), пересчёт медленный.

Возвраты после живой проверки (Стас 06.12, 4a):
- **a) Выбран.** Круги считаются автоматически: задание head или coord ребёнку после его отчёта и до мержа = круг доработки. Текст не классифицируется.
- b) Явная отметка `claude-wt outcome return`. Отвергнута: модель забывает вызов.
- c) Косвенно по коммитам после отчёта. Отвергнут как основной.

Стоимость Claude (решение head, 06.12): читать из Loki, а не писать свой журнал. Claude Code шлёт OTel-логи в стек claude-otel на pc-virt (`~/projects/docker/claude-otel`), Loki хранит их без срока с начала июля 2026; событие `api_request` несёт `cost_usd`, `session_id`, модель. Точный запрос - скилл claude-otel (`.claude/skills/claude-otel/SKILL.md`, «Money comes from Loki»). Отвергнуто: снимок из statusline-хука в свой журнал (дубль Loki, истории до выкатки нет), пересчёт по транскриптам с таблицей цен (приближение).

## Дизайн

Три части - три PR в ccfzf, в этом порядке; часть 3 опирается на 1 и 2. Журналы - в `~/.ccfzf/stats/`, одна строка JSON на событие, запись `O_APPEND`, сбой записи молчит (как `decisions.jsonl`, `spawn-models.jsonl`). `project` - basename основного репо, worktree склеиваются по `_worktree_at()` ccfzf (как в `stats models`). Время в журналах - ISO UTC, дни в отчётах - по местному времени (Europe/Belgrade), как в `stats decisions`.

### Часть 1. Codex и ревью

**Журнал ревью** `~/.ccfzf/stats/reviews.jsonl` - строку пишет сам `claude-wt review` (`cli/lib/commands/review.mjs`) на каждом прогоне, кроме ошибки аргументов до запуска codex. Поля: `at`, `durationMs`, `mode` (`branch` | `plan`), `sessionId` (вызывающий, `CLAUDE_CODE_SESSION_ID`), `cwd`, `project`, `branch`, `base`, `headSha`, `plan` (путь, для `--plan`), `model`, `effort`, `code` (0/1/2/127), `reason` для 2 (`limit` | `timeout` | `empty-diff` | `failed`), `critical`, `major`, `minor`, `marker` (был ли `NO ISSUES FOUND`), `codexSession` (id rollout-файла codex, если удалось найти), `backfill`.

**Учёт codex** - из rollout-файлов `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, без своего журнала. Из файла: `session_meta` (`originator`: `codex_exec` | `codex-tui`, `cwd`, время старта), последнее `token_count` (`total_token_usage`: input, cached, output, reasoning), `rate_limits` первого и последнего `token_count` (`primary` - окно 5 ч, `secondary` - неделя, `used_percent`), модель и effort из `turn_context`, время конца - последняя запись. Вид запуска:
- `review` - есть строка в `reviews.jsonl` с этим `codexSession`; для истории - промпт ревью (маркер `NO ISSUES FOUND` в первом пользовательском сообщении);
- `child` - id есть в `~/.ccfzf/codex-sessions.jsonl` (spawn `--agent codex` и `claude-wt agent codex`);
- `exec` - прочий `codex_exec` (codex:rescue и ручные);
- `tui` - прочий `codex-tui`.

Квота общая на аккаунт: параллельные сессии смешиваются, поэтому расход квоты запуска = разница `used_percent` конца и начала, в отчёте с пометкой «≈»; сброс окна посередине (процент упал) - расход неизвестен, не ноль.

**История с 25.11** - разовая команда (или флаг отчёта) по rollout-файлам: строки `reviews.jsonl` с `backfill: true`; вердикт - `parseFindings()` по последнему сообщению агента; `code` - 1 при CRITICAL/MAJOR, 0 при маркере или только MINOR, иначе 2. На 06.12 там 28 ревью, 8 exec, 20 tui.

**Отчёты:**
- `claude-wt stats codex [--since YYYY-MM-DD] [--by day|project|kind] [--json]` - запуски по видам, токены, расход квоты 5 ч и недели, длительность.
- `claude-wt stats review [--since] [--by day|project] [--json]` - прогоны: всего, доля с CRITICAL/MAJOR, сбоев (`code 2` по причинам, отдельно лимит), средняя длительность и расход квоты на прогон; круги на ветку (сколько прогонов до чистого или до PR); после части 3 - доля fix-PR после мержа у PR с ревью и без.

### Часть 2. Стоимость Claude из Loki

- Источник - Loki claude-otel, запрос `sum by (session_id) (sum_over_time({service_name="claude-code"} | event_name="api_request" | unwrap cost_usd [...]))` за период. Loki сейчас наружу не опубликован (только в docker-сети). Доступ - решение head: порт Loki на `127.0.0.1` pc-virt через yml проекта в ansible-server-config (скилл `ansible-project`), без секретов; запасной путь - прокси датасорса Grafana. Адрес - настройка ccfzf, без хардкода.
- `claude-wt stats cost` берёт деньги из Loki: пропадает `≥` из-за чистки `status.json`, сумма дерева head за любой `--since`. Нет Loki - как сейчас, по `status.json`, с предупреждением.
- Новый отчёт `claude-wt stats spend [--since] [--by day|project|model|role] [--json]`: деньги Claude по разрезам. `role` - из `spawn-models.jsonl` (head, coord, executor; сессии вне журнала - `other`).
- Свой журнал стоимости не пишется.

### Часть 3. Исходы задач по PR

**Журнал PR** `~/.ccfzf/stats/prs.jsonl` - хук PostToolUse Bash в `wt-progress.sh`: команда содержит `gh pr create`, в выводе ссылка на PR GitHub → строка `at`, `sessionId`, `headId`, `project`, `cwd`, `branch`, `repo`, `number`, `url`. Отсекать встроенными проверками bash, тяжёлое - в отдельный скрипт, как `decisions.py`.

**Журнал переписки** `~/.ccfzf/stats/messages.jsonl` - хук PostToolUse `SendMessage` (тот же путь, что у `decisions.py up`): отправитель и адресат - пара head ↔ ребёнок по `~/.ccfzf/children/*.json` → строка `at`, `fromId`, `toId`, `dir` (`down` - head ребёнку, `up` - ребёнок head). Текст не пишется. Сообщения вне пар head ↔ ребёнок не пишутся.

**История с 01.12** - из транскриптов `~/.claude/projects/**`: вызовы `gh pr create` с ссылкой в результате и вызовы `SendMessage`, с `backfill: true`.

**Отчёт** `claude-wt stats outcomes [--since] [--by day|project|model] [--json]`, строка на смерженный PR и итоги:
- исполнитель (сессия из `prs.jsonl`), его модель, `--no-advisor`, effort (`spawn-models.jsonl`);
- время: spawn исполнителя → PR открыт → мерж (`gh`, `mergedAt`);
- стоимость: исполнитель и его потомки, из Loki (часть 2);
- круги доработки: `down` исполнителю после его первого `up` и до мержа;
- ревью: прогонов по ветке, худшая severity (часть 1);
- fix-PR: смерженный PR в том же репо за 7 дней после мержа, ветка или заголовок начинается с `fix`, задевает хотя бы один файл исходного PR;
- эскалация: в `spawn-models.jsonl` позже есть запуск с тем же `cwd` и другой моделью;
- простои: записи `API Error` в транскрипте исполнителя.
Итоги: медиана времени до мержа, стоимость PR и круги по моделям, доля fix-PR с ревью и без. Ответы `gh` по смерженным PR кешировать в `~/.ccfzf/stats/cache/` (они не меняются).

### Блок в weekly-report

После мержа всех трёх частей head добавляет в `.workspace/skill-overrides.md` раздел `## weekly-report` (weekly-report - базовый скилл, копию не править): блок «Эффективность» - сводка `stats decisions`, `stats spend`, `stats codex`, `stats review`, `stats outcomes` за неделю и прошлую неделю для сравнения. Строка про отчёты - в head-session, раздел «Выбор модели под задачу», рядом со `stats models` и `stats decisions`.

## Ограничения

- Стиль ccfzf: хуки - `python3 -I`, ошибки молчат; тесты - pytest и `node --test` в стиле репо, на копиях каталогов, а не живых `~/.ccfzf` и `~/.codex`; доки - `docs/claude-wt.md`, `docs/hooks.md`.
- Порядок ccfzf: PR на часть, ок Стаса одним разом в конце, мерж и выкатка (main на pc-virt), история - в живые журналы после мержа. Порт Loki - выкатка claude-otel тем же оком.
- Codex на лимите (exit 2) - ревью не было, не «чисто»; в журнале `reason: limit`.

## Решения head после проверки дизайна (06.12)

Проверяющий субагент задал пять вопросов, head решил их сам:
1. **Работа без PR** (вольт, `coord-eval`, коммиты прямо в main). В `stats outcomes` знаменатель - исполнители из `spawn-models.jsonl`. Отдельная строка «без PR» с числом исполнителей и их стоимостью, метрики PR считаются только по PR.
2. **Порт Loki.** Порт `127.0.0.1:33100` на pc-virt через yml проекта claude-otel (ansible-server-config, скилл `ansible-project`). Это отдельный исполнитель внутри проекта, выкатка тем же оком Стаса в конце. URL по умолчанию - `http://127.0.0.1:33100`, задаётся настройкой ccfzf. Часть 2 мержится с тестами на фальшивом Loki, живая проверка - после выкатки порта.
3. **Глубина дерева.** Дерево head ↔ дети строится из `spawn-models.jsonl` (`headId`, с 01.12) и `~/.ccfzf/children/*.json` (с 11.11, не чистятся). Раньше этой даты - стоимость только по сессиям, без дерева. `claude --resume` сохраняет `session_id`, сессия с новым id (fork) - отдельная сессия, это норма.
4. **Круги доработки.** Круг - отчёт ребёнка (`up` без пронумерованных вопросов, их уже распознаёт `decisions.py up`), за которым до мержа следует `down`. Пары «вопрос - ответ» кругом не считаются. Сообщения, напечатанные из пикера или окна мимо `SendMessage`, не видны - принято (подход 4a: шум допустим). В журнал `messages.jsonl` добавляется поле `questions` (bool) у `up`.
5. **Хосты.** Считается только pc-virt, где живут ccfzf, сессии claude-wt и codex-дети. Запуски codex на nb и Mac - позже, отдельной задачей. `originator: codex_cli_rs` относится к виду `tui`.

## Оставлено исполнителю

- Точные имена полей и вид таблиц отчётов - по образцу `stats models` / `stats decisions`.
- Как найти rollout-файл прогона `review` (вывод codex, время старта и `cwd`).
- Правило «задевает тот же файл» для fix-PR и как отличать `fix` (ветка, заголовок, conventional commit).
- Склейка кругов, если у исполнителя несколько PR.
