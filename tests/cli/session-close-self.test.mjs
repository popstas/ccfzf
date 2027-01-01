// Часть 3 из 3: session-close.test.mjs, session-close-codex.test.mjs, session-close-self.test.mjs. Общее - session-close-world.mjs.
import './bus-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CLOSE, e, isAlive, liveChild, proc, selfProc, SELF, sleepMs, selfWorld, setReg, setState, logLines, result, selfClose,
  writeVendorMember, setSelfProc, watched,
} from './session-close-world.mjs';
import { run, runAsync, liveProcess } from './legacy-world.mjs';
import { mockManager } from './helpers.mjs';
import { procRoot, tail } from './bus-proc-world.mjs';
import { noteSelfClosed } from '../../cli/lib/self-closed.mjs';
import { legacyPaths } from '../../cli/lib/legacy.mjs';
import { openBus } from '../../cli/lib/bus/adapters/index.mjs';
import { withLock } from '../../cli/lib/bus/store.mjs';

function writeFakeProcEntry(procDir, pid, { comm = 'agy', argv = ['agy'], lockPath = null, boot = 'boot-test' } = {}) {
  mkdirSync(join(procDir, 'sys', 'kernel', 'random'), { recursive: true });
  writeFileSync(join(procDir, 'self'), 'self\n');
  writeFileSync(join(procDir, 'sys', 'kernel', 'random', 'boot_id'), `${boot}\n`);
  const pdir = join(procDir, String(pid));
  mkdirSync(join(pdir, 'fd'), { recursive: true });
  const real = readFileSync(`/proc/${pid}/stat`, 'utf8');
  writeFileSync(join(pdir, 'stat'), real.replace(/\([^)]*\)/, `(${comm})`));
  writeFileSync(join(pdir, 'cmdline'), `${argv.join('\0')}\0`);
  if (lockPath) symlinkSync(lockPath, join(pdir, 'fd', '3'));
}

test('--self agy: сабагент (ROOT_CONVERSATION_ID != CONVERSATION_ID) - отказ без сигнала', () => {
  const env = selfWorld();
  const parentId = randomUUID();
  const subId = randomUUID();
  writeVendorMember('agy', parentId, selfProc);
  const r = run(CLOSE, SELF(), {
    ...env,
    CLAUDE_WT_AGENT: 'agy',
    ANTIGRAVITY_CONVERSATION_ID: subId,
    ANTIGRAVITY_ROOT_CONVERSATION_ID: parentId,
  });
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.why, 'subagent cannot self-close');
  assert.equal(r.json.watcherPid, undefined);
  assert.ok(isAlive(selfProc.pid));
});

test('--self agy: голая сессия вне шины через CCFZF_PROC_DIR + presence/<id>.lock планирует наблюдатель', async () => {
  const env = selfWorld();
  const id = randomUUID();
  const procDir = join(e.home, 'fake-proc');
  const agyDir = join(e.home, 'agy-home');
  writeFakeProcEntry(procDir, selfProc.pid, {
    comm: 'agy',
    argv: ['/usr/bin/agy', '--resume', id],
    lockPath: `/home/u/.gemini/antigravity-cli/presence/${id.toUpperCase()}.lock`,
  });
  e.write(`agy-home/annotations/${id}.pbtxt`, 'title: "bare-agy"\n');
  const r = await selfClose({
    ...env,
    ANTIGRAVITY_CONVERSATION_ID: id,
    CCFZF_PROC_DIR: procDir,
    CCFZF_AGY_DIR: agyDir,
  });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.agent, 'agy');
  assert.equal(r.json.name, 'bare-agy');
  assert.equal(r.json.pid, selfProc.pid);
  assert.equal(r.json.scheduled, true);
  assert.match(r.json.next, /full result .* last message of this turn/);
  assert.ok(isAlive(r.json.watcherPid));
});

test('--self claude: next напоминает написать итог последним сообщением хода', async () => {
  const r = await selfClose(selfWorld());
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.json.next, /full result .* last message of this turn.*may not have been saved.*window will close/);
});

test('--self codex: участник шины (даже с протёкшим CLAUDE_CODE_SESSION_ID) планирует наблюдатель с agent: codex', async () => {
  const env = selfWorld();
  const id = randomUUID();
  writeVendorMember('codex', id, selfProc);
  const r = await selfClose({
    ...env,
    CODEX_THREAD_ID: id,
    CLAUDE_CODE_SESSION_ID: e.me.sessionId,
  });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const { watcherPid, next, ...rest } = r.json;
  assert.ok(isAlive(watcherPid));
  assert.match(next, /full result .* last message of this turn/);
  assert.deepEqual(rest, {
    ok: true, agent: 'codex', sessionId: id, name: 'codex-self', pid: selfProc.pid,
    scheduled: true, waitIdle: 600,
    log: join(e.home, '.ccfzf', 'tmp', `self-close-${id}.log`),
  });
});

test('--self codex: не в шине или processState !== alive (песочница/протухший pid) - отказ без наблюдателя', () => {
  const env = selfWorld();
  const missingId = randomUUID();
  let r = run(CLOSE, SELF(), { ...env, CODEX_THREAD_ID: missingId });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /not a live bus member/);
  assert.equal(r.json.watcherPid, undefined);

  const staleId = randomUUID();
  writeVendorMember('codex', staleId, selfProc, { pidStarted: 1 });
  r = run(CLOSE, SELF(), { ...env, CODEX_THREAD_ID: staleId });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /not running|sandbox/);
  assert.equal(r.json.watcherPid, undefined);

  const emptyProcDir = join(e.home, 'empty-proc');
  mkdirSync(emptyProcDir, { recursive: true });
  const liveId = randomUUID();
  writeVendorMember('codex', liveId, selfProc);
  r = run(CLOSE, SELF(), { ...env, CODEX_THREAD_ID: liveId, CCFZF_PROC_DIR: emptyProcDir });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /cannot tell whether codex process/);
  assert.equal(r.json.watcherPid, undefined);
  assert.ok(isAlive(selfProc.pid));
});

