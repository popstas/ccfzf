> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** под строкой живой сессии Claude Code в пикере показать её субагентов текущего хода: описание, статус, модель и оценку денег.

**Architecture:** ccfzf при `--state` находит субагентов живой Claude-сессии в `<sid>/subagents/agent-*.meta.json`, считает их деньги по токенам транскрипта и встроенной таблице цен (без сети, с памяткой по размеру файла) и кладёт вложенным полем `subagents` в запись родителя. Хук `wt-progress.sh` пишет новое поле `humanAt` (последний промпт человека или своего head), от которого считается «текущий ход». Пикер рисует субагентов строками сразу под родителем: они только для информации, клик ведёт в окно родителя.

**Tech Stack:** ccfzf - bash + встроенный python3 (stdlib), jq в хуке, pytest. ccfzf-picker - vanilla JS (UMD-модули `frontend-src/`, `sessions.html`), `npm test` (`node --test`), Tauri.

**Spec:** [[Субагенты в пикере - дизайн]] (нота проекта - [[Субагенты в пикере - head]]). Исполнитель читает дизайн целиком: план спорит от него.

## Global Constraints

- Поле `subagents` - только вложенное, только в записи живой Claude-сессии ответа `--state`. Нет его в дампе (`DUMP_KEEP`), в строках codex и agy, и субагенты нигде не становятся записями верхнего уровня (анти-цель 1).
- Деньги субагента не входят ни в одну сумму: `agent.costUsd`, `treeCostUsd`, `tree_cost`, `claude-wt stats cost`, суммы и сортировка пикера не меняются (анти-цель 2).
- В пути `--state` нет сети (Loki и прочее). Транскрипты субагентов читаются с памяткой по (путь, размер), дочитыванием с прежнего места; законченные замораживаются (анти-цель 3).
- `turnFrom` хука не меняется ни для одного вида промпта; `[Subagent hand-back]` остаётся `human`. Новое поле - `humanAt` (решение исполнителя по дизайну: имя поля оставлено исполнителю).
- Точность денег субагента ±$1; знак в пикере `≈$4.48` (два знака).
- Пикер: запись в DOM только через `syncList`/`planListSync`; строки субагентов не входят в `rows` (стрелки, хоткеи, действия, подсветка их не видят); всё видимое человеку - по-английски, комментарии и имена тестов - по-русски.
- ccfzf: только stdlib; README и `docs/` - по-английски, комментарии, AGENTS-правки и коммиты - по-русски, conventional commits. Правка - в git worktree, не в основном checkout (он живой).
- Поля `--state` держать в синхроне с `docs/state.md`, поля хука - с таблицей `docs/hooks.md`; правило пикера - в `docs/rules/list-rows.md` со счётом в указателе AGENTS.md.
- windows11-manager не трогается. Выкатка - по скиллу claude-wt: тесты → пуш ветки → выкатка ветки → живая проверка → мерж (мерж и выкатка master - по команде head).

## Review Focus

1. Долгая сессия, где субагентов за день десятки: видны только начатые после последнего промпта человека или head; без известного начала хода - только работающие. Тест - Task 3 `test_only_the_current_turn_is_visible`, `test_without_an_anchor_only_active_are_visible`.
2. Транскрипт субагента дописывается посреди строки в момент опроса: недописанная строка не роняет разбор и не считается дважды. Тест - Task 2 `test_a_half_written_line_waits_for_its_newline`.
3. Битый `meta.json`, meta без `.jsonl` рядом, пустой `.jsonl`: пропадает только этот субагент, `--state` отвечает. Тест - Task 3 `test_broken_meta_or_missing_transcript_costs_only_that_subagent`.
4. Файл транскрипта подменён целиком (размер уменьшился: сжатие, восстановление): разбор начинается заново, а не с середины чужого файла. Тест - Task 2 `test_a_shrunk_file_is_parsed_from_the_start`.
5. Родитель с двумя окнами (две карточки одной сессии): строки субагентов один раз, после последней карточки, до детей дерева. Тест - Task 7 `строки субагентов идут один раз после последней карточки родителя`.

## Таблица цен (выведена 16.12.2026 из Loki)

Источник: `http://127.0.0.1:33100`, события `{service_name="claude-code"} | event_name="api_request"` за 72 часа, у каждого токены (`input_tokens`, `output_tokens`, `cache_creation_5m_tokens`, `cache_creation_1h_tokens`, `cache_read_tokens`) и `cost_usd`. Цена выведена по запросам без кеша и проверена на всех: у opus (3000 запросов) и sonnet (2753) совпадение с `cost_usd` до 1% у 99,4%, расхождения - только запросы с вызовом advisor. Единица - доллар за миллион токенов; токены × цена = микродоллары.

