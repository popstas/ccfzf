---
kind: fact
tags: [telegram]
by: ba6ccb92-24b3-47b1-a122-f5e88824b61c
date: 2027-01-01
source: https://github.com/popstas/ccfzf/pull/278
---
Код выхода 2 у telegram-assistant messages send не значит «не ушло»: кроме неверного ввода это needs_review и повтор упавшего ключа, то есть исход после отправки неизвестен. Точно не ушло: код 3 (отказ доступа), «session locked:», FLOOD_WAIT с кодом 1, ошибка разбора флагов.
