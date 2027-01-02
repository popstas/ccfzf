// claude-wt telegram resolve --session-id <uuid>: настоящие адресаты и цитируемые сообщения карточек пикера -
// по данным Telegram, а не со слов агента (ADR 0016). Только чтение, одним `telegram-assistant messages lookup`.
// Вход - JSON в stdin: {v:1, items:[{to, reply, topic}]}, 1-20 пунктов; to: null - подключённый чат. Ответ - одна
// строка: {ok:true, items} - 0, пункт - {ok:true, chatId, topic, title, username, kind, members, reply} или
// {ok:false, error: not-found|reply-gone|wrong-topic|denied|not-connected|failed, why};
// {ok:false, error: usage|busy|flood|failed, why} - 1.
import { UUID } from '../sources.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { exit } from '../legacy.mjs';
import { cleanName } from '../bus/render.mjs';
import {
  connectedChat, count, itemFault, lookup, readStdin, topicOf,
} from '../telegram-assistant.mjs';

export const RESOLVE_MS = 30000;
const ITEMS_MAX = 20;
const KIND = { user: 'user', bot: 'bot', basic_group: 'group', supergroup: 'group', channel: 'channel' };

const USAGE = 'usage: claude-wt telegram resolve --session-id <uuid>, '
  + `stdin: {"v":1,"items":[{"to","reply","topic"}]} (1-${ITEMS_MAX} items)`;

const no = (code, error, why) => exit(code, { ok: false, error, why });
const miss = (error, why) => ({ ok: false, error, why });
const positive = (v) => v === null || (count(v) && v > 0);

function readItems() {
  const b = readStdin();
  if (b?.v !== 1 || !Array.isArray(b.items) || b.items.length < 1 || b.items.length > ITEMS_MAX) return null;
  // Строка или список вместо пункта иначе стали бы карточкой без to - подключённым чатом.
  if (!b.items.every((it) => it !== null && typeof it === 'object' && !Array.isArray(it))) return null;
  const items = b.items.map((it) => ({ to: it.to ?? null, reply: it.reply ?? null, topic: it.topic ?? null }));
  const ok = items.every((it) => (it.to === null || (typeof it.to === 'string' && it.to !== ''))
    && positive(it.reply) && positive(it.topic));
  return ok ? items : null;
}

function resolved(item, ask, answer, sub) {
  const fault = itemFault(answer, ask);
  if (fault) return miss(fault.error, fault.why);
  const { chat } = answer;
  const title = cleanName(chat.title, 120);
  // Без имени человеку нечего проверить.
  if (!Object.hasOwn(KIND, chat.kind) || title === '') return miss('failed', 'unreadable answer of telegram-assistant');
  const message = ask.message_id === null ? null : answer.message;
  const at = topicOf(message);
  // Без to чат и топик - подписки: send сверяет их с ней, поэтому топик другой, чем у неё, не отдаётся.
  const pinned = item.to === null ? sub.topic : null;
  const want = item.topic ?? pinned;
  if ((pinned !== null && want !== pinned) || (message && want !== null && at !== want)) {
    return miss('wrong-topic', `the ${message ? 'message' : 'card'} is in another topic`);
  }
  return {
    ok: true,
    // Без to - id в форме подписки (-100…): lookup отдаёт его без метки, и send счёл бы это сменой чата.
    chatId: item.to === null ? sub.chatId : chat.chat_id,
    topic: want ?? at,
    title,
    username: cleanName(chat.username) || null,
    kind: KIND[chat.kind],
    members: count(chat.participants_count) ? chat.participants_count : null,
    reply: message && {
      id: message.id,
      author: cleanName(message.author, 120),
      date: message.date,
      text: typeof message.text === 'string' ? message.text : '',
    },
  };
}

export default async function telegramResolve(argv, env) {
  const { flags } = parseLegacyArgs(argv);
  const sessionId = flags['session-id'];
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) no(1, 'usage', USAGE);
  const items = readItems();
  if (!items) no(1, 'usage', USAGE);

  const sub = connectedChat(env, sessionId.toLowerCase());
  const asks = items.map((it) => {
    const entity = it.to ?? (sub ? String(sub.chatId) : null);
    return entity === null ? null : { entity, message_id: it.reply };
  });
  const asked = asks.filter(Boolean);
  let answers = [];
  if (asked.length) {
    const timeoutMs = Number(env.TELEGRAM_RESOLVE_TIMEOUT_MS) || RESOLVE_MS; // shortcut: подмена только для тестов
    const r = await lookup(env, asked, timeoutMs);
    if (r.error) no(1, r.error, r.why);
    answers = r.items;
  }
  let next = 0;
  exit(0, {
    ok: true,
    items: items.map((it, i) => (asks[i]
      ? resolved(it, asks[i], answers[next++], sub)
      : miss('not-connected', 'no Telegram chat is connected to this session'))),
  });
}
