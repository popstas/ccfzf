import './bus-guard.mjs';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { legacyWorld as makeEnv, runAsync, run, liveProcess } from './legacy-world.mjs';
import { procOf } from '../../cli/lib/bus/proc.mjs';

// claude-wt session end: закрыть любую сессию по просьбе человека (пикер, w/ц) - без метки head и родства.
// Подставной процесс `sleep` с записью в реестре вместо живой сессии.

const END = ['session', 'end'];
let e;
let proc;
let extraProcs = [];
beforeEach(() => { e = makeEnv(); extraProcs = []; });
afterEach(() => {
  proc?.kill();
  proc = undefined;
  for (const p of extraProcs) p?.kill();
  extraProcs = [];
  e.cleanup();
});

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

// --- agy и codex ---

function uuidV7(ms = Date.now()) {
  const ts = BigInt(ms).toString(16).padStart(12, '0');
  const rnd = randomBytes(10);
  rnd[0] = (rnd[0] & 0x0f) | 0x70;
  rnd[2] = (rnd[2] & 0x3f) | 0x80;
  const h = rnd.toString('hex');
  return `${ts.slice(0, 8)}-${ts.slice(8, 12)}-${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 20)}`;
}

async function ignoreTermProcess() {
  const c = spawn('sh', ['-c', "trap '' TERM; while :; do sleep 1; done"], { stdio: 'ignore' });
  const exited = new Promise((r) => c.on('exit', (code, signal) => r({ code, signal })));
  const p = { pid: c.pid, exited, kill: () => { try { c.kill('SIGKILL'); } catch {} } };
  extraProcs.push(p);
  await new Promise((r) => setTimeout(r, 100)); // sh успевает поставить trap
  return p;
}

function writeBusMember(tool, id, liveProc, overrides = {}) {
  const info = liveProc ? procOf(liveProc.pid) : null;
  e.write(`.ccfzf/bus/members/${id}.json`, {
    id,
    tool,
    name: `${tool}-win`,
    cwd: '/p/x',
    pid: info ? info.pid : null,
    pidStarted: info ? info.started : null,
    boot: info ? info.boot : null,
    ...overrides,
  });
}

function writeFakeProcEntry(procDir, pid, { comm = 'agy', argv = ['agy'], lockPath = null, boot = 'boot-test' } = {}) {
  mkdirSync(join(procDir, 'sys', 'kernel', 'random'), { recursive: true });
  writeFileSync(join(procDir, 'self'), 'self\n');
  writeFileSync(join(procDir, 'sys', 'kernel', 'random', 'boot_id'), `${boot}\n`);
  const pdir = join(procDir, String(pid));
  mkdirSync(join(pdir, 'fd'), { recursive: true });
  let stat;
  try {
    const real = readFileSync(`/proc/${pid}/stat`, 'utf8');
    stat = real.replace(/\([^)]*\)/, `(${comm})`);
  } catch {
    stat = `${pid} (${comm}) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n`;
  }
  writeFileSync(join(pdir, 'stat'), stat);
  writeFileSync(join(pdir, 'cmdline'), `${argv.join('\0')}\0`);
  if (lockPath) symlinkSync(lockPath, join(pdir, 'fd', '3'));
}

function writeRollout(id, lines, date = new Date()) {
  const y = String(date.getFullYear());
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const rel = `.codex/sessions/${y}/${m}/${d}/rollout-${y}-${m}-${d}T06-00-00-${id}.jsonl`;
  e.write(rel, `${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`);
  return rel;
}

// --- agy ---

