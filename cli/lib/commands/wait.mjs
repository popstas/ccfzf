// claude-wt wait set|clear|show [<session>]: агент сам объявляет, чего ждёт.
// Запись — `<id>.wait.json` в каталоге состояний хуков (рядом с state.json):
// оттуда её отдаёт `ccfzf --state` полем `wait`. Снимает её `wait clear`,
// а в Claude Code ещё и хук wt-progress.sh на промпте человека или сообщении своего head.
// Цель — своя сессия: вызывающая по умолчанию, иначе она же или её потомок.
import { mkdirSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT } from '../out.mjs';
import { paths, readChildren, readJson } from '../sources.mjs';
import { NO_CALLER, callerSessionId, ownTarget } from '../act.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { asSelf, SESSION_CHANGED, whoAmI } from '../bus/identity.mjs';
import { listMembers } from '../bus/members.mjs';
import { codexThreadIds } from '../codex-lineage.mjs';
import { inCodex } from '../codex-sessions.mjs';
import { agentOf } from '../agents.mjs';
import { currentHead } from '../current-head.mjs';
import { LegacyExit } from '../legacy.mjs';
import { ownSet } from '../own.mjs';
import { picture } from './tree.mjs';

export const WAIT_KINDS = ['decision', 'review', 'external'];
const ASK_MAX = 500;

const fileOf = (env, id) => join(paths(env).stateDir, `${id}.wait.json`);
const refuse = (error) => ({ code: EXIT.REFUSED, error });

// После /clear запись ребёнка может хранить старый id и своего, и родительского треда.
function codexOwn(callerId, childrenDir, children, currentId) {
  const lineage = children.map((child) => ({
    ...child,
    headId: currentId(child.headId),
    agentId: agentOf(child.agent).followsMovedTo ? currentId(child.agentId) : child.agentId,
  }));
  return ownSet(callerId, childrenDir, lineage);
}

function sameTarget(before, after) {
  if (!before || !after) return before === after;
  return before.tool === after.tool && before.pid === after.pid
    && before.pidStarted === after.pidStarted && before.boot === after.boot;
}

async function withTarget(args, env = process.env, run) {
  const selector = args[0];
  if (!env || !inCodex(env)) {
    const callerId = callerSessionId(env);
    if (!callerId) return refuse(NO_CALLER);
    if (!selector) return run(callerId, callerId);
    const t = ownTarget(selector, picture(env));
    return t.fail ?? run(t.session.id, callerId);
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

  let targetId = who.id;
  let targetMember;
  const { childrenDir } = paths(env);
  if (selector) {
    // state и поиск по имени могут ждать внешние процессы. Под members остаётся
    // только проверка уже выбранного id и операция с файлом ожидания.
    const pic = picture(env, { callerId: who.id });
    const members = listMembers(bus);
    const own = codexOwn(who.id, childrenDir, pic.children, codexThreadIds(bus, members));
    const sessions = pic.sessions.map((s) => ({ ...s, own: own.has(s.id) }));
    const t = ownTarget(selector, { ...pic, own, sessions });
    if (t.fail) return t.fail;
    targetId = t.session.id;
    targetMember = members.find((m) => m.id === targetId);
  }

  const result = await asSelf(bus, who, ({ id }) => {
    // asSelf превращает исключения в текст отказа. Ошибку самой команды
    // передаём наружу, чтобы после освобождения блокировки бросить её как есть.
    try {
      if (selector) {
        const members = listMembers(bus);
        const currentId = codexThreadIds(bus, members);
        const currentMember = members.find((m) => m.id === targetId);
        const own = codexOwn(id, childrenDir, readChildren(childrenDir), currentId);
        if (currentId(targetId) !== targetId || !sameTarget(targetMember, currentMember) || !own.has(targetId)) {
          return { out: refuse(SESSION_CHANGED) };
        }
      }
      return { out: run(targetId, id) };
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