test('--self agy/codex: живой ребёнок - отказ без --force, с --force планирует наблюдатель', async () => {
  for (const tool of ['agy', 'codex']) {
    const env = selfWorld();
    const id = randomUUID();
    writeVendorMember(tool, id, selfProc);
    const kid = liveProcess();
    try {
      const sid = randomUUID();
      e.write(`.claude/sessions/${kid.pid}.json`, { pid: kid.pid, sessionId: sid, name: 'kid', procStart: kid.procStart });
      e.write(`.ccfzf/children/${sid}.json`, { sessionId: sid, name: 'kid', headId: id });
      const vendorEnv = tool === 'agy'
        ? { ...env, CLAUDE_WT_AGENT: 'agy', ANTIGRAVITY_CONVERSATION_ID: id }
        : { ...env, CLAUDE_WT_AGENT: 'codex', CODEX_THREAD_ID: id };
      let r = await selfClose(vendorEnv);
      assert.equal(r.code, 1, r.stdout);
      assert.equal(r.json.why, 'live children: close them first, or --force');
      assert.deepEqual(r.json.children, [{ name: 'kid', sessionId: sid }]);
      assert.equal(r.json.watcherPid, undefined);

      r = await selfClose(vendorEnv, ['--force']);
      assert.equal(r.code, 0, r.stdout);
      assert.equal(r.json.agent, tool);
      assert.equal(r.json.scheduled, true);
      assert.equal(r.json.children.length, 1);
    } finally { kid.kill(); selfProc?.kill(); setSelfProc(undefined); }
  }
});

function writeCodexRollout(id, lines, date = new Date()) {
  const y = String(date.getFullYear());
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const rel = `.codex/sessions/${y}/${m}/${d}/rollout-${y}-${m}-${d}T06-00-00-${id}.jsonl`;
  const full = join(e.home, rel);
  mkdirSync(join(e.home, `.codex/sessions/${y}/${m}/${d}`), { recursive: true });
  writeFileSync(full, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return full;
}

const turnEvent = (type) => ({ type: 'event_msg', payload: { type } });

test('--self agy watcher: active/question/null/missing ждут; review -> SIGTERM, closed.json, уборка спутников и шины', async () => {
  const env = selfWorld();
  const id = randomUUID();
  const spawnId = randomUUID();
  writeVendorMember('agy', id, selfProc);
  writeHistory(id);
  e.write(`.ccfzf/children/${spawnId}.json`, { sessionId: spawnId, name: 'agy-self', headId: randomUUID(), agent: 'agy', agentId: id });
  e.write(`.ccfzf/prompts/${spawnId}.md`, 'prompt');
  e.write(`.ccfzf/prompts/${spawnId}.agent`, 'agy');
  const agyEnv = { ...env, CLAUDE_WT_AGENT: 'agy', ANTIGRAVITY_CONVERSATION_ID: id };
  const r = await selfClose(agyEnv);
  assert.equal(r.code, 0, r.stdout + r.stderr);

  for (const state of ['active', 'question', null]) {
    e.write(`.claude/claude-wt/${id}.state.json`, { state, source: 'agy' });
    await sleepMs(600);
    assert.ok(isAlive(selfProc.pid), `state=${state}: сигнала нет`);
    assert.equal(logLines(r).find((l) => l.result), undefined, `state=${state}`);
  }
  e.write(`.claude/claude-wt/${id}.state.json`, { state: 'review', source: 'agy' });
  const last = await result(r);
  assert.equal(last.result, 'closed', JSON.stringify(logLines(r)));
  assert.equal(last.signal, 'SIGTERM');
  assert.deepEqual(await selfProc.exited, { code: null, signal: 'SIGTERM' });
  assert.equal(e.read(`.claude/claude-wt/${id}.closed.json`).by, id);
  assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.md`), false);
  assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.agent`), false);
  assert.equal(e.exists(`.ccfzf/bus/members/${id}.json`), false);
  assert.equal(e.exists(SELF_CLOSED), false);
});

test('--self agy watcher: active прерывает review и сбрасывает SETTLE', async () => {
  const env = { ...selfWorld(), CLAUDE_WT_SELF_CLOSE_SETTLE_MS: '2500' };
  const id = randomUUID();
  writeVendorMember('agy', id, selfProc);
  e.write(`.claude/claude-wt/${id}.state.json`, { state: 'review', source: 'agy' });
  const r = await selfClose({ ...env, CLAUDE_WT_AGENT: 'agy', ANTIGRAVITY_CONVERSATION_ID: id });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const exitedAt = selfProc.exited.then(() => performance.now());
  let seen = await watched(r, 'review');
  await sleepMs(1000); // столько review идёт до обрыва: без сброса отсчёта сигнал пришёл бы на это раньше
  e.write(`.claude/claude-wt/${id}.state.json`, { state: 'active', source: 'agy' });
  seen = await watched(r, 'active', seen);
  const again = performance.now();
  e.write(`.claude/claude-wt/${id}.state.json`, { state: 'review', source: 'agy' });
  const last = await result(r);
  assert.equal(last.result, 'closed');
  assert.equal(last.signal, 'SIGTERM');
  assert.ok((await exitedAt) - again >= 2500, 'review не продержался SETTLE подряд');
});

test('--self: шаг настенных часов вперёд посреди SETTLE не приближает сигнал', async () => {
  const env = selfWorld({ state: 'review', status: 'idle' });
  const jump = join(e.home, 'clock-jump');
  const preload = join(e.home, 'clock-jump.mjs');
  e.write('clock-jump.mjs', `import { existsSync } from 'node:fs';
const now = Date.now;
Date.now = () => now() + (existsSync(${JSON.stringify(jump)}) ? 3600000 : 0);
`);
  const from = performance.now();
  const r = await selfClose({ ...env, CLAUDE_WT_SELF_CLOSE_SETTLE_MS: '2000', NODE_OPTIONS: `--import=${preload}` });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const exitedAt = selfProc.exited.then(() => performance.now());
  await watched(r, 'review');
  writeFileSync(jump, '');
  assert.equal((await result(r)).result, 'closed', JSON.stringify(logLines(r)));
  assert.ok((await exitedAt) - from >= 2000, 'сигнал раньше SETTLE');
});

