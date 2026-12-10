import './bus-guard.mjs';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { legacyWorld as makeEnv, runAsync, run, liveProcess } from './legacy-world.mjs';

// claude-wt session end: закрыть любую сессию по просьбе человека (пикер, w/ц) - без метки head и родства.
// Подставной процесс `sleep` с записью в реестре вместо живой сессии.

const END = ['session', 'end'];
let e;
let proc;
beforeEach(() => { e = makeEnv(); });
afterEach(() => { proc?.kill(); proc = undefined; e.cleanup(); });

const gone = (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } };

function session(status = 'idle', p = liveProcess()) {
  proc = p;
  const sid = randomUUID();
  e.write(`.claude/sessions/${proc.pid}.json`, { pid: proc.pid, sessionId: sid, name: 's', procStart: proc.procStart });
  e.agents([e.meAgent, { pid: proc.pid, cwd: '/p/x', kind: 'interactive', sessionId: sid, name: 's', status }]);
  return sid;
}
// Как у пикера по ssh: ни своей сессии, ни метки head.
const human = () => { const { CLAUDE_CODE_SESSION_ID, CLAUDE_PID, ...env } = e.env; return env; };

test('idle чужая сессия без вызывающего: закрыта, отметка by:human, спутники убраны', async () => {
  const sid = session();
  e.write(`.ccfzf/prompts/${sid}.md`, 'x');
  e.write(`.ccfzf/children/${sid}.json`, { sessionId: sid, headId: 'other' });
  const r = await runAsync(END, ['--session-id', sid], human());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const { waitedMs, ...rest } = r.json;
  assert.deepEqual(rest, { ok: true, sessionId: sid, pid: proc.pid, ended: true });
  assert.equal(typeof waitedMs, 'number');
  await proc.exited;
  assert.equal(e.read(`.claude/claude-wt/${sid}.closed.json`).by, 'human');
  assert.equal(e.exists(`.ccfzf/prompts/${sid}.md`), false);
  assert.equal(e.exists(`.ccfzf/children/${sid}.json`), true, 'запись ребёнка остаётся');
});

test('сессия с открытым вопросом (waiting) закрывается', async () => {
  const sid = session('waiting');
  const r = await runAsync(END, ['--session-id', sid], human());
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.ended, true);
});

test('busy: отказ, процесс жив, отметки нет', async () => {
  const sid = session('busy');
  const r = await runAsync(END, ['--session-id', sid], human());
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'busy');
  assert.equal(r.json.pid, proc.pid);
  assert.equal(gone(proc.pid), false);
  assert.equal(e.exists(`.claude/claude-wt/${sid}.closed.json`), false);
});

test('pid-mismatch: другое время старта или нет записи с этим pid - сигнала нет', async () => {
  const sid = session();
  e.write(`.claude/sessions/${proc.pid}.json`, { pid: proc.pid, sessionId: sid, procStart: '1' });
  let r = await runAsync(END, ['--session-id', sid], human());
  assert.equal(r.json.error, 'pid-mismatch');
  assert.equal(r.code, 1);
  e.write(`.claude/sessions/${proc.pid}.json`, { pid: proc.pid + 1, sessionId: sid });
  r = await runAsync(END, ['--session-id', sid], human());
  assert.equal(r.json.error, 'pid-mismatch');
  assert.equal(gone(proc.pid), false);
});

test('не запущена: not-running с транскриптом, unknown-session без него', () => {
  const sid = randomUUID();
  let r = run(END, ['--session-id', sid], human());
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'unknown-session');
  assert.equal(r.json.sessionId, sid);
  e.write(`.claude/projects/-p-x/${sid}.jsonl`, '{}\n');
  r = run(END, ['--session-id', sid], human());
  assert.equal(r.json.error, 'not-running');
});

test('usage: нет или кривой --session-id', () => {
  for (const args of [[], ['--session-id', 'nope'], ['--session-id']]) {
    const r = run(END, args, human());
    assert.equal(r.code, 1, JSON.stringify(args));
    assert.equal(r.json.ok, false);
    assert.equal(r.json.error, 'usage');
  }
});

test('claude agents не ответил: unavailable', () => {
  const r = run(END, ['--session-id', randomUUID()], { ...human(), FAKE_AGENTS_FILE: '/nonexistent/agents.json' });
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'unavailable');
});

test('не вышла за срок: timeout, код 3', async () => {
  const c = spawn('sh', ['-c', "trap '' INT; while :; do sleep 1; done"], { stdio: 'ignore' });
  const procStart = readFileSync(`/proc/${c.pid}/stat`, 'utf8').split(') ')[1].split(' ')[19];
  const sid = session('idle', { pid: c.pid, procStart, kill: () => { try { c.kill('SIGKILL'); } catch {} } });
  await new Promise((r) => setTimeout(r, 100)); // sh успевает поставить trap
  const r = await runAsync(END, ['--session-id', sid], { ...human(), SESSION_END_WAIT_MS: '600' });
  assert.equal(r.code, 3, r.stdout + r.stderr);
  assert.equal(r.json.error, 'timeout');
  assert.equal(r.json.pid, c.pid);
  assert.ok(r.json.waitedMs >= 600, r.stdout);
  assert.equal(e.exists(`.claude/claude-wt/${sid}.closed.json`), false);
});

// SIGINT, а не SIGTERM: claude на SIGINT выходит с кодом 0, и окно без обёртки claude-wt-new закрывается.
test('шлёт SIGINT: процесс, глухой к SIGTERM, закрыт', async () => {
  const c = spawn('sh', ['-c', "trap '' TERM; exec sleep 600"], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 100)); // exec успевает
  const procStart = readFileSync(`/proc/${c.pid}/stat`, 'utf8').split(') ')[1].split(' ')[19];
  const sid = session('idle', { pid: c.pid, procStart, kill: () => { try { c.kill('SIGKILL'); } catch {} } });
  const r = await runAsync(END, ['--session-id', sid], { ...human(), SESSION_END_WAIT_MS: '3000' });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ended, true);
  assert.ok(gone(c.pid));
});

const ESRCH_PRELOAD = fileURLToPath(new URL('./fixtures/kill-esrch.mjs', import.meta.url));
test('ESRCH на SIGINT: уже вышла - ok', async () => {
  const sid = session();
  const r = await runAsync(END, ['--session-id', sid], { ...human(), KILL_ESRCH_SIGNAL: 'SIGINT', NODE_OPTIONS: `--import=${ESRCH_PRELOAD}` });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ended, true);
});
