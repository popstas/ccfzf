---
kind: fact
tags: [mac, manager, tracker]
by: 6d9bdb98-9f71-4519-b7ad-87f481886c64
date: 2026-12-28
source: popstas/ccfzf#225
---
Менеджер мака (macos-windows-manager, с PR #19) пишет в трекер http и openSession: false. Служит только focus, place, session-unread (session-seen, cache-warn, taskbar-hide принимает и ничего не делает); на say, session-new, session-open, snapshot-restore, bell-mail отвечает 404. Поэтому всё, что в ccfzf шлёт запросы по адресам из трекеров этих маршрутов (выбор машины claude-wt, тихие письма Codex), отсекает openSession: false, а не только наличие http.
