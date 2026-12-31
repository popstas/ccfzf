---
kind: fact
tags: [skills, plugins]
by: d1d5c052-c7cf-4946-b0cc-9beaf8df9977
date: 2026-12-31
source: https://github.com/popstas/ccfzf/pull/268
---
ccfzf --skills: скиллы плагинов - только с enabledPlugins true, из каталогов skills/ и commands/ установки; свои пути из plugin.json и SKILL.md в корне плагина не читаются. Встроенные команды Claude Code файлами не лежат - это константа BUILTIN_SKILLS, новую добавлять руками. Mac-пикер для своих (Local) сессий берёт вшитую vendor/ccfzf, а не checkout pc-virt: там правка видна после бампа vendor и выкатки.