test('agy: живой на шине (review/idle и question) - SIGTERM, by:human, убран с шины, спутники spawnId удалены', async () => {
  for (const state of ['review', 'idle', 'question']) {
    const p = liveProcess();
    extraProcs.push(p);
    const id = randomUUID();
    const spawnId = randomUUID();
    writeBusMember('agy', id, p);
    e.write(`.claude/claude-wt/${id}.state.json`, { sessionId: id, source: 'agy', state });
    e.write(`.ccfzf/prompts/${id}.md`, 'direct');
    e.write(`.ccfzf/prompts/${spawnId}.md`, 'spawn-prompt');
    e.write(`.ccfzf/prompts/${spawnId}.agent`, 'agy\n');
    e.write(`.ccfzf/children/${spawnId}.json`, {
      sessionId: spawnId, headId: 'other', agent: 'agy', agentId: id, name: 'kid-agy',
    });

    const upper = state === 'review' ? id.toUpperCase() : id;
    const r = await runAsync(END, ['--session-id', upper], human());
    assert.equal(r.code, 0, `${state}: ${r.stdout}${r.stderr}`);
    const { waitedMs, ...rest } = r.json;
    assert.deepEqual(rest, { ok: true, sessionId: upper, pid: p.pid, ended: true });
    assert.equal(typeof waitedMs, 'number');
    await p.exited;
    assert.equal(e.read(`.claude/claude-wt/${id}.closed.json`).by, 'human');
    assert.equal(e.exists(`.ccfzf/bus/members/${id}.json`), false, 'убран с шины');
    assert.equal(e.exists(`.ccfzf/prompts/${id}.md`), false);
    assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.md`), false);
    assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.agent`), false);
    assert.equal(e.exists(`.ccfzf/children/${spawnId}.json`), true, 'запись ребёнка остаётся');
  }
});

test('agy: state active - отказ busy, процесс жив, closed.json нет', async () => {
  proc = liveProcess();
  const id = randomUUID();
  writeBusMember('agy', id, proc);
  e.write(`.claude/claude-wt/${id}.state.json`, { sessionId: id, source: 'agy', state: 'active' });

  const r = await runAsync(END, ['--session-id', id], human());
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.error, 'busy');
  assert.equal(r.json.pid, proc.pid);
  assert.equal(gone(proc.pid), false);
  assert.equal(e.exists(`.claude/claude-wt/${id}.closed.json`), false);
});

test('agy: processState unknown - отказ pid-mismatch, сигнала нет', async () => {
  proc = liveProcess();
  const id = randomUUID();
  writeBusMember('agy', id, proc);
  const brokenProc = join(e.home, 'no-proc');

  const r = await runAsync(END, ['--session-id', id], { ...human(), CCFZF_PROC_DIR: brokenProc });
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.error, 'pid-mismatch');
  assert.equal(r.json.pid, proc.pid);
  assert.equal(gone(proc.pid), false);
});

test('agy: живой закрывается при недоступном claude agents', async () => {
  proc = liveProcess();
  const id = randomUUID();
  writeBusMember('agy', id, proc);

  const r = await runAsync(END, ['--session-id', id], { ...human(), FAKE_AGENTS_FILE: '/nonexistent/agents.json' });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ended, true);
  await proc.exited;
});

test('agy: живой вне шины через CCFZF_PROC_DIR + presence/<id>.lock; agy -p игнорируется', async () => {
  const procDir = join(e.home, 'fake-proc');
  const interactive = liveProcess();
  const headless = liveProcess();
  extraProcs.push(interactive, headless);
  const liveId = randomUUID();
  const printId = randomUUID();

  writeFakeProcEntry(procDir, interactive.pid, {
    comm: 'agy',
    argv: ['/usr/bin/agy', '--resume', liveId],
    lockPath: `/home/u/.gemini/antigravity-cli/presence/${liveId.toUpperCase()}.lock`,
  });
  writeFakeProcEntry(procDir, headless.pid, {
    comm: 'agy',
    argv: ['agy', '-p', 'one-shot'],
    lockPath: `/home/u/.gemini/antigravity-cli/presence/${printId}.lock`,
  });

  // agy -p не считается интерактивным окном - не трогаем
  const rPrint = await runAsync(END, ['--session-id', printId], { ...human(), CCFZF_PROC_DIR: procDir });
  assert.equal(rPrint.code, 1, rPrint.stdout);
  assert.equal(rPrint.json.error, 'unknown-session');
  assert.equal(gone(headless.pid), false);

  // интерактивный agy вне шины закрывается по SIGTERM (в т.ч. если в шине осталась старая запись gone)
  writeBusMember('agy', liveId, null, { pid: 999996, pidStarted: 1, boot: 'dead-boot' });
  const rLive = await runAsync(END, ['--session-id', liveId], { ...human(), CCFZF_PROC_DIR: procDir });
  assert.equal(rLive.code, 0, rLive.stdout + rLive.stderr);
  assert.equal(rLive.json.ended, true);
  assert.equal(rLive.json.pid, interactive.pid);
  await interactive.exited;
  assert.equal(e.read(`.claude/claude-wt/${liveId}.closed.json`).by, 'human');
});

