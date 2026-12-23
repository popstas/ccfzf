// Часть 3 из 3: session-close.test.mjs, session-close-codex.test.mjs, session-close-self.test.mjs. Общее - session-close-world.mjs.
import './bus-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CLOSE, e, isAlive, selfProc, SELF, sleepMs, selfWorld, logLines, result, selfClose, writeVendorMember, setSelfProc,
} from './session-close-world.mjs';
import { run } from './legacy-world.mjs';
import { liveProcess } from './legacy-world.mjs';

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
  assert.ok(isAlive(r.json.watcherPid));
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
});

test('--self agy watcher: active прерывает review и сбрасывает SETTLE', async () => {
  const env = { ...selfWorld(), CLAUDE_WT_SELF_CLOSE_SETTLE_MS: '2500' };
  const id = randomUUID();
  writeVendorMember('agy', id, selfProc);
  e.write(`.claude/claude-wt/${id}.state.json`, { state: 'review', source: 'agy' });
  const r = await selfClose({ ...env, CLAUDE_WT_AGENT: 'agy', ANTIGRAVITY_CONVERSATION_ID: id });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  await sleepMs(1200);
  e.write(`.claude/claude-wt/${id}.state.json`, { state: 'active', source: 'agy' });
  await sleepMs(500);
  e.write(`.claude/claude-wt/${id}.state.json`, { state: 'review', source: 'agy' });
  await sleepMs(1500);
  assert.ok(isAlive(selfProc.pid), 'review не продержался SETTLE подряд');
  const last = await result(r);
  assert.equal(last.result, 'closed');
  assert.equal(last.signal, 'SIGTERM');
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
