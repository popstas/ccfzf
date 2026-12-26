---
kind: fact
tags: [kb, search]
by: f532cbfd-5234-47e6-a1d3-92f635afe3e4
date: 2026-12-26
source: https://github.com/popstas/ccfzf/pull/207
---
kb search без --kind отдаёт в первых трёх строках fact, decision и adr: нужный док или правило ищи в строках ниже или сужай --kind doc,rule. Замер PR 207: по вопросам с ответом в доке первые три строки заняты фактами, док встаёт на 4-6-ю.
