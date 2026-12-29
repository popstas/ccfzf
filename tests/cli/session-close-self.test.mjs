// Часть 3 из 3: session-close.test.mjs, session-close-codex.test.mjs, session-close-self.test.mjs. Общее - session-close-world.mjs.
import './bus-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CLOSE, e, isAlive, liveChild, selfProc, SELF, sleepMs, selfWorld, setReg, setState, logLines, result, selfClose,
  writeVendorMember, setSelfProc, watched,
} from './session-close-world.mjs';
import { run, runAsync, liveProcess } from './legacy-world.mjs';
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
  assert.equal(r.json.next, undefined);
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
  const { watcherPid, ...rest } = r.json;
  assert.ok(isAlive(watcherPid));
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
