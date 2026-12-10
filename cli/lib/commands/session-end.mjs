// claude-wt session end --session-id <uuid>: закрыть сессию по просьбе человека - клавиша w/ц пикера в кадре
// ответов, по ssh, как session compact (решение Стаса 09.12, «1a»). Без метки head и проверки родства: просит
// сам Стас, не агент. От session close - сверка pid с реестром, отказ на работающую, SIGINT с ожиданием и
// уборка после выхода; SIGKILL нет.
// Ответ - одна строка JSON. {ok:true, sessionId, pid, ended:true, waitedMs} - 0; {ok:false, error, why, ...} - 1,
// error: usage, not-running, unknown-session, busy, pid-mismatch, unavailable; timeout - 3. Контракт согласован
// с пикером (.review-keys): not-running для него «уже закрыта».
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { UUID } from '../sources.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { exit, legacyPaths, liveAgents } from '../legacy.mjs';
import { dropSide, leaveBus, markClosed, pidMatches, stop } from '../session-signal.mjs';

const WAIT_MS = 15000;
const no = (code, error, why, o = {}) => exit(code, { ok: false, error, ...o, why });

// Транскрипт есть - сессия была, просто закрыта; нет - id чужой или опечатка.
function hasTranscript(p, sessionId) {
  const dir = join(p.home, '.claude', 'projects');
  try { return readdirSync(dir).some((d) => existsSync(join(dir, d, `${sessionId}.jsonl`))); } catch { return false; }
}

export default async function sessionEnd(argv, env) {
  const sessionId = parseLegacyArgs(argv).flags['session-id'];
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) no(1, 'usage', 'usage: claude-wt session end --session-id <uuid>');
  const p = legacyPaths(env);

  let live;
  try { live = liveAgents(p, env, { pipe: true }); } catch (e) {
    no(1, 'unavailable', `claude agents failed: ${String(e.message).split('\n')[0]}`);
  }
  const target = live.find((s) => s.sessionId === sessionId);
  if (!target) {
    if (hasTranscript(p, sessionId)) no(1, 'not-running', 'session is not running: nothing to end', { sessionId });
    no(1, 'unknown-session', 'no such session: no process and no transcript', { sessionId });
  }
  const pid = Number(target.pid);
  if (target.status === 'busy') no(1, 'busy', 'session is working: not ending it', { sessionId, pid });
  if (!pidMatches(p, sessionId, pid)) no(1, 'pid-mismatch', `pid ${pid} does not match the session registry: not signalling`, { sessionId, pid });

  const waitMs = Number(env.SESSION_END_WAIT_MS) || WAIT_MS; // shortcut: подмена только для тестов
  const t0 = Date.now();
  // SIGINT, а не SIGTERM: на него claude выходит с кодом 0, на SIGTERM - со 143, и окно, запущенное
  // без обёртки claude-wt-new (хоткей проекта, resume), висело с «didn't exit cleanly». Работающую
  // SIGINT только прервал бы, но busy отказан выше.
  const { closed } = await stop(pid, { wait: waitMs / 1000, signal: 'SIGINT' });
  const waitedMs = Date.now() - t0;
  if (!closed) no(3, 'timeout', `did not exit ${waitMs / 1000} s after SIGINT`, { sessionId, pid, waitedMs });
  dropSide(p, sessionId);
  markClosed(env, p, sessionId, 'human');
  await leaveBus(env, sessionId);
  exit(0, { ok: true, sessionId, pid, ended: true, waitedMs });
}
