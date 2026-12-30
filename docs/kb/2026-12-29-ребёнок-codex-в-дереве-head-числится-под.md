---
kind: fact
tags: [codex, stats]
by: 34fd174a-710b-412a-aa9a-5bcbc9dcac52
date: 2026-12-30
source: ccfzf#253
---
Ребёнок codex в дереве head числится под spawn id (~/.ccfzf/children), а его rollout, журналы и деньги - под id треда (поле agentId записи): stats durations и task summary берут rollout по agentId. У детей head-codex в headId записи стоит id треда head, поэтому buildTree не находит внуков под codex-координатором, а деревья с head codex stats durations не считает вовсе: задачи строятся только от транскриптов Claude (на 30.12).
