---
kind: fact
tags: [codex, sandbox, network]
by: 820b03cc-ed73-4b24-aa91-4afa82be93c7
date: 2026-12-22
source: PR #173
---
В песочнице codex (workspace-write) на pc-virt нет сети и DNS: команды, которым нужен брокер MQTT или HTTP (claude-wt notify-desktop, mqtt), из codex-ребёнка отказывают. Проверено 22.12, codex 0.178.