| `message.model` | input | output | кеш 5m | кеш 1h | чтение кеша |
|---|---|---|---|---|---|
| `claude-opus-5-5` | 4 | 20 | 5 | 8 | 0.20 |
| `claude-sonnet-5-5` | 2 | 10 | 2.5 | 4 | 0.10 |
| `claude-haiku-5-5` | 0.1 | 0.5 | 0.125 | 0.2 (не встречалось) | 0.01 |
| `claude-fable-5-2` | 8 | 40 | 10 (допущение) | 16 (допущение) | 0.40 (допущение) |

- Haiku: запрос с контекстом (input + запись кеша + чтение кеша) больше 100 000 токенов стоит ×5 (51 запрос из 51 выше 100 059, ни одного ниже 98 663).
- Веб-поиск: $0.01 за запрос (`usage.server_tool_use.web_search_requests`).
- Advisor: итерации `usage.iterations[]` с `type` не `message` (сейчас `advisor_message`, `model: claude-fable-5-2`) в верхний `usage` не входят, но оплачены отдельно; в Loki их цена сидит в `cost_usd` запроса родителя. Цена fable выведена по 11 таким запросам (сверка итераций из транскриптов с остатком `cost_usd`): input 8, output 40, точность ~1%. Без advisor субагент `a5210e11e47914834` недосчитался бы $1.47 - больше допуска.
- Сверка с опорными цифрами дизайна (транскрипты `e193c9d2`): `a5210e11e47914834` 4.188 (Loki opus 4.19), `a99b2f47579889e85` 4.669 (4.67), `aaf06bb6c8114725d` 1.894 (1.89). Остаток до суммы Loki по агенту (+0.28, +0.15, +0.20) - haiku-вызовы WebFetch, которых в транскрипте субагента нет; в ±$1 укладывается. Сумма трёх 10.75 ≤ 13.71.

---

## Часть 1. ccfzf (`~/projects/shell/ccfzf`)

### Task 1: Хук пишет `humanAt`, запись агента его отдаёт

**Files:**
- Modify: `hooks/wt-progress.sh` (снимок `load_snap` ~строка 600, расчёт `turn_at` ~755, запись jq ~1100-1140, рядом с `turn_origin` ~1500 - новая функция)
- Modify: `ccfzf` (`agent_of`, словарь `out` ~строка 1196)
- Modify: `docs/hooks.md` (таблица полей `state.json`), `docs/state.md` (абзац про `agent`)
- Test: `tests/test_human_at_hook.py` (новый), `tests/test_agent_of.py`

**Interfaces:**
- Produces: `<sid>.state.json` поле `humanAt` - целые секунды эпохи последнего промпта с `turn_origin` `human` или `head`, кроме hand-back; 0 - неизвестно. В ответе `--state`: `agent.humanAt` (ноль выбрасывает `state_agent`).

- [ ] **Step 0: Рабочее место.** `git worktree add ../ccfzf-subagents -b feat/subagents` из `~/projects/shell/ccfzf`; скопировать дизайн в `docs/superpowers/specs/2026-12-16-subagents-in-picker-design.md`, этот план - в `docs/superpowers/plans/2026-12-16-subagents-in-picker.md`; коммит `docs: дизайн и план субагентов в пикере`.

- [ ] **Step 1: Падающие тесты** в `tests/test_human_at_hook.py` поверх `World`, `peer`, `HEAD_PID`, `OTHER_PID`, `CHILD_PID`, `IDLE_NOTICE` из `test_quiet_hook.py`. Помощник `preset(w)` пишет `state.json` `{"sessionId": SID, "state": "idle", "turnFrom": "human", "turnAt": 100, "humanAt": 100}`.

```python
HANDBACK = ('Another Claude session sent a message:\n<agent-message from="a5210e11e47914834">\n'
            '[Subagent hand-back] The text below is the final report of a subagent\n</agent-message>')
BARE_HANDBACK = '[Subagent hand-back] The text below is the final report of a subagent'

def test_a_human_prompt_sets_human_at():          # start("сделай X"): humanAt > 100 и == turnAt
def test_a_head_message_sets_human_at():          # start(peer(HEAD_PID)): humanAt > 100, turnFrom == "head"
def test_a_hand_back_keeps_human_at_and_stays_human():
    # для HANDBACK и BARE_HANDBACK: humanAt == 100, turnFrom == "human" (как раньше)
def test_wrappers_notices_peers_and_children_keep_human_at():
    # "<task-notification>…</task-notification>", IDLE_NOTICE, peer(OTHER_PID), peer(CHILD_PID),
    # start("отчёт", agent_id="a1"), пустой prompt: humanAt == 100 после каждого
def test_human_at_survives_tool_events_and_stop():
    # после start("сделай X"): tool-start / tool-done / stop переносят то же значение
```

