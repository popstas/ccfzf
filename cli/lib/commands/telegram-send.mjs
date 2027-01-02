// claude-wt telegram send --session-id <uuid> [--check]: сообщение, вычитанное человеком в пикере, уходит в чат,
// подключённый к сессии (ADR 0015), или адресату из блока сообщения (ADR 0016) через `telegram-assistant messages
// send --approved`. Зовёт пикер по ssh; агенту запрещено (from-agent). Вход - JSON в stdin: {v:1, key, block,
// source, attempt, chatId, topic, text, startedAt?}; v:2 - ещё to: string|null (null - подключённый чат) и reply:
// int|null. Ответ - одна строка: {ok:true, messageId, title, replayed} - 0; у --check {ok:true, found, …};
// {ok:false, error, why} - 1, error: usage, from-agent, not-connected, chat-changed, reply-gone, lookup, denied, busy,
// flood; error unknown - 3: ушло или нет, неизвестно, проверяет --check.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { UUID, paths } from '../sources.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { exit } from '../legacy.mjs';
import { cleanName } from '../bus/render.mjs';
import { ensureDir } from '../bus/store.mjs';
import {
  dropSending, endSending, markSending, noteSent, sentIds, sentKey, stillSending, unmarkSending,
} from '../bus/telegram-in.mjs';
import {
  assistant, connectedChat, count, itemFault, lookup, parse, readStdin, reason, topicOf,
} from '../telegram-assistant.mjs';

// Вместе меньше 55 с: столько пикер ждёт ssh.
export const LOOKUP_MS = 12000; // сверка reply перед отправкой
export const SEND_MS = 40000; // сама отправка и чтение в --check
const TEXT_MAX = 4096; // предел сообщения Telegram
const PAGE = 100; // сколько последних сообщений читает --check
const SLACK_MS = 60000; // часы машины и Telegram
const CALLER_IDS = ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'ANTIGRAVITY_CONVERSATION_ID'];

const no = (code, error, why) => exit(code, { ok: false, error, why });
const unknown = (why) => no(3, 'unknown', why);

const USAGE = 'usage: claude-wt telegram send --session-id <uuid> [--check], '
  + 'stdin: {"v":1,"key","block","source","attempt","chatId","topic","text","startedAt" (with --check)}; '
  + '"v":2 adds "to" and "reply"';

function readBody(check) {
  const b = readStdin();
  const v2 = b?.v === 2;
  const to = v2 ? b.to ?? null : null;
  const reply = v2 ? b.reply ?? null : null;
  const ok = (v2 || b?.v === 1) && count(b.block) && count(b.attempt) && typeof b.source === 'string' && b.source !== ''
    && Number.isSafeInteger(b.chatId) && b.chatId !== 0
    && (b.topic == null || (count(b.topic) && b.topic > 0))
    && (to === null || (typeof to === 'string' && to !== ''))
    && (reply === null || (count(reply) && reply > 0))
    && typeof b.text === 'string' && b.text.trim() !== '' && b.text.length <= TEXT_MAX && !b.text.includes('\0')
    && Buffer.from(b.text).toString() === b.text
    && (!check || (Number.isFinite(b.startedAt) && b.startedAt > 0));
  return ok ? {
    ...b, topic: b.topic ?? null, to, reply,
  } : null;
}

// Повтор той же попытки отдаёт telegram-assistant тот же ключ и не шлёт второй раз.
function operationId(sid, b) {
  const parts = [sid, b.source, b.block, b.chatId, b.topic, b.text, b.attempt];
  if (b.v === 2) parts.push(b.to, b.reply); // ключ v:1 не меняется: по нему помнят отправленное до обновления
  return `cwt-${sid.slice(0, 8)}-${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)}`;
}

// Чем кончилась удачная попытка: <stateDir>/<sid>.tgops, строка «<чат> <id> <ключ>». По ней --check той же
// попытки отвечает, не читая чат: её id уже в .tgsent, и поиск его пропускает как прошлую отправку.
const opsFile = (env, sid) => join(paths(env).stateDir, `${sid}.tgops`);

