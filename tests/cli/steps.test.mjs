// steps set|add|done|undo|show|clear: шаги выполнения своей сессии в <id>.steps.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CLI, runCli, runCliAsync, world } from './helpers.mjs';
import { procRoot, tail } from './bus-proc-world.mjs';
import { codexHead, legacyWorld } from './legacy-world.mjs';
import { tryLock } from '../../cli/lib/bus/store.mjs';
import { parseStep, planFact, scaleTo } from '../../cli/lib/commands/steps.mjs';
import { finishedSteps, planFactPieces, stepsLogFile, sumSteps, withPlans } from '../../cli/lib/steps-log.mjs';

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
// Без doneAt и planMin: отметки и планы проверяют тесты план-факта.
const stepsOf = (dir, id = ME) => JSON.parse(readFileSync(fileOf(dir, id), 'utf8')).steps.map(({ doneAt, planMin, ...s }) => s);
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
  const steps = [{ ...step('ccfzf: команды', 45), added: true }, { ...step('Пикер и выкатка', 55), added: true }];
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
  const added = (name, percent) => ({ ...step(name, percent), added: true });
  assert.deepEqual(stepsOf(stateDir), [step('A', 40, true), step('B', 40), added('C', 20)]);
  ok(e, 'add', '30 D', '20 E');
  assert.deepEqual(stepsOf(stateDir), [step('A', 20, true), step('B', 20), added('C', 10), added('D', 30), added('E', 20)]);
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
  assert.deepEqual(file.steps, [step('A', 50), { ...step('B', 50, true), doneAt: file.steps[1].doneAt }]);
  assert.ok(file.steps[1].doneAt > 0);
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
  // Прогноз задан впервые - вместе с ним ставятся планы шагов.
  assert.deepEqual({ ...recordOf(stateDir), updatedAt: 0 },
    { ...before, steps: before.steps.map((s) => ({ ...s, planMin: 27.5 })), forecastMin: 55, firstForecastMin: 55, updatedAt: 0 });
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

test('приставка - тип, только если это id из списка', () => {
  const ids = ['code', 'check'];
  assert.deepEqual(parseStep('45 Code: Пикер', ids), { name: 'Пикер', percent: 45, type: 'code' });
  assert.deepEqual(parseStep('45% check:Стенд', ids), { name: 'Стенд', percent: 45, type: 'check' });
  assert.deepEqual(parseStep('45 ccfzf: команды', ids), { name: 'ccfzf: команды', percent: 45 });
  assert.deepEqual(parseStep('45 code : x', ids), { name: 'code : x', percent: 45 });
  assert.equal(parseStep(`45 code: ${'я'.repeat(40)}`, ids).type, 'code', 'приставка в длину названия не входит');
  assert.ok(parseStep('45 code:', ids).error);
});

const typesFile = (e) => join(e.HOME, '.config', 'claude-wt-step-types.json');
const typesOf = (dir) => stepsOf(dir).map((s) => [s.name, s.type]);

test('set и add пишут явный тип, отметки и повторный set его не теряют', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '45 code: Пикер', '15 Стенд', '10 ccfzf: команды');
  assert.deepEqual(typesOf(stateDir), [['Пикер', 'code'], ['Стенд', undefined], ['ccfzf: команды', undefined]]);
  ok(e, 'done', '1');
  ok(e, 'add', '10 deploy: Мерж');
  assert.equal(recordOf(stateDir).steps[0].type, 'code');
  assert.match(out(e, 'show')[0], /^\[x\] 1\. code: Пикер - /);
  // Прежнее название сохраняет тип, названный заново - главнее.
  ok(e, 'set', '50 Пикер', '30 review: Стенд', '20 check: Мерж');
  assert.deepEqual(typesOf(stateDir), [['Пикер', 'code'], ['Стенд', 'review'], ['Мерж', 'check']]);
});

