---
kind: fact
tags: [bus, codex]
by: d3f65465-e3fb-4469-a28d-0e2d17f9e4df
date: 2026-12-30
source: https://github.com/popstas/ccfzf/pull/262
---
Первую строку письма шины (renderLetter, cli/lib/bus/render.mjs) разбирают ещё три места: HEADER в hooks/codex-bell-mail.py, prepareMailMute в cli/lib/bus/adapters/codex-bell-mail.mjs и startswith в hooks/codex-choices.py. Концовок две: «), a peer agent, not the user» и «), your head». Меняешь заголовок - меняй все; в cli/lib/bus/*.mjs даже в комментариях нельзя слова codex и claude (тест bus-core).
