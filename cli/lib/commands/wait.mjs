// claude-wt wait set|clear|show [<session>]: агент сам объявляет, чего ждёт.
// Запись — `<id>.wait.json` в каталоге состояний хуков (рядом с state.json):
// оттуда её отдаёт `ccfzf --state` полем `wait`. Снимает её `wait clear`,
// а в Claude Code ещё и хук wt-progress.sh на промпте человека или сообщении своего head.
// Цель — своя сессия: вызывающая по умолчанию, иначе она же или её потомок.
import { linkSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT } from '../out.mjs';
import { paths, readJson } from '../sources.mjs';
import { refuse, withTarget } from '../own-session.mjs';

export const WAIT_KINDS = ['decision', 'review', 'external'];
const ASK_MAX = 500;

const fileOf = (env, id) => join(paths(env).stateDir, `${id}.wait.json`);

// Запись с диска в том виде, в каком её отдаёт ccfzf (waits_all): только известные поля.
export function readWait(env, id) {
  const o = readJson(fileOf(env, id));
  if (!o || typeof o !== 'object' || !WAIT_KINDS.includes(o.kind) || typeof o.ask !== 'string' || !o.ask.trim()) return null;
  return { kind: o.kind, ask: o.ask.trim(), ...(typeof o.clearBy === 'string' && o.clearBy.trim() ? { clearBy: o.clearBy.trim() } : {}), setAt: Number(o.setAt) || 0 };
}

// Ожидания с replyFrom (msg send --wait): [id сессии, запись]. Такое ожидание снимает письмо адресата.
export function replyWaits(env) {
  const dir = paths(env).stateDir;
  let files;
  try { files = readdirSync(dir); } catch { return []; }
  return files.filter((f) => f.endsWith('.wait.json')).flatMap((f) => {
    const o = readJson(join(dir, f));
    return Array.isArray(o?.replyFrom) ? [[f.slice(0, -'.wait.json'.length), o]] : [];
  });
}

// setAt - в секундах: объявленное в ту же секунду отличает только текст.
const sameWait = (a, b) => a?.setAt === b.setAt && a.ask === b.ask && String(a.replyFrom) === String(b.replyFrom);

// Удалить ожидание, если в файле всё ещё запись seen: объявленное заново не трогаем. Файл сначала забирается
// rename и сверяется уже забранный: между сверкой на месте и удалением `wait set` мог объявить новое.
export function dropReplyWait(env, id, seen) {
  const file = fileOf(env, id);
  if (!sameWait(readJson(file), seen)) return;
  const taken = `${file}.${process.pid}.drop`;
  try { renameSync(file, taken); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (!sameWait(readJson(taken), seen)) {
    // Забрали чужое - вернуть на место; объявленное ещё позже не затираем.
    try { linkSync(taken, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  rmSync(taken, { force: true });
}

const describe = (w) => `${w.kind}: ${w.ask}${w.clearBy ? ` (clear by: ${w.clearBy})` : ''}`;

// Текст ожидания одной строкой или отказ: {ask} / {error}. Те же правила у `msg send --wait`.
export function askText(value, flag = '--ask') {
  const ask = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!ask) return { error: `${flag} "<what you wait for>" is required` };
  if (ask.length > ASK_MAX) return { error: `${flag} is longer than ${ASK_MAX} characters` };
  return { ask };
}

export async function set(args, opts, env) {
  const kind = opts.kind;
  if (!WAIT_KINDS.includes(kind)) return { code: EXIT.REFUSED, error: `--kind must be one of ${WAIT_KINDS.join('|')}` };
  const { ask, error } = askText(opts.ask);
  if (error) return { code: EXIT.REFUSED, error };
  const clearBy = typeof opts['clear-by'] === 'string' ? opts['clear-by'].replace(/\s+/g, ' ').trim() : '';
  return withTarget(args, env, (id, callerId) => {
    const file = fileOf(env, id);
    // replyFrom даёт только msg send --wait (флага такого у команды нет).
    const wait = {
      kind, ask, ...(clearBy ? { clearBy } : {}), ...(opts.replyFrom ? { replyFrom: opts.replyFrom } : {}),
      setAt: Math.floor(Date.now() / 1000),
    };
    try {
      mkdirSync(paths(env).stateDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ sessionId: id, ...wait, setBy: callerId })}\n`);
      renameSync(tmp, file);
    } catch (e) {
      return refuse(`cannot write ${file}: ${e.message}`);
    }
    return { code: EXIT.OK, id, wait, text: `waiting set for ${id.slice(0, 8)}: ${kind}` };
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
