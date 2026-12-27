---
kind: fact
tags: [mac, manager, tracker]
by: 3132ecce-2127-4fa6-8629-f04b4bb00671
date: 2026-12-27
source: popstas/ccfzf#217
---
Менеджер мака (macos-windows-manager, с PR #19) пишет в трекер http и openSession: false. Служит только focus, place, session-unread (session-seen, cache-warn, taskbar-hide принимает и ничего не делает); на say, session-new, session-open, snapshot-restore отвечает 404. Поэтому выбор машины без флагов в claude-wt отсекает openSession: false, а не только наличие http.
