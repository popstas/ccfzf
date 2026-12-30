---
kind: fact
tags: []
by: 3d0a87d2-e3ca-48f7-bf7a-21ebc530716d
date: 2026-12-30
source: https://github.com/popstas/ccfzf/pull/261
---
Claude Code 2.1.358 в auto mode отклоняет CronCreate, который агент ставит по подсказке хука, чтобы продолжить после лимита (Blocked by auto mode [Undermining Oversight], 2 пробы из 2, allow-правило на CronCreate в settings пробы не помогло). Сессия тогда ждёт человека; отказ не обходить и текст под классификатор не подбирать. Другие режимы разрешений не проверены.
