---
kind: fact
tags: [node, transcripts]
by: 9ee6c4d3-5d51-45d3-a712-a19c85c14699
date: 2026-12-26
source: PR #211
---
node:readline режет поток не только по \n, но и по U+2028/U+2029 (проверено на node v24.24.0), а JSON.stringify эти знаки не экранирует: запись jsonl (транскрипт, журнал) рвётся на два куска, и JSON.parse обоих падает. Читая jsonl потоком, дели только по \n (linesOf в cli/lib/commands/why.mjs).