В `tests/test_agent_of.py`: `test_agent_of_reads_human_at` - `state.json` с `humanAt: 1797410000` → `agent_of(...)["humanAt"] == 1797410000`; без поля - 0.

- [ ] **Step 2: Прогнать - падают.** `.venv/bin/python -m pytest tests/test_human_at_hook.py tests/test_agent_of.py -v` → FAIL (`KeyError: 'humanAt'`).

- [ ] **Step 3: Хук.** Функция `is_handback` рядом с `turn_origin`: `in_prompt` без ведущих пробелов начинается с `[Subagent hand-back]` или с `Another Claude session sent a message:` (тот же список, что `SERVICE_PREFIXES` в `cli/lib/advisor-usage.mjs`). В `load_snap` - `s_human_at r '.humanAt // 0' 0`. Рядом с `turn_at`: на `start` с непустым `raw_prompt`, `${TURN_ORIGIN:-$(turn_origin)}` ∈ {`human`, `head`} (сырое происхождение, не понижённое `turn_from`) и не `is_handback` → `human_at="$now"`; иначе - из снимка, нечисло → 0. В jq - `--argjson human_at` и `humanAt: $human_at`. `turn_origin`, `turn_from` и `turn_at` не трогать.

- [ ] **Step 4: `agent_of`.** В `out` - `"humanAt": num(state.get("humanAt"))` с комментарием, чем он отличается от `turnAt` (hand-back и обёртки его не двигают; источник только хук, у записи из хвоста ключа нет).

- [ ] **Step 5: Документация.** `docs/hooks.md` - строка `humanAt` в таблице `state.json`; `docs/state.md` - одна фраза про `agent.humanAt` (зачем: начало хода для `subagents`).

- [ ] **Step 6: Прогнать файл и весь pytest.** `.venv/bin/python -m pytest -n auto --dist loadfile tests` → PASS, включая `test_quiet_hook.py` и `test_hook_contract*.py` без правок.

- [ ] **Step 7: Коммит** `feat(hooks): humanAt - время последнего промпта человека или head`.

### Task 2: Деньги субагента по таблице цен

**Files:**
- Modify: `ccfzf` (python-блок, новый раздел после `tree_cost`/`put_tree_cost`)
- Test: `tests/test_subagent_cost.py` (новый)

**Interfaces:**
- Consumes: `model_family` не нужен - ключ таблицы полный id.
- Produces:
  - `SUBAGENT_PRICES: dict[str, tuple[float, float, float, float, float]]` - таблица выше, порядок (input, output, кеш 5m, кеш 1h, чтение); комментарий с датой 16.12.2026, источником и допущениями fable.
  - `SUBAGENT_HAIKU_LONG = 100_000`, `SUBAGENT_WEB_SEARCH_MICROS = 10_000`.
  - `usage_micros(usage: dict, model: str) -> int | None` - None, если модели (без хвоста `[1m]`) нет в таблице.
  - `message_micros(message: dict) -> int | None` - верхний `usage` по `message.model` плюс каждая итерация `usage.iterations[]` с `type != "message"` по её `model`; None, если хоть одна часть без цены.
  - `subagent_cost(path: str, old: dict, size: int) -> dict` - запись памятки `{"size", "offset", "micros", "pendingId", "pendingMicros", "pendingIters", "unknown", "model"}`; итог денег - `micros + pendingMicros`, `unknown` - встречалась модель без цены, `model` - `message.model` последнего ответа.

- [ ] **Step 1: Падающие тесты.** Транскрипты пишет `harness.write_jsonl`; строка ответа - `{"type": "assistant", "message": {"id", "model", "usage"}}`.

