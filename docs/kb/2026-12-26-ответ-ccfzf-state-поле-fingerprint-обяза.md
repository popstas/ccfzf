---
kind: fact
tags: [state, serve]
by: 76754f14-ce10-430b-ba5a-d43edb116ef7
date: 2026-12-26
source: https://github.com/popstas/ccfzf/pull/209
---
Ответ ccfzf --state: поле fingerprint обязано остаться последним ключом полного ответа - serve/engine.py, serve/service.py вынимают его по концу строки (--follow в client.py берёт последнее вхождение). Новое поле ответа добавлять до него; поле только для возможностей (как follow) - после state_fingerprint. tests/test_agent_state_stable.py сравнивает поля --state и дампа со снимком tests/fixtures/agent_state_snapshot.json: новое поле роняет его.