test('битый список типов мешает только названию с двоеточием', (t) => {
  const { stateDir, e } = env(t);
  mkdirSync(dirname(typesFile(e)), { recursive: true });
  writeFileSync(typesFile(e), '{broken');
  const r = run(e, 'set', '10 code: A');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /claude-wt-step-types\.json/);
  assert.equal(existsSync(fileOf(stateDir)), false);
  assert.equal(run(e, 'set', '10 A').status, 0);
});

// steps types: вывод - всегда JSON, --json не принимает.
function types(e, args = [], input = '') {
  const r = spawnSync(process.execPath, [CLI, 'steps', 'types', ...args], { env: e, input, encoding: 'utf8', timeout: 20000 });
  return { code: r.status, json: JSON.parse(r.stdout) };
}
const OTHER = { id: 'other', name: 'Прочее', color: 'project', words: [] };

test('steps types: исходный список, save, reset', (t) => {
  const { e } = env(t);
  const first = types(e).json;
  assert.equal(first.custom, false);
  assert.deepEqual(first.types.map((x) => [x.id, x.color]), [
    ['research', 'cyan'], ['code', 'blue'], ['review', 'purple'], ['check', 'amber'],
    ['deploy', 'crimson'], ['text', 'green'], ['other', 'project'],
  ]);
  assert.equal(existsSync(typesFile(e)), false);
  const mine = { id: 'type-1', name: ' Мои ', color: 'red', words: [' мо ', ''] };
  const saved = types(e, ['--save'], JSON.stringify({ types: [mine, OTHER] }));
  assert.equal(saved.code, 0);
  assert.deepEqual(saved.json, { ok: true, types: [{ ...mine, name: 'Мои', words: ['мо'] }, OTHER], custom: true });
  // Приставка берётся из сохранённого списка.
  assert.deepEqual(ok(e, 'set', '10 type-1: A', '10 code: B').steps.map((s) => [s.name, s.type]),
    [['A', 'type-1'], ['code: B', undefined]]);
  assert.deepEqual(types(e, ['--reset']).json, first);
  assert.equal(existsSync(typesFile(e)), false);
});

test('steps types --save отказывает и не трогает файл', (t) => {
  const { e } = env(t);
  types(e, ['--save'], JSON.stringify({ types: [OTHER] }));
  const before = readFileSync(typesFile(e), 'utf8');
  const a = { id: 'a', name: 'A', color: 'red', words: [] };
  for (const [list, why] of [
    [[a], /"other" cannot be removed/], [[], /non-empty/], [[{ ...a, name: ' ' }, OTHER], /empty name/],
    [[a, a, OTHER], /duplicate id a/], [[{ ...a, id: 'A b' }, OTHER], /id is/], [[{ ...a, color: 'pink' }, OTHER], /unknown color/],
    [[{ ...a, words: 'x' }, OTHER], /words/], [[{ ...OTHER, words: ['x'] }], /takes no words/],
  ]) {
    const r = types(e, ['--save'], JSON.stringify({ types: list }));
    assert.equal(r.code, 1, JSON.stringify(list));
    assert.equal(r.json.error, 'invalid');
    assert.match(r.json.why, why);
  }
  assert.equal(types(e, ['--save'], 'nope').json.error, 'invalid');
  assert.equal(types(e, ['--save', '--reset']).json.error, 'usage');
  assert.equal(types(e, ['--table']).json.ok, false);
  assert.equal(readFileSync(typesFile(e), 'utf8'), before);
});

// План-факт в `steps done`.
const out = (e, ...args) => {
  const r = runCli(['steps', ...args], e);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trimEnd().split('\n');
};
// Строки после списка шагов.
const facts = (e, ...args) => out(e, ...args).filter((l) => !/^\[[ x]\] /.test(l));
const ago = (sec) => nowSec() - sec;
const ASK = 'off by more than 2x: add a line to estimate_errors.md';
const STAS = ['45 Код и тесты', '10 PR', '30 Мерж', '15 Проверка'];
const stasLines = [
  'steps 1-2 Код и тесты, PR: plan 39 min, fact 12 min, 3.3x faster',
  ASK,
  'total: 55% done in 16% of the forecast (12 of 70 min)',
  'the forecast looks wrong: about 21 min at this pace - claude-wt steps forecast 21',
];

