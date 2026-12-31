// claude-wt notify-card <text> --type alert|busy|success [--for 30s] | --clear: карточка сессии
// на доске и рабочем столе nb. Хранит и рисует её менеджер окон nb (windows11-manager):
// POST /claude-wt/notify-card {id, who, type, text, ttlMs} | {id, clear: true}
//   → {ok: true, shown, count} | 400 {error}.
// Claude, Codex, agy: id и cwd - как у head (currentHead). Не опознана сессия - отказ:
// карточка одна на сессию, без id её нечем заменить и снять.
import { EXIT } from '../out.mjs';
import { currentHead } from '../current-head.mjs';
import { paths, readTrackers } from '../sources.mjs';
import { managerFor, post, answer, timeoutMs } from '../manager.mjs';
import { sayText } from './say.mjs';
import { nbProject } from './notify-desktop.mjs';

export const HOST = 'popstas-nb';
const PATH = '/claude-wt/notify-card';
const TYPES = ['alert', 'busy', 'success'];
const UNIT_MS = { s: 1000, m: 60000, h: 3600000 };
// Больше не влезает на клавишу: отказ, а не обрезка.
const MAX_CARD_TEXT = 40;

export function parseFor(s) {
  const m = /^(\d+)([smh])$/.exec(s);
  const ms = m ? m[1] * UNIT_MS[m[2]] : 0;
  return ms >= 1000 && ms <= 24 * UNIT_MS.h ? ms : null;
}

// Аргументы → {clear} | {type, text, ttlMs} | {error}.
function cardOf(args, opts) {
  if (opts.clear) {
    const extra = args.length || opts.stdin || opts.type !== undefined || opts.for !== undefined;
    return extra ? { error: '--clear takes no text, --stdin, --type or --for' } : { clear: true };
  }
  if (!TYPES.includes(opts.type)) return { error: `--type needs one of: ${TYPES.join(', ')}` };
  const ttlMs = opts.for === undefined ? 30 * UNIT_MS.m : parseFor(opts.for);
  if (ttlMs === null) return { error: `bad --for: ${opts.for} (30s, 5m, 1h; from 1s to 24h)` };
  const t = sayText(args, opts);
  if (t.error) return t;
  const text = t.text.replace(/\s+/g, ' ').trim();
  if (text.length > MAX_CARD_TEXT) return { error: `text too long: ${text.length} chars, a card takes ${MAX_CARD_TEXT} at most` };
  return { type: opts.type, text, ttlMs };
}

export default async function notifyCard(args, opts, env) {
  const refuse = (error) => ({ code: EXIT.REFUSED, error });
  if (opts.machine !== undefined) return refuse(`notify-card goes to ${HOST} only: no --machine, --url names another manager`);
  const card = cardOf(args, opts);
  if (card.error) return refuse(card.error);
  let me;
  try { me = await currentHead(env); } catch (e) { return refuse(`session not identified: ${e.out?.error ?? e.message}`); }
  const trackers = opts.url === undefined ? readTrackers(paths(env).windowsDir) : [];
  const m = managerFor({ host: HOST, trackers, url: opts.url });
  if (m.error) return { code: m.code, error: m.error };
  const id = me.headId;
  const body = card.clear ? { id, clear: true } : { id, who: nbProject(env, me.cwd ?? process.cwd()).name, ...card };
  const r = await post(m.url, PATH, body, { timeoutMs: timeoutMs(env) });
  const res = answer(r);
  const out = { url: m.url, id };
  if (res.code !== EXIT.OK) {
    // Неизвестный путь менеджер отвечает 404 {error: 'Not found'}; отказ по контракту - 400.
    return { ...out, code: res.code, error: r.status === 404 ? `manager has no ${PATH} (old manager?)` : res.error };
  }
  const { shown, count } = res.body;
  const text = card.clear ? `card cleared on nb, cards left: ${count}`
    : `${shown ? 'card shown on nb' : 'card accepted, not the visible card now'}, cards: ${count}`;
  return { ...out, code: EXIT.OK, shown, count, text };
}
