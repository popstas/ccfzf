---
kind: fact
tags: [telegram, notify]
by: 724faf55-bfa4-41d1-aaf3-7efaaf5fee35
date: 2026-12-24
source: ccfzf#185
---
Telegram sendRichMessage (Bot API): поле markdown портит тексты агентов (<sessionId> пропадает, __init__.py становится ссылкой, одиночные переводы строк слипаются), поэтому notify шлёт поле html. Опасный отказ - молчаливый: Telegram отвечает OK, а текст спрятан в незакрытом details; откат на простой текст есть только на 400.