test('план-факт: два шага одним вызовом - один кусок и пересчёт прогноза', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', ...STAS, '--forecast', '70');
  backdate(stateDir, { startedAt: ago(690) });
  assert.deepEqual(out(e, 'done', '1', '2'),
    ['[x] 1. Код и тесты - 45%', '[x] 2. PR - 10%', '[ ] 3. Мерж - 30%', '[ ] 4. Проверка - 15%', ...stasLines]);
});

test('план-факт: два вызова подряд - тот же кусок, а не «факт 0»', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', ...STAS, '--forecast', '70');
  backdate(stateDir, { startedAt: ago(690) });
  assert.equal(facts(e, 'done', '1')[0], 'step 1 Код и тесты: plan 32 min, fact 12 min, 2.7x faster');
  assert.deepEqual(facts(e, 'done', '2'), stasLines);
});

test('план-факт: номера не подряд', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', ...STAS, '--forecast', '10');
  backdate(stateDir, { startedAt: ago(450) });
  assert.equal(facts(e, 'done', '3', '1')[0], 'steps 1, 3 Код и тесты, Мерж: plan 8 min, fact 8 min');
});

test('план-факт: вдвое и больше медленнее', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '50 A', '50 B', '--forecast', '20');
  backdate(stateDir, { startedAt: ago(1500) });
  assert.deepEqual(facts(e, 'done', '1'), [
    'step 1 A: plan 10 min, fact 25 min, 2.5x slower',
    ASK,
    'total: 50% done in 125% of the forecast (25 of 20 min)',
    'the forecast looks wrong: about 50 min at this pace - claude-wt steps forecast 50',
  ]);
});

test('план-факт: прогноз ошибается, когда сам шаг ещё в пределах порога', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '50 A', '50 B', '--forecast', '15');
  backdate(stateDir, { startedAt: ago(180) });
  assert.deepEqual(facts(e, 'done', '1'), [
    'step 1 A: plan 8 min, fact 3 min',
    'total: 50% done in 20% of the forecast (3 of 15 min)',
    'the forecast looks wrong: about 6 min at this pace - claude-wt steps forecast 6',
  ]);
});

test('planFact: ровно вдвое и разница меньше 5 минут - не расхождение', () => {
  const two = (percent) => [{ ...step('A', percent, true), doneAt: 0 }, step('B', 100 - percent)];
  const off = (percent, forecastMin, sec) => {
    const steps = two(percent);
    Object.assign(steps[0], { doneAt: 1000 + sec, planMin: (percent * forecastMin) / 100 });
    return planFact(steps, { startedAt: 1000, forecastMin }, [1], 1000 + sec).piece.off;
  };
  assert.equal(off(50, 20, 1200), false, 'ровно 2x медленнее');
  assert.equal(off(50, 20, 1201), true);
  assert.equal(off(50, 20, 300), false, 'ровно 2x быстрее');
  assert.equal(off(40, 20, 192), false, '2,5x при разнице 4,8 мин');
  assert.equal(off(50, 15, 150), true, 'разница ровно 5 мин');
  assert.equal(off(50, 15, 151), false);
});

test('planFact: темп не выходит за пределы прогноза', () => {
  const steps = (percent) => [{ ...step('A', percent, true), doneAt: 2000 }, step('B', 100 - percent)];
  const pace = (percent, now) => planFact(steps(percent), { startedAt: 2000, forecastMin: 6000 }, [1], now).total.paceMin;
  assert.equal(pace(50, 2000), 1);
  assert.equal(pace(1, 2000 + 6000 * 60), 6000);
});

test('план-факт: следующий шаг считается от прошлой отметки', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '50 A', '50 B', '--forecast', '20');
  ok(e, 'done', '1');
  const [a, b] = recordOf(stateDir).steps;
  backdate(stateDir, { startedAt: ago(1800), steps: [{ ...a, doneAt: ago(600) }, b] });
  assert.equal(facts(e, 'done', '2')[0], 'step 2 B: plan 10 min, fact 10 min');
});

