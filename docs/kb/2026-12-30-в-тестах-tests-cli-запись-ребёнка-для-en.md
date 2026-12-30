---
kind: fact
tags: [tests, deploy]
by: 9dec68d5-8f19-481f-aa72-ffa3f9820b03
date: 2026-12-30
source: ccfzf PR #260
---
В тестах tests/cli запись ребёнка для env({children}) / world({children}) - {sessionId, headId}. С {agentId, headId} без sessionId потомка нет: тест про потомка проходит вхолостую (так было с тестом стенда потомка в deploy-stand.test.mjs).
