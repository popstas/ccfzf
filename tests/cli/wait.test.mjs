// wait set|clear|show: объявленное ожидание своей сессии в <id>.wait.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { readFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { runCli, runCliAsync, world } from './helpers.mjs';
import { until } from './bus-fake.mjs';
import { procRoot, tail } from './bus-proc-world.mjs';
import { codexHead, legacyWorld } from './legacy-world.mjs';
import { dropReplyWait, show } from '../../cli/lib/commands/wait.mjs';

const ME = 'dddddddd-0000-4000-8000-000000000001';
const KID = 'dddddddd-0000-4000-8000-000000000002';
const STRANGER = 'dddddddd-0000-4000-8000-000000000003';
const COORD = '019abb00-1000-7000-8000-123456789abd';
const CURRENT_COORD = '019abb00-1000-7000-8000-123456789abe';
const FOREIGN_OLD = '019abb00-1000-7000-8000-123456789abf';
const FOREIGN_CURRENT = '019abb00-1000-7000-8000-123456789ac0';
const CURRENT_HEAD = '019abb00-1000-7000-8000-123456789ac1';
const HEAD_SPAWN = 'dddddddd-0000-4000-8000-000000000004';
const COORD_SPAWN = 'dddddddd-0000-4000-8000-000000000005';
const HEAD_PID = 2 ** 24;
const COORD_PID = HEAD_PID + 1;
const FOREIGN_PID = HEAD_PID + 2;

function env(extra = {}) {
  const sessions = [ME, KID, STRANGER].map((id, i) => ({ id, title: `s${i}`, live: true, cwd: '/w', mtime: 1, kind: 'interactive' }));
  const w = world({ state: { sessions, snapshots: [] }, children: [{ sessionId: KID, headId: ME }], caller: ME });
  const stateDir = join(w.dir, 'claude-wt');
  return { w, stateDir, env: { ...w.env, CLAUDE_WT_STATE_DIR: stateDir, ...extra } };
}
const json = (r) => JSON.parse(r.stdout);

test('dropReplyWait: ожидание, объявленное между сверкой и удалением, остаётся', (t) => {
  const { w, stateDir, env: e } = env();
  const originals = { renameSync: fs.renameSync, rmSync: fs.rmSync };
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); w.cleanup(); });
  mkdirSync(stateDir);
  const file = join(stateDir, `${ME}.wait.json`);
  const seen = { kind: 'external', ask: 'ответ', replyFrom: ['x'], setAt: 1 };
  const next = { kind: 'decision', ask: 'новое', setAt: 2 };
  writeFileSync(file, JSON.stringify(seen));
  // Чужой `wait set` ложится перед первой правкой файла - сразу после сверки.
  let injected = false;
  for (const name of Object.keys(originals)) {
    t.mock.method(fs, name, (...args) => {
      if (!injected && args[0] === file) { injected = true; writeFileSync(file, JSON.stringify(next)); }
      return originals[name](...args);
    });
  }
  syncBuiltinESMExports();
  dropReplyWait(e, ME, seen);
  assert.equal(injected, true);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), next);
  assert.deepEqual(readdirSync(stateDir), [`${ME}.wait.json`]);
  dropReplyWait(e, ME, next);
  assert.deepEqual(readdirSync(stateDir), []);
});

test('set пишет файл своей сессии, show читает, clear снимает', () => {
  const { w, stateDir, env: e } = env();
  try {
    const r = runCli(['wait', 'set', '--kind', 'decision', '--ask', '  схема A\n или B? ', '--clear-by', 'ответ в чате', '--json'], e);
    assert.equal(r.status, 0, r.stderr);
    const o = json(r);
    assert.equal(o.id, ME);
    assert.deepEqual({ ...o.wait, setAt: 0 }, { kind: 'decision', ask: 'схема A или B?', clearBy: 'ответ в чате', setAt: 0 });
    const file = JSON.parse(readFileSync(join(stateDir, `${ME}.wait.json`), 'utf8'));
    assert.equal(file.sessionId, ME);
    assert.equal(file.setBy, ME);
    assert.ok(file.setAt > 0);
    const s = json(runCli(['wait', 'show', '--json'], e));
    assert.equal(s.wait.ask, 'схема A или B?');
    const c = json(runCli(['wait', 'clear', '--json'], e));
    assert.equal(c.cleared, true);
    assert.equal(existsSync(join(stateDir, `${ME}.wait.json`)), false);
    assert.equal(json(runCli(['wait', 'clear', '--json'], e)).cleared, false, 'повтор — не ошибка');
    assert.equal(json(runCli(['wait', 'show', '--json'], e)).wait, null);
  } finally { w.cleanup(); }
});

