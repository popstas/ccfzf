// steps set|add|done|undo|show|clear: шаги выполнения своей сессии в <id>.steps.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli, runCliAsync, world } from './helpers.mjs';
import { procRoot, tail } from './bus-proc-world.mjs';
import { codexHead, legacyWorld } from './legacy-world.mjs';
import { tryLock } from '../../cli/lib/bus/store.mjs';
import { parseStep, scaleTo } from '../../cli/lib/commands/steps.mjs';

const ME = 'dddddddd-0000-4000-8000-000000000001';
const KID = 'dddddddd-0000-4000-8000-000000000002';
const STRANGER = 'dddddddd-0000-4000-8000-000000000003';

function env(t, extra = {}) {
  const sessions = [ME, KID, STRANGER].map((id, i) => ({ id, title: `s${i}`, live: true, cwd: '/w', mtime: 1, kind: 'interactive' }));
  const w = world({ state: { sessions, snapshots: [] }, children: [{ sessionId: KID, headId: ME }], caller: ME });
  t.after(w.cleanup);
  const stateDir = join(w.dir, 'claude-wt');
  return { stateDir, e: { ...w.env, CLAUDE_WT_STATE_DIR: stateDir, ...extra } };
}

const run = (e, ...args) => runCli(['steps', ...args, '--json'], e);
function ok(e, ...args) {
  const r = run(e, ...args);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return JSON.parse(r.stdout);
}
const percents = (o) => o.steps.map((s) => s.percent);
const fileOf = (dir, id = ME) => join(dir, `${id}.steps.json`);
const stepsOf = (dir, id = ME) => JSON.parse(readFileSync(fileOf(dir, id), 'utf8')).steps;
const step = (name, percent, done = false) => ({ name, percent, done });

test('set пересчитывает доли на 100 методом наибольших остатков', (t) => {
  const { e } = env(t);
  assert.deepEqual(percents(ok(e, 'set', '10 A', '10 B', '20 C')), [25, 25, 50]);
  assert.deepEqual(percents(ok(e, 'set', '1 A', '1 B', '1 C')), [34, 33, 33]);
  assert.deepEqual(percents(ok(e, 'set', '10 A', '10 B', '10 C', '10 D', '10 E', '10 F')), [17, 17, 17, 17, 16, 16]);
});

test('set пишет файл своей сессии и заменяет прежний список', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '50 A', '50 B');
  ok(e, 'done', '1');
  const o = ok(e, 'set', '45% ccfzf: команды', '  55   Пикер \n и  выкатка ');
  const steps = [step('ccfzf: команды', 45), step('Пикер и выкатка', 55)];
  assert.equal(o.id, ME);
  assert.deepEqual(o.steps, steps);
  const file = JSON.parse(readFileSync(fileOf(stateDir), 'utf8'));
  assert.deepEqual({ ...file, updatedAt: 0 }, { sessionId: ME, steps, updatedAt: 0, setBy: ME });
  assert.ok(file.updatedAt > 0);
  assert.deepEqual(readdirSync(stateDir), [`${ME}.steps.json`], 'временных файлов не осталось');
});

test('шагу достаётся не меньше 1%', (t) => {
  const { e } = env(t);
  const names = Array.from({ length: 11 }, (_, i) => `1 s${i}`);
  assert.deepEqual(percents(ok(e, 'set', '1000 big', ...names)), [89, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
});

test('add ужимает прежние до остатка и хранит их done', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '50 A', '50 B');
  ok(e, 'done', '1');
  ok(e, 'add', '20 C');
  assert.deepEqual(stepsOf(stateDir), [step('A', 40, true), step('B', 40), step('C', 20)]);
  ok(e, 'add', '30 D', '20 E');
  assert.deepEqual(stepsOf(stateDir), [step('A', 20, true), step('B', 20), step('C', 10), step('D', 30), step('E', 20)]);
});

test('add без списка — как set', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'add', '10 A', '30 B');
  assert.deepEqual(stepsOf(stateDir), [step('A', 25), step('B', 75)]);
});

test('done и undo отмечают по номерам, повтор безопасен', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '25 A', '25 B', '50 C');
  const done = () => stepsOf(stateDir).map((s) => s.done);
  ok(e, 'done', '1', '3');
  ok(e, 'done', '3');
  assert.deepEqual(done(), [true, false, true]);
  assert.deepEqual(ok(e, 'undo', '1').steps.map((s) => s.done), [false, false, true]);
  ok(e, 'undo', '1', '2');
  assert.deepEqual(done(), [false, false, true]);
});

