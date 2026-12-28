---
kind: fact
tags: [stats, measure]
by: 57a03dd4-7046-43c8-a8bc-a3cd71c9ab80
date: 2026-12-28
source: ccfzf#223
---
Замер `stats durations` ветки на живых данных: подменный HOME с настоящей копией task-labels.json, spawn-models.jsonl, prs.jsonl и cache/ из ~/.ccfzf/stats (весь stats - 2.8 ГБ, не копировать), остальное ссылками; в cache/durations-v4.json переписать пути транскриптов на подменный HOME, иначе прогон холодный. Сравнивать CPU: wall скачет 5-30 с из-за gh.
