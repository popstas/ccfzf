// claude-wt telegram send --session-id <uuid> [--check]: сообщение, вычитанное человеком в пикере, уходит в чат,
// подключённый к сессии, через `telegram-assistant messages send --approved` (ADR 0015). Зовёт пикер по ssh;
// агенту запрещено (from-agent). Вход - JSON в stdin: {v:1, key, block, source, attempt, chatId, topic, text,
// startedAt?}. Ответ - одна строка: {ok:true, messageId, title, replayed} - 0; у --check {ok:true, found, …};
// {ok:false, error, why} - 1, error: usage, from-agent, not-connected, chat-changed, denied, busy, flood;
// error unknown - 3: ушло или нет, неизвестно, проверяет --check.
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { UUID, paths, readJson } from '../sources.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { exit, legacyPaths } from '../legacy.mjs';
import { runGroup } from '../run-group.mjs';
import { cleanName } from '../bus/render.mjs';
import { ensureDir } from '../bus/store.mjs';
import {
  dropSending, endSending, markSending, noteSent, sentIds, sentKey, stateFile, stillSending, subFile, unmarkSending,
} from '../bus/telegram-in.mjs';
import { readCapped } from './msg-hook.mjs';

const TIMEOUT_MS = 40000;
const TEXT_MAX = 4096; // предел сообщения Telegram
const PAGE = 100; // сколько последних сообщений читает --check
const SLACK_MS = 60000; // часы машины и Telegram
const CALLER_IDS = ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'ANTIGRAVITY_CONVERSATION_ID'];

const no = (code, error, why) => exit(code, { ok: false, error, why });
const unknown = (why) => no(3, 'unknown', why);

const USAGE = 'usage: claude-wt telegram send --session-id <uuid> [--check], '
  + 'stdin: {"v":1,"key","block","source","attempt","chatId","topic","text","startedAt" (with --check)}';

const count = (v) => Number.isSafeInteger(v) && v >= 0;

function readBody(check) {
  let b = null;
  // Битые байты и одиночный суррогат иначе молча заменились бы: ушёл бы не тот текст, что вычитан.
  try { b = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readCapped(0, 1024 * 1024))); } catch { /* не JSON */ }
  const ok = b?.v === 1 && count(b.block) && count(b.attempt) && typeof b.source === 'string' && b.source !== ''
    && Number.isSafeInteger(b.chatId) && b.chatId !== 0
    && (b.topic == null || (count(b.topic) && b.topic > 0))
    && typeof b.text === 'string' && b.text.trim() !== '' && b.text.length <= TEXT_MAX && !b.text.includes('\0')
    && Buffer.from(b.text).toString() === b.text
    && (!check || (Number.isFinite(b.startedAt) && b.startedAt > 0));
  return ok ? { ...b, topic: b.topic ?? null } : null;
}

// Подключённый чат сессии по тому же правилу, что telegram_links в ccfzf; null - не подключён.
function connectedChat(env, sid) {
  const sub = readJson(subFile(env, sid));
  const state = readJson(stateFile(env, sid));
  if (typeof sub?.requestId !== 'string' || state?.requestId !== sub.requestId || state.ok !== true
    || !Number.isSafeInteger(state.chatId)) return null;
  const topic = state.topic ?? sub.topic;
  return {
    chatId: state.chatId,
    topic: Number.isInteger(topic) && topic > 0 ? topic : null,
    title: cleanName(state.title, 120) || cleanName(sub.chat, 120),
  };
}

// Повтор той же попытки отдаёт telegram-assistant тот же ключ и не шлёт второй раз.
function operationId(sid, b) {
  const parts = [sid, b.source, b.block, b.chatId, b.topic, b.text, b.attempt];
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

// cwd - домашний каталог: telegram-assistant берёт ./data/config.yml раньше своего.
const assistant = (env, args, timeoutMs) => runGroup(env.TELEGRAM_ASSISTANT_BIN || 'telegram-assistant', args, {
  cwd: legacyPaths(env).home, env, timeoutMs,
});

const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };

// Причина для человека - последняя непустая строка stderr без рамки справки.
function reason(r) {
  if (r.spawnError) return r.spawnError.code === 'ENOENT' ? 'telegram-assistant not found' : r.spawnError.message;
  const last = r.stderr.split('\n').map((l) => l.replace(/[│╭╮╰╯─]/g, ' ').trim()).filter(Boolean).pop();
  return (r.stopped ?? last ?? (r.code === 0 ? 'unreadable answer of telegram-assistant' : `telegram-assistant exited with ${r.code}`)).slice(0, 500);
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

async function send(env, sid, body, timeoutMs) {
  const chat = connectedChat(env, sid);
  if (!chat) no(1, 'not-connected', 'no Telegram chat is connected to this session');
  if (chat.chatId !== body.chatId || chat.topic !== body.topic) no(1, 'chat-changed', 'the session is connected to another chat now');
  const key = operationId(sid, body);
  markSending(env, sid, key);
  const r = await assistant(env, [
    'messages', 'send', `--entity=${body.chatId}`, ...(body.topic ? ['--topic-id', String(body.topic)] : []),
    `--text=${body.text}`, '--parse-mode', 'plain', '--approved', '--operation-id', key,
  ], timeoutMs);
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
    ok: true, messageId: res.telegram_message_id, title: chat.title, replayed: res.replayed === true,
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
  ])).find(same);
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
  const timeoutMs = Number(env.TELEGRAM_SEND_TIMEOUT_MS) || TIMEOUT_MS; // shortcut: подмена только для тестов
  await (flags.check === true ? check : send)(env, sessionId.toLowerCase(), body, timeoutMs);
}
