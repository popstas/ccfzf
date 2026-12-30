// session snooze: просьба пикеру отложить свою сессию в <id>.snooze.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { runCli, world } from './helpers.mjs';
import { run } from '../../cli/lib/commands/session-snooze.mjs';

const ME = 'dddddddd-0000-4000-8000-000000000001';
const KID = 'dddddddd-0000-4000-8000-000000000002';
const STRANGER = 'dddddddd-0000-4000-8000-000000000003';

function env(t) {
  const sessions = [ME, KID, STRANGER].map((id, i) => ({ id, title: `s${i}`, live: true, cwd: '/w', mtime: 1, kind: 'interactive' }));
  const w = world({ state: { sessions, snapshots: [] }, children: [{ sessionId: KID, headId: ME }], caller: ME });
  t.after(w.cleanup);
  const stateDir = join(w.dir, 'claude-wt');
  const read = (id = ME) => JSON.parse(readFileSync(join(stateDir, `${id}.snooze.json`), 'utf8'));
  const has = (id = ME) => existsSync(join(stateDir, `${id}.snooze.json`));
  return { env: { ...w.env, CLAUDE_WT_STATE_DIR: stateDir }, read, has };
}
const json = (r) => JSON.parse(r.stdout);
const snooze = (e, ...args) => runCli(['session', 'snooze', ...args, '--json'], e);
const sec = (date) => date.getTime() / 1000;
// Местное время: команда понимает HH:MM в поясе машины.
const NOW = new Date(2026, 11, 30, 15, 30, 30);

test('--for пишет срок от «сейчас»', (t) => {
  const { env: e, read } = env(t);
  for (const [text, seconds] of [['40m', 2400], ['2h', 7200], ['1h30m', 5400], ['1m', 60], ['24h', 86400]]) {
    const before = Math.floor(Date.now() / 1000);
    const r = snooze(e, '--for', text);
    assert.equal(r.status, 0, `${text}: ${r.stderr}${r.stdout}`);
    const file = read();
    assert.equal(file.until, file.at + seconds, text);
    assert.ok(file.at >= before && file.at <= before + 60, text);
    assert.deepEqual([file.sessionId, file.setBy], [ME, ME]);
    assert.deepEqual(json(r).snooze, { until: file.until, at: file.at });
  }
});

test('--until - ближайшее такое местное время, прошедшее сегодня - завтра', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW.getTime() });
  const { env: e, read } = env(t);
  const at = Math.floor(sec(NOW));
  const today = await run([], { until: '16:15' }, e);
  assert.equal(today.code, 0, today.error);
  assert.deepEqual([read().until, read().at], [sec(new Date(2026, 11, 30, 16, 15)), at]);
  assert.equal(today.text, 'snoozed dddddddd until 16:15 (45m)');
  const tomorrow = await run([], { until: '00:30' }, e);
  assert.equal(read().until, sec(new Date(2026, 11, 31, 0, 30)));
  assert.equal(tomorrow.text, 'snoozed dddddddd until 31.12 00:30 (9h)');
  const next = await run([], { until: '9:05' }, e);
  assert.equal(next.code, 0, next.error);
  assert.equal(read().until, sec(new Date(2026, 11, 31, 9, 5)));
});

test('отказы: срок вне 1 минуты - 24 часов, кривой, не один флаг - файла нет', async (t) => {
  const { env: e, has } = env(t);
  const cases = [
    ['--for', '25h'], ['--for', '24h1m'], ['--for', '0m'], ['--for', 'abc'], ['--for', '40'], ['--for', ''],
    ['--until', '24:00'], ['--until', '12:60'], ['--until', 'noon'],
    ['--for', '10m', '--clear'], ['--for', '10m', '--until', '23:00'], [],
  ];
  for (const args of cases) {
    const r = snooze(e, ...args);
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}`);
    assert.ok(json(r).error, args.join(' '));
  }
  assert.equal(has(), false);
  t.mock.timers.enable({ apis: ['Date'], now: NOW.getTime() });
  const soon = await run([], { until: '15:31' }, e);
  assert.equal(soon.code, 1, '30 секунд - меньше минуты');
  assert.equal(has(), false);
});

test('--clear пишет until 0', (t) => {
  const { env: e, read } = env(t);
  assert.equal(snooze(e, '--for', '40m').status, 0);
  const r = snooze(e, '--clear');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read().until, 0);
  assert.ok(read().at > 0);
});

test('без --json - строка для человека', (t) => {
  const { env: e } = env(t);
  const r = runCli(['session', 'snooze', '--for', '40m'], e);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^snoozed dddddddd until (\d\d\.\d\d )?\d\d:\d\d \(40m\)\n$/);
  assert.match(runCli(['session', 'snooze', '--clear'], e).stdout, /^snooze cleared for dddddddd\n$/);
});

test('потомка можно, чужую сессию - отказ', (t) => {
  const { env: e, has, read } = env(t);
  assert.equal(snooze(e, '--for', '5m', KID).status, 0);
  assert.equal(read(KID).setBy, ME);
  const r = snooze(e, '--for', '5m', STRANGER);
  assert.equal(r.status, 1);
  assert.match(json(r).error, /not your session/);
  assert.equal(has(STRANGER), false);
});

test('agy откладывает свою сессию без Claude ID', (t) => {
  const { env: e, read } = env(t);
  delete e.CLAUDE_CODE_SESSION_ID;
  e.ANTIGRAVITY_CONVERSATION_ID = ME.toUpperCase();
  e.CLAUDE_WT_AGENT = 'agy';
  const r = snooze(e, '--for', '5m');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(read().setBy, ME);
});

test('--until и --for - только у session snooze', (t) => {
  const { env: e } = env(t);
  const r = runCli(['session', 'seen', ME, '--for', '5m'], e);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown option: --for/);
  const help = runCli(['session', 'snooze', '--help'], e).stdout;
  assert.match(help, /session snooze --until/);
  assert.match(help, /--until HH:MM/);
  assert.match(help, /--for DUR/);
  assert.match(help, /--clear/);
  assert.doesNotMatch(help, /--until DATE/);
});