test('agy: закрытый (gone в шине / annotations / brain / conversations / state.json) - not-running', () => {
  const agyDir = join(e.home, '.gemini', 'antigravity-cli');

  // 1. gone в шине
  const idGone = randomUUID();
  writeBusMember('agy', idGone, null, { pid: 999998, pidStarted: 1, boot: 'dead-boot' });
  let r = run(END, ['--session-id', idGone], human());
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'not-running');

  // 2. annotations/<id>.pbtxt
  const idAnn = randomUUID();
  e.write(`.gemini/antigravity-cli/annotations/${idAnn}.pbtxt`, 'title: "old"\n');
  r = run(END, ['--session-id', idAnn], human());
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'not-running');

  // 3. brain/<id>
  const idBrain = randomUUID();
  mkdirSync(join(agyDir, 'brain', idBrain), { recursive: true });
  r = run(END, ['--session-id', idBrain], human());
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'not-running');

  // 4. conversations/<id>.pb
  const idConv = randomUUID();
  e.write(`.gemini/antigravity-cli/conversations/${idConv}.pb`, 'bin');
  r = run(END, ['--session-id', idConv], human());
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'not-running');

  // 5. <id>.state.json с source: 'agy', в т.ч. при сбое claude agents
  const idState = randomUUID();
  e.write(`.claude/claude-wt/${idState}.state.json`, { sessionId: idState, source: 'agy', state: 'review' });
  r = run(END, ['--session-id', idState], { ...human(), FAKE_AGENTS_FILE: '/nonexistent/agents.json' });
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'not-running');
});

test('agy: игнорирует SIGTERM - timeout (код 3), closed.json нет', async () => {
  const p = await ignoreTermProcess();
  const id = randomUUID();
  writeBusMember('agy', id, p);

  const r = await runAsync(END, ['--session-id', id], { ...human(), SESSION_END_WAIT_MS: '600' });
  assert.equal(r.code, 3, r.stdout + r.stderr);
  assert.equal(r.json.error, 'timeout');
  assert.equal(r.json.pid, p.pid);
  assert.match(r.json.why, /SIGTERM/);
  assert.ok(r.json.waitedMs >= 600, r.stdout);
  assert.equal(e.exists(`.claude/claude-wt/${id}.closed.json`), false);
});

test('agy: ESRCH на SIGTERM - уже вышла, ok', async () => {
  proc = liveProcess();
  const id = randomUUID();
  writeBusMember('agy', id, proc);

  const r = await runAsync(END, ['--session-id', id], {
    ...human(),
    KILL_ESRCH_SIGNAL: 'SIGTERM',
    NODE_OPTIONS: `--import=${ESRCH_PRELOAD}`,
  });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ended, true);
  assert.equal(e.read(`.claude/claude-wt/${id}.closed.json`).by, 'human');
});

// --- codex ---

