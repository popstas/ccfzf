// Наблюдатель claude-wt session close --self: отдельный отвязанный процесс (своя сессия, stdout и stderr - в лог),
// переживает и Bash-вызов, и ход. Ждёт конца хода своей сессии, снова сверяет pid (реестр у Claude, (started, boot)
// из /proc у agy/codex) и шлёт AGENTS[agent].endSignal (SIGINT у Claude, SIGTERM у agy/codex); после выхода - уборка.
// SIGKILL нет.
// Конец хода (SETTLE_MS подряд, чтобы не прервать продолжение хода после Stop):
// - Claude: state хуков review|idle (question - середина хода) и status реестра idle|shell;
// - agy: state хуков review|idle;
// - codex: хвост rollout task_complete|turn_aborted и state.json !== active (следует movedTo).
// Иное, незнакомое или отсутствующее значение - ждём; до --wait-idle, потом таймаут без сигнала.
// Лог - строки JSON; последняя несёт result: closed | timeout | pid-mismatch | gone | not-exited | error.
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths, readJson } from './sources.mjs';
import { AGENTS, agentOf, perAgent } from './agents.mjs';
import { codexRolloutState } from './codex-busy.mjs';
import { legacyPaths } from './legacy.mjs';
import {
  dropSide, dropVendorSide, leaveBus, markClosed, pidMatches, registry, stop,
} from './session-signal.mjs';
import { noteSelfClosed } from './self-closed.mjs';
import { openBus } from './bus/adapters/index.mjs';
import { currentMember } from './bus/members.mjs';
import { processState, procOf } from './bus/proc.mjs';

export const WATCH = fileURLToPath(import.meta.url);
const TURN_OVER = new Set(['review', 'idle']);
const STATUS_OK = new Set(['idle', 'shell']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (x) => { try { process.kill(x, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const log = (o) => process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...o })}\n`);

function verifyVendor(ctx) {
  const state = processState(
    { pid: ctx.pid, pidStarted: ctx.pidStarted, boot: ctx.boot },
    (x) => procOf(x, ctx.procDir),
  );
  return state === 'alive' ? null : `pid ${ctx.pid} is no longer the same ${ctx.agent} process: not signalling`;
}

async function cleanupVendor(ctx, activeId) {
  await dropVendorSide(ctx.p, ctx.env, ctx.agent, ctx.sessionId, activeId);
  const ids = new Set([activeId, ctx.targetId, ctx.sessionId]);
  for (const id of ids) markClosed(ctx.env, ctx.p, id, activeId);
  for (const id of ids) await leaveBus(ctx.env, id);
}

const HANDLERS = perAgent({
  claude: {
    verify: (ctx) => (pidMatches(ctx.p, ctx.sessionId, ctx.pid) ? null : `pid ${ctx.pid} does not match the session registry: not signalling`),
    probe: (ctx) => {
      const state = readJson(join(ctx.stateDir, `${ctx.sessionId}.state.json`))?.state ?? null;
      const reg = registry(ctx.p).find((r) => r.sessionId === ctx.sessionId && Number(r.pid) === ctx.pid);
      ctx.name = reg?.name ?? ''; // после выхода claude запись реестра убирает
      const status = reg?.status ?? null;
      return { activeId: ctx.sessionId, state, status, ready: TURN_OVER.has(state) && STATUS_OK.has(status) };
    },
    cleanup: async (ctx) => {
      dropSide(ctx.p, ctx.sessionId);
      markClosed(ctx.env, ctx.p, ctx.sessionId, ctx.sessionId);
      await noteSelfClosed(ctx.env, ctx.p, ctx.sessionId, ctx.name);
      await leaveBus(ctx.env, ctx.sessionId);
    },
  },
  agy: {
    verify: verifyVendor,
    probe: (ctx) => {
      const state = readJson(join(ctx.stateDir, `${ctx.sessionId}.state.json`))?.state ?? null;
      return { activeId: ctx.sessionId, state, status: null, ready: TURN_OVER.has(state) };
    },
    cleanup: cleanupVendor,
  },
  codex: {
    verify: verifyVendor,
    probe: (ctx) => {
      let activeId = ctx.targetId;
      try {
        const m = currentMember(openBus(ctx.env), ctx.targetId);
        if (m?.tool === AGENTS.codex.key && m.id) activeId = m.id;
      } catch { /* при сбое шины читаем последний известный targetId */ }
      const state = codexRolloutState(ctx.env, activeId);
      const hookState = readJson(join(ctx.stateDir, `${activeId}.state.json`))?.state ?? null;
      return { activeId, state, status: hookState, ready: TURN_OVER.has(state) && hookState !== 'active' };
    },
    cleanup: cleanupVendor,
  },
});

export async function watch({
  agent = AGENTS.claude.key, sessionId, targetId = sessionId, pid, pidStarted, boot, waitIdle, wait,
}, env) {
  const kind = agentOf(agent);
  if (kind.key === 'unknown') return log({ result: 'error', error: `unknown agent: ${kind.word}` });
  const handler = HANDLERS[kind.key];
  const signal = AGENTS[kind.key].endSignal;
  const ctx = {
    agent: kind.key,
    sessionId,
    targetId,
    pid,
    pidStarted,
    boot,
    env,
    p: legacyPaths(env),
    stateDir: paths(env).stateDir,
    procDir: env.CCFZF_PROC_DIR || '/proc',
  };
  // shortcut: подмена только для тестов
  const pollMs = Number(env.CLAUDE_WT_SELF_CLOSE_POLL_MS) || 1000;
  const settleMs = Number(env.CLAUDE_WT_SELF_CLOSE_SETTLE_MS) || 5000;
  const deadline = Date.now() + waitIdle * 1000;
  log({
    ev: 'start',
    ...(kind.key !== AGENTS.claude.key && { agent: kind.key }),
    sessionId,
    ...(targetId !== sessionId && { targetId }),
    pid,
    waitIdle,
    watcherPid: process.pid,
  });
  let since = null;
  let seen = '';
  let lastActiveId = targetId;
  let activeId = targetId;
  let state;
  let status;
  for (;;) {
    if (!alive(pid)) return log({ result: 'gone', why: 'the session exited before the signal' });
    const mismatch = handler.verify(ctx);
    if (mismatch) return log({ result: 'pid-mismatch', why: mismatch });
    const res = handler.probe(ctx);
    activeId = res.activeId;
    state = res.state;
    status = res.status;
    const key = `${activeId}/${state}/${status}`;
    if (key !== seen) {
      seen = key;
      log({ ev: 'state', ...(activeId !== sessionId && { activeId }), state, status });
    }
    if (!res.ready) since = null;
    else if (since === null || activeId !== lastActiveId) since = Date.now();
    else if (Date.now() - since >= settleMs) break;
    lastActiveId = activeId;
    if (Date.now() >= deadline) return log({ result: 'timeout', state, status, why: `the turn did not end in ${waitIdle} s: not signalling` });
    await sleep(pollMs);
  }
  log({ ev: 'signal', signal, ...(activeId !== sessionId && { activeId }), state, status });
  const { closed, why } = await stop(pid, { wait, signal });
  if (!closed) return log({ result: 'not-exited', why: `did not exit ${wait} s after ${signal}` });
  await handler.cleanup(ctx, activeId);
  return log({ result: 'closed', signal, why });
}

if (process.argv[1] && resolve(process.argv[1]) === WATCH) {
  watch(JSON.parse(process.argv[2]), process.env)
    .catch((e) => log({ result: 'error', error: String(e?.stack ?? e) }));
}
