// claude-wt telegram connect|disconnect|status: ответы из чата Telegram приходят в свою сессию (ADR 0009).
// Команда только пишет подписку и ждёт ответа telegram-resender; доставляет приёмник шины (bus/telegram-in.mjs).
// ctx нужен тестам: bus, startPid, waitMs и pollMs ожидания ответа.
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { EXIT } from '../out.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { realSleep } from '../bus/adapters/common.mjs';
import {
  caller, joinSelf, whoAmI,
} from '../bus/identity.mjs';
import { cleanName, errorText, REASON_MAX } from '../bus/render.mjs';
import { readJson } from '../bus/store.mjs';
import {
  SID, connectDir, dropConnect, hasSub, importBatches, stateFile, subFile, writeSub,
} from '../bus/telegram-in.mjs';
import { telegramConfigPath } from '../telegram-config.mjs';

const WAIT_MS = 15000;
const POLL_MS = 300;
// Больше 120 с не действует: столько resender копит пачку самое большее.
const DELAY = { def: 10, max: 120 };

const refused = (error) => ({ code: EXIT.REFUSED, error });

// Своя сессия Claude Code: {bus, who} или {result}.
function setup(rest, args, env, ctx) {
  if (rest.length !== args) return { result: refused(args ? 'give one chat: telegram connect <chat>' : `unexpected argument: ${rest[0]}`) };
  const bus = ctx.bus ?? openBus(env);
  const agent = caller(bus, ctx.startPid ?? process.ppid);
  // Письма из чата приносит приёмник простаивающей сессии; у кого его нет (доставка push) - отказ.
  if (!agent.error && agent.adapter.wake !== 'waiter') {
    return { result: refused(`telegram connect works only in a Claude Code session, not ${agent.adapter.tool}`) };
  }
  const who = whoAmI(bus, ctx.startPid ?? process.ppid);
  if (who.error) return { result: refused(who.error) };
  if (!SID.test(who.id)) return { result: refused(`unexpected session id: ${who.id}`) };
  return { bus, who };
}

// Целое от 1 или null.
const whole = (v) => (/^[1-9]\d{0,9}$/.test(v) ? Number(v) : null);

export async function connect(rest, opts, env, ctx = {}) {
  const chat = String(rest[0] ?? '').trim();
  const topic = opts.topic === undefined ? null : whole(opts.topic);
  if (opts.topic !== undefined && topic === null) return refused('--topic must be a positive integer');
  const delaySec = opts.delay === undefined ? DELAY.def : whole(opts.delay);
  if (delaySec === null || delaySec > DELAY.max) return refused(`--delay must be an integer 1..${DELAY.max}`);
  const { result, bus, who } = setup(rest, 1, env, ctx);
  if (result) return result;
  if (!chat) return refused('give one chat: telegram connect <chat>');
  // Своя папка data/ у telegram-resender уже есть; нет её - ждать некого, и чужих папок не создаём.
  const dir = connectDir(bus.env);
  if (!dir) return refused(`telegram folder is not set: put CLAUDE_WT_TELEGRAM_DIR=<folder> into ${telegramConfigPath(bus.env)}`);
  if (!existsSync(dirname(dir))) return refused(`no telegram-resender data folder: ${dirname(dir)}`);
  const joined = await joinSelf(bus, who);
  if (joined.error) return refused(joined.error);
  const requestId = randomUUID();
  let state = null;
  try {
    writeSub(bus.env, who.id, {
      v: 1, sessionId: who.id, chat, topic, delaySec, requestId,
    });
    const until = Date.now() + (ctx.waitMs ?? WAIT_MS);
    for (;;) {
      const s = readJson(stateFile(bus.env, who.id));
      if (s?.requestId === requestId) { state = s; break; }
      if (Date.now() >= until) break;
      await realSleep(ctx.pollMs ?? POLL_MS);
    }
  } catch (e) {
    dropConnect(bus.env, who.id);
    return refused(`not connected: ${errorText(e)}`);
  }
  if (state?.ok !== true) {
    // Несданные пачки прежнего чата остаются: их доставит приёмник.
    dropConnect(bus.env, who.id);
    return refused(state
      ? `not connected: ${cleanName(state.error, REASON_MAX) || 'telegram-resender refused'}`
      : `not connected: telegram-resender did not answer in ${Math.round((ctx.waitMs ?? WAIT_MS) / 1000)} s`);
  }
  const title = cleanName(state.title) || cleanName(chat);
  const used = state.topic ?? topic;
  return {
    code: EXIT.OK, chat, chatId: state.chatId ?? null, title, topic: used, delaySec, text: `подключено: ${title}${used == null ? '' : `, топик ${used}`}`,
  };
}

export async function disconnect(rest, opts, env, ctx = {}) {
  const { result, bus, who } = setup(rest, 0, env, ctx);
  if (result) return result;
  const was = hasSub(bus.env, who.id);
  // Пачка могла ждать конца вызова (importBatches), а disconnect сам вызов: сперва в ящик, потом стираем.
  await importBatches(bus, who.id, { wait: false });
  try {
    dropConnect(bus.env, who.id, { batches: true });
  } catch (e) {
    return refused(errorText(e));
  }
  return { code: EXIT.OK, disconnected: was, text: was ? 'отключено' : 'не было подключено' };
}

export async function status(rest, opts, env, ctx = {}) {
  const { result, bus, who } = setup(rest, 0, env, ctx);
  if (result) return result;
  const sub = readJson(subFile(bus.env, who.id));
  if (!sub) return { code: EXIT.OK, connected: false, text: 'не подключено' };
  const state = readJson(stateFile(bus.env, who.id));
  const mine = state?.requestId === sub.requestId;
  // Подписка есть, а resender потом отказал: сообщения не приходят.
  if (mine && state.ok === false) {
    const reason = cleanName(state.error, REASON_MAX) || 'telegram-resender refused';
    return {
      code: EXIT.OK, connected: false, chat: sub.chat, reason, text: `не подключено: ${reason}\nчат: ${cleanName(sub.chat)}`,
    };
  }
  const ok = mine && state.ok === true;
  const title = (ok && cleanName(state.title)) || cleanName(sub.chat);
  const topic = (ok ? state.topic : null) ?? sub.topic ?? null;
  return {
    code: EXIT.OK,
    connected: true,
    chat: sub.chat,
    title,
    topic,
    delaySec: sub.delaySec,
    text: `чат: ${title}\nтопик: ${topic ?? 'нет'}\nзадержка: ${sub.delaySec} с`,
  };
}
