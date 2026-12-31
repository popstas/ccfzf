// claude-wt bot [--once]: процесс бота claude-wt (docs/adr/0001-claude-wt-bot.md),
// long-poll getUpdates. User-служба systemd на pc-virt (deploy/claude-wt-bot.service).
//
// Логика апдейтов — bot/core.mjs; здесь — конфиг, опрос, живые зависимости:
// печать в любую сессию (type-session.mjs, строка журнала typed.jsonl с
// `command: "bot"`), имена и метки head. Это внутренняя функция бота, не
// команда для агентов: агенты печатают только детям (`session type`).
//
// Лог — строки JSON в stderr (journald): без текстов сообщений и без токена.
// --once — один опрос без ожидания и вся порождённая им работа (тесты, проверка).
//
// Очередь `notify --when-away` (held/, bot/held.mjs) обходится раз в SWEEP_EVERY_MS
// отдельно от long-poll (тот держит запрос до 50 с); обходы не накладываются. С --once
// - один обход после опроса. SIGTERM не рвёт отправку на середине: бот доходит до
// конца текущего обхода и выходит. В том же цикле раз в LIMITS_EVERY_MS - обход
// лимитов (limits-sweep.mjs, ADR 0013); его сбой очереди не мешает.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT } from '../out.mjs';
import { paths, readAgents, readJson } from '../sources.mjs';
import { registryRecord } from '../type.mjs';
import { resolveSession, resolveError } from '../resolve.mjs';
import { typeSession } from '../type-session.mjs';
import { picture } from './tree.mjs';
import { agentOf } from '../agents.mjs';
import { loadConfig } from '../bot/config.mjs';
import { apiBase, createApi } from '../bot/api.mjs';
import { botDir, createStore } from '../bot/store.mjs';
import { createBot, STALE_MS } from '../bot/core.mjs';
import { isAway, lastInputAt } from '../bot/away.mjs';
import { sweepHeld } from '../bot/held.mjs';
import { sendNotification } from '../bot/send.mjs';
import { heldPeer } from '../bot/peer.mjs';
import { alive } from './notify.mjs';
import { sttLoader } from '../bot/stt.mjs';
import { createLimits } from '../limits-sweep.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { sweepHookMail } from '../bus/codex-hook.mjs';
import { createSnoozed } from '../snoozed.mjs';
import { realSleep } from '../bus/adapters/common.mjs';

const ALLOWED_UPDATES = ['message', 'callback_query'];
const SWEEP_EVERY_MS = 10 * 1000;
const LIMITS_EVERY_MS = 60 * 1000;

export function liveDeps(env, config) {
  const p = paths(env);
  const isHead = (id) => readJson(join(p.headsDir, `${id}.json`))?.sessionId === id;
  return {
    typeInto: (id, text, meta = {}) => typeSession(env, id, text, {
      entry: { command: 'bot', from: 'telegram', kind: meta.kind ?? 'text' },
      already: true,
    }),
    sessionName: (id) => registryRecord(p.sessionsDir, id)?.name
      ?? readJson(join(p.headsDir, `${id}.json`))?.name
      ?? readJson(join(p.childrenDir, `${id}.json`))?.name ?? null,
    isHead,
    // Head сессии: она сама с меткой head или её head по реестру детей.
    headOf: (id) => {
      if (isHead(id)) return id;
      const h = readJson(join(p.childrenDir, `${id}.json`))?.headId;
      return h && isHead(h) ? h : null;
    },
    findHead: (name) => {
      let pic;
      try { pic = picture(env); } catch (e) { return { error: e.message }; }
      const r = resolveSession(name, { state: pic.state, agents: () => readAgents({ bin: pic.p.claudeBin }) });
      if (r.error) return { error: resolveError(name, r) };
      return isHead(r.id) ? { id: r.id } : { error: `${name} is not a head session (no head mark)` };
    },
    loadStt: sttLoader(config, env),
  };
}

// Записи очереди без tool - сессии Claude; прочих ищем в шине.
const onClaude = (rec) => agentOf(rec?.tool).liveFrom === 'claude-agents';

// Зависимости обхода очереди: состояние сессии - файлы хука, живость - реестр Claude Code,
// а у записи с tool (Codex, agy) - участник шины.
export function heldDeps(env, { api, store, config }) {
  const p = paths(env);
  const registry = (id) => { const r = registryRecord(p.sessionsDir, id); return r && alive(Number(r.pid)) ? r : null; };
  const nowSec = () => Math.floor(Date.now() / 1000);
  return {
    read: {
      state: (id) => readJson(join(p.stateDir, `${id}.state.json`)),
      asked: (id) => existsSync(join(p.stateDir, `${id}.asked.json`)),
      live: (id, rec) => (onClaude(rec) ? registry(id) !== null : heldPeer(env, id).live),
    },
    away: () => isAway(p.windowsDir, config.awayAfterSec, nowSec()),
    inputAt: () => lastInputAt(p.windowsDir, nowSec()),
    withinSec: config.awayWithinSec,
    // Отказ Telegram: op возвращает в `held` обход (sweepHeld), release не нужен.
    // Уведомление уходит и после закрытия сессии: имя, cwd и метка head - тогда из записи.
    send: (rec) => {
      const r = onClaude(rec) ? registry(rec.sessionId) : heldPeer(env, rec.sessionId);
      return sendNotification({
        api, store, config, env, op: rec.op, session: rec.sessionId, text: rec.text, cwd: r?.cwd ?? rec.cwd,
        name: r?.name || rec.name || rec.sessionId.slice(0, 8),
        head: rec.head === true || readJson(join(p.headsDir, `${rec.sessionId}.json`))?.sessionId === rec.sessionId,
        release: () => {},
      });
    },
  };
}

