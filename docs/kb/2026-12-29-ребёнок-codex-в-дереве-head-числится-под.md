---
kind: fact
tags: [codex, stats]
by: 9f934d61-aec1-4046-b50e-7e77baa8ae3f
date: 2026-12-29
source: ccfzf feat/task-summary
---
Ребёнок codex в дереве head числится под spawn id (~/.ccfzf/children), а его rollout, журналы и деньги - под id треда (поле agentId записи). `stats durations` берёт rollout по spawn id и детей codex не считает (на 29.12); `task summary` берёт по agentId.