test('--self agy watcher: pid-mismatch через fake /proc и gone без closed.json', async () => {
  const env = selfWorld();
  const id = randomUUID();
  const procDir = join(e.home, 'fake-proc');
  writeFakeProcEntry(procDir, selfProc.pid, {
    comm: 'agy',
    argv: ['/usr/bin/agy', '--resume', id],
    lockPath: `/home/u/.gemini/antigravity-cli/presence/${id}.lock`,
    boot: 'boot-a',
  });
  e.write(`.claude/claude-wt/${id}.state.json`, { state: 'review', source: 'agy' });
  let r = await selfClose({ ...env, ANTIGRAVITY_CONVERSATION_ID: id, CCFZF_PROC_DIR: procDir });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  // Подменяем boot_id, как будто pid переиспользован после перезагрузки.
  writeFileSync(join(procDir, 'sys', 'kernel', 'random', 'boot_id'), 'boot-b\n');
  const mismatch = await result(r);
  assert.equal(mismatch.result, 'pid-mismatch');
  assert.match(mismatch.why, /no longer the same agy process/);
  assert.ok(isAlive(selfProc.pid));
  assert.equal(e.exists(`.claude/claude-wt/${id}.closed.json`), false);

  const id2 = randomUUID();
  writeVendorMember('agy', id2, selfProc);
  r = await selfClose({ ...env, CLAUDE_WT_AGENT: 'agy', ANTIGRAVITY_CONVERSATION_ID: id2 });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  selfProc.kill();
  await selfProc.exited;
  assert.equal((await result(r)).result, 'gone');
  assert.equal(e.exists(`.claude/claude-wt/${id2}.closed.json`), false);
});

test('--self codex watcher: task_started держит (даже при state review); task_complete и turn_aborted -> SIGTERM и уборка', async () => {
  for (const endEv of ['task_complete', 'turn_aborted']) {
    const env = selfWorld();
    const id = randomUUID();
    const spawnId = randomUUID();
    writeVendorMember('codex', id, selfProc);
    writeHistory(id);
    e.write(`.ccfzf/children/${spawnId}.json`, { sessionId: spawnId, name: 'codex-self', headId: randomUUID(), agent: 'codex', agentId: id });
    e.write(`.ccfzf/prompts/${spawnId}.md`, 'prompt');
    e.write(`.ccfzf/prompts/${spawnId}.agent`, 'codex');
    e.write(`.claude/claude-wt/${id}.state.json`, { state: 'review', source: 'codex' });
    const rollout = writeCodexRollout(id, [turnEvent('task_started')]);
    const r = await selfClose({ ...env, CODEX_THREAD_ID: id, CODEX_HOME: join(e.home, '.codex') });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    await sleepMs(600);
    assert.ok(isAlive(selfProc.pid), `${endEv}: task_started держит закрытие`);
    appendFileSync(rollout, `${JSON.stringify(turnEvent(endEv))}\n`);
    const last = await result(r);
    assert.equal(last.result, 'closed', `${endEv}: ${JSON.stringify(logLines(r))}`);
    assert.equal(last.signal, 'SIGTERM');
    assert.deepEqual(await selfProc.exited, { code: null, signal: 'SIGTERM' });
    assert.equal(e.read(`.claude/claude-wt/${id}.closed.json`).by, id);
    assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.md`), false);
    assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.agent`), false);
    assert.equal(e.exists(`.ccfzf/bus/members/${id}.json`), false);
    assert.equal(e.exists(SELF_CLOSED), false);
    setSelfProc(undefined);
  }
});