test('план-факт: после add и смены прогноза план куска - первые планы шагов, total - по новому прогнозу', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '50 A', '50 B', '--forecast', '20');
  ok(e, 'add', '50 C');
  ok(e, 'forecast', '200');
  backdate(stateDir, { startedAt: ago(1800) });
  // Доли A и B теперь 25%: по ним и прогнозу 200 вышло бы 50 мин и «3x faster» не в ту сторону.
  assert.deepEqual(facts(e, 'done', '1'), [
    'step 1 A: plan 10 min, fact 30 min, 3.0x slower',
    'off by more than 2x: add a line to estimate_errors.md',
    'total: 25% done in 15% of the forecast (30 of 200 min)',
  ]);
});

test('план-факт: у шага куска нет planMin - в строке только факт', (t) => {
  const { stateDir, e } = env(t);
  mkdirSync(stateDir, { recursive: true });
  // Список до planMin со сменённым прогнозом: начальные планы по долям не восстановить.
  writeFileSync(fileOf(stateDir), JSON.stringify({
    sessionId: ME, steps: [step('A', 50), step('B', 50)], startedAt: ago(1800), forecastMin: 60, firstForecastMin: 20,
  }));
  assert.deepEqual(facts(e, 'done', '1'), ['step 1 A: fact 30 min', 'total: 50% done in 50% of the forecast (30 of 60 min)']);
});

test('план-факт: undo снимает отметку, повторный done её не двигает и не считает', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '50 A', '50 B', '--forecast', '20');
  const since = nowSec();
  ok(e, 'done', '1');
  recent(recordOf(stateDir).steps[0].doneAt, since);
  assert.equal(recordOf(stateDir).steps[1].doneAt, undefined);
  const [a, b] = recordOf(stateDir).steps;
  backdate(stateDir, { steps: [{ ...a, doneAt: 1000 }, b] });
  const again = ok(e, 'done', '1');
  assert.deepEqual([again.piece, again.total], [null, null]);
  assert.equal(recordOf(stateDir).steps[0].doneAt, 1000);
  assert.deepEqual(facts(e, 'done', '1'), []);
  const undone = ok(e, 'undo', '1');
  assert.ok(!('piece' in undone) && !('total' in undone));
  assert.deepEqual(recordOf(stateDir).steps[0], { ...step('A', 50), planMin: 10 });
});

test('план-факт: add хранит отметки, set пишет список без них, негодная отбрасывается', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '50 A', '50 B');
  ok(e, 'done', '1');
  const { doneAt } = recordOf(stateDir).steps[0];
  ok(e, 'add', '20 C');
  assert.equal(recordOf(stateDir).steps[0].doneAt, doneAt);
  ok(e, 'set', '50 A', '50 B');
  assert.deepEqual(recordOf(stateDir).steps, [step('A', 50), step('B', 50)]);
  for (const bad of ['1000', 0, 1.5, true]) {
    backdate(stateDir, { steps: [{ ...step('A', 50, true), doneAt: bad }, step('B', 50)] });
    assert.deepEqual(ok(e, 'show').steps, [step('A', 50, true), step('B', 50)], String(bad));
  }
});

test('план-факт без прогноза и без начала', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '50 A', '50 B');
  backdate(stateDir, { startedAt: ago(480) });
  const o = ok(e, 'done', '1');
  assert.equal(o.total, null);
  assert.deepEqual({ ...o.piece, factMin: Math.round(o.piece.factMin) }, { steps: [1], factMin: 8, off: false });
  ok(e, 'undo', '1');
  assert.deepEqual(facts(e, 'done', '1'), ['step 1 A: fact 8 min']);

  writeFileSync(fileOf(stateDir), JSON.stringify({ sessionId: ME, steps: [step('A', 50), step('B', 50)] }));
  assert.deepEqual(out(e, 'done', '1'), ['[x] 1. A - 50%', '[ ] 2. B - 50%']);
});

