// Наблюдатель claude-wt session close --self: отдельный отвязанный процесс (своя сессия, stdout и stderr - в лог),
// переживает и Bash-вызов, и ход. Ждёт конца хода своей сессии, снова сверяет pid с реестром и шлёт SIGINT
// (на него claude выходит с кодом 0); после выхода - уборка, как у session close. SIGKILL нет.
// Конец хода: state хуков review или idle (question - середина хода: разрешение, AskUserQuestion) и status
// реестра idle или shell (shell - фоновая задача, ход кончен; SIGINT её оборвёт), и так SETTLE_MS подряд:
// после Stop ход может тут же продолжиться (письмо шины, Stop-хук с block). Иное, незнакомое или
// отсутствующее значение - ждём; до --wait-idle, потом таймаут без сигнала.
// Лог - строки JSON; последняя несёт result: closed | timeout | pid-mismatch | gone | not-exited | error.
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths, readJson } from './sources.mjs';
import { legacyPaths } from './legacy.mjs';
import { dropSide, leaveBus, markClosed, pidMatches, registry, stop } from './session-signal.mjs';

export const WATCH = fileURLToPath(import.meta.url);
const TURN_OVER = new Set(['review', 'idle']);
const STATUS_OK = new Set(['idle', 'shell']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (x) => { try { process.kill(x, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const log = (o) => process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...o })}\n`);

export async function watch({ sessionId, pid, waitIdle, wait }, env) {
  const p = legacyPaths(env);
  const stateFile = join(paths(env).stateDir, `${sessionId}.state.json`);
  // shortcut: подмена только для тестов
  const pollMs = Number(env.CLAUDE_WT_SELF_CLOSE_POLL_MS) || 1000;
  const settleMs = Number(env.CLAUDE_WT_SELF_CLOSE_SETTLE_MS) || 5000;
  const deadline = Date.now() + waitIdle * 1000;
  log({ ev: 'start', sessionId, pid, waitIdle, watcherPid: process.pid });
  let since = null;
  let seen = '';
  let state;
  let status;
  for (;;) {
    if (!alive(pid)) return log({ result: 'gone', why: 'the session exited before the signal' });
    if (!pidMatches(p, sessionId, pid)) return log({ result: 'pid-mismatch', why: `pid ${pid} does not match the session registry: not signalling` });
    state = readJson(stateFile)?.state ?? null;
    status = registry(p).find((r) => r.sessionId === sessionId && Number(r.pid) === pid)?.status ?? null;
    if (`${state}/${status}` !== seen) { seen = `${state}/${status}`; log({ ev: 'state', state, status }); }
    if (!TURN_OVER.has(state) || !STATUS_OK.has(status)) since = null;
    else if (since === null) since = Date.now();
    else if (Date.now() - since >= settleMs) break;
    if (Date.now() >= deadline) return log({ result: 'timeout', state, status, why: `the turn did not end in ${waitIdle} s: not signalling` });
    await sleep(pollMs);
  }
  log({ ev: 'signal', signal: 'SIGINT', state, status });
  const { closed, why } = await stop(pid, { wait, signal: 'SIGINT' });
  if (!closed) return log({ result: 'not-exited', why: `did not exit ${wait} s after SIGINT` });
  dropSide(p, sessionId);
  markClosed(env, p, sessionId, sessionId);
  await leaveBus(env, sessionId);
  return log({ result: 'closed', signal: 'SIGINT', why });
}

if (process.argv[1] && resolve(process.argv[1]) === WATCH) {
  watch(JSON.parse(process.argv[2]), process.env)
    .catch((e) => log({ result: 'error', error: String(e?.stack ?? e) }));
}
