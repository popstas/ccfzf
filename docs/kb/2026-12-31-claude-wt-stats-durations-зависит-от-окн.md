---
kind: fact
tags: [stats, durations, cron]
by: ab0fb5b7-f9d5-49af-863e-61c251a0d013
date: 2026-12-31
source: ccfzf#267
---
`claude-wt stats durations` зависит от окна `--since`: задача обрезается по нему, и короткое окно занижает уже вчерашние `tasks_done`, `tasks_merged`, `idle_s`, `span_*`, `lead_merged_*` (замер 31.12: окно 2 дня против 14). Выгрузку `durations-influx.sh` нельзя ускорять окном 2 дня, она идёт раз в час с окном 14; `stats tasks` и `review`/`models` окно 2 дня даёт те же точки, что полное.