test('set над ребёнком можно, над чужой — отказ', () => {
  const { w, stateDir, env: e } = env();
  try {
    const r = runCli(['wait', 'set', KID, '--kind', 'review', '--ask', 'глянь PR', '--json'], e);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(existsSync(join(stateDir, `${KID}.wait.json`)));
    const n = runCli(['wait', 'set', STRANGER, '--kind', 'review', '--ask', 'x', '--json'], e);
    assert.equal(n.status, 1);
    assert.match(json(n).error, /not your session/);
    assert.equal(existsSync(join(stateDir, `${STRANGER}.wait.json`)), false);
  } finally { w.cleanup(); }
});

test('отказы: без вида, кривой вид, без --ask, вне Claude Code', () => {
  const { w, env: e } = env();
  try {
    assert.match(json(runCli(['wait', 'set', '--ask', 'x', '--json'], e)).error, /--kind must be one of decision\|review\|external/);
    assert.match(json(runCli(['wait', 'set', '--kind', 'later', '--ask', 'x', '--json'], e)).error, /--kind/);
    assert.match(json(runCli(['wait', 'set', '--kind', 'decision', '--json'], e)).error, /--ask/);
    assert.match(json(runCli(['wait', 'set', '--kind', 'decision', '--ask', 'x'.repeat(501), '--json'], e)).error, /longer than 500/);
    const { CLAUDE_CODE_SESSION_ID, ...noCaller } = e;
    const r = runCli(['wait', 'set', '--kind', 'decision', '--ask', 'x', '--json'], noCaller);
    assert.equal(r.status, 1);
    assert.match(json(r).error, /CLAUDE_CODE_SESSION_ID/);
  } finally { w.cleanup(); }
});

test('без --json — строка для человека', () => {
  const { w, env: e } = env();
  try {
    mkdirSync(join(w.dir, 'claude-wt'), { recursive: true });
    const r = runCli(['wait', 'set', '--kind', 'external', '--ask', 'ждём Сашу'], e);
    assert.equal(r.status, 0, r.stderr);
    // Без эха: --ask только что прислал сам вызывающий.
    assert.equal(r.stdout.trim(), 'waiting set for dddddddd: external');
    assert.equal(runCli(['wait', 'show'], e).stdout.trim(), 'external: ждём Сашу');
  } finally { w.cleanup(); }
});

test('Antigravity объявляет и снимает ожидание без Claude ID или регистрации на шине', (t) => {
  const { w, stateDir, env: e } = env();
  t.after(w.cleanup);
  delete e.CLAUDE_CODE_SESSION_ID;
  e.ANTIGRAVITY_CONVERSATION_ID = ME.toUpperCase();
  e.CLAUDE_WT_AGENT = 'agy';

  const set = runCli(['wait', 'set', ME, '--kind', 'review', '--ask', 'глянь PR', '--json'], e);
  assert.equal(set.status, 0, set.stderr);
  const record = JSON.parse(readFileSync(join(stateDir, `${ME}.wait.json`), 'utf8'));
  assert.equal(record.sessionId, ME);
  assert.equal(record.setBy, ME);
  assert.equal(json(runCli(['wait', 'show', '--json'], e)).wait.ask, 'глянь PR');
  assert.equal(json(runCli(['wait', 'clear', ME, '--json'], e)).cleared, true);
  assert.deepEqual(readdirSync(stateDir), []);
});

const memberPath = (id) => `.ccfzf/bus/members/${id}.json`;