test('--self codex watcher: нет rollout -> timeout; rollout task_complete при state active -> ждёт', async () => {
  const env = selfWorld();
  const idMissing = randomUUID();
  writeVendorMember('codex', idMissing, selfProc);
  let r = await selfClose({ ...env, CODEX_THREAD_ID: idMissing, CODEX_HOME: join(e.home, '.codex') }, ['--wait-idle', '1']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal((await result(r)).result, 'timeout');
  assert.ok(isAlive(selfProc.pid));

  const idGuarded = randomUUID();
  writeVendorMember('codex', idGuarded, selfProc);
  writeCodexRollout(idGuarded, [turnEvent('task_complete')]);
  e.write(`.claude/claude-wt/${idGuarded}.state.json`, { state: 'active', source: 'codex' });
  r = await selfClose({ ...env, CODEX_THREAD_ID: idGuarded, CODEX_HOME: join(e.home, '.codex') });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  await sleepMs(600);
  assert.ok(isAlive(selfProc.pid), 'state.json active держит закрытие');
  e.write(`.claude/claude-wt/${idGuarded}.state.json`, { state: 'review', source: 'codex' });
  const last = await result(r);
  assert.equal(last.result, 'closed');
  assert.equal(last.signal, 'SIGTERM');
});

test('--self codex watcher: movedTo A -> B после запуска наблюдателя - ждёт B, пишет closed.json для обоих и чистит шину', async () => {
  const env = selfWorld();
  const idA = randomUUID();
  const idB = randomUUID();
  const spawnId = randomUUID();
  writeVendorMember('codex', idA, selfProc);
  e.write(`.ccfzf/children/${spawnId}.json`, { sessionId: spawnId, name: 'codex-self', headId: randomUUID(), agent: 'codex', agentId: idA });
  e.write(`.ccfzf/prompts/${spawnId}.md`, 'prompt');
  const rolloutA = writeCodexRollout(idA, [turnEvent('task_started')]);
  const r = await selfClose({ ...env, CODEX_THREAD_ID: idA, CODEX_HOME: join(e.home, '.codex') });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  // /clear после постановки наблюдателя: старый тред A завершён, окно переехало в B с активным ходом.
  writeVendorMember('codex', idB, selfProc);
  writeVendorMember('codex', idA, selfProc, { movedTo: idB });
  const rolloutB = writeCodexRollout(idB, [turnEvent('task_started')]);
  appendFileSync(rolloutA, `${JSON.stringify(turnEvent('task_complete'))}\n`);
  await sleepMs(600);
  assert.ok(isAlive(selfProc.pid), 'пока активен B, A не закрывает процесс');
  appendFileSync(rolloutB, `${JSON.stringify(turnEvent('task_complete'))}\n`);
  const last = await result(r);
  assert.equal(last.result, 'closed', JSON.stringify(logLines(r)));
  assert.equal(last.signal, 'SIGTERM');
  assert.deepEqual(await selfProc.exited, { code: null, signal: 'SIGTERM' });
  assert.equal(e.read(`.claude/claude-wt/${idB}.closed.json`).by, idB);
  assert.equal(e.read(`.claude/claude-wt/${idA}.closed.json`).by, idB);
  assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.md`), false);
  assert.equal(e.exists(`.ccfzf/bus/members/${idB}.json`), false);
  assert.equal(e.exists(`.ccfzf/bus/members/${idA}.json`), false);
});

test('--self --help и -h — справка, наблюдателя нет', async () => {
  const env = selfWorld();
  for (const args of [['--help'], ['-h'], ['--force', '-h']]) {
    const r = await selfClose(env, args);
    assert.match(r.stdout, /^usage: claude-wt/, args.join(' '));
    assert.equal(r.code, 0);
  }
});

// --- self-closed.json: самозакрытые сессии с непрочитанным итогом (очередь Answer в windows11-manager) ---

const SELF_CLOSED = '.claude/claude-wt/self-closed.json';
const nowSec = () => Math.floor(Date.now() / 1000);
function writeHistory(id, items = [{ id: 'a1', at: 1798250000, kind: 'marked', text: 'demo result' }]) {
  e.write(`.claude/claude-wt/${id}.answers.json`, { items });
}
const note = (id, name = 'demo') => noteSelfClosed(e.env, legacyPaths(e.env), id, name);

// Claude убирает свою запись реестра при выходе: имя должно быть прочитано до сигнала.
function claudeLike() {
  const reg = join(e.home, '.claude', 'sessions');
  const c = spawn('sh', ['-c', 'trap \'rm -f "$0"/$$.json; kill $!; exit 0\' INT; sleep 60 & wait', reg], { stdio: 'ignore' });
  const procStart = readFileSync(`/proc/${c.pid}/stat`, 'utf8').split(') ')[1].split(' ')[19];
  const exited = new Promise((r) => c.on('exit', (code, signal) => r({ code, signal })));
  return { pid: c.pid, procStart, exited, kill: () => { try { c.kill('SIGKILL'); } catch {} } };
}

test('--self claude: итог marked попадает в self-closed.json с at пункта и именем из реестра', async () => {
  const env = selfWorld();
  selfProc.kill();
  setSelfProc(claudeLike());
  setReg();
  const reg = selfProc;
  const id = e.me.sessionId;
  writeHistory(id, [
    { id: 'q1', at: 1798240000, kind: 'questions', questions: [] },
    { id: 'a1', at: 1798250000, kind: 'marked', text: 'demo result' },
  ]);
  const r = await selfClose(env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  await sleepMs(100);
  setState('review');
  setReg({ status: 'idle' });
  const before = nowSec();
  assert.equal((await result(r)).result, 'closed', JSON.stringify(logLines(r)));
  assert.equal(e.exists(`.claude/sessions/${reg.pid}.json`), false, 'процесс убрал запись реестра при выходе');
  const { items } = e.read(SELF_CLOSED);
  assert.equal(items.length, 1);
  const { closedAt, ...rest } = items[0];
  assert.deepEqual(rest, { id, name: 'boss', at: 1798250000 });
  assert.ok(closedAt >= before && closedAt <= nowSec(), String(closedAt));
});

test('self-closed.json: последний пункт не marked или истории нет - записи нет', async () => {
  const asked = randomUUID();
  writeHistory(asked, [
    { id: 'a1', at: 1, kind: 'marked', text: 'demo' },
    { id: 'q1', at: 2, kind: 'questions', questions: [] },
  ]);
  await note(asked);
  await note(randomUUID());
  const empty = randomUUID();
  writeHistory(empty, []);
  await note(empty);
  assert.equal(e.exists(SELF_CLOSED), false);
});

const humanAt = (id, at) => e.write(`.claude/claude-wt/${id}.state.json`, { state: 'review', humanAt: at });
const marked = (at) => [{ id: 'a1', at, kind: 'marked', text: 'demo result' }];

test('self-closed.json: пользователь написал после итога - итог не пишется, прежняя запись сессии убрана', async () => {
  const other = { id: randomUUID(), name: 'other', at: 1, closedAt: nowSec() };
  for (const agent of ['claude', 'agy']) {
    const id = randomUUID();
    writeHistory(id, marked(1798250000));
    humanAt(id, 1798250001);
    e.write(SELF_CLOSED, { items: [{ id, name: 'demo', at: 1798250000, closedAt: nowSec() - 60 }, other] });
    await noteSelfClosed(e.env, legacyPaths(e.env), id, 'demo', { agent });
    assert.deepEqual(e.read(SELF_CLOSED).items, [other], agent);
  }
});

test('self-closed.json: «сделай и закройся», тот же итог той же секунды и без humanAt - пишется', async () => {
  // Обычный путь: промпт, затем помеченный итог того же хода.
  for (const [at, human] of [[1798250100, 1798250000], [1798250000, 1798250000], [1798250000, 0], [1798250000, undefined]]) {
    const id = randomUUID();
    writeHistory(id, marked(at));
    if (human !== undefined) humanAt(id, human);
    await note(id);
    assert.equal(e.read(SELF_CLOSED).items.at(-1)?.id, id, `at ${at}, humanAt ${human}`);
  }
});

test('self-closed.json: у codex humanAt двигают и письма шины - итог пишется, как раньше', async () => {
  const id = randomUUID();
  writeHistory(id, marked(1798250000));
  humanAt(id, 1798250001);
  await noteSelfClosed(e.env, legacyPaths(e.env), id, 'demo', { agent: 'codex' });
  assert.equal(e.read(SELF_CLOSED).items.at(-1)?.id, id);
});

test('self-closed.json: ребёнок head не пишется', async () => {
  const id = randomUUID();
  writeHistory(id);
  e.write(`.ccfzf/children/${id}.json`, { sessionId: id, name: 'kid', headId: randomUUID() });
  await note(id);
  assert.equal(e.exists(SELF_CLOSED), false);
});

test('self-closed.json: на сессию одна запись с новым at, записи старше 7 дней выбрасываются', async () => {
  const id = randomUUID();
  const fresh = { id: randomUUID(), name: 'fresh', at: 1, closedAt: nowSec() - 6 * 86400 };
  const old = { id: randomUUID(), name: 'old', at: 1, closedAt: nowSec() - 8 * 86400 };
  e.write(SELF_CLOSED, { items: [old, { id, name: 'demo', at: 1, closedAt: nowSec() - 60 }, fresh] });
  writeHistory(id, [{ id: 'a2', at: 1798260000, kind: 'marked', text: 'newer' }]);
  await note(id, 'renamed');
  const { items } = e.read(SELF_CLOSED);
  assert.deepEqual(items.map((i) => [i.id, i.name, i.at]), [[fresh.id, 'fresh', 1], [id, 'renamed', 1798260000]]);
});

test('self-closed.json: запись под блокировкой - одновременное самозакрытие не теряет чужую', async () => {
  const id = randomUUID();
  writeHistory(id);
  const other = { id: randomUUID(), name: 'other', at: 1, closedAt: nowSec() };
  let pending;
  await withLock(openBus(e.env), 'self-closed', async () => {
    pending = note(id);
    await sleepMs(300);
    assert.equal(e.exists(SELF_CLOSED), false, 'пишет, не дождавшись блокировки');
    e.write(SELF_CLOSED, { items: [other] });
  });
  await pending;
  assert.deepEqual(e.read(SELF_CLOSED).items.map((i) => i.id), [other.id, id]);
});

test('self-closed.json: кривой файл заменяется, нечитаемое не бросает', async () => {
  const id = randomUUID();
  writeHistory(id);
  mkdirSync(join(e.home, '.claude', 'claude-wt'), { recursive: true });
  writeFileSync(join(e.home, SELF_CLOSED), 'not json');
  await note(id);
  assert.deepEqual(e.read(SELF_CLOSED).items.map((i) => i.id), [id]);
  rmSync(join(e.home, SELF_CLOSED));
  mkdirSync(join(e.home, SELF_CLOSED)); // на месте файла каталог: запись не удаётся
  await note(id);
});

test('закрытие головой (--session-id) self-closed.json не трогает', async () => {
  const sid = liveChild();
  writeHistory(sid);
  const r = await runAsync(CLOSE, ['--session-id', sid], e.env);
  assert.equal(r.json.closed, true, r.stdout + r.stderr);
  assert.equal(e.exists(SELF_CLOSED), false);
});

// --- --silent: итог пользователь уже прочёл, в очередь Answer сессия не возвращается ---

// Мир тихого закрытия: заглушка ccfzf --state (окно сессии на box-a) и трекер box-a с менеджером на port.
// Без заглушки `session seen` позвал бы живой ccfzf из PATH.
function silentWorld({ id, port = 9, ...world } = {}) {
  const env = selfWorld(world);
  const sid = id ?? e.me.sessionId;
  e.write('state.json', { sessions: [{ id: sid, title: 'boss', live: true, window: { host: 'box-a', title: 'boss' } }] });
  e.write('bin/ccfzf', `#!/bin/sh\ncat "${join(e.home, 'state.json')}"\n`);
  chmodSync(join(e.home, 'bin', 'ccfzf'), 0o755);
  e.tracker('box-a', { httpHost: '127.0.0.1', port });
  return env;
}

const markFile = (id) => `.claude/claude-wt/${id}.mark.json`;
const waitFile = (id) => `.claude/claude-wt/${id}.wait.json`;

async function silentClose(env, { humanAt } = {}) {
  const r = await selfClose(env, ['--silent']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const state = humanAt === undefined ? {} : { humanAt };
  e.write(`.claude/claude-wt/${e.me.sessionId}.state.json`, { state: 'review', source: 'claude', ...state });
  setReg({ status: 'idle' });
  assert.equal((await result(r)).result, 'closed', JSON.stringify(logLines(r)));
}

test('--self --silent: своя запись из self-closed.json убрана, чужая остаётся', async () => {
  const env = silentWorld();
  const id = e.me.sessionId;
  writeHistory(id);
  const other = { id: randomUUID(), name: 'other', at: 1, closedAt: nowSec() };
  e.write(SELF_CLOSED, { items: [{ id, name: 'boss', at: 1, closedAt: nowSec() - 60 }, other] });
  await silentClose(env);
  assert.deepEqual(e.read(SELF_CLOSED).items, [other]);
});

test('--self --silent: без self-closed.json файл не появляется', async () => {
  const env = silentWorld();
  writeHistory(e.me.sessionId);
  await silentClose(env);
  assert.equal(e.exists(SELF_CLOSED), false);
});

test('--self --silent: пользователь написал после команды (humanAt новее) - запись есть, как без флага', async () => {
  const env = silentWorld();
  const id = e.me.sessionId;
  writeHistory(id, marked(nowSec() + 60));
  await silentClose(env, { humanAt: nowSec() + 30 });
  assert.deepEqual(e.read(SELF_CLOSED).items.map((i) => i.id), [id]);
});

test('--self --silent: пометка хода убрана, конец хода тихий, сессия отмечена просмотренной', async () => {
  const m = await mockManager(() => ({ status: 200, body: { ok: true, focusedAt: 1, unreadAt: 0 } }));
  try {
    const env = silentWorld({ port: m.port });
    const id = e.me.sessionId;
    e.write(markFile(id), { at: nowSec() });
    const r = await selfClose(env, ['--silent']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.silent, true);
    assert.equal(r.json.warnings, undefined, JSON.stringify(r.json.warnings));
    assert.doesNotMatch(r.json.next, /full result/);
    assert.match(r.json.next, /end the turn now with one short line/);
    assert.equal(e.exists(markFile(id)), false);
    const { kind, ask } = e.read(waitFile(id));
    assert.deepEqual({ kind, ask }, { kind: 'external', ask: '-' });
    assert.deepEqual(m.requests.map((q) => [q.path, q.body]), [['/claude-wt/session-seen', { id }]]);
  } finally { await m.close(); }
});

test('--self --silent: менеджер недоступен - наблюдатель запущен, причина в warnings', async () => {
  const m = await mockManager(() => ({}));
  await m.close(); // порт свободен: соединения не будет
  const r = await selfClose(silentWorld({ port: m.port }), ['--silent']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(isAlive(r.json.watcherPid));
  assert.equal(r.json.warnings.length, 1, JSON.stringify(r.json.warnings));
  assert.match(r.json.warnings[0], /^session seen: /);
});

test('--silent без --self или со значением - отказ с usage, ничего не тронуто', async () => {
  const sid = liveChild();
  for (const args of [['--session-id', sid, '--silent'], ['--self', '--silent', 'yes']]) {
    const r = await runAsync(CLOSE, args, e.env);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.json.why, /^usage: claude-wt session close --self .*--silent/, args.join(' '));
    assert.equal(r.json.watcherPid, undefined);
  }
  assert.ok(isAlive(proc.pid));
});

test('--self --silent: живые дети - отказ, пометка на месте, ожидание не объявлено', async () => {
  const env = silentWorld();
  const id = e.me.sessionId;
  e.write(markFile(id), { at: nowSec() });
  const kid = liveProcess();
  try {
    const sid = randomUUID();
    e.write(`.claude/sessions/${kid.pid}.json`, { pid: kid.pid, sessionId: sid, name: 'kid', procStart: kid.procStart });
    e.write(`.ccfzf/children/${sid}.json`, { sessionId: sid, name: 'kid', headId: id });
    const r = await selfClose(env, ['--silent']);
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.json.why, 'live children: close them first, or --force');
    assert.equal(e.exists(markFile(id)), true);
    assert.equal(e.exists(waitFile(id)), false);
  } finally { kid.kill(); }
});

// `wait set` у codex ищет вызывающего по дереву процессов: в поддельном /proc над CLI (ребёнок этого теста) стоит
// окно codex - настоящий sleep.
function codexAbove(pid) {
  const fake = procRoot();
  fake.add(pid, { comm: 'codex' });
  writeFileSync(fake.at(pid, 'cmdline'), ['codex', '--no-daemon', ''].join('\0'));
  fake.add(process.pid, { comm: 'bash' });
  writeFileSync(fake.at(process.pid, 'stat'), `${process.pid} (bash) ${tail(process.pid).replace(/^S 1 /, `S ${pid} `)}`);
  return fake;
}

test('--self --silent agy и codex: принят, ожидание - своей сессии, а не протёкшей Claude', async () => {
  for (const tool of ['agy', 'codex']) {
    const id = randomUUID();
    const env = silentWorld({ id });
    const fake = tool === 'codex' ? codexAbove(selfProc.pid) : null;
    const { started, boot } = fake?.of(selfProc.pid) ?? {};
    writeVendorMember(tool, id, selfProc, fake ? { pidStarted: started, boot } : {});
    e.write(markFile(id), { at: nowSec() });
    // Наблюдатель не дожидается конца хода (--wait-idle 1): проверяется только команда.
    const r = await selfClose({
      ...env,
      CLAUDE_WT_AGENT: tool,
      ...(tool === 'agy' ? { ANTIGRAVITY_CONVERSATION_ID: id } : { CODEX_THREAD_ID: id, CCFZF_PROC_DIR: fake.root }),
    }, ['--silent', '--wait-idle', '1']);
    assert.equal(r.code, 0, `${tool}: ${r.stdout}${r.stderr}`);
    assert.equal(r.json.silent, true);
    assert.match(r.json.next, /end the turn now with one short line/, tool);
    assert.equal(e.exists(markFile(id)), false, tool);
    assert.equal(e.exists(waitFile(e.me.sessionId)), false, tool);
    assert.ok(e.exists(waitFile(id)), `${tool}: ${JSON.stringify(r.json.warnings)}`);
    assert.equal(e.read(waitFile(id)).ask, '-', tool);
    assert.doesNotMatch(JSON.stringify(r.json.warnings ?? []), /wait set|not inside/, tool);
  }
});

test('--self agy: не ребёнок с marked пишет self-closed.json; --silent удаляет, кроме humanAt > scheduledAt', async () => {
  // 1. Обычное самозакрытие agy (не ребёнок): пишет self-closed.json с именем из шины.
  let env = selfWorld();
  const id1 = randomUUID();
  writeVendorMember('agy', id1, selfProc, { name: 'agy-solo' });
  writeHistory(id1, [{ id: 'm1', at: 1798251000, kind: 'marked', text: 'agy result' }]);
  let r = await selfClose({ ...env, CLAUDE_WT_AGENT: 'agy', ANTIGRAVITY_CONVERSATION_ID: id1 });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.json.next, /full result .* last message of this turn/);
  e.write(`.claude/claude-wt/${id1}.state.json`, { state: 'review', source: 'agy' });
  assert.equal((await result(r)).result, 'closed', JSON.stringify(logLines(r)));
  const items1 = e.read(SELF_CLOSED).items;
  assert.equal(items1.length, 1);
  assert.deepEqual({ id: items1[0].id, name: items1[0].name, at: items1[0].at }, {
    id: id1, name: 'agy-solo', at: 1798251000,
  });

  // 2. --silent удаляет существующую запись agy из self-closed.json.
  env = silentWorld({ id: id1 });
  const other = { id: randomUUID(), name: 'other', at: 1, closedAt: nowSec() };
  e.write(SELF_CLOSED, { items: [{ id: id1, name: 'agy-solo', at: 1798251000, closedAt: nowSec() - 30 }, other] });
  writeVendorMember('agy', id1, selfProc, { name: 'agy-solo' });
  writeHistory(id1, [{ id: 'm1', at: 1798251000, kind: 'marked', text: 'agy result' }]);
  r = await selfClose({ ...env, CLAUDE_WT_AGENT: 'agy', ANTIGRAVITY_CONVERSATION_ID: id1 }, ['--silent']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  e.write(`.claude/claude-wt/${id1}.state.json`, { state: 'review', source: 'agy', humanAt: nowSec() - 60 });
  assert.equal((await result(r)).result, 'closed', JSON.stringify(logLines(r)));
  assert.deepEqual(e.read(SELF_CLOSED).items, [other]);

  // 3. --silent, но пользователь написал после команды (humanAt > scheduledAt) -> запись добавляется.
  const id2 = randomUUID();
  env = silentWorld({ id: id2 });
  writeVendorMember('agy', id2, selfProc, { name: 'agy-replied' });
  writeHistory(id2, [{ id: 'm2', at: nowSec() + 60, kind: 'marked', text: 'new reply' }]);
  r = await selfClose({ ...env, CLAUDE_WT_AGENT: 'agy', ANTIGRAVITY_CONVERSATION_ID: id2 }, ['--silent']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  e.write(`.claude/claude-wt/${id2}.state.json`, { state: 'review', source: 'agy', humanAt: nowSec() + 30 });
  assert.equal((await result(r)).result, 'closed', JSON.stringify(logLines(r)));
  assert.deepEqual(e.read(SELF_CLOSED).items.map((i) => i.id), [id2]);
});

test('--self codex: после movedTo пишет activeId; ребёнок через movedTo не пишется; --silent стирает targetId.mark.json', async () => {
  // 1. Не ребёнок codex после /clear (A -> B): в self-closed.json попадает activeId (B).
  let env = selfWorld();
  const idA = randomUUID();
  const idB = randomUUID();
  writeVendorMember('codex', idB, selfProc, { name: 'codex-after-clear' });
  writeVendorMember('codex', idA, selfProc, { name: 'codex-before', movedTo: idB });
  writeCodexRollout(idB, [turnEvent('task_complete')]);
  writeHistory(idB, [{ id: 'c1', at: 1798253000, kind: 'marked', text: 'codex final' }]);
  e.write(`.claude/claude-wt/${idB}.state.json`, { state: 'review', source: 'codex-choices' });
  let r = await selfClose({ ...env, CODEX_THREAD_ID: idA, CODEX_HOME: join(e.home, '.codex') });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.json.next, /full result .* last message of this turn/);
  assert.equal((await result(r)).result, 'closed', JSON.stringify(logLines(r)));
  const items = e.read(SELF_CLOSED).items;
  assert.equal(items.length, 1);
  assert.deepEqual({ id: items[0].id, name: items[0].name, at: items[0].at }, {
    id: idB, name: 'codex-after-clear', at: 1798253000,
  });

  // 2. Ребёнок codex, переехавший по movedTo (children/<spawnId>.json держит старый idC, activeId = idD): в self-closed.json НЕ попадает.
  env = selfWorld();
  const idC = randomUUID();
  const idD = randomUUID();
  const spawnId = randomUUID();
  writeVendorMember('codex', idD, selfProc, { name: 'codex-kid-moved' });
  writeVendorMember('codex', idC, selfProc, { name: 'codex-kid', movedTo: idD });
  e.write(`.ccfzf/children/${spawnId}.json`, {
    sessionId: spawnId, name: 'codex-kid', headId: randomUUID(), agent: 'codex', agentId: idC,
  });
  writeCodexRollout(idD, [turnEvent('task_complete')]);
  writeHistory(idD, [{ id: 'c2', at: 1798254000, kind: 'marked', text: 'kid result' }]);
  e.write(`.claude/claude-wt/${idD}.state.json`, { state: 'review', source: 'codex-choices' });
  // Запускаем с CODEX_THREAD_ID = idD (как после /clear, когда sessionId уже idD, а в children лежит idC).
  r = await selfClose({ ...env, CODEX_THREAD_ID: idD, CODEX_HOME: join(e.home, '.codex') });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal((await result(r)).result, 'closed', JSON.stringify(logLines(r)));
  assert.equal(e.exists(SELF_CLOSED), false, 'ребёнок codex после movedTo не должен попадать в self-closed.json');

  // 3. --silent в codex после movedTo (E -> F): стирает оба mark.json (E и F) и убирает F из self-closed.json.
  const idE = randomUUID();
  const idF = randomUUID();
  env = silentWorld({ id: idF });
  const fake = codexAbove(selfProc.pid);
  const { started, boot } = fake.of(selfProc.pid);
  writeVendorMember('codex', idF, selfProc, { name: 'codex-silent', pidStarted: started, boot });
  writeVendorMember('codex', idE, selfProc, { name: 'codex-silent', movedTo: idF, pidStarted: started, boot });
  e.write(markFile(idE), { at: nowSec() });
  e.write(markFile(idF), { at: nowSec() });
  e.write(SELF_CLOSED, { items: [{ id: idF, name: 'codex-silent', at: 1, closedAt: nowSec() - 10 }] });
  writeHistory(idF, [{ id: 'c3', at: 1798255000, kind: 'marked', text: 'silent codex' }]);
  writeCodexRollout(idF, [turnEvent('task_complete')]);
  e.write(`.claude/claude-wt/${idF}.state.json`, { state: 'review', source: 'codex-choices', humanAt: nowSec() - 60 });
  r = await selfClose({
    ...env,
    CLAUDE_WT_AGENT: 'codex',
    CODEX_THREAD_ID: idE,
    CODEX_HOME: join(e.home, '.codex'),
    CCFZF_PROC_DIR: fake.root,
  }, ['--silent']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(e.exists(markFile(idE)), false, 'sessionId.mark.json стёрт');
  assert.equal(e.exists(markFile(idF)), false, 'targetId.mark.json стёрт');
  assert.equal((await result(r)).result, 'closed', JSON.stringify(logLines(r)));
  assert.deepEqual(e.read(SELF_CLOSED).items, []);
});

// Помеченный ход, чей текст - вопросы: отдельного пункта marked нет, итог всё равно должен остаться в Closed.
const QUESTIONS = 'Итог: всё сделано.\n\n**1.** Какой вариант нужно применить?\n- a) Первый (рекомендую)\n- b) Второй';
const HOOKS = new URL('../../hooks/', import.meta.url).pathname;

function runHook(args, input, env = {}) {
  const r = spawnSync('python3', args, { input, encoding: 'utf8', env: { ...process.env, ...e.env, ...env } });
  assert.equal(r.status, 0, r.stderr);
}

// Ход с `claude-wt mark important` и ответом texts (последний - финальный) через настоящий хук агента.
function markedTurn(agent, id, texts, { mark = true } = {}) {
  const dir = join(e.home, '.claude', 'claude-wt');
  const turnAt = nowSec() - 5;
  const putMark = () => mark && e.write(`.claude/claude-wt/${id}.mark.json`, { at: turnAt + 1 });
  const transcript = join(e.home, `${id}.jsonl`);
  const at = new Date(turnAt * 1000).toISOString();
  writeFileSync(transcript, [
    { type: 'user', promptId: 'p1', timestamp: at, message: { content: 'сделай и закройся' } },
    ...texts.slice(0, -1).map((text, i) => (
      { type: 'assistant', timestamp: at, message: { id: `m${i}`, content: [{ type: 'text', text }] } })),
  ].map((row) => JSON.stringify(row) + '\n').join(''));
  putMark();
  const final = texts.at(-1);
  if (agent === 'claude') {
    runHook([`${HOOKS}answers.py`, 'stop', '--dir', dir, '--session', id, '--transcript', transcript,
      '--turn-at', String(turnAt)], final);
  } else if (agent === 'codex') {
    e.write(`.claude/claude-wt/${id}.state.json`, { source: 'codex-choices', state: 'active', turnStart: turnAt });
    runHook(['-I', `${HOOKS}codex-choices.py`],
      JSON.stringify({ session_id: id, hook_event_name: 'Stop', last_assistant_message: final }),
      { CLAUDE_WT_AGENT: 'codex', CLAUDE_WT_STATE_DIR: dir });
  } else {
    e.write(`.claude/claude-wt/${id}.state.json`, { source: 'agy', state: 'active', turnAt });
    runHook([`${HOOKS}agy-progress.py`],
      JSON.stringify({ conversationId: id, hookEventName: 'Stop', lastAssistantMessage: final }),
      { CLAUDE_WT_STATE_DIR: dir, CCFZF_AGY_DIR: join(e.home, 'agy'), ANTIGRAVITY_ROOT_CONVERSATION_ID: id });
  }
  return e.read(`.claude/claude-wt/${id}.answers.json`).items;
}

for (const agent of ['claude', 'codex', 'agy']) {
  test(`self-closed.json ${agent}: помеченный ход с вопросами пишется, непомеченный - нет`, async () => {
    const id = randomUUID();
    const items = markedTurn(agent, id, [QUESTIONS]);
    assert.deepEqual(items.map((i) => i.kind), ['questions'], 'показ вопросов в Answer прежний');
    await noteSelfClosed(e.env, legacyPaths(e.env), id, 'demo', { agent });
    assert.equal(e.read(SELF_CLOSED).items.at(-1)?.id, id);
    assert.equal(e.read(SELF_CLOSED).items.at(-1).at, items.at(-1).at);

    const plain = randomUUID();
    markedTurn(agent, plain, [QUESTIONS], { mark: false });
    await noteSelfClosed(e.env, legacyPaths(e.env), plain, 'demo', { agent });
    assert.equal(e.read(SELF_CLOSED).items.some((i) => i.id === plain), false);
  });
}

test('self-closed.json claude: длинный помеченный итог до вопросов того же хода пишется', async () => {
  const id = randomUUID();
  const report = 'Подробный отчёт. '.repeat(40);
  const items = markedTurn('claude', id, [report, QUESTIONS]);
  assert.equal(items.at(-1).kind, 'questions');
  assert.ok(items.some((i) => i.kind === 'marked'));
  await noteSelfClosed(e.env, legacyPaths(e.env), id, 'demo', { agent: 'claude' });
  assert.equal(e.read(SELF_CLOSED).items.at(-1)?.id, id);
});

for (const agent of ['claude', 'codex', 'agy']) {
  test(`self-closed.json ${agent}: повторный stop того же хода (пометка уже забрана) итог не теряет`, async () => {
    const id = randomUUID();
    markedTurn(agent, id, [QUESTIONS]);
    markedTurn(agent, id, [QUESTIONS], { mark: false });
    await noteSelfClosed(e.env, legacyPaths(e.env), id, 'demo', { agent });
    assert.equal(e.read(SELF_CLOSED).items.at(-1)?.id, id);
  });
}

for (const agent of ['claude', 'codex', 'agy']) {
  test(`self-closed.json ${agent}: помеченный отчёт, потом вопросы повторного stop того же хода - пишется`, async () => {
    const id = randomUUID();
    markedTurn(agent, id, ['Подробный отчёт о сделанном.']);
    const items = markedTurn(agent, id, [QUESTIONS], { mark: false });
    assert.equal(items.at(-1).kind, 'questions');
    await noteSelfClosed(e.env, legacyPaths(e.env), id, 'demo', { agent });
    assert.equal(e.read(SELF_CLOSED).items.at(-1)?.id, id);
  });
}