```python
REF = {  # суммы токенов транскриптов e193c9d2 (16.12) и их итерации advisor
    "a5210e11e47914834": ((130, 30509, 159978, 0, 6528797), (144303, 7928), 4.19, 4.47),
    "a99b2f47579889e85": ((156, 38323, 160983, 0, 7781427), (145106, 9487), 4.67, 4.82),
    "aaf06bb6c8114725d": ((112, 21459, 117896, 0, 4372396), None,           1.89, 2.09),
}
def test_cost_matches_the_loki_reference():
    # по агенту: одно сообщение opus с этими токенами (+ итерация advisor_message claude-fable-5-2)
    # abs(usd - opus_loki) < 0.02 и abs(usd - all_loki) <= 1.0; сумма трёх <= 13.71
def test_each_message_id_counts_once_and_the_longest_iterations_win():
    # три строки одного id подряд, у последней добавлена итерация advisor: деньги = одна реплика с advisor
def test_cache_creation_without_the_split_is_priced_as_5m():
def test_haiku_over_100k_context_costs_five_times():
    # input+кеш 100_001 → ×5, 99_999 → ×1
def test_web_search_costs_a_cent():
def test_an_unknown_model_sets_unknown():
    # model "claude-nova-9": unknown True, остальные реплики посчитаны
def test_parsing_resumes_from_the_offset():
    # второй вызов с той же длиной возвращает old без чтения (read подменён и считает вызовы);
    # после дописи читается только хвост: offset прошлого вызова - начало чтения
def test_a_half_written_line_waits_for_its_newline():
    # файл кончается строкой без \n: она не посчитана, offset перед ней; после дописи \n - посчитана один раз
def test_a_shrunk_file_is_parsed_from_the_start():
    # size < old["size"] → micros с нуля
```

- [ ] **Step 2: Прогнать - падают.** `.venv/bin/python -m pytest tests/test_subagent_cost.py -v` → FAIL (`NameError`).

- [ ] **Step 3: Реализация.** `usage_micros`: кеш 5m/1h - из `usage.cache_creation.ephemeral_5m_input_tokens`/`ephemeral_1h_input_tokens`, без `cache_creation` вся `cache_creation_input_tokens` идёт по цене 5m; множитель haiku - по префиксу `claude-haiku-` и порогу; плюс `web_search_requests × SUBAGENT_WEB_SEARCH_MICROS`; `int(round(...))`. Мусор в полях - 0 (`num`). `subagent_cost` - алгоритм дочитывания:

```text
если old.size == size: вернуть old
если size < old.size или old пуст: начать с нуля (offset 0, все суммы 0)
читать байты [offset, size), обработать только до последнего b"\n"; offset += длина обработанного
для строки: json-разбор только если в ней есть b'"assistant"'; иначе пропуск; порченая - пропуск
  id = message.id; m = message_micros(message); iters = len(usage.iterations or [])
  если id == pendingId: если iters >= pendingIters - заменить pendingMicros/pendingIters
  иначе: micros += pendingMicros; pendingId, pendingMicros, pendingIters = id, m, iters
  m is None → unknown = True и вклад 0; model = message.model
```

Повторы одного id в транскрипте идут подряд (проверено 16.12 на 194 репликах трёх субагентов); не подряд - посчитается дважды, это в пределах допуска не встречалось.

- [ ] **Step 4: Прогнать - проходят.** Тот же pytest → PASS.

- [ ] **Step 5: Коммит** `feat(state): деньги субагента по таблице цен из Loki`.

### Task 3: Список субагентов, статус и видимость

**Files:**
- Modify: `ccfzf` (тот же раздел)
- Test: `tests/test_subagents.py` (новый)

**Interfaces:**
- Consumes: `subagent_cost`, `usage_micros` (Task 2); `stamp_of` (время строки), `num`, `_empty`.
- Produces:
  - `subagent_ends(parent_path: str, old: dict, size: int) -> dict` - памятка `{"size", "offset", "ends": {agentId: status}}`, дочитывание как в Task 2.
  - `subagents_of(transcript: str, anchor: float, parent_model: str, cache: dict, facts: dict) -> list[dict]` - субагенты для ответа, по `startedAt` по возрастанию. Памятка: читает `cache["subagents"]` и `cache["subagent-ends"]`, пишет `facts["subagents"][<путь .jsonl>]` и `facts["subagent-ends"][transcript]` (тот же приём, что `parent-ids` в `child_edges`).
  - Запись (пустые значения выброшены):

```json
{"id": "a5210e11e47914834", "description": "Media check A",
 "agentType": "general-purpose", "model": "claude-opus-5-5", "state": "done",
 "status": "failed", "startedAt": 1797410856, "endedAt": 1797412838, "costUsd": 4.19}
```

  `state` - `active` или `done`; `status` - конечный статус из транскрипта родителя, только если он не `completed`; `endedAt` - целый mtime `.jsonl` у `done`; `costUsd` - доллары с центами, нет ключа при `unknown` или нуле.

- [ ] **Step 1: Падающие тесты.** Фикстура `make_session(tmp, subs)`: `<tmp>/proj/<sid>.jsonl` (родитель) и `<tmp>/proj/<sid>/subagents/agent-<id>.{jsonl,meta.json}`; meta как у живых: `agentType`, `description`, `toolUseId`, `spawnDepth`, `requestShape`, `model`, `finished`.

