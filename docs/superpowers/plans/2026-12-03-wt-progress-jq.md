# План: склейка вызовов jq в hooks/wt-progress.sh

Дизайн: `docs/superpowers/specs/2026-12-03-wt-progress-jq-design.md`.

## Замер до (03.12, jq 1.7, хук cbbfe50, счётчик-обёртка jq в PATH, status.json есть)

| событие | запусков jq |
|---|---|
| start | 24 |
| tool-start | 22 |
| tool-done | 23 |
| stop | 25 |

Время на событие меряется парой «до/после» подряд в конце (машина под нагрузкой).

pytest -n auto: 812 passed, 5 failed (test_session_open, вне зоны: тест цепляет
живой `reptyr` машины), 21,8 с. Тесты хука (94): 21,0 с.

## Задачи

1. **Тесты-сторожа** (`tests/test_hook_contract.py`, на старом коде зелёные):
   - stdout побайтово для каждой ветки emit: compact Pre / PostCompact question
     / PostCompact прочее, start, tool-start, tool-done, attention-idle после
     автокомпакта из review, attention-idle при idle, attention-idle,
     attention-question (два BEL), stop, fail (BEL+ESC), unknown;
   - набор и порядок ключей state.json (как в jq-записи);
   - prompt: переводы строк, хвостовые `\n`, кавычки, `$`, обратные кавычки,
     `$(...)`, число, массив, объект, null; last_assistant_message с хвостовыми
     `\n` доходит до choices.py без них (шпион CHOICES_PY);
   - stdin не JSON / пустой / два значения: хук не падает, stderr пуст.
2. **Склейка**:
   - helper `jq_fields`: одним `jq -s` читает набор полей файла или stdin; для
     каждого поля - вывод, побайтово равный прежнему `$(jq -r 'EXPR' ...)`
     (строки как есть, числа/булевы через tojson, хвостовые `\n` срезаны);
     поле с массивом/объектом, NUL, ошибкой, или вход не из одного значения -
     прежний одиночный вызов jq (редкий путь, точное прежнее поведение);
   - stdin: один вызов в начале хука, все `session_id` из переменной;
   - state.json: один снимок в save_state (для tool-* до сводки, для прочих -
     после ожидания дописи, как читалось раньше); quiet_verdict читает
     `turnFrom` один раз сам; prev_choices сразу как «объект или null»;
   - status.json: один вызов;
   - проверка choices (L709) остаётся только на stop при выводе choices.py;
     для prev_choices не нужна - снимок уже отдаёт объект или null;
   - emit: printf, ESC/BEL → `\u001b`/`\u0007`, иначе запасной jq.
3. **Паузы в тестах**: `STOP_WAIT_MS`, `STOP_POLL_MS`, таймаут choices.py
   (`CHOICES_TIMEOUT`, по умолчанию 2) из окружения, умолчания прежние;
   короткие значения в медленных тестах.
4. **Проверка**: тесты хука, весь pytest, CLI-набор; дифф-прогон старого и
   нового хука на наборе сценариев (stdout и state.json без отметок времени);
   замер после; 5 прогонов pytest.
5. Пуш, PR с чек-листом живой проверки.

## Продолжение после compact

Ты исполнитель coord-сессии co-ccfzf-backlog (отвечать только SendMessage на её
`from`, uds-сокет из её сообщения). Worktree ~/projects/shell/ccfzf-wt-progress-jq,
ветка perf/wt-progress-jq; главный каталог ccfzf и ccfzf-spawn-intro не трогать.
Задача: склеить вызовы jq в hooks/wt-progress.sh по дизайну
docs/superpowers/specs/2026-12-03-wt-progress-jq-design.md и этому плану.
Смотри `git log --oneline main..` - какие задачи уже сделаны. Бенч:
/tmp/claude-1000/s/302070807828/scratchpad/bench/jqcount.sh <hook> [runs],
старый хук - `git show cbbfe50:hooks/wt-progress.sh`. pytest:
~/projects/shell/ccfzf/.venv/bin/python -m pytest -n auto tests/ (5 падений в
test_session_open - были до правок, head спрошен). Итог head: PR, коммиты,
тесты было/стало, jq до/после, 5 прогонов pytest; потом
`claude-wt wait set --kind external --ask "..."`. Мерж не делать.

## Итог

| событие | jq до | jq после | мс до | мс после |
|---|---|---|---|---|
| start | 24 | 4 | 92-101 | 38-41 |
| tool-start (со сроком сводки) | 22 | 6 | 91-103 | 50-51 |
| tool-done (= tool-start без сводки) | 23 | 4 | 88-101 | 34-35 |
| stop | 25 | 9 | 137-146 | 92-99 |

Тесты хука (94 прежних + 7 сторожей): по одному 43,6 → 32,1 с, `-n auto
--dist loadfile` ~12 → ~9,5 с. Весь pytest ~20 с до и после (без сторожей
18,3-19,8 с): узкое место прогона уже не хук.

Отступления от дизайна:
- п. 4 (L709 в запись): проверка «ровно один объект» осталась отдельным jq,
  но только на stop для вывода choices.py (и для прочитанного прежним
  вызовом). Предел 32768 меряется на компактной записи jq, а choices.py
  экранирует кириллицу `\uXXXX` - сырой вывод длиннее; влить в запись без
  этой записи нельзя, не сдвинув предел. На tool-* и прочих проверки jq нет.
- «Тесты быстрее» (паузы Stop): укорачивать нечего. Транскрипты фикстур
  кончаются end_turn (ожидания дописи нет), quiet уже идёт с FAST; длинные
  окна в test_quiet_hook_loud проверяют само окно, 2 с choices - сторож
  границы. Новые переменные окружения не добавлены.
