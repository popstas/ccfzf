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
  assert.deepEqual({ ...file, updatedAt: 0, startedAt: 0 }, { sessionId: ME, steps, startedAt: 0, updatedAt: 0, setBy: ME });
  assert.ok(file.updatedAt > 0 && file.startedAt > 0);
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
  assert.equal(text('show'), '[x] 1. A - 40%\n[ ] 2. B - 60%\ntime: 0 min');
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
  ...['0', '6001', '-5', '1.5', 'abc', '', '1e3'].map((v) => [['set', '10 A', '--forecast', v], /1 to 6000/]),
  [['add', '10 E', '--forecast', '0'], /1 to 6000/],
  [['set', '10 A', '--forecast='], /1 to 6000/],
  [['forecast'], /one number of minutes/],
  [['forecast', '10', '20'], /one number of minutes/],
  [['forecast', '0'], /1 to 6000/],
  [['forecast', 'soon'], /1 to 6000/],
  [['forecast', '10', '--forecast', '20'], /--forecast goes with/],
  ...[['done', '1'], ['undo', '2'], ['show'], ['clear']].map((a) => [[...a, '--forecast', '10'], /--forecast goes with/]),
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
    for (const args of [['set', '10 A'], ['add', '10 A'], ['done', '1'], ['undo', '1'], ['forecast', '5'], ['show'], ['clear']]) {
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
  for (const args of [['set', '10 B'], ['add', '10 B'], ['done', '1'], ['undo', '1'], ['forecast', '5'], ['clear']]) {
    const r = run(busy, ...args);
    assert.equal(r.status, 1, r.stdout);
    assert.match(JSON.parse(r.stdout).error, /another steps call/);
    assert.equal(readFileSync(fileOf(stateDir), 'utf8'), before, args[0]);
  }
  assert.equal(ok(busy, 'show').steps.length, 1, 'чтению блокировка не нужна');
});

const recordOf = (dir) => JSON.parse(readFileSync(fileOf(dir), 'utf8'));
const timesOf = (dir) => {
  const { startedAt, forecastMin, finishedAt } = recordOf(dir);
  return { startedAt, forecastMin, finishedAt };
};
const nowSec = () => Math.floor(Date.now() / 1000);
// Задним числом, чтобы «прежнее» отличалось от «сейчас».
const backdate = (dir, patch) => writeFileSync(fileOf(dir), JSON.stringify({ ...recordOf(dir), ...patch }));
const recent = (v, since) => assert.ok(Number.isInteger(v) && v >= since && v <= nowSec(), `${v} не «сейчас»`);

test('set ставит начало заново без списка и поверх сделанного, поверх незаконченного хранит', (t) => {
  const { stateDir, e } = env(t);
  let since = nowSec();
  ok(e, 'set', '10 A', '10 B');
  recent(recordOf(stateDir).startedAt, since);
  assert.equal(timesOf(stateDir).forecastMin, undefined);

  backdate(stateDir, { startedAt: 1000, forecastMin: 30 });
  ok(e, 'set', '10 C', '10 D');
  assert.deepEqual(timesOf(stateDir), { startedAt: 1000, forecastMin: 30, finishedAt: undefined });
  ok(e, 'set', '10 C', '10 D', '--forecast', '45');
  assert.deepEqual(timesOf(stateDir), { startedAt: 1000, forecastMin: 45, finishedAt: undefined });

  ok(e, 'done', '1', '2');
  since = nowSec();
  ok(e, 'set', '10 E');
  recent(recordOf(stateDir).startedAt, since);
  assert.deepEqual({ ...timesOf(stateDir), startedAt: 0 }, { startedAt: 0, forecastMin: undefined, finishedAt: undefined });
  ok(e, 'done', '1');
  ok(e, 'set', '10 F', '--forecast=6000');
  assert.equal(timesOf(stateDir).forecastMin, 6000);
});

test('add хранит начало, меняет прогноз по флагу и снимает finishedAt', (t) => {
  const { stateDir, e } = env(t);
  const since = nowSec();
  ok(e, 'add', '10 A', '--forecast', '1');
  recent(recordOf(stateDir).startedAt, since);
  assert.equal(timesOf(stateDir).forecastMin, 1);

  ok(e, 'done', '1');
  backdate(stateDir, { startedAt: 1000, finishedAt: 2000 });
  ok(e, 'add', '10 B');
  assert.deepEqual(timesOf(stateDir), { startedAt: 1000, forecastMin: 1, finishedAt: undefined });
  ok(e, 'add', '10 C', '--forecast', '90');
  assert.deepEqual(timesOf(stateDir), { startedAt: 1000, forecastMin: 90, finishedAt: undefined });
});

test('forecast меняет только прогноз, списку без начала ставит начало', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '10 A', '10 B');
  backdate(stateDir, { startedAt: 1000 });
  const before = recordOf(stateDir);
  ok(e, 'forecast', '55');
  assert.deepEqual({ ...recordOf(stateDir), updatedAt: 0 }, { ...before, forecastMin: 55, updatedAt: 0 });
  ok(e, 'done', '1', '2');
  backdate(stateDir, { finishedAt: 2000 });
  ok(e, 'forecast', '20');
  assert.deepEqual(timesOf(stateDir), { startedAt: 1000, forecastMin: 20, finishedAt: 2000 });

  writeFileSync(fileOf(stateDir), JSON.stringify({ sessionId: ME, steps: [step('A', 100)] }));
  const since = nowSec();
  ok(e, 'forecast', '15');
  recent(recordOf(stateDir).startedAt, since);
  assert.equal(recordOf(stateDir).forecastMin, 15);
});