```python
def test_meta_finished_means_done():
def test_a_task_notification_ends_a_background_subagent():
    # и user-записью, и вложением queued_command: "<task-notification>\n<task-id>ID</task-id>\n…<status>completed</status>"
    # статус "failed" → state "done", status "failed"; "completed" → ключа status нет
def test_a_tool_result_ends_a_foreground_subagent():
    # user-запись с toolUseResult {"status": "completed", "agentId": ID} → done;
    # toolUseResult {"status": "async_launched", "agentId": ID} → active
def test_only_the_current_turn_is_visible():
    # startedAt (timestamp первой строки .jsonl) < anchor - нет в списке; >= anchor - есть; порядок по startedAt
def test_without_an_anchor_only_active_are_visible():   # anchor 0
def test_the_transcript_model_wins_and_inherit_takes_the_parent():
    # meta "opus", в транскрипте claude-sonnet-5-5 → model "claude-sonnet-5-5";
    # meta "inherit" без ответов → parent_model
def test_an_unknown_model_keeps_the_row_without_cost():
def test_broken_meta_or_missing_transcript_costs_only_that_subagent():
    # битый JSON в одном meta, meta без .jsonl, пустой .jsonl: остальные субагенты на месте, исключений нет
def test_a_finished_subagent_is_frozen():
    # второй вызов при том же размере не читает .jsonl (subagent_cost подменён и считает вызовы)
def test_no_network_is_touched(monkeypatch):
    # socket.socket.connect подменён на raise; subagents_of отвечает
def test_memo_goes_to_facts_and_invisible_ones_keep_only_meta():
    # facts["subagents"][path] есть у всех субагентов живой сессии; у невидимых нет "micros"
```

- [ ] **Step 2: Прогнать - падают.** `.venv/bin/python -m pytest tests/test_subagents.py -v` → FAIL.

- [ ] **Step 3: `subagent_ends`.** Строка с `b"<task-notification>"` → регулярка по сырым байтам `<task-id>([A-Za-z0-9]+)</task-id>` и `<status>([a-z_]+)</status>` (запись user и вложение `queued_command` ловятся одинаково). Строка с `b'"toolUseResult"'` и `b'"agentId"'` → json-разбор, `toolUseResult.agentId` со `status` не `async_launched` → `ends[agentId] = status`. Прочие строки не разбираются.

- [ ] **Step 4: `subagents_of`.** Каталог - `transcript[:-6] + "/subagents"`, только прямые `agent-<id>.meta.json` (глубже не смотреть: в 448 meta с 01.12 вложенных каталогов нет; `spawnDepth > 1` лежат тут же - плоско). Порядок шагов, чтобы невидимые ничего не стоили: meta (перечитать при смене mtime) → `startedAt` первой строки `.jsonl` (запомнить навсегда) → отбор: `startedAt >= anchor`, а при `anchor == 0` - только не `done` по meta → `subagent_ends` родителя один раз на сессию, если видимые есть → деньги: `done` и размер прежний - из памятки, иначе `subagent_cost`. `model`: из памятки разбора, иначе `meta.model`, `inherit` → `parent_model`. Любая ошибка одного субагента (OSError, ValueError, не словарь) - пропуск только его.

- [ ] **Step 5: Прогнать - проходят.** `.venv/bin/python -m pytest tests/test_subagents.py tests/test_subagent_cost.py -v` → PASS.

- [ ] **Step 6: Коммит** `feat(state): субагенты сессии - список, статус, видимость текущего хода`.

### Task 4: Поле `subagents` в ответе `--state`

**Files:**
- Modify: `ccfzf` (цикл режима `state` ~строка 7097-7210)
- Modify: `docs/state.md` (перечень полей записи и абзац `subagents`), `docs/dumps.md` (одна строка: дамп поле не несёт)
- Test: `tests/test_subagents_state.py` (новый, сквозной, по образцу `tests/test_window_keeps_dump.py` и `run_state`/`run_dump` из `tests/test_state_mode.py`)

**Interfaces:**
- Consumes: `subagents_of` (Task 3), `agent.humanAt` (Task 1).
- Produces: запись сессии `--state` с `"subagents": [...]` в формате Task 3 - только `live`, только строки Claude (цикл `sessions`, не `codex_rows`/`agy_rows`), только при непустом списке. Этот формат читает Task 6.

- [ ] **Step 1: Падающий сквозной тест.** Подставной HOME: родитель с репликой человека в `T`, два субагента (начат в `T+10` - виден; в `T-100` - нет), живость - через запись окна в `CCFZF_WINDOWS_FILE` (как в `test_window_keeps_dump.py`); вторая сессия без окна с тем же каталогом субагентов.