// CLI запускается из тестового процесса. В каждом корне над ним своё окно Codex,
// а записи шины и остальные окна видны из обоих корней.
function codexProcRoot(callerPid) {
  const proc = procRoot();
  for (const pid of [HEAD_PID, COORD_PID, FOREIGN_PID]) {
    proc.add(pid, { comm: 'codex' });
    writeFileSync(proc.at(pid, 'cmdline'), ['codex', '--no-daemon', ''].join('\0'));
  }
  proc.add(process.pid, { comm: 'bash' });
  const stat = tail(process.pid).replace(/^S 1 /, `S ${callerPid} `);
  writeFileSync(proc.at(process.pid, 'stat'), `${process.pid} (bash) ${stat}`);
  return proc;
}

function codexWaitWorld(t) {
  const bus = legacyWorld();
  t.after(bus.cleanup);
  const headProc = codexProcRoot(HEAD_PID);
  const coordProc = codexProcRoot(COORD_PID);
  const processRecord = (pid) => {
    const { started, boot } = headProc.of(pid);
    return { pid, pidStarted: started, boot };
  };
  const headBus = { ...bus, env: { ...bus.env, CCFZF_PROC_DIR: headProc.root } };
  const headEnv = codexHead(headBus, processRecord(HEAD_PID));
  const headId = headEnv.CODEX_THREAD_ID;
  const head = bus.read(memberPath(headId));
  const coord = { ...head, ...processRecord(COORD_PID), id: COORD, name: 'codex-coord' };
  bus.write(memberPath(COORD), coord);
  const sessions = [headId, COORD, STRANGER].map((id) => ({ id, live: true, cwd: '/w' }));
  const w = world({ state: { sessions }, children: [
    { sessionId: HEAD_SPAWN, agent: 'codex', agentId: headId },
    { sessionId: COORD_SPAWN, headId, agent: 'codex', agentId: COORD },
  ] });
  t.after(w.cleanup);
  const stateDir = join(w.dir, 'claude-wt');
  mkdirSync(stateDir);
  const e = { ...w.env, ...headEnv, CLAUDE_WT_STATE_DIR: stateDir };
  const coordEnv = { ...e, CODEX_THREAD_ID: COORD, CCFZF_PROC_DIR: coordProc.root };
  return { bus, headId, headEnv: e, coordEnv, coord, processRecord, stateDir, stateFile: join(w.dir, 'state.json') };
}

const runWait = (args, e) => runCli(['wait', ...args, '--json'], e);
const waitFile = (dir, id) => join(dir, `${id}.wait.json`);

function seedWaits(dir, ids) {
  for (const id of ids) {
    const record = { sessionId: id, setBy: id, kind: 'review', ask: `ждём ${id}`, setAt: 10 };
    writeFileSync(waitFile(dir, id), JSON.stringify(record));
  }
}

function waitFiles(dir) {
  return Object.fromEntries(readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), 'utf8')]));
}

for (const role of ['head', 'coord']) {
  for (const kind of ['decision', 'review', 'external']) {
    test(`Codex ${role}: set/show/clear ожидания ${kind} по thread ID`, (t) => {
      const { headEnv, coordEnv, stateDir } = codexWaitWorld(t);
      const e = role === 'head' ? headEnv : coordEnv;
      const id = e.CODEX_THREAD_ID;
      const set = runWait(['set', '--kind', kind, '--ask', 'первое ожидание', '--clear-by', 'событие'], e);
      assert.equal(set.status, 0, set.stderr);
      const { id: actualId, wait } = json(set);
      assert.equal(actualId, id);
      assert.ok(wait.setAt > 0);
      assert.deepEqual(wait, { kind, ask: 'первое ожидание', clearBy: 'событие', setAt: wait.setAt });
      assert.deepEqual(readdirSync(stateDir), [`${id}.wait.json`]);
      assert.deepEqual(JSON.parse(readFileSync(waitFile(stateDir, id), 'utf8')), { sessionId: id, ...wait, setBy: id });
      assert.deepEqual(json(runWait(['show'], e)), { code: 0, id, wait });

      const replace = runWait(['set', id, '--kind', kind, '--ask', 'новое ожидание'], e);
      assert.equal(replace.status, 0, replace.stderr);
      const next = json(replace).wait;
      assert.deepEqual(next, { kind, ask: 'новое ожидание', setAt: next.setAt });
      assert.deepEqual(json(runWait(['show', id], e)), { code: 0, id, wait: next });
      assert.deepEqual(JSON.parse(readFileSync(waitFile(stateDir, id), 'utf8')), { sessionId: id, ...next, setBy: id });

      assert.deepEqual(json(runWait(['clear', id], e)), { code: 0, id, cleared: true });
      assert.deepEqual(json(runWait(['clear'], e)), { code: 0, id, cleared: false });
      assert.deepEqual(json(runWait(['show'], e)), { code: 0, id, wait: null });
      assert.deepEqual(readdirSync(stateDir), []);
    });
  }
}

