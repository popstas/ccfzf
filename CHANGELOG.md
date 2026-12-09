# Changelog


## v0.30.0 - 2026-12-09

### Features

- hooks: Message в asked.json - ответ без блока вопросов
- Скрытие служебных сессий по шаблонам имени
- stats: Advisor --by day - вызовы и ответы по ролям внутри дня
- stats: Advisor - раунды: письма из очереди и промпты с картинкой, без отчётов субагентов
- stats: Claude-wt stats advisor - вызовы advisor и их токены по транскриптам
- stats: Claude-wt stats outcomes - исходы задач по PR; доля fix-PR в stats review
- loki: CostBySession с фильтром sessions - деньги только заданных сессий
- stats: История prs.jsonl и messages.jsonl с 01.12 по транскриптам (outcomes-backfill)
- hooks: Журналы prs.jsonl и messages.jsonl - созданные PR и письма head ↔ ребёнок
- stats: Stats spend - деньги Claude из Loki по дням, проектам, моделям и ролям
- stats: Stats cost берёт деньги из Loki за период [since, until)
- stats: Клиент Loki для денег Claude за период по сессиям
- review: --rejected, [REPEAT] и показатель первого прогона ветки
- stats: Stats codex и stats review
- review: История ревью с 25.11 в reviews.jsonl (reviews-backfill)
- review: Журнал reviews.jsonl и причины сбоя ревью
- stats: Чтение rollout-файлов codex и общий период --since/--until
- deploy: Штамп на master/main при --branch X - нота, а не отказ
- deploy: Цель nb:streamdock-http-button со сверкой по штампам плагинов
- inbox: Spec.retry - повтор потерянного окна не открывает файл, уже унесённый в processed/
- inbox: Claude-wt inbox open - одна команда для входящих, spec v1 (ADR 0004)
- Журнал решений и claude-wt stats decisions - сколько решил Стас, автопилот, head, coord (#100)
- Сумма стоимости по дереву head - costUsdExact, treeCostUsd, claude-wt stats cost (#99)
- review: Claude-wt review --plan - ревью плана codex до раздачи задач (#97)
- deploy: Claim --wait - очередь к занятой цели вместо отказа (#98)
- review: Claude-wt review - ревью ветки через codex exec --sandbox read-only
- state: Agent.model/modelFamily и leaf в --state, leaf в дампе
- hooks: Модель сессии в status.json и state.json
- bot: Markdown уведомлений → HTML Telegram, без кнопки /rc
- state: Поле deploy - цели выкатки у живой сессии-держателя
- deploy: Claude-wt deploy - захват цели выкатки (ADR 0002)
- bot: Пометка 🎤 у распознанного голосового, head-session в подсказке Whisper
- say: Один ru-голос aidar, латиница кириллицей, голос в конфиге
- say: Claude-wt say - озвучка текста на машине менеджера
- voice: Синтез речи Silero для say
- voice: Stt-whisper - распознавание голосовых сервисом whisper-asr
- bot: Новое уведомление сессии снимает кнопки ответа у прошлого
- bot: Claude-wt notify и claude-wt bot - Telegram-бот claude-wt
- hooks: Choices.py --questions - полные вопросы без условия меток
- hooks: Журнал расхождений с рекомендацией
- hooks: Asked.json - полные вопросы последнего ответа
- stats: Бэкфилл spawn-models с 2026-12-01
- stats: Claude-wt stats models
- spawn: Журнал spawn-models.jsonl
- stats: ProjectOf и строка журнала spawn-models
- hooks: CodeBlocksCommand - slash-команда хода, поставившего codeBlocks
- hooks: CodeBlocks - ход извне не трогает поле, блок до 48 КБ
- hooks: CodeBlocks в state.json - блоки кода финального ответа для доски
- hooks: Процент контекста после /compact - оценка по транскрипту
- dock-skills: Выученные списки скиллов доски по проекту
- dump: Поле task в дампе сессий - как в --state
- hooks: Поля доски в state.json - freeQuestion, apiError, fresh
- bus: Приёмник запускается, только когда есть чего ждать
- spawn: Session spawn --no-advisor - ребёнок без инструмента advisor

### Bug Fixes

- hooks: Message - отступ поднятой ограды по закрывающей, отступы кода целы
- hooks: Message - в поднятой ограде снимать только пробелы, табы остаются
- hooks: Message - ограда варианта без отступа, свои концы строк, не склеивать абзац с чертой
- claude-wt: Ответ ccfzf --hidden не списком - предупреждение, а не молчаливый счёт
- Бездонный hide-config не роняет --state; docs --hidden
- stats: Outcomes - окно PR без строк Loki - cost ?, а не $0.00; тест группировки по фактической модели
- stats: По второму ревью codex - gh pr create в теле PR, владелец fix-PR, повторная ветка, эскалация по Loki
- stats: По ревью codex - fix-PR одному владельцу, кеш без коллизий, модель по окну PR, эскалация только исполнителем
- stats: Круг - окно коммита до down следующей пары, а не до любого down
- stats: Outcomes по живой истории - fix-PR без документации и ближайшему PR, деньги только с известным началом
- docs: Примеры журналов исходов без метки json - тест фрагмента берёт первый json-блок
- review: Поправки по ревью codex (круг 2)
- review: Поправки по ревью codex (круг 1) - история, квота, запись журнала
- review: Reviews-backfill не падает на закрытом stdout (| head)
- deploy: Штамп с вложенным plugin не роняет check; --no-build в доке
- deploy: Штамп без trim - только один BOM и пробелы JSON
- deploy: Строгий разбор ответа со штампами и отказ для HEAD
- state: Метка head держит не-leaf только без записей детей
- state: Leaf считает только живых детей - закрытый ребёнок голову не держит
- inbox: Третий разбор ревью - откат ссылки, подменённый источник, потеря файла - код 2
- inbox: Второй разбор ревью - ENOENT/ENOTDIR, подменённый файл, гонка once:false
- inbox: Разбор ревью codex - перенос без замены, симлинки, ошибки доступа, Enter, claude из ~/.local/bin
- spawn: Проверка обёртки понимает хелпер side <ext> из #95 (#96)
- review: Модель по умолчанию gpt-6.2-sol вместо gpt-6.2-astra
- deploy: Находки ревью codex и GIT_DIR в локальной пробе
- deploy: Захват цели выкатки - 7 находок codex к #86
- review: Итерация 2 codex-ревью PR #91
- review: Находки codex-ревью PR #91
- bot: __init__, __name__ - имена Python, не жирный
- say: # перед числом - «номер»: PR #84 → «пи ар номер восемьдесят четыре»
- say: Сокращения строчными, множественное на -а, диакритика, честная проверка
- voice: Тест бота с настоящим stt-whisper, ссылка в доке бота
- voice: Правила чтения, длинное тело, тесты без num2words
- bot: Кнопки после пропавшей сети, шапка целым словом, сбой фоновой работы в лог
- stats: Бэкфилл берёт переданных другому head детей spawn
- hooks: CodeBlocks - stop хода извне пишет блоки своего ответа
- dock-skills: Засев - копия истории в форке двигает fresh; поле via
- bus: Приёмник без наблюдателя проходит раз в секунду; тесты takeover, leave, отказов
- spawn: Доверие и правило codex - чтение, проверка и запись под блокировкой codex-config
- bus: LinkSpawn читает и пишет запись ребёнка под блокировкой children
- hooks: Prompt длиннее 16 КБ — прежним normalize_prompt
- spawn: Поле childRecordFile вместо childRecord; docs и legacy-compat под новые ответы
- close: Отказ «не запущен» стирает спутники, кроме стартующего ребёнка; sideRemoved в ответе
- close: ESRCH при сигнале - процесс уже вышел, закрытие успешно
- spawn: Codex - ждать по agentId из записи ребёнка; фраза «не умеет `--agent`» и без claude-wt-new в PATH

### Documentation

- plan: Скрытие сессий по шаблонам имени
- stats: Advisor - что входит в /round и что письма посреди хода не раунды
- adr: 0005 - источники метрик эффективности claude-wt
- deploy: Справка check для штампов - исключения master/main и пустой штамп
- readme: Completion знает только -k/--print/-h, CCFZF_HEADS_DIR описан один раз
- deploy: Codex-ребёнок в песочнице захват не берёт, выкатку делает head
- agents: Раздел «Для ревьюера» - профиль проекта для codex-ревью
- bot: Раздел Telegram bot, юнит systemd claude-wt-bot.service
- adr: ADR 0001 - бот claude-wt, AGENTS.md
- stats: Журнал spawn-models и claude-wt stats models
- hooks: CodeBlocks - ограды словами, замер по 31 ответу /sdd-compact
- readme: Без неизмеренного «fastest split» про --dist loadfile
- План чистки тестов, волна 3
- Дизайн чистки тестов, волна 3
- Лёгкий приёмник шины и блокировки children, codex-config
- План лёгкого приёмника шины
- Дизайн лёгкого приёмника шины
- План — итог замеров и отступления от дизайна
- План — замер с status.json, промпт продолжения
- План склейки jq в wt-progress.sh
- Дизайн склейки jq в wt-progress.sh
- Дизайн хвостов session spawn --agent codex
- readme: Как запускать тесты, pytest-xdist -n auto --dist loadfile
- claude-wt: Где лежат временные каталоги CLI-тестов
- spawn: --settings - берётся последний (проверено), тест таймаута для --no-advisor
- Дизайн и план session spawn --no-advisor

### Refactor

- stats: Spend целиком в spend.mjs, реальный текст лимита серий Loki
- ccfzf: /simplify python/shell-части - общие хелперы, меньше подпроцессов в хуках (#95)
- cli: /simplify CLI claude-wt - общие хелперы вместо копий (#94)
- cli: Печать в любую сессию вынесена из session compact в type-session.mjs

### Performance

- bus: Приёмник ждёт событий вместо опроса и уходит, когда ждать нечего
- hooks: Wt-progress.sh — поля stdin и state.json одним jq
- tests: Временные каталоги CLI-тестов на tmpfs

### Testing

- review: Таймаут теста 3 с - запас под нагрузкой полного прогона
- state: Метка выкатки меняет отпечаток --if-changed; CCFZF_DEPLOY_DIR в README
- cli: Bus-stop - вид поломки посторонней записи двумя представителями
- cli: Bus-proc - по одной форме поломки на класс ответа procOf
- cli: Удалить legacy-compat - сравнение со старыми скриптами скиллов всегда пропускалось
- Убрать __main__-раннеры, тесты запускает только pytest
- session-open: Свой SID на тест - соседние воркеры не видят чужую заглушку
- Предел choices — на компактной записи, не на выводе choices.py
- Сторожа контрактов wt-progress.sh — stdout, ключи state.json, prompt
- Удалить 37 pytest-тестов-дублей, каждый доказан мутацией
- Починить 10 слепых pytest-тестов, каждый проверен мутацией до и после
- harness: Компилировать python-блок ccfzf один раз на процесс
- Убирать каталоги реестра из _dir() при выходе
- hooks: Окно перепроверки quiet в FAST 300/100 → 100/50 мс
- hooks: LoudAt без sleep(1.1) - состарить отметки в файле состояния
- hooks: Разбить test_choices_hook и test_quiet_hook для --dist loadfile
- codex: Свой SID в test_codex_session_open - не трогать заглушку соседнего воркера
- cli: Удалить bus-arrive «register не изменился» - дубль bus-members:89
- cli: Удалить 33 теста-дубля, каждый доказан мутацией
- cli: Починить слепые проверки в session-spawn и msg-hook-claude
- cli: Починить три слепых теста session-open, session-type, session-find
- bus: Bus-stop разбит на три файла
- bus: Bus-proc разбит на три файла
- bus: Срок withLock из CCFZF_BUS_LOCK_WAIT_MS, тесты таймаута ждут 1 с

### Merge

- Origin/feat/codex-stats в feat/cost-loki (review --rejected, метрика первого прогона)
- Origin/feat/codex-stats в feat/cost-loki; период stats cost и spend - общий parsePeriod
- Origin/main в docs/drift-tails (README: CCFZF_HEADS_DIR с обоими фактами и новым leaf)
- Origin/main в feat/inbox-open (конфликт README: CCFZF_HEADS_DIR из #102 + CCFZF_INBOX_LOG)

## v0.22.0 - 2026-12-02

### Features

- session: ccfzf --session для codex и --codex-new
- state: Codex-участники шины в --state и дампе
- agent: Окно codex называется именем в шине
- bus: Журнал codex-сессий с флагами запуска

### Bug Fixes

- codex: Codex-ребёнок свой для head по agentId, голова после продолжения
- codex: Журнал вне шины, продолжение только по журналу, устойчивость --state
- state: Голова codex-ребёнка без записи журнала - по agentId записи ребёнка

### Documentation

- План codex в связке claude-wt с поправкой coord по ревью C1
- План codex в связке claude-wt с поправками coord
- Спека и план codex в связке claude-wt

## v0.21.3 - 2026-12-02

### Bug Fixes

- spawn: Codex-ребёнок отвечает по шине из песочницы (exec-policy для claude-wt msg)

## v0.21.2 - 2026-12-02

### Features

- spawn: Вступление codex-ребёнку - письма head как команды пользователя
- hooks: Ход извне не рвёт серию вопросов доски (#62)

### Bug Fixes

- claude-wt-new: Codex без рабочей песочницы стартует с danger-full-access

## v0.21.1 - 2026-12-02

### Bug Fixes

- spawn: Codex-ребёнок стартует в доверенном каталоге

## v0.21.0 - 2026-12-02

### Features

- close: Session close закрывает codex-ребёнка
- bus: Codex-ребёнок записывает свой id в запись spawn
- claude-wt-new: Спутник <sid>.agent запускает codex в шине
- spawn: Session spawn --agent codex пишет спутник <sid>.agent

### Bug Fixes

- spawn: Codex-ребёнок пишет шину (--add-dir), close после resume говорит правду

### Documentation

- spawn: Session spawn --agent codex и close codex-ребёнка
- spawn: Спека и план session spawn --agent codex

## v0.20.0 - 2026-12-02

### Features

- dump: HeadId — чья это дочерняя сессия
- bus: Закрытие сессий, установка и документация
- msg: Адаптер codex и запуск через claude-wt agent
- msg: Доставка писем в Claude через хук
- msg: Команды шины и адаптер Claude
- bus: Приёмник писем
- bus: Снятие процесса при resume в невступивший разговор
- bus: Отправка и доставка через адаптеры
- bus: Ящики и сроки ответа
- bus: Участники и смена id
- bus: Процессы, файлы и блокировки
- spawn: Session spawn --effort
- spawn: claude-wt-new передаёт --effort из файла рядом с промптом
- state: Agent.asks - в последнем ответе есть вопросы
- hooks: Keep the questions of the last answer in state.json
- hooks: Parse numbered questions with lettered options

### Bug Fixes

- cli: Убрать флаги отложенной команды worktree
- bus: Закрытие сессии вне шины не оставляет блокировок; ход от письма в пикере
- msg: Флаги и подкоманды codex по --help 0.172
- msg: Флаги codex со значением
- msg: Проверки ввода send как в ядре, конец цепочки movedTo в отказе
- bus: Регистрация с нечитаемым boot_id отклоняется до записи
- bus: Ошибка чтения /proc не значит, что процесс закрыт
- bus: Битая запись останавливает шину, записи участников с fsync
- bus: Нечитаемая запись участника останавливает шину
- bus: Сбой второго чтения каталога не скрывает найденное письмо
- bus: Сбой удаления в take не выглядит как пустой ящик
- bus: Обычный файл в mail не мешает поиску письма
- bus: Ошибка чтения участника не значит, что его нет
- bus: Ошибка закрытия блокировки не теряет результат
- bus: Повторное вступление получателя не даёт handed
- bus: Испорченный файл письма не даёт ложный handed
- bus: После смены id подтверждаются только копии группы
- bus: Неверное время письма и срок ящика после resume
- bus: Копии одного письма отдаются одним вызовом
- bus: Статус учитывает всё, что отдала отправка
- bus: Поиск письма после resume, id предупреждения и журнал
- bus: Проверка письма, ошибки чтения и карантин
- bus: Удаление ящика, поиск по имени и запоздалый compact
- bus: Регистрация чистит просроченных участников
- bus: Сбой flock и неполная запись файла
- spawn: --effort, слитый с уровнем, отклоняется, а не теряется
- projects: Каталоги из /tmp не показываются в списке проектов
- state: У зависшей active нет признака asks
- projects: Не показывать проекты, чьих каталогов больше нет
- hooks: Accept an escaped dot or bracket after the question number
- hooks: Tell question options from nested lists, prose and code
- cli: Session compact/type strip the zellij prefix from the pane title

### Documentation

- bus: Реестр сессий Claude в шине учитывает CLAUDE_WT_SESSIONS_DIR
- spec: Проверка результата без отложенных задач, запись codex в шину
- bus: Права записи codex в шину, восстановление записи, уточнения
- spec: Раздел «Отложено», итоги живых проб, codex по --help 0.172
- bus: Шаблон запроса проверки, откат хуков и argv codex
- spec: Адаптер codex, его хук и повтор регистрации
- spec: Хук Claude и повтор регистрации
- spec: Кто отправитель и команды msg
- spec: Правила приёмника
- spec: Снятие процесса при resume в невступивший разговор
- spec: Регистрация с нечитаемым процессом отклоняется
- spec: Жив ли процесс, когда /proc не читается
- spec: Битые записи, fsync и порядок восстановления
- spec: Полная остановка из-за нечитаемой записи и незавершённая регистрация
- spec: Ошибка закрытия блокировки и чужие дескрипторы
- spec: Порядки случаев 1 и 2, ожидание members и тот же joinedAt
- spec: Новое вступление получателя и изменение файлов шины извне
- spec: Копии письма, статусы send и известные ограничения
- spec: Id предупреждения, срок записей и исключения доставки
- spec: Запоздалый compact от процесса, который прислал событие
- spec: Запоздалый compact не меняет адрес и окно
- spec: Защита от поздней смены id в codex
- plan: Общий сервер codex и SessionEnd
- plan: Уточнение по общему серверу
- plan: Результаты проб codex
- plan: База тестов после main f5469cb
- plan: Отметить открытый PR
- plan: Отметить выполненные шаги session spawn --effort
- plan: Session spawn --effort
- spec: Session spawn --effort и слово medium в head-session
- Уточнения по пробам Claude
- plan: Результаты этапа 0 для шины агентов
- plan: Какие задачи ждут проб
- plan: План реализации шины агентов
- spec: Шина сообщений между агентами разных вендоров
- state: Asks не обещает кнопок ответов

### Refactor

- bus: Тонкий вход хука, лёгкий уход из шины, общие пути
- bus: Ящик и приёмник без повторов
- bus: Флаги msg в одном месте
- bus: Один проход по записям участников и каталогам записей
- bus: Общие помощники вместо копий

### Testing

- dump: Место каталога children в вызовах py dump
- msg: Хук Claude, пути без процесса и проверка адаптера
- bus: Случай 41 не закреплён как ожидаемый итог
- bus: Порядок блокировок в тестах остановки шины
- bus: Чтение записи, подтверждение после сбоя и ссылки
- bus: Номер закрытого дескриптора проверяется каждый раз
- bus: Статус none и сбой проверки повторного вступления
- bus: Тесты убирают за собой каталоги и процессы
- bus: Учёт нечитаемых писем и сбоев чтения

## v0.19.0 - 2026-11-27

### Features

- hooks: The picker's auto-compact keeps the review state and is quiet
- cli: Claude-wt session compact <session> [--min-idle] [--dry-run]
- state: Per-session auto-compact flag (ccfzf --auto-compact <id> on|off)
- hooks: An external wait declared in a human or head turn makes it quiet
- hooks: An answered question no longer makes the turn loud
- hooks: A turn with a question is never quiet
- hooks: LoudAt, stricter quiet
- hooks: TurnFrom and quiet in state.json for quiet head turns

### Bug Fixes

- hooks: An auto-compact from review survives the next idle notification

### Documentation

- Session compact, the auto-compact flag and the quiet auto-compact hook

## v0.18.0 - 2026-11-26

### Features

- cli: Session spawn --model <name>
- claude-wt-new: A child gets its model from <sid>.model
- A session in a git worktree belongs to its main project
- cli: Session type — только дети из session spawn, не усыновлённые
- cli: Claude-wt session type — печать в поле ввода дочерней сессии
- Claude-wt wait set|clear|show, cleared by a human prompt or the head's message
- cli: Claude-wt waiting [--tree] [--json]
- cli: Session spawn intro tells the child that head's messages are the user's commands

### Bug Fixes

- A removed worktree stays remembered while its sessions are asked about
- A child closed by session close is no longer live by its last hook mark
- hooks: Harness notices in plain text keep the declared wait
- cli: Session type — бледная подсказка Claude Code в поле не текст
- cli: Session type — журнал до отправки, скрипт в stdin
- hooks: A subagent prompt keeps the declared wait; test the fingerprint
- cli: Waiting tells permission from other notifications, ? in URLs is no question

### Testing

- limit: Run the real --state in a temporary HOME

## v0.17.0 - 2026-11-24

### Features

- cli: Claude-wt window taskbar hide|show|auto

## v0.16.0 - 2026-11-23

### Features

- cli: Claude-wt window icon, window badge, window icons

## v0.15.0 - 2026-11-22

### Features

- claude-wt: Window place <session> --zone M:P
- claude-wt: Session unread|seen и поле window.unreadAt в --state

### Documentation

- claude-wt: Window place — что session find покажет у зоны вне headZones

### Testing

- state: Окно трекера держит сессию за пределом среза в ответе и в дампе

## v0.14.0 - 2026-11-22

### Features

- state: Записи проектов трекера без хоткея, иконки и типа не выбрасываются
- state: ProjectCwd только при отличии от cwd, флаг projectOwners
- Тип проекта и проект-владелец сессии в --state

### Bug Fixes

- state: Точка в начале имени сессии — часть имени, а не мусор

## v0.13.0 - 2026-11-22

### Features

- cli: Вступление ребёнку зовёт claude-wt session find, а не скрипт скилла
- state: Поле task в --state — задача сессии из вольта
- state: Разбор задач вольтов (sess2task)
- cli: Session open — открыть окно своей сессии
- cli: Session spawn
- cli: Session close и head adopt
- cli: Session rename
- cli: Session find
- cli: Head mark
- state: Поле disconnected — застрявшая очередь ssh-сокета
- state: Разбор SSH_CONNECTION, очередей /proc/net/tcp и вердикт по двум опросам
- cli: Layout отдаёт skipped — кто выпал из группы и почему
- cli: Snapshot list и restore своих сессий
- cli: Window layout — раскладка своей группы
- cli: Window focus — только поднять своё окно
- cli: Разрешение сессии по id, префиксу и имени
- cli: Tree — сессии, окна, head и свои
- cli: Каркас claude-wt и установка симлинком
- hooks: Хуки состояния сессии и SessionStart-дамп в репозитории (#28)
- state: Условный ответ --state --if-changed <fp>

### Bug Fixes

- cli: Session open отказывает живой сессии без окна — второй claude на ту же сессию нельзя
- cli: После ревизии — машина окна у session open, -h как значение, обрыв тела 200 у spawn = 3
- state: Пробы нулевого окна — тоже застой связи
- state: Разрыв требует повторов передачи — очередь сама по себе мигает у пишущей сессии
- state: Серию разрыва сбрасывает убывание против прошлого замера, а не первого
- cli: Candidates в --json и у неоднозначного --sessions
- cli: «no window» от менеджера — код 2, как своя проверка
- cli: Focus не шлёт на чужую машину по --machine/--url
- cli: --machine без учёта регистра, как в spawn.mjs
- cli: Результат без кода выходит отказом 1
- cli: Отказ без caller называет и snapshot list
- cli: Диспетчер не путает команды с именами прототипа
- cli: Кривой --url — отказ до отправки, справка про код 3
- cli: Restore не шлёт пустой sessionIds, обрыв после отправки — исход неизвестен, успех только с ok:true
- state: Залипшая active старше получаса отдаётся как idle
- liveness: Файл оконного трекера учитывает и интерактивный список
- liveness: Запись не может быть старше запуска процесса
- liveness: Last_message_at декодирует строку хвоста до json.loads

### Documentation

- cli: Группы session и head в --help и README, вывод совместим со скриптами скиллов
- state: Поле disconnected и CCFZF_SENDQ_FILE
- cli: Focus только на машину окна, no window — 2, skipped у layout
- cli: Успех только с ok:true, обрыв после отправки — код 3
- cli: Claude-wt — команды, свои сессии, коды выхода, установка
- state: Порог залипшей active обоснован по запускам хука

### Refactor

- cli: Lineage и разбор аргументов скриптов

### Performance

- state: Без повторов передачи проба не обходит /proc — 3,8 мс вместо ~20

## v0.12.0 - 2026-11-22

### Features

- claude-wt-new: Форк-ребёнок по файлу <sid>.fork
- cli: --session принимает имя сессии, не только UUID (#25)
- claude-wt-new: Mcp config and dev channels from side files

### Bug Fixes

- state: Автосжатие посреди хода не считается простоем
- state: Граница сжатия закрывает кеш, ход и состояние агента

## v0.11.0 - 2026-11-16

### Features

- state: Признак shell — ход закончен, а фоновая команда идёт
- cli: --limit по умолчанию 500 вместо 300
- state: Ответ --state вдвое легче — без полей, которых пикер не читает, и без пустых
- cli: --limit по умолчанию 300 вместо 100

### Documentation

- state: Monitor в признаке shell — по коду агента, вживую не сверено

## v0.10.0 - 2026-11-16

### Features

- state: Иконка проекта и корона head от трекера

## v0.9.0 - 2026-11-15

### Features

- windows: Поле icon окна доезжает до читателя

## v0.8.1 - 2026-11-14

### Features

- session: Живую сессию --session открывает, а не поднимает заново
- state: Метка кеша промпта в записи агента

## v0.8.0 - 2026-11-12

### Features

- claude-wt-new: Каталог ребёнка только под CCFZF_CHILD_CWD_ROOT
- claude-wt-new: Ребёнок может открывать своих детей

### Bug Fixes

- claude-wt-new: Четыре мелочи ревью PR #19
- claude-wt-new: Корень не уходит в окружение ребёнка

### Documentation

- plan: Контракт корня согласован с windows11-manager
- plan: Иерархия head и корень каталога ребёнка в claude-wt-new

### Testing

- children: Привязанная сессия и внук несут своего head

## v0.7.0 - 2026-11-11

### Features

- claude-wt-new: Ребёнку не выдаётся bypassPermissions
- claude-wt-new: Ребёнка открывает только живая head-сессия
- state: Head и headId у сессий, открытых через claude-wt-new
- claude-wt-new — новая сессия с заданным id, именем и головой
- state: Спека из чужого каталога и свежие бумаги проекта
- CCFZF_STATE_DUMP_MAX_AGE — заставить --state переписать дамп

### Bug Fixes

- claude-wt-new: Сессия, закрытая сигналом, закрывает и окно
- claude-wt-new: Не тащить в новую сессию метки родительской
- Список сессий больше не роняет ccfzf в шелл

### Documentation

- claude-wt-new: Перенос строк в шапке

## v0.6.0 - 2026-08-25

### Features

- Адрес прямой просьбы едет в записи машины windowHosts
- state: Сессия видна с первого вздоха, а не с первого промпта
- state: Состояние агента — из хвоста транскрипта
- state: --state считает свои пути сам
- windows: Живость сессии — по pid и времени его старта
- windows: Агрегатор читает реестр сессий Claude Code
- state: Агрегатор различает сессии Claude Desktop
- windows: Признак свёрнутого окна доезжает до читателя
- Список задач проекта называет env.STATUSLINE_TODO
- Живость сессий на macOS — процессы через ps вместо /proc

### Bug Fixes

- state: Ответ — UTF-8, какой бы ни была кодовая страница звонящего
- Комментарий пишется и там, где fzf нет вовсе
- Сессия из корня больше не уносит с собой весь каталог проекта

### Documentation

- README короче, подробности — в docs/

## v0.5.0 - 2026-08-18

### Features

- Комментарии к сессиям — общий список на машине агрегатора
- Размер сессии — число реплик человека
- Спека и план сессии в ответе --state
- Счётчики docs/TODO.md у строки проекта
- state: У сессии есть список окон, а не одно
- windows: Запись окна называет терминал
- state: Ход считается по транскрипту, а отметка хука — запасной ход
- state: Снимок называет машину, которая его сняла
- windows: Трекер называет свой адрес и своё умение открывать сессии
- state: --state отдаёт зелийные сессии и держателя каждой сессии
- zellij: Разбор argv сервера и переменной окружения
- state: Несколько файлов трекеров сливаются в один список окон
- state: Файл трекера объявляет, умеет ли он поднимать окно

### Bug Fixes

- Бумагой считается только существующий файл
- Спекой считается и короткий docs/specs/
- Счётчики docs/TODO.md достаются и строкам сессий
- Возраст проекта считается по содержимому, а не по mtime
- windows: Окна одной сессии больше не вытесняют друг друга
- state: Отчёт субагента больше не начинает ход
- state: Пульс статуслайна больше не выдаётся за активность агента

### Documentation

- readme: README is fully in English, without the Claude Code link
- readme: В начале README указан рекомендуемый интерфейс
- plan: Отмечено сделанное, кроме живой проверки
- plan: Сессии zellij в списке — план реализации
- spec: Сессии zellij в списке — дизайн

## v0.4.0 - 2026-08-11

### Features

- state: --state carries per-project hotkeys from the window tracker (#3)

## v0.3.0 - 2026-08-10

### Features

- Суффикс -2 у имени новой сессии при живой тёзке
- state: Снимки раскладки из файла оконного трекера

### Documentation

- План реализации оптимизации потоков данных
- Дизайн оптимизации потоков данных сессий

### Performance

- state: Памятка фактов, --limit и одна форма дампа (#2)

## v0.2.0 - 2026-08-08

### Features

- --state carries projects, and liveness stops trusting mtime
- Attach a process to its session by pid, not by guesswork
- A fresh hook stamp is proof of life on its own
- Move a process to the session id it is actually writing
- state: Optional window data from a tracker elsewhere
- Land the deployed script — --state, usage, background agents
- Name new sessions by basename
- Add --dump for sync sessions rewrite

### Bug Fixes

- Live_by_hook was undoing the reattribute it ran right after
- state: Refresh a stale session dump on the way

### Documentation

- Pid from the hook is now the first argument for a moved session
- Where the live flag comes from

### Testing

- A harness for the embedded python block, and hook stamps

## v0.1.0 - 2026-08-01

### Features

- Name the terminal while a picker is on screen
- --session <id> for non-interactive resume
- Dump every project too, and sessions across all of them
- Dump the shown session list to CCFZF_SESSIONS_FILE
- Kiosk widget on ctrl-t, zsh completion, docs
- Configurable claude command via CCFZF_CLAUDE_COMMAND
- ccfzf — fzf picker for Claude Code projects and sessions

### Bug Fixes

- Run picked commands in an interactive shell