```python
def test_a_live_session_carries_its_current_subagents():
    # run_state: у живой subagents == [одна запись], id и description из meta, state "active"
def test_a_closed_session_and_the_dump_carry_no_subagents():
    # у закрытой ключа нет; run_dump: ни у одной записи дампа ключа "subagents" нет
def test_subagents_change_the_fingerprint():
    # дописали ответ субагенту (деньги выросли) → fingerprint другой
def test_the_python_block_alone_answers_with_subagents():
    # run_block(--state) - дорога Windows: поле то же
```

- [ ] **Step 2: Прогнать - падают.** `.venv/bin/python -m pytest tests/test_subagents_state.py -v` → FAIL.

- [ ] **Step 3: Проводка.** В цикле после `hook = agent_of(...)`: при `sid in live` и `fresh_title is None` - `anchor = (hook or {}).get("humanAt") or (hook or {}).get("turnAt") or 0`, `parent_model = (hook or {}).get("model", "")`, в запись `"subagents": subagents_of(path, anchor, parent_model, cache, facts)`; комментарий - почему вложенное (анти-цель 1) и почему только живые. `state_record` пустой список выбросит сам; `DUMP_KEEP` не трогать; `put_tree_cost`/`session_cost` не трогать.

- [ ] **Step 4: Документация.** `docs/state.md`: `subagents` в перечне полей записи и абзац - источник (`<sid>/subagents/*.meta.json`), видимость (`agent.humanAt`, иначе `agent.turnAt`, без них - только работающие), статус (`finished` в meta, `<task-notification>`, `toolUseResult`), деньги (таблица цен с датой, ±$1, не входят ни в какие суммы), памятка в facts (`subagents`, `subagent-ends`), сети нет. `docs/dumps.md`: дамп поле не несёт.

- [ ] **Step 5: Весь набор и время.** `.venv/bin/python -m pytest -n auto --dist loadfile tests` и `node --test 'tests/cli/**/*.test.mjs'` → PASS. Время ответа на живой машине из worktree: `for i in 1 2 3; do /usr/bin/time -f %e ./ccfzf --state >/dev/null; done` против того же из основного checkout - прибавка не больше 20 мс (сейчас ~0.36 с).

- [ ] **Step 6: Коммит** `feat(state): поле subagents у живой сессии Claude`.

### Task 5: Деплой ccfzf (`pc-virt:ccfzf`)

Правка только в ccfzf и хуке: до Windows и мака сама не едет, пикер читает `--state` с pc-virt по ssh. Скрипта нет: основной checkout - живой агрегатор и хуки всех сессий.

- [ ] **Step 1:** весь pytest и `node --test` зелёные (Task 4, Step 5); `git push -u origin feat/subagents`.
- [ ] **Step 2:** `git -C ~/projects/shell/ccfzf status` чистый и других сессий с этим cwd нет → `claude-wt deploy claim --target pc-virt:ccfzf --branch feat/subagents` (отказ с держателем - `--wait` фоном) → `git -C ~/projects/shell/ccfzf checkout feat/subagents`.
- [ ] **Step 3: Живая проверка.** В отдельной сессии Claude Code запустить два фоновых субагента (Agent, `run_in_background`, разные описания) и следить `ccfzf --state | jq '.sessions[] | select(.id=="<sid>") | .subagents'`:
  - два элемента `active` с описаниями, после конца - `done` и `costUsd`;
  - `~/.claude/claude-wt/<sid>.state.json` после возврата субагентов: `turnFrom` `human` (как раньше), `humanAt` не сдвинулся;
  - `costUsd` каждого против Loki: `sum by (agent_id) (sum_over_time({service_name="claude-code"} | event_name="api_request" | session_id="<sid>" | unwrap cost_usd [3h]))` - разница ≤ $1;
  - новый промпт человека в той сессии → поле пропало;
  - `jq '.sessions[] | select(has("subagents"))' ~/.ccfzf.sessions.json` - пусто (дамп для windows11-manager и HA без поля);
  - время `ccfzf --state` - как в Task 4, Step 5.
- [ ] **Step 4:** `claude-wt deploy check --target pc-virt:ccfzf --branch feat/subagents` (при `headVerified: false` сверить `git rev-parse HEAD` руками).
- [ ] **Step 5: Мерж и выкатка master - по команде head.** После мержа: `git -C ~/projects/shell/ccfzf checkout main && git pull --ff-only` → `claude-wt deploy release --target pc-virt:ccfzf`.

---

## Часть 2. ccfzf-picker (`~/projects/js/ccfzf-picker`)

Работает с веткой ccfzf, выкаченной на pc-virt (Task 5, Step 2); мержа ccfzf не ждёт.

### Task 6: Строка субагента - данные и разметка