test('Codex head объявляет ожидание coord по его thread ID и записывает свой thread ID в setBy', (t) => {
  const { headId, headEnv, coordEnv, stateDir } = codexWaitWorld(t);
  const set = runWait(['set', COORD, '--kind', 'review', '--ask', 'глянь PR'], headEnv);
  assert.equal(set.status, 0, set.stderr);
  const { id, wait } = json(set);
  assert.equal(id, COORD);
  assert.deepEqual(readdirSync(stateDir), [`${COORD}.wait.json`]);
  assert.deepEqual(JSON.parse(readFileSync(waitFile(stateDir, COORD), 'utf8')),
    { sessionId: COORD, ...wait, setBy: headId });
  assert.deepEqual(json(runWait(['show', COORD], headEnv)), { code: 0, id: COORD, wait });
  assert.deepEqual(json(runWait(['show'], coordEnv)), { code: 0, id: COORD, wait });
  assert.deepEqual(json(runWait(['clear', COORD], headEnv)), { code: 0, id: COORD, cleared: true });
  assert.deepEqual(readdirSync(stateDir), []);
});

function mutationsAndShow(id) {
  const target = id ? [id] : [];
  return [['set', ...target, '--kind', 'decision', '--ask', 'поменять?'], ['show', ...target], ['clear', ...target]];
}

test('Codex coord не может менять ожидание head; head и coord не могут обращаться к чужому', (t) => {
  const { headId, headEnv, coordEnv, stateDir } = codexWaitWorld(t);
  seedWaits(stateDir, [headId, COORD, STRANGER]);
  const before = waitFiles(stateDir);
  for (const [e, id] of [[coordEnv, headId], [coordEnv, STRANGER], [headEnv, STRANGER]]) {
    for (const args of mutationsAndShow(id)) {
      const r = runWait(args, e);
      assert.equal(r.status, 1, r.stderr);
      assert.match(json(r).error, /^not your session:/);
      assert.deepEqual(waitFiles(stateDir), before);
    }
  }
});

test('процесс coord не может читать или менять ожидание live head через чужой CODEX_THREAD_ID', (t) => {
  const { headId, headEnv, coordEnv, stateDir } = codexWaitWorld(t);
  seedWaits(stateDir, [headId, COORD]);
  const before = waitFiles(stateDir);
  assert.equal(json(runWait(['show'], headEnv)).id, headId);
  assert.equal(json(runWait(['show'], coordEnv)).id, COORD);

  const mismatchedEnv = { ...coordEnv, CODEX_THREAD_ID: headId };
  for (const args of mutationsAndShow()) {
    const r = runWait(args, mismatchedEnv);
    assert.equal(r.status, 1, `${args[0]}: ${r.stderr || r.stdout}`);
    const { error } = json(r);
    assert.equal(typeof error, 'string');
    assert.ok(error.trim());
    assert.equal(r.stderr, `claude-wt: ${error}\n`);
    assert.deepEqual(waitFiles(stateDir), before);
  }
});