test('план-факт: шаг, отмеченный до doneAt, - строки шага нет, общая есть', (t) => {
  const { stateDir, e } = env(t);
  mkdirSync(stateDir);
  writeFileSync(fileOf(stateDir), JSON.stringify({
    sessionId: ME, steps: [step('A', 50, true), step('B', 25), step('C', 25)], startedAt: ago(600), forecastMin: 20,
  }));
  assert.deepEqual(facts(e, 'done', '2'), ['total: 75% done in 50% of the forecast (10 of 20 min)']);
});

test('план-факт: после последнего шага итог сверяется с первым прогнозом', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '50 A', '50 B', '--forecast', '45');
  ok(e, 'done', '1');
  ok(e, 'forecast', '20');
  const [a, b] = recordOf(stateDir).steps;
  // 580, а не 600: 22,5 мин на 600 с - ровно 2.25, и одна лишняя секунда до запуска CLI давала 2.2x.
  backdate(stateDir, { startedAt: ago(1020), steps: [{ ...a, doneAt: ago(580) }, b] });
  // План шага - из первого прогноза (22,5 мин), а не из нового (10).
  assert.deepEqual(facts(e, 'done', '2'), [
    'step 2 B: plan 23 min, fact 10 min, 2.3x faster',
    'total: 17 min, first forecast 45 min, 2.6x faster',
    ASK,
  ]);
});

test('план-факт: конец без расхождения и с расхождением шага и итога разом', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '50 A', '50 B', '--forecast', '20');
  backdate(stateDir, { startedAt: ago(1020) });
  assert.deepEqual(facts(e, 'done', '1', '2'), ['steps 1-2 A, B: plan 20 min, fact 17 min', 'total: 17 min, forecast 20 min']);

  ok(e, 'set', '50 A', '50 B', '--forecast', '60');
  backdate(stateDir, { startedAt: ago(600) });
  assert.deepEqual(facts(e, 'done', '1', '2'), [
    'steps 1-2 A, B: plan 60 min, fact 10 min, 6.0x faster',
    'total: 10 min, forecast 60 min, 6.0x faster',
    ASK,
  ]);
});

test('первый прогноз не меняется до нового отсчёта', (t) => {
  const { stateDir, e } = env(t);
  const first = () => recordOf(stateDir).firstForecastMin;
  ok(e, 'set', '50 A', '50 B', '--forecast', '40');
  assert.equal(first(), 40);
  ok(e, 'forecast', '55');
  ok(e, 'add', '10 C', '--forecast', '70');
  ok(e, 'set', '10 D', '10 E', '--forecast', '80');
  ok(e, 'done', '1');
  assert.equal(first(), 40);
  assert.deepEqual(Object.keys(ok(e, 'show').time), ['startedAt', 'forecastMin']);
  ok(e, 'done', '2');
  ok(e, 'set', '10 F', '--forecast', '5');
  assert.equal(first(), 5);

  // Старая запись: первым считается тот прогноз, что в ней есть.
  writeFileSync(fileOf(stateDir), JSON.stringify({ sessionId: ME, steps: [step('A', 100)], startedAt: 1000, forecastMin: 30 }));
  ok(e, 'forecast', '10');
  assert.equal(first(), 30);
});

test('план-факт в --json', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', ...STAS, '--forecast', '70');
  backdate(stateDir, { startedAt: ago(690) });
  const { piece, total } = ok(e, 'done', '1', '2');
  assert.deepEqual({ ...piece, factMin: Math.round(piece.factMin) }, { steps: [1, 2], factMin: 12, planMin: 38.5, off: true });
  assert.deepEqual({ ...total, factMin: Math.round(total.factMin) },
    { donePercent: 55, factMin: 12, forecastMin: 70, off: true, paceMin: 21 });
});

