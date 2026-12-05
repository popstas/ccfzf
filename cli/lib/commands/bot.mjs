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
import { join } from 'node:path';
import { EXIT } from '../out.mjs';
import { paths, readAgents, readJson } from '../sources.mjs';
import { registryRecord } from '../type.mjs';
import { resolveSession, resolveError } from '../resolve.mjs';
import { typeSession } from '../type-session.mjs';
import { picture } from './tree.mjs';
import { loadConfig } from '../bot/config.mjs';
import { apiBase, createApi } from '../bot/api.mjs';
import { botDir, createStore } from '../bot/store.mjs';
import { createBot, STALE_MS } from '../bot/core.mjs';
import { sttLoader } from '../bot/stt.mjs';

const ALLOWED_UPDATES = ['message', 'callback_query'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const stop = () => { stopping = true; if (polling) process.exit(0); };
  if (!once) { process.on('SIGTERM', stop); process.on('SIGINT', stop); }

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
      await sleep(e.retryAfter ? e.retryAfter * 1000 : backoff);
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
      return { code: EXIT.OK, result: 'once', updates: handled, text: `handled ${handled} update(s)` };
    }
  }
  return { code: EXIT.OK, result: 'stopped' };
}