test('codex: живой на шине (без rollout, task_complete, turn_aborted и после /clear movedTo) - SIGTERM и уборка', async () => {
  const otherSpawn = randomUUID();
  const otherSandbox = `.ccfzf/prompts/${otherSpawn}.sandbox`;
  e.write(otherSandbox, 'workspace-write\n');
  e.write(`.ccfzf/children/${otherSpawn}.json`, {
    sessionId: otherSpawn, headId: 'other', agent: 'codex', agentId: uuidV7(), name: 'kid-other',
  });
  // 1. без rollout + 2. task_complete + 3. turn_aborted
  for (const lastEvent of [null, 'task_complete', 'turn_aborted']) {
    const p = liveProcess();
    extraProcs.push(p);
    const id = uuidV7();
    const spawnId = randomUUID();
    writeBusMember('codex', id, p);
    if (lastEvent) {
      writeRollout(id, [
        { type: 'session_meta', payload: { id } },
        { type: 'event_msg', payload: { type: 'task_started' } },
        { type: 'event_msg', payload: { type: lastEvent } },
      ]);
    }
    e.write(`.ccfzf/prompts/${spawnId}.md`, 'prompt');
    e.write(`.ccfzf/prompts/${spawnId}.agent`, 'codex\n');
    e.write(`.ccfzf/prompts/${spawnId}.sandbox`, 'danger-full-access\n');
    e.write(`.ccfzf/children/${spawnId}.json`, {
      sessionId: spawnId, headId: 'other', agent: 'codex', agentId: id, name: 'kid-codex',
    });

    const r = await runAsync(END, ['--session-id', id], human());
    assert.equal(r.code, 0, `${lastEvent}: ${r.stdout}${r.stderr}`);
    const { waitedMs, ...rest } = r.json;
    assert.deepEqual(rest, { ok: true, sessionId: id, pid: p.pid, ended: true });
    assert.equal(typeof waitedMs, 'number');
    await p.exited;
    assert.equal(e.read(`.claude/claude-wt/${id}.closed.json`).by, 'human');
    assert.equal(e.exists(`.ccfzf/bus/members/${id}.json`), false);
    assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.md`), false);
    assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.agent`), false);
    assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.sandbox`), false);
    assert.equal(readFileSync(join(e.home, otherSandbox), 'utf8'), 'workspace-write\n');
    assert.equal(e.exists(`.ccfzf/children/${spawnId}.json`), true);
  }

  // 4. после /clear (цепочка movedTo): закрытие по новому id убирает спутники spawnId, привязанного к старому id
  const pMoved = liveProcess();
  extraProcs.push(pMoved);
  const oldId = uuidV7(Date.now() - 5000);
  const newId = uuidV7();
  const spawnId = randomUUID();
  writeBusMember('codex', oldId, null, { movedTo: newId });
  writeBusMember('codex', newId, pMoved);
  e.write(`.ccfzf/prompts/${spawnId}.md`, 'prompt-moved');
  e.write(`.ccfzf/prompts/${spawnId}.sandbox`, 'danger-full-access\n');
  e.write(`.ccfzf/children/${spawnId}.json`, {
    sessionId: spawnId, headId: 'other', agent: 'codex', agentId: oldId, name: 'kid-moved',
  });

  const rMoved = await runAsync(END, ['--session-id', newId], human());
  assert.equal(rMoved.code, 0, rMoved.stdout + rMoved.stderr);
  await pMoved.exited;
  assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.md`), false, 'спутники spawnId через movedTo удалены');
  assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.sandbox`), false);
  assert.equal(readFileSync(join(e.home, otherSandbox), 'utf8'), 'workspace-write\n');
  assert.equal(e.exists(`.ccfzf/children/${spawnId}.json`), true);
  assert.equal(e.read(`.claude/claude-wt/${newId}.closed.json`).by, 'human');
  assert.equal(e.exists(`.ccfzf/bus/members/${newId}.json`), false);
});

test('codex: task_started в хвосте rollout - отказ busy, процесс жив, closed.json нет', async () => {
  proc = liveProcess();
  const id = uuidV7();
  writeBusMember('codex', id, proc);
  writeRollout(id, [
    { type: 'session_meta', payload: { id } },
    { type: 'event_msg', payload: { type: 'task_complete' } },
    { type: 'event_msg', payload: { type: 'response_item', pad: 'x'.repeat(600 * 1024) } },
    { type: 'event_msg', payload: { type: 'task_started' } },
    { type: 'event_msg', payload: { type: 'token_count' } },
  ]);

  const r = await runAsync(END, ['--session-id', id], { ...human(), CODEX_HOME: join(e.home, '.codex') });
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.error, 'busy');
  assert.equal(r.json.pid, proc.pid);
  assert.equal(gone(proc.pid), false);
  assert.equal(e.exists(`.claude/claude-wt/${id}.closed.json`), false);
});

test('codex: state active в .state.json - отказ busy, процесс жив', async () => {
  proc = liveProcess();
  const id = uuidV7();
  writeBusMember('codex', id, proc);
  e.write(`.claude/claude-wt/${id}.state.json`, { sessionId: id, source: 'codex', state: 'active' });

  const r = await runAsync(END, ['--session-id', id], human());
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.error, 'busy');
  assert.equal(r.json.pid, proc.pid);
  assert.equal(gone(proc.pid), false);
});

test('codex: processState unknown - отказ pid-mismatch, сигнала нет', async () => {
  proc = liveProcess();
  const id = uuidV7();
  writeBusMember('codex', id, proc);

  const r = await runAsync(END, ['--session-id', id], { ...human(), CCFZF_PROC_DIR: join(e.home, 'no-proc') });
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.error, 'pid-mismatch');
  assert.equal(r.json.pid, proc.pid);
  assert.equal(gone(proc.pid), false);
});

test('codex: живой закрывается при недоступном claude agents', async () => {
  proc = liveProcess();
  const id = uuidV7();
  writeBusMember('codex', id, proc);

  const r = await runAsync(END, ['--session-id', id], { ...human(), FAKE_AGENTS_FILE: '/nonexistent/agents.json' });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ended, true);
  await proc.exited;
});

test('codex: закрытый (gone, pid:null, codex-sessions.jsonl, rollout, state.json) - not-running, процессы не затронуты', () => {
  // 1. gone в шине
  const idGone = uuidV7();
  writeBusMember('codex', idGone, null, { pid: 999997, pidStarted: 1, boot: 'dead-boot' });
  let r = run(END, ['--session-id', idGone], human());
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'not-running');

  // 2. pid: null после смены треда в окне (окно может быть открыто на другом треде)
  const idSwitched = uuidV7();
  writeBusMember('codex', idSwitched, null, { pid: null, pidStarted: null, boot: null });
  r = run(END, ['--session-id', idSwitched], human());
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'not-running');

  // 3. запись в codex-sessions.jsonl
  const idLog = uuidV7();
  e.write('.ccfzf/codex-sessions.jsonl', `${JSON.stringify({ id: idLog, name: 'old', cwd: '/p/x', at: Date.now() })}\n`);
  r = run(END, ['--session-id', idLog], human());
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'not-running');

  // 4. rollout-файл (в т.ч. при недоступном claude agents для UUIDv7)
  const idRoll = uuidV7();
  writeRollout(idRoll, [{ type: 'session_meta', payload: { id: idRoll } }]);
  r = run(END, ['--session-id', idRoll], human());
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'not-running');
  r = run(END, ['--session-id', idRoll], { ...human(), FAKE_AGENTS_FILE: '/nonexistent/agents.json' });
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'not-running');

  // 5. .state.json с source: 'codex-choices'
  const idChoices = uuidV7();
  e.write(`.claude/claude-wt/${idChoices}.state.json`, { sessionId: idChoices, source: 'codex-choices', state: 'question' });
  r = run(END, ['--session-id', idChoices], human());
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'not-running');
});

test('codex: игнорирует SIGTERM - timeout (код 3), closed.json нет', async () => {
  const p = await ignoreTermProcess();
  const id = uuidV7();
  writeBusMember('codex', id, p);

  const r = await runAsync(END, ['--session-id', id], { ...human(), SESSION_END_WAIT_MS: '600' });
  assert.equal(r.code, 3, r.stdout + r.stderr);
  assert.equal(r.json.error, 'timeout');
  assert.equal(r.json.pid, p.pid);
  assert.match(r.json.why, /SIGTERM/);
  assert.ok(r.json.waitedMs >= 600, r.stdout);
  assert.equal(e.exists(`.claude/claude-wt/${id}.closed.json`), false);
});
