// Общее для session-close.test.mjs, session-close-codex.test.mjs, session-close-self.test.mjs (не тест).
import './bus-guard.mjs';
import { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJson } from '../../cli/lib/bus/store.mjs';
import { procOf } from '../../cli/lib/bus/proc.mjs';
import { spawn } from 'node:child_process';
import { legacyWorld as makeEnv, runAsync, liveProcess } from './legacy-world.mjs';

// claude-wt session close: закрыть своего ребёнка (SIGTERM, ждать выхода). Вывод и коды — как у close.mjs: 0/1.
// runAsync: занятый цикл событий не пожнёт убитый sleep, и close увидит зомби живым.

export const CLOSE = ['session', 'close'];
export let e;
export let proc;
beforeEach(() => { e = makeEnv(); e.mark(); });
afterEach(() => { proc?.kill(); proc = undefined; e.cleanup(); });

// Мой живой ребёнок: настоящий процесс `sleep`, записанный сессией Claude.
export function liveChild(record = {}, status = 'idle') {
  proc = liveProcess();
  const sid = randomUUID();
  e.write(`.claude/sessions/${proc.pid}.json`, { pid: proc.pid, sessionId: sid, name: 'kid', procStart: proc.procStart });
  e.agents([e.meAgent, { pid: proc.pid, cwd: '/p/x', kind: 'interactive', sessionId: sid, name: 'kid', status }]);
  e.write(`.ccfzf/children/${sid}.json`, { sessionId: sid, name: 'kid', head: 'boss', headId: e.me.sessionId, cwd: '/p/x', createdAt: 1, ...record });
  return sid;
}

// --- codex-ребёнок (session spawn --agent codex): процесс - по agentId из записи участника шины ---

// Процесс codex: настоящий sleep (или игнорирующий SIGTERM), запись участника шины - как её пишет хук codex.
// member: дополнение записи участника, null - записи нет. Claude Code о нём не знает: в agents только head.
export function codexChild(record = {}, member = {}, { ignoreTerm = false } = {}) {
  if (ignoreTerm) {
    // exec сохраняет игнорирование: SIGTERM не берёт сам sleep.
    const c = spawn('sh', ['-c', 'trap "" TERM; exec sleep 60'], { stdio: 'ignore' });
    proc = { pid: c.pid, kill: () => { try { c.kill('SIGKILL'); } catch {} } };
  } else proc = liveProcess();
  const sid = randomUUID();
  const agentId = randomUUID();
  const dir = join(e.home, '.ccfzf', 'bus');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (member !== null) {
    // Процесс читается после exec: до него pidStarted тот же, но cmdline ещё sh.
    const p = procOf(proc.pid);
    writeJson(join(dir, 'members', `${agentId}.json`), {
      id: agentId, tool: 'codex', name: 'kid-codex', cwd: '/p/x', pid: p.pid, pidStarted: p.started, boot: p.boot,
      joinedAt: 1, updatedAt: 1, registeredAt: 1, ...member,
    });
  }
  e.write(`.ccfzf/children/${sid}.json`, {
    sessionId: sid, name: 'kid-codex', head: 'boss', headId: e.me.sessionId, cwd: '/p/x', createdAt: 1, agent: 'codex', agentId, ...record,
  });
  return { sid, agentId, dir };
}
export const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

export const busyState = (id, state) => e.write(`.claude/claude-wt/${id}.state.json`, { sessionId: id, state, source: 'codex' });

// --- session close --self: сессия закрывает себя сама после конца хода ---
// «Я» - настоящий процесс sleep в реестре; state хуков и status реестра подменяются файлами. Наблюдатель -
// отвязанный процесс: тест ждёт строки result в его логе и в конце убивает его сам.

export let selfProc;
export const watchers = [];
afterEach(() => {
  for (const w of watchers.splice(0)) { try { process.kill(w, 'SIGKILL'); } catch {} }
  selfProc?.kill(); selfProc = undefined;
});
export const SELF = (...a) => ['--self', ...a];
export const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
export const setState = (state) => e.write(`.claude/claude-wt/${e.me.sessionId}.state.json`, { state, source: 'claude' });
export const setReg = (o = {}) => e.write(`.claude/sessions/${selfProc.pid}.json`, {
  pid: selfProc.pid, sessionId: e.me.sessionId, name: 'boss', procStart: selfProc.procStart, status: 'busy', ...o,
});
// Свой мир: pid сессии - живой процесс; метки head нет (--self она не нужна).
export function selfWorld({ state = 'active', status = 'busy' } = {}) {
  selfProc?.kill(); // второй мир в том же тесте: прежний sleep 60 держал бы процесс файла до своего конца
  selfProc = liveProcess();
  e.cleanup();
  e = makeEnv({ pid: selfProc.pid });
  setReg({ status });
  setState(state);
  return { ...e.env, CLAUDE_WT_SELF_CLOSE_POLL_MS: '50', CLAUDE_WT_SELF_CLOSE_SETTLE_MS: '400' };
}
export const logLines = (r) => { try { return readFileSync(r.json.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
export async function result(r, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const last = logLines(r).find((l) => l.result);
    if (last) return last;
    await sleepMs(50);
  }
  assert.fail(`no result in the watcher log: ${JSON.stringify(logLines(r))}`);
}
// Дождаться, что наблюдатель увидел state (записи лога с номера from); вернуть номер следующей записи.
export async function watched(r, state, from = 0, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const i = logLines(r).findIndex((l, n) => n >= from && l.ev === 'state' && l.state === state);
    if (i >= 0) return i + 1;
    await sleepMs(20);
  }
  assert.fail(`the watcher did not see ${state}: ${JSON.stringify(logLines(r))}`);
}
export async function selfClose(env, args = []) {
  const r = await runAsync(CLOSE, SELF(...args), env);
  if (r.json?.watcherPid) watchers.push(r.json.watcherPid);
  return r;
}

export function writeVendorMember(tool, id, proc, overrides = {}) {
  const p = procOf(proc.pid);
  e.write(`.ccfzf/bus/members/${id}.json`, {
    id, tool, name: `${tool}-self`, cwd: '/p/demo',
    pid: p.pid, pidStarted: p.started, boot: p.boot,
    joinedAt: 1, updatedAt: 1, registeredAt: 1, ...overrides,
  });
  return p;
}
export function setProc(value) { proc = value; }
export function setSelfProc(value) { selfProc = value; }
