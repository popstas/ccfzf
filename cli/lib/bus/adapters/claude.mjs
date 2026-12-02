// Адаптер Claude Code: приёмник ждёт писем сам (waiter), сроки ответа умеет, у пары Claude свой канал (SendMessage).
// Какая это сессия, говорит только запись реестра ~/.claude/sessions/<pid>.json того же запуска процесса.
// CLAUDE_CODE_SESSION_ID id не выбирает: он может только дать отказ, если разговор сменился. CODEX_THREAD_ID
// и другие чужие переменные не читаются вовсе.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { checkId } from '../store.mjs';

const UNKNOWN = 'cannot tell which session this is';

const sessionsDir = (env) => join(env?.HOME || homedir(), '.claude', 'sessions');

// Запись реестра процесса {pid, started}: kind interactive, тот же procStart (на Linux - 22-е поле stat, строкой
// или числом) и годный sessionId. Иначе null: файла нет, он битый, это фоновая сессия или другой запуск.
function sessionRecord(env, pid, started) {
  if (!Number.isInteger(pid) || pid <= 0 || started == null) return null;
  let rec;
  try { rec = JSON.parse(readFileSync(join(sessionsDir(env), `${pid}.json`), 'utf8')); } catch { return null; }
  if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) return null;
  if (rec.kind !== 'interactive') return null;
  if ((typeof rec.procStart !== 'string' && typeof rec.procStart !== 'number') || String(rec.procStart) !== String(started)) return null;
  try { checkId(rec.sessionId); } catch { return null; }
  return rec;
}

const text = (v) => (typeof v === 'string' && v !== '' ? v : null);

export const claude = {
  tool: 'claude',
  wake: 'waiter',
  deadlines: true,
  nativePeer: 'SendMessage',
  // Вступает сам: по msg join или первым msg send.
  joinsByCommand: true,
  notMember: 'not a member: run claude-wt msg join',
  servesOther: (other, id) => `this window is still registered as ${other}. If this doesn't change, ask the user to close this window and run claude --resume ${id}; then run claude-wt msg join`,

  // Процесс claude без своей записи реестра (claude -p, фоновая сессия, другой запуск с тем же pid) - не окно.
  matchProcess(proc, env = process.env) {
    if (proc?.comm !== 'claude') return null;
    return sessionRecord(env, proc.pid, proc.started) ? 'interactive' : 'other';
  },

  // Id и имя - из записи реестра. Переменная окружения есть и не совпала (в том числе пустая) - отказ;
  // её нет - не отказ (тогда смену разговора она не ловит).
  session({ env = process.env, proc } = {}) {
    const rec = sessionRecord(env, proc?.pid, proc?.started);
    if (!rec) return { error: UNKNOWN };
    const fromEnv = env.CLAUDE_CODE_SESSION_ID;
    if (fromEnv !== undefined && fromEnv !== rec.sessionId) return { error: 'session changed, run the command again' };
    return { id: rec.sessionId, name: text(rec.name), cwd: text(rec.cwd) };
  },

  // Имя, которое сессия видит сейчас (его меняет /rename): запись реестра того же процесса и того же id.
  liveName(member, env = process.env) {
    const rec = sessionRecord(env, member?.pid, member?.pidStarted);
    return rec && rec.sessionId === member.id ? text(rec.name) : null;
  },
};
