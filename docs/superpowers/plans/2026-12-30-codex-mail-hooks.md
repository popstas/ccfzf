# Codex hook mail Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Читать почту занятого Codex в том же ходе и будить простаивающий без повторной выдачи.

**Architecture:** Общий ящик и блокировка core.mjs сериализуют выдачу и смену состояния. Хук принимает письмо, короткий сигнал только будит. До подтверждения поддержки сохраняется push.

**Tech Stack:** Node ESM, node:test, Python .venv, pytest, Codex TUI.

**Spec:** [Утверждено 2a](../specs/2026-12-30-codex-mail-hooks-design.md)

## Global Constraints
- Только Codex под claude-wt. Порядок, ID и подтверждения шины сохраняются. Не ждать queue под блокировкой.
- Однострочное превью, полное тело в контексте. Только финальные answer.json, кнопки и штатное уведомление. Исключение 6а от 31.12 — при запоздалом пробуждении допустим максимум один дополнительный BEL терминала. Другие дополнительные уведомления запрещены.
- Стенд изолирован от рабочей шины. До успешной приёмки не менять рабочие хуки.

## Review Focus
- По решению 4а от 30.12 поздний или повторный сигнал допускает пустой ход Blocked by hook без ответа модели, изменения итогов, кнопок и уведомлений, кроме BEL по 6а (1, 3).
- Смена поколения при resume исключает выдачу прежнему процессу (2).
- Ошибка queue до приёма допускает повтор без потери (3).
- Пустые строки, CRLF и многострочный Unicode не ломают превью (2).
- Повторный Stop без нового письма завершает ход (4).

---

### Task 1. Протокол простоя
**Files:** docs/hooks.md, временная копия /tmp/codex-mail.oWJpVp/probe.cjs в новом каталоге.
**Interfaces:** UserPromptSubmit → hookSpecificOutput.additionalContext, уникальный служебный токен на одно пробуждение.
- [ ] На двух изолированных TUI передать случайную метку только через контекст хука. Повторить с опоздавшим токеном после ручного ввода. Без обработки зафиксировать провал проверки `assert (seen, extra_turns) == ([nonce], 0)`.
- [ ] В копии пробы реализовать выдачу по токену и проверить, можно ли погасить устаревший сигнал без ответа. Исходный критерий не прошёл. Сохранить исходные трассы. По 4а проверить для одного запоздалого сигнала `assert seen == [nonce] and 0 <= extra_turns <= 1 and all(t.last_agent_message is None for t in extra)`. На приёмке отдельно проверить сохранность итога, кнопок и отсутствие лишних уведомлений за исключением 6а.
- [ ] Зафиксировать версию, точный JSON и результат в docs/hooks.md. Коммит `git commit -m 'docs: verify Codex wake protocol' -- docs/hooks.md`.

### Task 2. Общая выдача
**Files:** cli/lib/bus/{core,adapters/codex}.mjs, новый cli/lib/bus/codex-hook.mjs, cli/lib/commands/{msg,msg-hook}.mjs, новый tests/cli/codex-hook.test.mjs.
**Interfaces:** msg hook codex читает JSON события. В core.mjs `claimCodexMail(bus, member, event) → Promise<{letters:object[], idle:boolean}>`. В codex-hook.mjs `preview(sender:string, body:string):string`.
- [ ] На fakeBus и gate из tests/cli/bus-fake.mjs добавить гонку двух выдач: `assert.deepEqual(receivedIds,[a,b])`, после resume `assert.deepEqual(oldProcessIds,[])`, `assert.equal(preview('x','\\r\\nПривет\\nмир'),'x → Привет')`. Проверить многоточие на длинном теле, отсутствие заголовков и push без поддержки.
- [ ] `node --test tests/cli/codex-hook.test.mjs` падает на отсутствующей выдаче.
- [ ] Добавить маршрут для текущего поколения с подтверждёнными хуками, сверяя участника под существующей блокировкой доставки. Для busy оставить stored. Переиспользовать группировку копий и confirmLocked. При пустом Stop записать idle в той же критической секции. Сохранять полное renderLetter, ограничить превью по ширине 80 колонок.
- [ ] `node --test tests/cli/{codex-hook,bus-core,bus-handed}.test.mjs` — fail 0.
- [ ] Добавить только перечисленные пути и закоммитить `feat: serialize Codex hook delivery`.

### Task 3. Пробуждение
**Files:** cli/lib/bus/{core,codex-hook,adapters/codex,adapters/codex-bell-mail}.mjs, tests/cli/codex-hook.test.mjs.
**Interfaces:** `reserveWake(bus,member) → Promise<string|null>` в codex-hook.mjs, токен из задачи 1 или null. Потребитель — UserPromptSubmit из задачи 2.
- [ ] В тесте пачки во время простоя проверить `assert.equal(queueCalls.length,1)`, `assert.deepEqual(ackedBeforeHook,[])`. Смоделировать отказ, повтор, таймаут с поздним сигналом и смену хода. Проверить `assert.deepEqual(receivedIds,[a,b])` и `assert.ok(extraTurns >= 0 && extraTurns <= staleSignals)`, `assert.equal(extraReplies,0)`, `assert.equal(extraNonBellNotifications,0)`, `assert.ok(extraBells <= staleSignals)` с проверкой каждого сигнала отдельно.
- [ ] `node --test tests/cli/codex-hook.test.mjs` — новый тест красный.
- [ ] Резервировать пробуждение на поколение под блокировкой, отправлять после освобождения. Повторно сверять адресата. Сохранить prepareMailMute и отмену при отказе, снять зависшую резервацию через существующий retry с проверкой токена. Не подтверждать письма по успеху queue.
- [ ] `node --test tests/cli/{codex-hook,msg-codex-retry}.test.mjs` — fail 0.
- [ ] Коммит перечисленных путей `feat: coalesce idle Codex wakeups`.

### Task 4. Хуки и приёмка
**Files:** hooks/codex-choices.py, tests/test_codex_choices.py, docs/{hooks,claude-wt}.md. Настройки стенда — временный hooks.json.
**Interfaces:** `mail_result(event: dict) -> dict` вызывает msg hook codex, возвращает JSON хука или {}. До публикации выбора обработать Stop.
- [ ] В tests/test_codex_choices.py вызвать run для Stop с письмом и повторно без него. Проверить `assert first['decision']=='block'`, `assert not answer.exists()` до второго и `assert 'FINAL' in answer.read_text()` после. Для PostToolUse проверить `assert result['hookSpecificOutput']['additionalContext']==full`. Пустой ящик не меняет результат.
- [ ] `.venv/bin/pytest -q tests/test_codex_choices.py` — новые сценарии падают.
- [ ] Обработать три события в одном диспетчере, сохранить sync_bell_mail, не трогать чужой state. На продолжении хода пропустить запись итогов и кнопок. Описать включение, диагностику и откат в docs.
- [ ] `.venv/bin/pytest -q tests/test_codex_{choices,bell_mail}.py` и `node --test tests/cli/*.test.mjs` — 0 ошибок.
- [ ] Коммит только этих файлов `feat: publish only final Codex answers`.
- [ ] На TUI 80/112 повторить все сценарии спецификации, включая отсутствие инструментов, гонку и legacy. С момента отправки записать изменения answer.json, кнопок, счётчик уведомлений, ID и экран. Один итог и один штатный сигнал при включённом звуке с учётом 6а. Передать head артефакты и diff для проверки.
- [ ] После приёмки и ревью PR — мерж, claude-wt deploy, проверка новой и старой сессии. При сбое отключить маршрут, вернуть push, сверить недоставленные ID до и после.
