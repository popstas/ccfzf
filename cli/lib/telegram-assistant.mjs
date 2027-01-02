// Общее `telegram send` и `telegram resolve`: stdin от пикера, подключённый чат сессии и запуск telegram-assistant.
import { setTimeout as sleep } from 'node:timers/promises';
import { readJson } from './sources.mjs';
import { legacyPaths } from './legacy.mjs';
import { runGroup } from './run-group.mjs';
import { cleanName } from './bus/render.mjs';
import { bareChat, stateFile, subFile } from './bus/telegram-in.mjs';
import { readCapped } from './commands/msg-hook.mjs';

const BUSY_TRIES = 4; // первый вызов и три повтора
const BUSY_PAUSE_MS = 1000;

export const count = (v) => Number.isSafeInteger(v) && v >= 0;

// null - не JSON. Битые байты и одиночный суррогат иначе молча заменились бы: ушёл бы не тот текст, что вычитан.
export function readStdin() {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readCapped(0, 1024 * 1024))); } catch { return null; }
}

// Подключённый чат сессии по тому же правилу, что telegram_links в ccfzf; null - не подключён.
export function connectedChat(env, sid) {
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

// cwd - домашний каталог: telegram-assistant берёт ./data/config.yml раньше своего.
export const assistant = (env, args, timeoutMs, input) => runGroup(env.TELEGRAM_ASSISTANT_BIN || 'telegram-assistant', args, {
  cwd: legacyPaths(env).home, env, input, timeoutMs,
});

export const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };

// Причина для человека - последняя непустая строка stderr без рамки справки.
export function reason(r) {
  if (r.spawnError) return r.spawnError.code === 'ENOENT' ? 'telegram-assistant not found' : r.spawnError.message;
  const last = r.stderr.split('\n').map((l) => l.replace(/[│╭╮╰╯─]/g, ' ').trim()).filter(Boolean).pop();
  return (r.stopped ?? last ?? (r.code === 0 ? 'unreadable answer of telegram-assistant' : `telegram-assistant exited with ${r.code}`)).slice(0, 500);
}

// Чем не удалось чтение списка. Оно ничего не меняет, поэтому код 2 - это и кривой адрес, и старая версия без команды.
function lookupFault(r) {
  if (r.spawnError) return 'usage';
  if (r.stopped) return 'failed';
  if (r.code === 1 && /^session locked:/m.test(r.stderr)) return 'busy';
  if (r.code === 1 && /FLOOD_WAIT|A wait of \d+ seconds|rate.limit/i.test(r.stderr)) return 'flood';
  return r.code === 2 ? 'usage' : 'failed';
}

// `messages lookup`: один запуск на весь список. {items} по одному на пункт или {error: usage|busy|flood|failed, why}.
// timeoutMs - потолок вместе с повторами на занятой сессии Telegram.
export async function lookup(env, asks, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 1; ; attempt += 1) {
    const r = await assistant(env, ['messages', 'lookup'], Math.max(1, deadline - Date.now()), JSON.stringify(asks));
    const items = r.code === 0 && !r.stopped && !r.spawnError ? parse(r.stdout)?.items : null;
    if (Array.isArray(items) && items.length === asks.length) return { items };
    const error = lookupFault(r);
    if (error !== 'busy' || attempt === BUSY_TRIES || Date.now() + BUSY_PAUSE_MS >= deadline) return { error, why: reason(r) };
    await sleep(BUSY_PAUSE_MS);
  }
}

const ITEM_ERRORS = new Map([['not_found', 'not-found'], ['message_not_found', 'reply-gone'], ['denied', 'denied']]);

// Топик сообщения из ответа lookup; null - вне топика.
export const topicOf = (message) => (count(message?.topic_id) && message.topic_id > 0 ? message.topic_id : null);

// Спрошено числом - в ответе тот же чат (метку -100 lookup не отдаёт).
const sameChat = (entity, chatId) => !/^-?\d+$/.test(entity) || bareChat(entity) === bareChat(chatId);

// Чем плох пункт ответа; null - годится. Годен только тот, где есть всё спрошенное: ответ без сообщения увёл бы
// отправку без reply, а другой чат показал бы чужое имя.
export function itemFault(answer, ask) {
  if (answer?.ok === false) {
    const error = ITEM_ERRORS.get(answer.error) ?? 'failed';
    return { error, why: cleanName(answer.why, 500) || error };
  }
  const ok = answer?.ok === true && Number.isSafeInteger(answer.chat?.chat_id) && answer.chat.chat_id !== 0
    && sameChat(ask.entity, answer.chat.chat_id) && (ask.message_id === null || answer.message?.id === ask.message_id);
  return ok ? null : { error: 'failed', why: 'unreadable answer of telegram-assistant' };
}