test('после /clear head может set/show/clear нового треда своего coord', (t) => {
  const { bus, headId, headEnv, coord, processRecord, stateDir, stateFile } = codexWaitWorld(t);
  bus.write(memberPath(COORD), { ...coord, pid: null, movedTo: CURRENT_COORD });
  bus.write(memberPath(CURRENT_COORD), { ...coord, id: CURRENT_COORD });
  const other = { ...coord, ...processRecord(FOREIGN_PID), id: FOREIGN_CURRENT, name: 'codex-foreign' };
  bus.write(memberPath(FOREIGN_OLD), { ...other, id: FOREIGN_OLD, pid: null, movedTo: FOREIGN_CURRENT });
  bus.write(memberPath(FOREIGN_CURRENT), other);
  // В state есть концы цепочек, а запись ребёнка всё ещё хранит исходный agentId.
  writeFileSync(stateFile, JSON.stringify({ sessions: [
    { id: headId, vendor: 'codex', live: true, pid: HEAD_PID },
    { id: CURRENT_COORD, vendor: 'codex', live: true, headId, pid: COORD_PID },
    { id: FOREIGN_CURRENT, vendor: 'codex', live: true, pid: FOREIGN_PID },
  ] }));
  seedWaits(stateDir, [COORD, FOREIGN_CURRENT]);
  const before = waitFiles(stateDir);

  for (const args of mutationsAndShow(FOREIGN_CURRENT)) {
    const r = runWait(args, headEnv);
    assert.equal(r.status, 1, `${args[0]}: ${r.stderr || r.stdout}`);
    assert.match(json(r).error, /^not your session:/);
    assert.deepEqual(waitFiles(stateDir), before);
  }

  const set = runWait(['set', CURRENT_COORD, '--kind', 'review', '--ask', 'глянь PR'], headEnv);
  assert.equal(set.status, 0, set.stderr);
  const { id, wait } = json(set);
  assert.equal(id, CURRENT_COORD);
  const { [`${CURRENT_COORD}.wait.json`]: written, ...otherFiles } = waitFiles(stateDir);
  assert.deepEqual(otherFiles, before);
  assert.deepEqual(JSON.parse(written), { sessionId: CURRENT_COORD, ...wait, setBy: headId });
  assert.deepEqual(json(runWait(['show', CURRENT_COORD], headEnv)), { code: 0, id: CURRENT_COORD, wait });
  assert.deepEqual(json(runWait(['clear', CURRENT_COORD], headEnv)), { code: 0, id: CURRENT_COORD, cleared: true });
  assert.deepEqual(waitFiles(stateDir), before);
});

test('после /clear head управляет ожиданием coord, который ссылается на старый headId', (t) => {
  const { bus, headId, headEnv, stateDir, stateFile } = codexWaitWorld(t);
  const head = bus.read(memberPath(headId));
  bus.write(memberPath(headId), { ...head, pid: null, movedTo: CURRENT_HEAD });
  bus.write(memberPath(CURRENT_HEAD), { ...head, id: CURRENT_HEAD });
  writeFileSync(stateFile, JSON.stringify({ sessions: [
    { id: CURRENT_HEAD, vendor: 'codex', live: true, pid: HEAD_PID },
    { id: COORD, vendor: 'codex', live: true, pid: COORD_PID, headId },
  ] }));
  const e = { ...headEnv, CODEX_THREAD_ID: CURRENT_HEAD };
  const set = runWait(['set', COORD, '--kind', 'review', '--ask', 'глянь PR'], e);
  assert.equal(set.status, 0, set.stderr);
  const { id, wait } = json(set);
  assert.equal(id, COORD);
  assert.deepEqual(readdirSync(stateDir), [`${COORD}.wait.json`]);
  assert.deepEqual(JSON.parse(readFileSync(waitFile(stateDir, COORD), 'utf8')),
    { sessionId: COORD, ...wait, setBy: CURRENT_HEAD });
  assert.deepEqual(json(runWait(['show', COORD], e)), { code: 0, id: COORD, wait });
  assert.deepEqual(json(runWait(['clear', COORD], e)), { code: 0, id: COORD, cleared: true });
  assert.deepEqual(readdirSync(stateDir), []);
});

