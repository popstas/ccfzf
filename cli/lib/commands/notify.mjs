// claude-wt notify --session <sessionId> --op <OP_ID> (--stdin | --file <f>):
// сообщение Стасу через бота claude-wt (docs/adr/0001-claude-wt-bot.md).
//
// Идемпотентно по OP_ID, как `morning-time.sh --send`: повтор печатает
// `replayed` и ничего не шлёт. OP_ID занимается до отправки (ops/<OP_ID>.json,
// O_EXCL): Telegram ответил отказом — метка снимается, можно повторить; ответа
// нет (сеть) — метка остаётся с исходом unknown, код 3: сообщение могло уйти,
// повтор того же OP_ID его не продублирует.
//
// Шапка `[имя сессии]` (по sessionId из реестра, агент её не задаёт): Стас
// видит, куда уйдёт ответ. Пронумерованные вопросы (hooks/choices.py
// --questions, по исходному тексту) — кнопки `1a`, `1b`…; первая строка с
// `ADR NNNN` — «Вето». Remote Control head — командой боту `/rc [имя]`, кнопки
// нет; метка head (~/.ccfzf/heads/<id>.json) пишется в запись для старых кнопок.
//
// Текст — markdown агента, уходит HTML (parse_mode HTML, bot/format.mjs).
// Telegram не разобрал HTML (400 can't parse entities) — та же часть уходит
// исходным текстом без parse_mode. Саму отправку делает bot/send.mjs.
//
// --when-away: Стас за компом (bot/away.mjs) - вопрос не уходит, а кладётся в
// очередь held/ (результат `held`); службу `claude-wt-bot` досылает или снимает
// (bot/held.mjs). Отошёл или бот не работает - шлёт сразу, как без флага.
// Новый OP_ID той же сессии снимает её прежний вопрос из очереди (`superseded`).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT } from '../out.mjs';
import { paths, readJson } from '../sources.mjs';
import { registryRecord } from '../type.mjs';
import { loadConfig } from '../bot/config.mjs';
import { apiBase, createApi } from '../bot/api.mjs';
import { botDir, createStore, OP_ID, SESSION_ID } from '../bot/store.mjs';
import { isAway } from '../bot/away.mjs';
import { questionsOf, sendNotification } from '../bot/send.mjs';

const USAGE = 'usage: notify --session <sessionId> --op <OP_ID> (--stdin | --file <path>) [--when-away]';
const MAX_INPUT = 64 * 1024;
const BOT_ALIVE_MS = 3 * 60 * 1000;

// Прежние вопросы сессии в очереди теряют силу: op - dropped, запись снята. Метка
// ставится до снятия записи: упали между ними - бот увидит запись с чужим op и снимет её сам.
function supersede(store, session, except) {
  for (const h of store.listHeld()) {
    if (h.sessionId !== session || h.op === except || store.getOp(h.op)?.state !== 'held') continue;
    store.putOp(h.op, { state: 'dropped', reason: 'superseded', sessionId: session, at: Date.now() });
    store.dropHeld(h.op);
  }
}

export const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

export default async function notify(args, opts, env) {
  const session = opts.session;
  const op = opts.op;
  const refuse = (error, code = EXIT.REFUSED) => ({ code, error });
  if (args.length) return refuse(`unexpected argument ${args[0]}; ${USAGE}`);
  if (typeof session !== 'string' || !SESSION_ID.test(session)) return refuse(`--session needs a session id (UUID); ${USAGE}`);
  if (typeof op !== 'string' || !OP_ID.test(op)) return refuse(`--op needs an id of letters, digits, ".", "_", "-" (up to 128); ${USAGE}`);
  const fromStdin = opts.stdin === true;
  if (fromStdin === (opts.file !== undefined)) return refuse(`give exactly one of --stdin and --file; ${USAGE}`);

  const store = createStore(botDir(env));
  const prev = store.getOp(op);
  if (prev) {
    if (prev.state === 'sent') return { code: EXIT.OK, result: 'replayed', op, messageId: prev.messageId, text: `replayed: message_id ${prev.messageId}` };
    if (prev.state === 'held') return { code: EXIT.OK, result: 'held', op, text: `held: queued until Stas steps away (op ${op})` };
    if (prev.state === 'dropped') return { code: EXIT.OK, result: 'dropped', op, reason: prev.reason ?? null, text: `dropped: ${prev.reason ?? 'taken off the queue'}, nothing sent` };
    return refuse(`op ${op} was sent before with an unknown outcome (${prev.state}): look in Telegram; use a new --op to send again`, EXIT.UNKNOWN);
  }

  let text;
  try {
    text = fromStdin ? readFileSync(0, 'utf8') : readFileSync(opts.file, 'utf8');
  } catch (e) {
    return refuse(`cannot read ${fromStdin ? 'stdin' : opts.file}: ${e.code || e.message}`);
  }
  if (!text.trim()) return refuse('empty text');
  if (text.length > MAX_INPUT) return refuse(`text too long: ${text.length} chars, max ${MAX_INPUT}`);
  text = text.replace(/\s+$/, '');

  const p = paths(env);
  const rec = registryRecord(p.sessionsDir, session);
  if (!rec || !alive(Number(rec.pid))) return refuse(`no live session ${session} in the Claude Code registry`, EXIT.NOT_FOUND);
  const name = rec.name || session.slice(0, 8);
  const head = readJson(join(p.headsDir, `${session}.json`))?.sessionId === session;

  const { config, error } = loadConfig(env);
  if (error) return refuse(error);

  const warnings = [];
  const nowMs = Date.now();
  const hold = opts['when-away'] === true && !isAway(p.windowsDir, config.awayAfterSec, Math.floor(nowMs / 1000));
  // Бот не опрашивал Telegram дольше BOT_ALIVE_MS (или никогда) - очередь некому досылать.
  const polledAt = store.getOffset().polledAt;
  const botUp = Number.isFinite(polledAt) && nowMs - polledAt <= BOT_ALIVE_MS;
  if (hold && !botUp) warnings.push('bot is not running (no poll for 3 minutes): sent now instead of waiting for Stas to step away');

  if (opts['when-away'] === true) supersede(store, session, op);

  if (hold && botUp) {
    if (!store.claimOp(op, { state: 'held', sessionId: session, at: nowMs })) {
      return refuse(`op ${op} is being sent by another call`, EXIT.UNKNOWN);
    }
    const q = questionsOf(text, env);
    if (q.error) warnings.push(`${q.error}; the answer buttons will be missing`);
    const turnAt = readJson(join(p.stateDir, `${session}.state.json`))?.turnAt;
    try {
      store.putHeld({ op, sessionId: session, text, questions: q.questions?.length ?? 0, turnAt: Number.isInteger(turnAt) ? turnAt : null, heldAt: nowMs });
    } catch (e) {
      store.dropOp(op);
      return refuse(`cannot queue the message: ${e.code || e.message}`);
    }
    return { code: EXIT.OK, result: 'held', op, sessionId: session, name, questions: q.questions?.length ?? 0, warnings, text: `held: queued until Stas steps away (op ${op})` };
  }

  if (!store.claimOp(op, { state: 'sending', sessionId: session, at: nowMs })) {
    return refuse(`op ${op} is being sent by another call`, EXIT.UNKNOWN);
  }
  const api = createApi({ token: config.token, base: apiBase(env) });
  const r = await sendNotification({ api, store, config, env, op, session, name, head, text, cwd: rec.cwd });
  return r.result === 'sent' ? { ...r, warnings: [...warnings, ...r.warnings] } : r;
}