// Журнал законченных списков ~/.ccfzf/stats/steps.jsonl: читают task summary и stats durations.
const listsOf = (e) => finishedSteps(e, [ME]).get(ME) ?? [];
const journalOf = (e) => readFileSync(stepsLogFile(e), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
// Начало списка - в прошлом: два списка теста не должны начаться в одну секунду (это один ключ).
const startedLongAgo = (dir, startedAt) => {
  const file = JSON.parse(readFileSync(fileOf(dir), 'utf8'));
  writeFileSync(fileOf(dir), JSON.stringify({ ...file, startedAt }));
};

test('законченный список пишется в журнал: повтор не двоит, undo снимает, clear не теряет', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '50 A', '50 B', '--forecast', '10');
  ok(e, 'done', '1');
  assert.equal(existsSync(stepsLogFile(e)), false, 'незаконченный в журнал не идёт');
  ok(e, 'done', '2');
  ok(e, 'done', '2');
  assert.deepEqual(listsOf(e).map((l) => [l.count, l.forecastMin]), [[2, 10]]);
  ok(e, 'undo', '2');
  assert.deepEqual(listsOf(e), []);
  assert.equal(journalOf(e).at(-1).finishedAt, null);
  ok(e, 'done', '2');
  assert.equal(listsOf(e).length, 1);
  ok(e, 'clear');
  assert.equal(listsOf(e).length, 1, 'clear законченного не теряет');
  assert.deepEqual(readdirSync(stateDir), []);
});

test('add открывает законченный список заново, новый set прежнего не трогает; сумма по спискам', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '100 A', '--forecast', '10');
  startedLongAgo(stateDir, 1000);
  ok(e, 'done', '1');
  ok(e, 'add', '50 B');
  assert.deepEqual(listsOf(e), []);
  ok(e, 'done', '2');
  ok(e, 'set', '100 C');
  assert.equal(listsOf(e).length, 1);
  ok(e, 'done', '1');
  const lists = listsOf(e);
  assert.deepEqual(lists.map((l) => l.count).sort(), [1, 2]);
  const sum = sumSteps(lists);
  assert.equal(sum.count, 3);
  assert.equal(sum.seconds, lists.reduce((n, l) => n + l.finishedAt - l.startedAt, 0));
  assert.equal(sum.forecastMin, null, 'у нового списка прогноза нет');
  assert.equal(sumSteps([]), null);
});

test('список, законченный до журнала, читается из steps.json; неоткрывающийся журнал - предупреждение', (t) => {
  const { stateDir, e } = env(t);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(fileOf(stateDir), JSON.stringify({ sessionId: ME, steps: [step('A', 100, true)], startedAt: 100, forecastMin: 5, finishedAt: 160 }));
  assert.deepEqual(listsOf(e), [{ startedAt: 100, finishedAt: 160, forecastMin: 5, count: 1, steps: [{ ...step('A', 100, true), planMin: 5 }] }]);
  mkdirSync(stepsLogFile(e), { recursive: true }); // на месте файла - каталог
  const o = ok(e, 'done', '1');
  assert.equal(o.id, ME);
  assert.match(JSON.stringify(o.warnings), /steps journal not written/);
});

const plansOf = (dir) => JSON.parse(readFileSync(fileOf(dir), 'utf8')).steps.map((s) => [s.name, s.planMin, s.added === true]);
const setTimes = (dir, startedAt, doneAt) => {
  const file = JSON.parse(readFileSync(fileOf(dir), 'utf8'));
  writeFileSync(fileOf(dir), JSON.stringify({ ...file, startedAt, steps: file.steps.map((s, i) => (doneAt[i] ? { ...s, done: true, doneAt: doneAt[i] } : s)) }));
};