test('forecast без списка — отказ, файл не появляется', (t) => {
  const { stateDir, e } = env(t);
  const r = run(e, 'forecast', '10');
  assert.equal(r.status, 1, r.stdout);
  assert.match(JSON.parse(r.stdout).error, /no steps/);
  assert.equal(existsSync(stateDir), false);
});

test('finishedAt: ставится, когда сделано всё, не двигается на повторе, снимается', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '10 A', '10 B');
  ok(e, 'done', '1');
  assert.equal(timesOf(stateDir).finishedAt, undefined);
  const since = nowSec();
  ok(e, 'done', '2');
  recent(recordOf(stateDir).finishedAt, since);
  backdate(stateDir, { startedAt: 1000, finishedAt: 2000 });
  ok(e, 'done', '2');
  ok(e, 'done', '1', '2');
  assert.equal(recordOf(stateDir).finishedAt, 2000);
  ok(e, 'undo', '1');
  assert.deepEqual(timesOf(stateDir), { startedAt: 1000, forecastMin: undefined, finishedAt: undefined });
});

test('список без времени: done и undo не падают и начало не придумывают', (t) => {
  const { stateDir, e } = env(t);
  mkdirSync(stateDir);
  writeFileSync(fileOf(stateDir), JSON.stringify({ sessionId: ME, steps: [step('A', 50), step('B', 50)] }));
  for (const args of [['done', '1', '2'], ['undo', '1']]) {
    ok(e, ...args);
    assert.deepEqual(Object.keys(recordOf(stateDir)).sort(), ['sessionId', 'setBy', 'steps', 'updatedAt'], args.join(' '));
  }
  ok(e, 'add', '10 C');
  assert.equal(recordOf(stateDir).startedAt, undefined);
  // set поверх такого незаконченного списка начинает отсчёт.
  const since = nowSec();
  ok(e, 'set', '10 D');
  recent(recordOf(stateDir).startedAt, since);
});

test('add --forecast списку без начала начинает отсчёт, а не теряет прогноз', (t) => {
  const { stateDir, e } = env(t);
  mkdirSync(stateDir);
  writeFileSync(fileOf(stateDir), JSON.stringify({ sessionId: ME, steps: [step('A', 100)] }));
  const since = nowSec();
  ok(e, 'add', '10 B', '--forecast', '25');
  recent(recordOf(stateDir).startedAt, since);
  assert.equal(recordOf(stateDir).forecastMin, 25);
});

test('show печатает прошедшее время и прогноз', (t) => {
  const { stateDir, e } = env(t);
  const text = () => runCli(['steps', 'show'], e).stdout.trimEnd();
  ok(e, 'set', '10 A');
  backdate(stateDir, { startedAt: nowSec() - 12 * 60 - 5 });
  assert.equal(text(), '[ ] 1. A - 100%\ntime: 12 min');
  assert.deepEqual(ok(e, 'show').time, { startedAt: recordOf(stateDir).startedAt });

  ok(e, 'forecast', '40');
  assert.equal(text(), '[ ] 1. A - 100%\ntime: 12 of 40 min');
  backdate(stateDir, { startedAt: 1000, finishedAt: 1000 + 7 * 60 + 59 });
  assert.equal(text(), '[ ] 1. A - 100%\ntime: 7 of 40 min', 'после конца счёт стоит');
  assert.deepEqual(ok(e, 'show').time, { startedAt: 1000, forecastMin: 40, finishedAt: 1479 });

  // Часы ушли назад - не отрицательное.
  backdate(stateDir, { startedAt: nowSec() + 600, finishedAt: undefined });
  assert.equal(text(), '[ ] 1. A - 100%\ntime: 0 of 40 min');

  for (const startedAt of [undefined, 0, '1000', true, 1.5]) {
    backdate(stateDir, { startedAt });
    assert.equal(text(), '[ ] 1. A - 100%', String(startedAt));
    assert.equal(ok(e, 'show').time, null, String(startedAt));
  }
  ok(e, 'clear');
  assert.equal(ok(e, 'show').time, null);
});

test('параллельные done и forecast ничего не теряют', async (t) => {
  const { stateDir, e } = env(t);
  const numbers = Array.from({ length: 6 }, (_, i) => String(i + 1));
  ok(e, 'set', ...numbers.map((n) => `1 s${n}`));
  const results = await Promise.all([...numbers.map((n) => ['done', n]), ['forecast', '33']]
    .map((a) => runCliAsync(['steps', ...a, '--json'], e)));
  for (const r of results) assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(stepsOf(stateDir).map((s) => s.done), numbers.map(() => true));
  assert.equal(recordOf(stateDir).forecastMin, 33);
  assert.ok(recordOf(stateDir).finishedAt >= recordOf(stateDir).startedAt);
});

test('parseStep и scaleTo', () => {
  assert.deepEqual(parseStep('45% B'), { name: 'B', percent: 45 });
  assert.deepEqual(parseStep('  3  3D модель'), { name: '3D модель', percent: 3 });
  assert.ok(parseStep('3D модель').error);
  assert.deepEqual(scaleTo([step('A', 40, true), step('B', 40)], 3), [step('A', 2, true), step('B', 1)]);
});
