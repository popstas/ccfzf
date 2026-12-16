// claude-wt wait set|clear|show [<session>]: агент сам объявляет, чего ждёт.
// Запись — `<id>.wait.json` в каталоге состояний хуков (рядом с state.json):
// оттуда её отдаёт `ccfzf --state` полем `wait`. Снимает её `wait clear`,
// а в Claude Code ещё и хук wt-progress.sh на промпте человека или сообщении своего head.
// Цель — своя сессия: вызывающая по умолчанию, иначе она же или её потомок.
import { mkdirSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT } from '../out.mjs';
import { paths, readJson } from '../sources.mjs';
import { NO_CALLER, callerSessionId, ownTarget } from '../act.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { asSelf, whoAmI } from '../bus/identity.mjs';
import { codexSessions, inCodex } from '../codex-sessions.mjs';
import { currentHead } from '../current-head.mjs';
import { LegacyExit } from '../legacy.mjs';
import { ownSet } from '../own.mjs';
import { picture } from './tree.mjs';

export const WAIT_KINDS = ['decision', 'review', 'external'];
const ASK_MAX = 500;

const fileOf = (env, id) => join(paths(env).stateDir, `${id}.wait.json`);
const refuse = (error) => ({ code: EXIT.REFUSED, error });

function codexPicture(env, callerId) {
  const pic = picture(env, { callerId });
  const moved = codexSessions(pic.p, env).filter(({ child, agentId }) => child && agentId !== child.agentId);
  if (!moved.length) return pic;

  // Дети могут ссылаться и на прежний, и на текущий тред родителя. Обходим оба,
  // но целями wait считаем текущие треды.
  const children = [...pic.children, ...moved.map(({ child, agentId }) => ({ ...child, agentId }))];
  const own = ownSet(callerId, pic.p.childrenDir, children);
  for (const { child } of moved) own.delete(child.agentId);
  return { ...pic, own, sessions: pic.sessions.map((s) => ({ ...s, own: own.has(s.id) })) };
}

async function withTarget(args, env = process.env, run) {
  const runAs = (callerId, loadPicture) => {
    if (!args[0]) return run(callerId, callerId);
    const t = ownTarget(args[0], loadPicture());
    return t.fail ?? run(t.session.id, callerId);
  };
  if (!env || !inCodex(env)) {
    const callerId = callerSessionId(env);
    return callerId ? runAs(callerId, () => picture(env)) : refuse(NO_CALLER);
  }

  let head;
  try {
    head = await currentHead(env);
  } catch (e) {
    if (!(e instanceof LegacyExit)) throw e;
    return { code: e.code, error: e.out.error };
  }
  const bus = openBus(env);
  const who = whoAmI(bus);
  if (who.error) return refuse(who.error);
  if (who.tool !== head.tool || who.id !== head.headId) return refuse('the calling process does not match CODEX_THREAD_ID');

  const result = await asSelf(bus, who, ({ id }) => {
    // asSelf превращает исключения в текст отказа. Ошибку самой команды
    // передаём наружу, чтобы после освобождения блокировки бросить её как есть.
    try {
      return { out: runAs(id, () => codexPicture(env, id)) };
    } catch (cause) {
      return { cause };
    }
  });
  if (result.error !== undefined) return refuse(result.error || 'cannot validate the Codex caller');
  if ('cause' in result.value) throw result.value.cause;
  return result.value.out;
}

// Запись с диска в том виде, в каком её отдаёт ccfzf (waits_all): только известные поля.
export function readWait(env, id) {
  const o = readJson(fileOf(env, id));
  if (!o || typeof o !== 'object' || !WAIT_KINDS.includes(o.kind) || typeof o.ask !== 'string' || !o.ask.trim()) return null;
  return { kind: o.kind, ask: o.ask.trim(), ...(typeof o.clearBy === 'string' && o.clearBy.trim() ? { clearBy: o.clearBy.trim() } : {}), setAt: Number(o.setAt) || 0 };
}

const describe = (w) => `${w.kind}: ${w.ask}${w.clearBy ? ` (clear by: ${w.clearBy})` : ''}`;

export async function set(args, opts, env) {
  const kind = opts.kind;
  if (!WAIT_KINDS.includes(kind)) return { code: EXIT.REFUSED, error: `--kind must be one of ${WAIT_KINDS.join('|')}` };
  const ask = typeof opts.ask === 'string' ? opts.ask.replace(/\s+/g, ' ').trim() : '';
  if (!ask) return { code: EXIT.REFUSED, error: '--ask "<what you wait for>" is required' };
  if (ask.length > ASK_MAX) return { code: EXIT.REFUSED, error: `--ask is longer than ${ASK_MAX} characters` };
  const clearBy = typeof opts['clear-by'] === 'string' ? opts['clear-by'].replace(/\s+/g, ' ').trim() : '';
  return withTarget(args, env, (id, callerId) => {
    const file = fileOf(env, id);
    const wait = { kind, ask, ...(clearBy ? { clearBy } : {}), setAt: Math.floor(Date.now() / 1000) };
    try {
      mkdirSync(paths(env).stateDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ sessionId: id, ...wait, setBy: callerId })}\n`);
      renameSync(tmp, file);
    } catch (e) {
      return refuse(`cannot write ${file}: ${e.message}`);
    }
    return { code: EXIT.OK, id, wait, text: `waiting set for ${id.slice(0, 8)}: ${describe(wait)}` };
  });
}

export async function clear(args, _opts, env) {
  return withTarget(args, env, (id) => {
    const file = fileOf(env, id);
    const had = existsSync(file);
    try { rmSync(file, { force: true }); } catch (e) { return refuse(`cannot remove ${file}: ${e.message}`); }
    return { code: EXIT.OK, id, cleared: had, text: had ? `wait cleared for ${id.slice(0, 8)}` : `nothing declared for ${id.slice(0, 8)}` };
  });
}

export async function show(args, _opts, env) {
  return withTarget(args, env, (id) => {
    const wait = readWait(env, id);
    return { code: EXIT.OK, id, wait, text: wait ? describe(wait) : `nothing declared for ${id.slice(0, 8)}` };
  });
}