function opMessage(env, sid, key) {
  let text;
  // Не прочиталась запись - не «попытки не было»: её id пропустили бы как прошлую отправку.
  try { text = readFileSync(opsFile(env, sid), 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    unknown(`cannot read the record of attempts: ${e.code ?? e.message}`);
  }
  const line = text.split('\n').map((l) => l.split(' ')).find((p) => p.length === 3 && p[2] === key);
  return line ? Number(line[1]) : null;
}

// Сперва своя запись, потом .tgsent: наоборот --check пропустил бы свой же id.
async function record(env, sid, chat, ids, key) {
  ensureDir(paths(env).stateDir);
  appendFileSync(opsFile(env, sid), `${chat} ${ids[0]} ${key}\n`, { mode: 0o600 });
  await noteSent(env, sid, chat, ids);
}

// Точно не ушло - имя ошибки; всё остальное неудачное - unknown. Код 2 у telegram-assistant - это и
// needs_review после отправки, поэтому «неверный ввод» узнаётся по тексту.
function notSent(r) {
  if (r.spawnError) return 'usage';
  if (r.stopped) return null;
  if (r.code === 3) return 'denied';
  if (r.code === 1 && /^session locked:/m.test(r.stderr)) return 'busy';
  if (r.code === 1 && /^(messages send failed: .*(FLOOD_WAIT|A wait of \d+ seconds)|Telegram rate limit)/m.test(r.stderr)) return 'flood';
  if (r.code === 2 && /No such option|^no entity found for/m.test(r.stderr)) return 'usage';
  return null;
}

// Без to адресат - подключённый чат: он должен быть тем, что видел человек. У v:2 топик сверяется, только если он есть
// у подписки: подключён весь форум - топик назвали карточка или reply.
function chatFault(chat, body) {
  if (!chat) return { error: 'not-connected', why: 'no Telegram chat is connected to this session' };
  const otherTopic = chat.topic !== body.topic && !(body.v === 2 && chat.topic === null);
  return chat.chatId !== body.chatId || otherTopic
    ? { error: 'chat-changed', why: 'the session is connected to another chat now' } : null;
}

// Сообщение, на которое отвечаем, ещё есть: без этого текст мог бы уйти без ответа или в ответ на другое.
async function checkReply(env, body, timeoutMs) {
  const ask = { entity: String(body.chatId), message_id: body.reply };
  const r = await lookup(env, [ask], timeoutMs);
  const fault = r.error ? r : itemFault(r.items[0], ask);
  if (fault) {
    const kept = ['reply-gone', 'denied', 'busy', 'flood', 'usage'].includes(fault.error);
    return { error: kept ? fault.error : 'lookup', why: fault.why };
  }
  // Топик - тот, что видел человек: resolve отдаёт топик самого сообщения.
  return topicOf(r.items[0].message) === body.topic
    ? null : { error: 'reply-gone', why: 'the message to reply to is in another topic' };
}

async function send(env, sid, body, timeouts) {
  const chat = body.to === null ? connectedChat(env, sid) : null;
  const early = body.to === null ? chatFault(chat, body) : null;
  if (early) no(1, early.error, early.why);
  const key = operationId(sid, body);
  // Метка - до сверки reply: иначе --check во время неё ответил бы found:false, а отправка пошла бы следом.
  markSending(env, sid, key);
  if (body.reply !== null) {
    // Пока шла сверка, подписку могли сменить.
    const fault = await checkReply(env, body, timeouts.lookup)
      ?? (body.to === null ? chatFault(connectedChat(env, sid), body) : null);
    if (fault) {
      unmarkSending(env, sid, key);
      no(1, fault.error, fault.why);
    }
  }
  const r = await assistant(env, [
    'messages', 'send', `--entity=${body.chatId}`, ...(body.topic ? ['--topic-id', String(body.topic)] : []),
    ...(body.reply ? ['--reply-to', String(body.reply)] : []),
    `--text=${body.text}`, '--parse-mode', 'plain', '--approved', '--operation-id', key,
  ], timeouts.send);
  const error = notSent(r);
  if (error) {
    unmarkSending(env, sid, key);
    no(1, error, reason(r));
  }
  const res = r.code === 0 && !r.stopped ? parse(r.stdout) : null;
  // Метка остаётся: сообщение могло уйти, и эхо не должно прийти раньше, чем --check найдёт его id.
  if (!Number.isSafeInteger(res?.telegram_message_id)) {
    // Не переписалась метка - --check подождёт её срок; ответ всё равно «неизвестно», а не отказ с кодом 1.
    try { endSending(env, sid, key); } catch (e) { process.stderr.write(`claude-wt telegram send: ${e.message}\n`); }
    unknown(reason(r));
  }
  const more = Array.isArray(res.telegram_message_ids) ? res.telegram_message_ids.filter(Number.isSafeInteger) : [];
  const ids = [...new Set([res.telegram_message_id, ...more])];
  // Отправлено: сбой записи эха не делает исход неизвестным.
  try {
    await record(env, sid, Number.isSafeInteger(res.telegram_chat_id) ? res.telegram_chat_id : body.chatId, ids, key);
    unmarkSending(env, sid, key);
  } catch (e) {
    process.stderr.write(`claude-wt telegram send: sent, but not recorded: ${e.message}\n`);
  }
  exit(0, {
    ok: true,
    messageId: res.telegram_message_id,
    title: chat?.title ?? (cleanName(res.chat_name, 120) || String(body.chatId)),
    replayed: res.replayed === true,
  });
}

const plain = (text) => String(text).replace(/\r\n/g, '\n').trim();

// Есть ли сообщение в чате. found:false - только когда всё с начала попытки прочитано и такого текста нет:
// пикер по нему отпирает карточку, и ошибка здесь - это второе сообщение человеку. recent не говорит, чьё
// сообщение (в личке у своих нет отправителя), поэтому своё подтверждает поиск `--from me`. То, что уже в
// .tgsent, - прошлые отправки, а не эта попытка.
async function check(env, sid, body, timeoutMs) {
  const key = operationId(sid, body);
  const found = (messageId) => {
    // Подписку могли сменить после попытки: имя чата - только если он тот же.
    const chat = connectedChat(env, sid);
    exit(0, {
      ok: true, found: true, messageId, title: chat?.chatId === body.chatId ? chat.title : String(body.chatId), replayed: false,
    });
  };
  // Порядок чтения обратен порядку записи (.tgops, .tgsent, снятие метки): что бы ни дописала отправка или
  // другая проверка посередине, id из .tgsent этой попытки уже виден в .tgops.
  let running;
  let sent;
  try {
    running = stillSending(env, sid, key);
    sent = sentIds(env, sid, { strict: true });
  } catch (e) { unknown(`cannot read the state of the sendings: ${e.code ?? e.message}`); }
  if (running) unknown('the sending is still running');
  const done = opMessage(env, sid, key);
  if (done !== null) found(done);

  const deadline = Date.now() + timeoutMs;
  const since = body.startedAt - SLACK_MS;
  const minutes = String(Math.max(1, Math.ceil((Date.now() - since) / 60000) + 1));
  const text = plain(body.text);
  const same = (m) => plain(m?.text) === text && !(Date.parse(m?.date) < since) && !sent.has(sentKey(body.chatId, m.id));
  // С reply тот же текст в ответ на другое сообщение - не эта попытка: занятый им id открыл бы повтор той карточки.
  const answersIt = (m) => body.reply === null || m.reply_to === body.reply;
  const read = async (args) => {
    const r = await assistant(env, [...args, '--limit', String(PAGE), '--minutes', minutes], Math.max(1, deadline - Date.now()));
    const res = r.code === 0 && !r.stopped && !r.spawnError ? parse(r.stdout) : null;
    if (!Array.isArray(res?.messages)) unknown(reason(r));
    // Запись без id или текста не сравнить - значит и «такого нет» не сказать.
    if (!res.messages.every((m) => Number.isSafeInteger(m?.id) && typeof m.text === 'string')) unknown('unreadable message in the answer of telegram-assistant');
    return res.messages;
  };
  const chat = `--entity=${body.chatId}`;
  const recent = await read(['messages', 'recent', chat]);
  const seen = recent.some(same);
  if (!seen && recent.length < PAGE) exit(0, { ok: true, found: false });
  // Поиск Telegram идёт по словам; самое длинное - самое редкое.
  const word = text.match(/[\p{L}\p{N}_]+/gu)?.sort((a, b) => b.length - a.length)[0].slice(0, 64);
  if (!word) unknown('the chat cannot be searched for this text');
  const mine = (await read([
    'messages', 'search', chat, '--from', 'me', `--query=${word}`,
    ...(body.topic ? ['--topic-id', String(body.topic)] : []),
  ])).find((m) => same(m) && answersIt(m));
  if (!mine) {
    unknown(seen ? 'the text is in the chat, but not confirmed as yours' : `more than ${PAGE} messages since the attempt`);
  }
  try {
    await record(env, sid, body.chatId, [mine.id], key);
    dropSending(env, sid, key);
  } catch (e) {
    process.stderr.write(`claude-wt telegram send --check: found, but not recorded: ${e.message}\n`);
  }
  found(mine.id);
}

export default async function telegramSend(argv, env) {
  if (CALLER_IDS.some((name) => env[name])) no(1, 'from-agent', 'only the human sends this, from the picker: an agent session may not');
  const { flags } = parseLegacyArgs(argv, { bool: ['check'] });
  const sessionId = flags['session-id'];
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) no(1, 'usage', USAGE);
  const body = readBody(flags.check === true);
  if (!body) no(1, 'usage', USAGE);
  // shortcut: подмены из env - только для тестов
  const timeouts = {
    send: Number(env.TELEGRAM_SEND_TIMEOUT_MS) || SEND_MS,
    lookup: Number(env.TELEGRAM_LOOKUP_TIMEOUT_MS) || LOOKUP_MS,
  };
  const sid = sessionId.toLowerCase();
  await (flags.check === true ? check(env, sid, body, timeouts.send) : send(env, sid, body, timeouts));
}