test('show и вывод без --json, clear', (t) => {
  const { stateDir, e } = env(t);
  const text = (...args) => {
    const r = runCli(['steps', ...args], e);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trimEnd();
  };
  assert.equal(text('show'), 'no steps');
  assert.equal(ok(e, 'show').steps, null);
  ok(e, 'set', '40 A', '60 B');
  ok(e, 'done', '1');
  assert.equal(text('show'), '[x] 1. A - 40%\n[ ] 2. B - 60%');
  assert.equal(ok(e, 'clear').cleared, true);
  assert.equal(existsSync(fileOf(stateDir)), false);
  assert.equal(ok(e, 'clear').cleared, false, 'повтор — не ошибка');
});

const many = (n) => Array.from({ length: n }, (_, i) => `1 s${i}`);
const refused = [
  [['set'], /steps set needs/],
  [['set', 'A'], /"<percent> <name>"/],
  [['set', '30'], /"<percent> <name>"/],
  [['set', '10 A', '20%'], /"<percent> <name>"/],
  [['set', '30 %', '70 B'], /"<percent> <name>"/],
  [['add', '5 %'], /"<percent> <name>"/],
  [['set', '33.3 A'], /whole-number/],
  [['set', '0 A', '10 B'], /above 0/],
  [['set', `10 ${'я'.repeat(41)}`], /longer than 40/],
  [['set', ...many(13)], /more than 12 steps/],
  [['add'], /steps add needs/],
  [['add', ...many(9)], /more than 12 steps/],
  [['add', '100 E'], /1 to 99/],
  [['add', '50 E', '50 F'], /1 to 99/],
  [['add', '97 E'], /no room/],
  [['done'], /steps done needs/],
  [['done', '9'], /no step 9/],
  [['done', '1', '0'], /no step 0/],
  [['done', 'all'], /no step all/],
  [['undo', '1.5'], /no step 1\.5/],
  [['show', 'A'], /takes no arguments/],
  [['clear', '1'], /takes no arguments/],
];