export default async function bot(args, opts, env) {
  if (args.length) return { code: EXIT.REFUSED, error: `unexpected argument ${args[0]}; usage: bot [--once]` };
  const { config, error } = loadConfig(env);
  if (error) return { code: EXIT.REFUSED, error };
  const store = createStore(botDir(env));
  const api = createApi({ token: config.token, base: apiBase(env) });
  const log = (o) => process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), ...o })}\n`);
  const b = createBot({ api, store, config, log, ...liveDeps(env, config) });

  const once = opts.once === true;
  const pollSec = Math.max(0, Math.min(50, Number(env.CLAUDE_WT_BOT_POLL_SEC ?? 50) || 0));
  let stopping = false;
  let polling = false;
  let sweeping = false;
  let wake = () => {};
  // Ждём getUpdates или обход очереди: рвать можно только пустое ожидание.
  const stop = () => { stopping = true; wake(); if (polling && !sweeping) process.exit(0); };
  if (!once) { process.on('SIGTERM', stop); process.on('SIGINT', stop); }

  const held = heldDeps(env, { api, store, config });
  const retryAt = new Map();
  const mail = {
    async sweep() {
      const started = await sweepHookMail(openBus(env));
      if (started) log({ event: 'mail-wake', started });
    },
  };
  const minutely = [createLimits(env, { log }), createSnoozed(env), mail];
  let limitsAt = 0;
  const sweepLimits = async () => {
    if (stopping || Date.now() - limitsAt < LIMITS_EVERY_MS) return;
    limitsAt = Date.now();
    for (const job of minutely) {
      try {
        await job.sweep();
      } catch (e) {
        log({ event: 'limits-failed', error: api.redact(e?.message ?? String(e)) });
      }
    }
  };
  const sweep = async () => {
    sweeping = true;
    try {
      try {
        await sweepHeld({ store, ...held, log, retryAt, stopping: () => stopping });
      } catch (e) {
        log({ event: 'sweep-failed', error: api.redact(e?.message ?? String(e)) });
      }
      await sweepLimits();
    } finally {
      sweeping = false;
      if (stopping && polling) process.exit(0);
    }
  };
  const sweeper = once ? null : (async () => {
    while (!stopping) {
      await sweep();
      await new Promise((res) => { wake = res; setTimeout(res, SWEEP_EVERY_MS).unref(); });
    }
  })();

  log({ event: 'start', stt: config.stt });
  let first = true;
  let backoff = 5000;
  let handled = 0;
  while (!stopping) {
    const st = store.getOffset();
    // Прошлый удачный опрос был дольше STALE_MS назад (бот лежал или сеть
    // пропадала): время нажатия накопившихся кнопок неизвестно — их не печатаем.
    const backlogStale = !st.polledAt || Date.now() - st.polledAt > STALE_MS;
    const timeout = first || once ? 0 : pollSec;
    let updates;
    polling = true;
    try {
      updates = await api.call('getUpdates', {
        ...(st.offset ? { offset: st.offset } : {}), timeout, allowed_updates: ALLOWED_UPDATES,
      }, { timeoutMs: (timeout + 15) * 1000 });
      backoff = 5000;
    } catch (e) {
      polling = false;
      log({ event: 'poll-failed', error: e.message, ...(e.code === 409 ? { hint: 'another bot instance is polling' } : {}) });
      if (once) return { code: EXIT.REFUSED, error: e.message };
      await realSleep(e.retryAfter ? e.retryAfter * 1000 : backoff);
      backoff = Math.min(backoff * 2, 60000);
      continue;
    }
    polling = false;
    for (const u of Array.isArray(updates) ? updates : []) {
      if (!Number.isSafeInteger(u?.update_id)) continue;
      // offset — до обработки: упавший после печати бот не повторит апдейт.
      store.putOffset({ offset: u.update_id + 1, polledAt: Date.now() });
      handled += 1;
      try {
        await b.handleUpdate(u, { backlogStale });
      } catch (e) {
        log({ event: 'update-failed', updateId: u.update_id, error: api.redact(e?.message ?? String(e)) });
      }
    }
    store.putOffset({ ...store.getOffset(), polledAt: Date.now() });
    first = false;
    if (once) {
      await b.idle();
      await sweep();
      return { code: EXIT.OK, result: 'once', updates: handled, text: `handled ${handled} update(s)` };
    }
  }
  await sweeper;
  return { code: EXIT.OK, result: 'stopped' };
}
