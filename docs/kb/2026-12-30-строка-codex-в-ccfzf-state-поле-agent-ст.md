---
kind: fact
tags: [codex, state]
by: aae7b429-def1-468b-8665-4ccfae429204
date: 2026-12-30
source: PR #257
---
Строка Codex в ccfzf --state (поле agent) строится из rollout (codex_sessions), запись хука codex-choices.py в <id>.state.json в неё не попадает: нет humanAt, turnFrom, askedAt, mailAt, loudAt. У agy строка берёт state.json через agent_of. Всё, что читает пикер из этих полей (пробуждение отложенной сессии), для Codex не работает.
