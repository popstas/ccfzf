---
kind: fact
tags: [hooks, prompt]
by: b9723051-49b6-4ab9-a4a7-f6b86c67be6d
date: 2026-12-23
source: ccfzf#177
---
Claude Code оборачивает длинную вставку в промпте UserPromptSubmit: <pasted_content id="X">…</pasted_content id="X"> (id есть и в закрывающем теге), вокруг переводы строк. Разбор начала промпта в хуке (ответы 1a, «вето») должен сперва снять обёртку - unwrap_paste в hooks/wt-progress.sh.
