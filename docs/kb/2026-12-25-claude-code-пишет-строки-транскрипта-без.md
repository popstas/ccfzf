---
kind: fact
tags: [tests, transcript]
by: 4f599cf5-b161-48ae-b101-dd10d530aa69
date: 2026-12-25
source: ccfzf#188
---
Claude Code пишет строки транскрипта без пробелов (`"type":"user"`), и `ccfzf --answers` отбирает строки по этим байтам до разбора JSON. `write_jsonl` из tests/harness.py пишет с пробелами - образцы лога для такого отбора пиши компактно (separators=(",", ":")).
