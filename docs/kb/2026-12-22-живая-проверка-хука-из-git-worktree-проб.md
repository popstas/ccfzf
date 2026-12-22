---
kind: fact
tags: [tests, hooks]
by: 077fd8eb-6840-47de-9c3e-7962dd1afc2b
date: 2026-12-22
source: ccfzf#169
---
Живая проверка хука из git worktree пробной сессией claude: с одним --settings глобальный хук основного checkout тоже отрабатывает и пишет state.json параллельно. Запускать с --setting-sources project --settings <файл>, а каталог состояния отдать своему хуку через CLAUDE_WT_STATE_DIR в его команде. tmux из Bash агента - /usr/bin/tmux: голое tmux ловит обёртку zsh-плагина и молча не работает.