test('отказы оставляют файл нетронутым', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '25 A', '25 B', '25 C', '25 D');
  ok(e, 'done', '2');
  const before = readFileSync(fileOf(stateDir), 'utf8');
  for (const [args, error] of refused) {
    const r = run(e, ...args);
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}`);
    assert.match(JSON.parse(r.stdout).error, error, args.join(' '));
    assert.equal(readFileSync(fileOf(stateDir), 'utf8'), before, args.join(' '));
  }
});

test('done и undo без списка — отказ, файл не появляется', (t) => {
  const { stateDir, e } = env(t);
  for (const args of [['done', '1'], ['undo', '1']]) {
    const r = run(e, ...args);
    assert.equal(r.status, 1, r.stdout);
    assert.match(JSON.parse(r.stdout).error, /no steps/);
  }
  assert.equal(existsSync(stateDir), false);
});

test('битый файл — как без списка', (t) => {
  const { stateDir, e } = env(t);
  mkdirSync(stateDir);
  for (const text of ['{', '[]', '{"steps":"A"}', '{"steps":[]}', '{"steps":[{"name":"A","percent":"50","done":false}]}',
    '{"steps":[{"name":"","percent":100,"done":false}]}', '{"steps":[{"name":"A","percent":100,"done":1}]}']) {
    writeFileSync(fileOf(stateDir), text);
    assert.equal(ok(e, 'show').steps, null, text);
    assert.equal(run(e, 'done', '1').status, 1, text);
    assert.equal(readFileSync(fileOf(stateDir), 'utf8'), text);
  }
  assert.deepEqual(percents(ok(e, 'add', '1 B')), [100]);
});

test('--session: ребёнок можно, чужая и пустая — отказ', (t) => {
  const { stateDir, e } = env(t);
  assert.equal(ok(e, 'set', '--session', KID, '10 A').id, KID);
  assert.equal(JSON.parse(readFileSync(fileOf(stateDir, KID), 'utf8')).setBy, ME);
  assert.equal(ok(e, 'done', '1', `--session=${KID}`).steps[0].done, true);
  assert.equal(ok(e, 'show', '--session', KID).steps.length, 1);
  for (const [session, error] of [[STRANGER, /not your session/], ['', /--session is empty/]]) {
    for (const args of [['set', '10 A'], ['add', '10 A'], ['done', '1'], ['undo', '1'], ['show'], ['clear']]) {
      const r = run(e, ...args, '--session', session);
      assert.equal(r.status, 1, r.stdout);
      assert.match(JSON.parse(r.stdout).error, error);
    }
  }
  assert.deepEqual(readdirSync(stateDir), [`${KID}.steps.json`]);
});

test('Antigravity ведёт шаги под своим id', (t) => {
  const { stateDir, e } = env(t);
  delete e.CLAUDE_CODE_SESSION_ID;
  e.ANTIGRAVITY_CONVERSATION_ID = ME.toUpperCase();
  e.CLAUDE_WT_AGENT = 'agy';
  assert.equal(ok(e, 'set', '10 A').id, ME);
  assert.equal(ok(e, 'done', '1').steps[0].done, true);
  assert.equal(JSON.parse(readFileSync(fileOf(stateDir), 'utf8')).setBy, ME);
});

test('Codex пишет под id своего треда', (t) => {
  const bus = legacyWorld();
  t.after(bus.cleanup);
  // Окно Codex над тестовым процессом: по нему currentHead узнаёт вызывающего.
  const pid = 2 ** 24;
  const proc = procRoot();
  proc.add(pid, { comm: 'codex' });
  writeFileSync(proc.at(pid, 'cmdline'), ['codex', '--no-daemon', ''].join('\0'));
  proc.add(process.pid, { comm: 'bash' });
  writeFileSync(proc.at(process.pid, 'stat'), `${process.pid} (bash) ${tail(process.pid).replace(/^S 1 /, `S ${pid} `)}`);
  const { started, boot } = proc.of(pid);
  const head = codexHead({ ...bus, env: { ...bus.env, CCFZF_PROC_DIR: proc.root } }, { pid, pidStarted: started, boot });
  const id = head.CODEX_THREAD_ID;
  const w = world({ state: { sessions: [{ id, live: true, cwd: '/w' }] } });
  t.after(w.cleanup);
  const stateDir = join(w.dir, 'claude-wt');
  const e = { ...w.env, ...head, CLAUDE_WT_STATE_DIR: stateDir };
  assert.equal(ok(e, 'set', '10 A', '10 B').id, id);
  ok(e, 'done', '2');
  const file = JSON.parse(readFileSync(fileOf(stateDir, id), 'utf8'));
  assert.equal(file.sessionId, id);
  assert.equal(file.setBy, id);
  assert.deepEqual(file.steps, [step('A', 50), step('B', 50, true)]);
  assert.equal(ok(e, 'clear').cleared, true);
  assert.deepEqual(readdirSync(stateDir), []);
});

test('параллельные отметки не теряются', async (t) => {
  const { stateDir, e } = env(t);
  const numbers = Array.from({ length: 8 }, (_, i) => String(i + 1));
  ok(e, 'set', ...numbers.map((n) => `1 s${n}`));
  const results = await Promise.all(numbers.map((n) => runCliAsync(['steps', 'done', n, '--json'], e)));
  for (const r of results) assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(stepsOf(stateDir).map((s) => s.done), numbers.map(() => true));
});

test('пока список пишет другой вызов, запись ждёт и по сроку отказывает', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '10 A');
  const before = readFileSync(fileOf(stateDir), 'utf8');
  const release = tryLock({ dir: join(e.HOME, '.ccfzf'), env: e }, 'steps');
  t.after(release);
  const busy = { ...e, CCFZF_BUS_LOCK_WAIT_MS: '200' };
  for (const args of [['set', '10 B'], ['add', '10 B'], ['done', '1'], ['undo', '1'], ['clear']]) {
    const r = run(busy, ...args);
    assert.equal(r.status, 1, r.stdout);
    assert.match(JSON.parse(r.stdout).error, /another steps call/);
    assert.equal(readFileSync(fileOf(stateDir), 'utf8'), before, args[0]);
  }
  assert.equal(ok(busy, 'show').steps.length, 1, 'чтению блокировка не нужна');
});

test('parseStep и scaleTo', () => {
  assert.deepEqual(parseStep('45% B'), { name: 'B', percent: 45 });
  assert.deepEqual(parseStep('  3  3D модель'), { name: '3D модель', percent: 3 });
  assert.ok(parseStep('3D модель').error);
  assert.deepEqual(scaleTo([step('A', 40, true), step('B', 40)], 3), [step('A', 2, true), step('B', 1)]);
});
