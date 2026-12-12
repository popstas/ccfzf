# Codex Answer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Читать итог и отправлять ответы Codex через Answer и StreamDock.

**Architecture:** Расширяем существующие файлы хука и проверку терминала. Интерфейс пикера и авторство ввода сохраняются.

**Tech Stack:** Python 3, pytest, Node.js, Vitest, WezTerm, StreamDock.

**Spec:** docs/superpowers/specs/2026-12-12-codex-picker-answer-design.md (c47c6b1)

## Global Constraints

Head codex-adopt-head → coord co-picker-answer (Terra high) → исполнитель Sol high. Исполнитель работает в отдельных worktree ccfzf и windows11-manager. Сначала тесты, после каждого этапа локальный коммит. Никакого push, merge, deploy или закрытия окон до решения Стаса. Не отправлять ответы через шину. Не ослаблять проверки при ошибках. Claude должен работать как раньше.

## Review Focus

- Два завершения в одну секунду не должны разделять версию.
- Обрыв после публикации текста не должен показывать его со старым вопросом.
- Цитата с › внутри ответа не считается полем ввода.
- Свернутая вставка и перенос длинного текста требуют проверки до Enter.
- Смена окна или ручная правка в серии не должны отправить чужой текст.

## 1. Файлы ответа в ccfzf

- [ ] В tests/test_codex_choices.py воспроизвести Stop с Markdown без вариантов, свободный вопрос, два хода за секунду, пустой Stop, отмену после UserPromptSubmit, несовпадающие файлы, UTF-8 на границе 16384 байт. Запустить pytest до изменения и проверить, что отсутствует ожидаемый review.
- [ ] В hooks/codex-choices.py расширить существующие два события. На старте инвалидировать собственный state до очистки answer и asked. На Stop использовать choices.analyze, free_question и limited. Писать answer {text,at} либо asked с id вопросов до публикации state. Для review использовать согласованное время с долями секунды для turnAt и at, отдельный id хода для проверки свежести. Сохранять source и исключать чужие данные. Описать формат в docs/hooks.md.
- [ ] Прогнать из worktree через ../ccfzf/.venv/bin/python -m pytest -q tests/test_codex_choices.py tests/test_choices.py tests/test_choices_hook.py. Проверить сброс и отсутствие старых кнопок. Коммит Save Codex review text and invalidate stale answers.

## 2. Состояние и поле ввода в windows11-manager

- [ ] Прочитать AGENTS и docs/rules/dock-answers.md. Получить обезличенные экраны WezTerm get-text --escapes на nb для пустой строки, подсказки, черновика, переносов и свернутой вставки. При отсутствии доступа запросить снимки у head. Добавить красные тесты в src/claude-wt/{wezterm-screen,view,progress-helpers,asked}.test.js.
- [ ] В одноимённых модулях передать vendor по sessionId из индекса. Для Codex различать пустое поле, точный текст и неизвестный экран. Проверить ложное › в цитате, скрытую подсказку и отсутствие футера. Не угадывать vendor по заголовку. Сохранить contextPct дампа и приоритет нового активного хода над старым review. При несовпадении версии не показывать чужой текст. Проверить fallback сводки.
- [ ] npx vitest run src/claude-wt/{wezterm-screen,view,progress-helpers,asked}.test.js — оба вендора зелёные. Коммит Recognize Codex prompts and preserve progress.

## 3. Ввод в Answer и StreamDock

- [ ] В src/claude-wt/dock/{session-answers,answers}.test.js проверить отказ старого пути для Codex. Покрыть 1a 2b, свободный ответ, Alt+Q с выбором и отдельно, два нажатия, смену панели, версии, новый черновик, таймаут и непроверяемую вставку.
- [ ] В dock/session-answers.js использовать один и тот же разбор при inspect, проверке вставки и уходе текста. Перед Enter сверять адресата, актуальность и полный текст. После неопределённого результата не повторять ввод.
- [ ] В dock/answers.js применять его к каждой проверке серии и коротким ответам. Сверять видимые marks и собственную последовательность, отказаться при ручной правке. Сохранить Enter отдельной клавишей и защиту от дублей.
- [ ] npx vitest run src/claude-wt и npm test в ccfzf-picker. Проверить сохранение черновика, смену версии и рендер Markdown. Коммит Verify Codex input for Answer and StreamDock.

## 4. Приёмка

- [ ] Coord проверяет diff и тесты, сообщает head обе ветки, SHA и ограничения. Head согласует merge и deploy на nb. До согласования остановиться.
- [ ] После разрешения действовать по правилам deploy. На тестовой сессии сверить генерацию вопросов, сброс, выбор, комментарий, простой ответ и однократность отправки в транскрипте. Отдельно проверить защиту черновика и Claude. Физические проверки доски подтвердить со Стасом.