**Files:**
- Modify: `frontend-src/session-list.js` (поле строки), `frontend-src/session-glyph.js` (разметка)
- Test: `test/session-list.test.js`, `test/session-glyph.test.js`

**Interfaces:**
- Consumes: формат записи субагента из Task 3/4 (`id`, `description`, `agentType`, `model`, `state`, `status`, `startedAt`, `endedAt`, `costUsd`).
- Produces:
  - строка `buildSessionList` получает `subagents: Array<{id, description, agentType, model, state, status, costUsd}>` - всегда массив (у старого агрегатора и закрытой сессии `[]`), элементы без строкового `id` отброшены, поля просеяны по типу (пишет чужой репозиторий).
  - `subagentModelShort(model: string) -> string` - `claude-opus-5-5` → `opus`, `opus` → `opus`, пусто → `''`.
  - `visibleSubagents(list: Array, max = 8) -> {shown: Array, more: number}` - последние `max` по порядку агрегатора, `more` - сколько старших скрыто.
  - `subagentRowHtml(sub: object, opts: {parentIndex: number, depth: number, showCost: boolean}) -> string` и `subagentMoreHtml(more: number, opts) -> string`.

- [ ] **Step 0: Рабочее место.** Ветка `feat/subagent-rows` (worktree рядом); дизайн и план - в `docs/superpowers/specs/2026-12-16-subagents-in-picker-design.md` и `docs/superpowers/plans/2026-12-16-subagents-in-picker.md`; коммит `docs: дизайн и план субагентов в пикере`.

- [ ] **Step 1: Падающие тесты.**

```js
// session-list.test.js
test('субагенты доезжают до строки и просеиваются по типу', ...);
//   subagents: [{id:'a1', description:'X', state:'active', costUsd: 4.48}, {description:'без id'}, 'мусор']
//   → строка.subagents — один элемент a1; без поля в ответе — []
// session-glyph.test.js
test('модель субагента коротко', ...);            // claude-opus-5-5 → opus, opus → opus, '' → ''
test('видны последние восемь, остальное счётом', ...);  // 11 → shown 8 (последние), more 3
test('строка субагента: описание, модель, деньги со знаком ≈', ...);
//   html содержит 'class="subagent-row running"', 'data-index="5"', описание экранировано,
//   '<span class="sub-model">opus</span>', '≈$4.48'; margin-left = (depth+1)*INDENT_PX
test('законченный субагент приглушён и называет не-completed статус', ...);
//   state done → класс 'subagent-row done'; status 'failed' → текст 'failed'
test('без денег и с выключенной стоимостью числа нет', ...);  // costUsd нет или showCost false → нет '≈$'
test('строка «ещё N» ведёт в родителя', ...);       // subagentMoreHtml(3, {parentIndex:5,...}) → '+3 more', data-index="5"
```

- [ ] **Step 2: Прогнать - падают.** `npm test` → FAIL.

- [ ] **Step 3: Реализация.** `session-list.js` - поле `subagents` рядом с `leaf`/`headId`, с комментарием (вложенное поле `--state`, только у живых). `session-glyph.js` - четыре функции; класс строки `subagent-row` плюс `running`/`done` (а не `row`: `paint()` подсвечивает `.row` по номеру позиции); `data-index` - номер родителя; глиф `↳`; `title`: `Subagent · <agentType> · <model> · running|done · ≈$N (estimate from token prices)`; деньги `≈$` + `toFixed(2)`. Экспорт - в общий `return` модуля.

- [ ] **Step 4: Прогнать - проходят.** `npm test` → PASS.

- [ ] **Step 5: Коммит** `feat: строка субагента - данные и разметка`.

### Task 7: Строки субагентов в списке

**Files:**
- Modify: `sessions.html` (`itemsOfSection`, новая страничная функция `subagentItems`, обработчик `click` ~строка 6215, стили рядом с `.row.tree-child`)
- Modify: `docs/rules/list-rows.md` (новое правило), `AGENTS.md` (счёт правил строк 27 → 28 в указателе)
- Test: `test/row-contract.test.js`

**Interfaces:**
- Consumes: `row.subagents`, `visibleSubagents`, `subagentRowHtml`, `subagentMoreHtml` (Task 6); `INDENT_PX` и `treeDepth` (`session-tree.js`).
- Produces: `function subagentItems(session, index, depth)` в `sessions.html` → `{key, html}[]`; ключи `sa:<rowKey родителя>:<id>` и `sa:<rowKey родителя>:more`.

- [ ] **Step 1: Падающие тесты** в `row-contract.test.js` через `renderSessionRows` (в её `pageFunctions` добавить `'subagentItems(session, index, depth)'`, в `ctx` - функции Task 6 из `Glyph`).