test('planMin: ставится при создании; add, смена прогноза и undo его не меняют', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '45 Код', '55 Выкатка', '--forecast', '60');
  assert.deepEqual(plansOf(stateDir), [['Код', 27, false], ['Выкатка', 33, false]]);
  ok(e, 'add', '20 Скиллы');
  assert.deepEqual(plansOf(stateDir), [['Код', 27, false], ['Выкатка', 33, false], ['Скиллы', 12, true]]);
  ok(e, 'forecast', '600');
  ok(e, 'add', '10 Хвост');
  assert.deepEqual(plansOf(stateDir).map((x) => x[1]), [27, 33, 12, 60], 'новому - доля нового прогноза, прежние как были');
  ok(e, 'done', '1');
  ok(e, 'undo', '1');
  assert.deepEqual(plansOf(stateDir).map((x) => x[1]), [27, 33, 12, 60]);
});

test('set поверх незаконченного: прежнее название хранит план, новое - added', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '50 A', '50 B', '--forecast', '60');
  ok(e, 'set', '25 B', '75 C');
  assert.deepEqual(plansOf(stateDir), [['B', 30, false], ['C', 45, true]]);
  ok(e, 'set', '50 B', '50 C');
  assert.deepEqual(plansOf(stateDir), [['B', 30, false], ['C', 45, true]], 'added остаётся');
  ok(e, 'done', '1', '2');
  ok(e, 'set', '100 D');
  assert.deepEqual(plansOf(stateDir), [['D', undefined, false]], 'после законченного - новый список, без added и прогноза');
});

test('прогноз задан позже шагов: план ставится тогда и дальше не меняется', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '50 A', '50 B');
  assert.deepEqual(plansOf(stateDir).map((x) => x[1]), [undefined, undefined]);
  ok(e, 'forecast', '40');
  ok(e, 'forecast', '400');
  assert.deepEqual(plansOf(stateDir).map((x) => x[1]), [20, 20]);
});

test('куски: общий кусок - как у steps done, журнал несёт шаги, порядок - по завершению', (t) => {
  const { stateDir, e } = env(t);
  ok(e, 'set', '45 Код', '25 Стенд', '20 Выкатка', '10 Скиллы', '--forecast', '60');
  setTimes(stateDir, 1000, [2690, 2701]);
  ok(e, 'done', '3', '4');
  const [list] = listsOf(e);
  assert.deepEqual(list.steps.map((s) => [s.name, s.planMin]), [['Код', 27], ['Стенд', 15], ['Выкатка', 12], ['Скиллы', 6]]);
  const pieces = planFactPieces([list]);
  assert.deepEqual(pieces.map((p) => [p.names, p.planMin, p.added]), [[['Код', 'Стенд'], 42, false], [['Выкатка', 'Скиллы'], 18, false]]);
  assert.equal(pieces[0].factSec, 1701);
  assert.equal(pieces[1].factSec, list.finishedAt - 2701);
  assert.deepEqual(journalOf(e).at(-1).steps[0], { name: 'Код', planMin: 27, doneAt: 2690 });
  ok(e, 'clear');
  assert.equal(planFactPieces(listsOf(e)).length, 2, 'после clear - из журнала');
});

test('куски без данных: старый список, сменённый прогноз, шаг без отметки, строка журнала без шагов', () => {
  const done = (planMin, doneAt) => ({ name: 'A', percent: 50, done: true, doneAt, ...(planMin && { planMin }) });
  const list = (steps) => ({ startedAt: 100, finishedAt: 400, steps });
  assert.equal(planFactPieces([list(null)]), null);
  assert.equal(planFactPieces([list([done(5, 200), done(undefined, 400)])]), null);
  assert.equal(planFactPieces([list([done(5, 200), done(5, undefined)])]), null);
  assert.equal(planFactPieces([list([done(5, 200)]), list(null)]), null, 'один неполный список - нет всей таблицы');
  assert.equal(planFactPieces([]), null);
  const old = [done(undefined, 200), done(undefined, 400)];
  assert.deepEqual(withPlans(old, { forecastMin: 10, firstForecastMin: 10 }).map((s) => s.planMin), [5, 5], 'прогноз не менялся - из долей');
  assert.equal(withPlans(old, { forecastMin: 30, firstForecastMin: 10 }), old, 'менялся - планов нет');
  assert.equal(withPlans(old, {}), old);
});