test('медленный выбор цели wait не блокирует чтение почты другой сессией', async (t) => {
  const { headEnv, coordEnv, stateDir, stateFile } = codexWaitWorld(t);
  const entered = join(stateDir, 'selector-entered');
  const release = join(stateDir, 'selector-release');
  writeFileSync(headEnv.CCFZF_BIN, `#!/bin/sh
: > "$WAIT_TEST_SELECTOR_ENTERED"
while [ ! -e "$WAIT_TEST_SELECTOR_RELEASE" ]; do sleep 0.02; done
cat "$WAIT_TEST_STATE_FILE"
`);
  const pending = runCliAsync(['wait', 'show', COORD, '--json'], {
    ...headEnv, WAIT_TEST_SELECTOR_ENTERED: entered, WAIT_TEST_SELECTOR_RELEASE: release, WAIT_TEST_STATE_FILE: stateFile,
  });
  let waitResult;
  try {
    await until(() => existsSync(entered), 10000);
    const read = runCli(['msg', 'read', '--ack', '--json'], { ...coordEnv, CCFZF_BUS_LOCK_WAIT_MS: '1000' });
    assert.equal(read.status, 0, read.stderr || read.stdout);
    assert.equal(json(read).remaining, 0);
  } finally {
    writeFileSync(release, '');
    waitResult = await pending;
  }
  assert.equal(waitResult.status, 0, waitResult.stderr);
  assert.deepEqual(json(waitResult), { code: 0, id: COORD, wait: null });
});

const NO_LIVE_CODEX = 'current Codex thread is not a live bus member';
const CODEX_CLAUDE_CONFLICT = 'conflicting Codex and Claude session identities';
const refusedIdentities = [
  ['без thread ID', { CLAUDE_WT_AGENT: 'codex' }, 'CODEX_THREAD_ID missing'],
  ['без thread ID, но с унаследованным Claude ID', { CLAUDE_WT_AGENT: 'codex', CLAUDE_CODE_SESSION_ID: STRANGER }, CODEX_CLAUDE_CONFLICT],
  ['с Claude ID', { CODEX_THREAD_ID: COORD, CLAUDE_CODE_SESSION_ID: STRANGER }, CODEX_CLAUDE_CONFLICT],
  ['с Claude PID', { CODEX_THREAD_ID: COORD, CLAUDE_PID: '1' }, CODEX_CLAUDE_CONFLICT],
  ['с Antigravity ID', { CODEX_THREAD_ID: COORD, ANTIGRAVITY_CONVERSATION_ID: STRANGER }, 'conflicting Codex and Antigravity session identities'],
  ['с отсутствующей записью участника', { CODEX_THREAD_ID: STRANGER }, NO_LIVE_CODEX],
  ['с живым участником другого инструмента', { CODEX_THREAD_ID: COORD }, NO_LIVE_CODEX, { tool: 'claude' }],
  ['с завершившимся процессом', { CODEX_THREAD_ID: COORD }, NO_LIVE_CODEX, { pid: 2 ** 31 - 1 }],
];

for (const [label, envFields, error, memberFields] of refusedIdentities) {
  test(`Codex ${label}: отказ с причиной и без изменений файлов`, (t) => {
    const { bus, headId, headEnv, coord, stateDir } = codexWaitWorld(t);
    if (memberFields) bus.write(memberPath(COORD), { ...coord, ...memberFields });
    const { CODEX_THREAD_ID, ...base } = headEnv;
    const e = { ...base, ...envFields };
    seedWaits(stateDir, [headId, COORD, STRANGER]);
    const before = waitFiles(stateDir);
    for (const args of mutationsAndShow()) {
      const r = runWait(args, e);
      assert.equal(r.status, 1, r.stderr);
      assert.deepEqual(json(r), { code: 1, error });
      assert.equal(r.stderr, `claude-wt: ${error}\n`);
      assert.deepEqual(waitFiles(stateDir), before);
    }
  });
}

test('wait пробрасывает неожиданную ошибку чтения участника шины', async (t) => {
  const { bus, headId, headEnv } = codexWaitWorld(t);
  bus.write(memberPath(headId), '{');
  await assert.rejects(show([], {}, headEnv), { message: `member record unreadable: ${headId}: bad json` });
});