```js
test('строки субагентов идут сразу под родителем и до детей дерева', ...);
//   treeMode true; родитель с ребёнком (headId) и двумя субагентами:
//   ключи по порядку: родитель, sa:…:a1, sa:…:a2, ребёнок; rows — только родитель и ребёнок
test('строки субагентов идут один раз после последней карточки родителя', ...);
//   родитель с двумя окнами (windows из двух записей) → две карточки, затем строки субагентов один раз
test('строки субагентов есть и без режима иерархии', ...);  // treeMode false → тот же порядок, отступ один уровень
test('субагент не ищется по описанию', ...);   // запрос = описание субагента, имя родителя не совпадает → строк нет
test('свёрнутая секция прячет субагентов с родителем', ...);
test('клик по строке субагента — тот же выбор, что у родителя', ...);
//   по образцу contextMenuOn: обработчик click вычитан из страницы; target.closest('.row, .subagent-row')
//   отдаёт {dataset:{index:'4'}} → active 4 и вызван choose
test('правый клик по строке субагента меню не открывает', ...);
//   contextMenuOn: closest('.row') у строки субагента null → только preventDefault
```

- [ ] **Step 2: Прогнать - падают.** `npm test` → FAIL.

- [ ] **Step 3: Реализация.** `itemsOfSection`, ветка сессий: после `sessionItem(row)` - если следующая строка секции не карточка той же сессии (`id` другой), добавить `subagentItems(row, index, depth)`, где `index` - номер только что положенной в `rows` строки, `depth` - `tree ? treeDepth : 0`. В `rows` ничего не класть. Обработчик `click`: `e.target.closest('.row, .subagent-row')`; ветки `.answer-btn` и Shift - как были (у строки субагента Shift+клик - тот же, что у родителя). `contextmenu` не трогать. Стили `.subagent-row`: строка без точки состояния, отступ инлайном, описание с многоточием, справа модель и деньги 11px `--fg-dim`, `.done` - приглушение токеном палитры (новых токенов не заводить); в `#list.blocks` строка внутри блока выглядит так же.

- [ ] **Step 4: Правило.** `docs/rules/list-rows.md` - «Субагенты - строки под родителем, только для информации»: откуда поле (ccfzf `subagents`, только живые, текущий ход), почему не в `rows` (стрелки, хоткеи, действия, подсветка по позиции `.row`), клик = родитель, правый клик - ничего, не ищутся, 8 и `+N more`, `≈` - оценка по таблице цен, деньги не в суммах; сторожа - тесты Step 1. Счёт в указателе AGENTS.md.

- [ ] **Step 5: Прогнать - проходят.** `npm test` → PASS.

- [ ] **Step 6: Коммит** `feat: строки субагентов под родителем в списке`.

### Task 8: Деплой пикера (`nb:ccfzf-picker`, `mac:ccfzf-picker`)

- [ ] **Step 1:** `npm test` и `cd src-tauri && cargo test` зелёные; `git push -u origin feat/subagent-rows`.
- [ ] **Step 2:** из каталога пикера параллельно в фоне `BRANCH=feat/subagent-rows ./data/scripts/deploy-win.sh` и `BRANCH=feat/subagent-rows ./data/scripts/deploy-mac.sh` (скрипты берут захват сами; отказ с держателем - `claude-wt deploy claim --target <цель> --branch feat/subagent-rows --wait` фоном). Мак не отвечает по ssh - сказать один раз, не крутить.
- [ ] **Step 3: Живая проверка (nb и мак)** при ccfzf с веткой на pc-virt: сессия с двумя фоновыми субагентами - строки появились под родителем до его детей, статус сменился на законченный (приглушение), деньги `≈$` приехали и сходятся с `ccfzf --state`, клик ведёт в окно родителя, после нового промпта человека строки пропали; windows11-manager, доска OpenDeck и HA ничего нового не показали (дамп без поля - Task 5).
- [ ] **Step 4:** `claude-wt deploy check --target nb:ccfzf-picker --branch feat/subagent-rows` и то же для `mac:ccfzf-picker`; `headVerified: false` - сверить HEAD руками, не сходится - выкатить заново.
- [ ] **Step 5: Мерж и выкатка master - по команде head.** После мержа: на nb `git checkout master && git pull --ff-only` в `C:\projects\js\ccfzf-picker`, выкатить master на обе машины.
- [ ] **Step 6:** после мержа ccfzf в main - отдельным коммитом сдвинуть сабмодуль `vendor/ccfzf` на main ccfzf (`chore: vendor/ccfzf с полем subagents`), `npm test`, пуш; местный источник (Windows, мак без pc-virt) начнёт отдавать поле со следующей сборкой.
