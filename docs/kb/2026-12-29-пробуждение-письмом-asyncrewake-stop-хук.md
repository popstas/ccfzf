---
kind: fact
tags: [bus, hooks]
by: 1f566a7b-7f81-4713-81a4-210cb5a29380
date: 2026-12-29
source: ccfzf feat/unsnooze-mail
---
Пробуждение письмом (asyncRewake Stop-хука 'claude-wt msg hook claude') не шлёт UserPromptSubmit: turnFrom, turnAt и humanAt остаются от прошлого хода. Шина к тому же держит письмо, пока открыты choices, вопрос или wait decision/review. Поэтому события письма видны только по её отметкам: <id>.mail.json (пришло, mailAt) и <id>.mailin (отдано, ход громкий); state.json из другого процесса не переписывать (docs/hooks.md, wake-marks).
