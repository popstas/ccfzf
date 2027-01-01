---
kind: fact
tags: [telegram]
by: ba6ccb92-24b3-47b1-a122-f5e88824b61c
date: 2027-01-01
source: https://github.com/popstas/ccfzf/pull/278
---
telegram-assistant messages recent в личке не называет отправителя своих сообщений (sender: null), и свои от чужих по нему не отличить. Своё подтверждает messages search --from me (нужен --query: поиск Telegram идёт по словам, сообщение из одних эмодзи не найти).
