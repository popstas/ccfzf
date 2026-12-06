// Общий период отчётов [since, until) (cli/lib/stats.mjs): дни - по Europe/Belgrade, until исключительно.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_TMP } from './tmp.mjs';
import { runCli } from './helpers.mjs';
import { inPeriod, localDate, parsePeriod, periodLabel, validDate } from '../../cli/lib/stats.mjs';

test('localDate: сутки Europe/Belgrade, не зона процесса - полночь по Белграду', () => {
  assert.equal(localDate('2026-12-05T22:59:59Z'), '2026-12-05'); // 23:59:59 CET
  assert.equal(localDate('2026-12-05T23:00:00Z'), '2026-12-06'); // 00:00:00 CET
  assert.equal(localDate('не время'), '?');
});

test('localDate: сутки перехода на летнее время (2027-03-28, 23 часа)', () => {
  assert.equal(localDate('2027-03-27T23:00:00Z'), '2027-03-28'); // 00:00 CET
  assert.equal(localDate('2027-03-28T21:59:59Z'), '2027-03-28'); // 23:59:59 CEST
  assert.equal(localDate('2027-03-28T22:00:00Z'), '2027-03-29'); // 00:00 CEST
  // Обратный переход (2027-10-31, 25 часов).
  assert.equal(localDate('2027-10-30T22:00:00Z'), '2027-10-31');
  assert.equal(localDate('2027-10-31T22:59:59Z'), '2027-10-31');
  assert.equal(localDate('2027-10-31T23:00:00Z'), '2027-11-01');
});

test('validDate и parsePeriod: даты, until исключительно и позже since', () => {
  assert.equal(validDate('2026-02-29'), false);
  assert.equal(validDate('2028-02-29'), true);
  assert.deepEqual(parsePeriod({}), { since: null, until: null });
  assert.deepEqual(parsePeriod({ since: '2026-12-01', until: '2026-12-08' }), { since: '2026-12-01', until: '2026-12-08' });
  assert.match(parsePeriod({ until: '8.12.2026' }).error, /--until must be a date/);
  assert.match(parsePeriod({ since: '2026-13-01' }).error, /--since must be a date/);
  assert.match(parsePeriod({ since: '2026-12-08', until: '2026-12-08' }).error, /after --since/);
  assert.match(parsePeriod({ since: '2026-12-08', until: '2026-12-01' }).error, /after --since/);
  assert.equal(periodLabel({ since: 'a', until: 'b' }), ' in [a, b)');
});

test('inPeriod: событие ровно на границе - в следующей неделе, не в обеих', () => {
  const week1 = parsePeriod({ since: '2026-11-30', until: '2026-12-07' });
  const week2 = parsePeriod({ since: '2026-12-07', until: '2026-12-14' });
  const lastOfWeek1 = '2026-12-06T22:59:59Z'; // 23:59:59 по Белграду
  const firstOfWeek2 = '2026-12-06T23:00:00Z'; // 00:00:00 по Белграду
  assert.deepEqual([inPeriod(lastOfWeek1, week1), inPeriod(lastOfWeek1, week2)], [true, false]);
  assert.deepEqual([inPeriod(firstOfWeek2, week1), inPeriod(firstOfWeek2, week2)], [false, true]);
  assert.equal(inPeriod('мусор', week1), false);
  assert.equal(inPeriod('2020-01-01T00:00:00Z', { since: null, until: null }), true);
});

const row = (at) => ({ at, ok: true, sessionId: `s-${at}`, name: '.t', headId: 'h', project: 'demo', cwd: '/p/demo', role: 'executor', model: 'sonnet', noAdvisor: false, effort: null, fork: false });

test('stats models --since/--until: две соседние недели не пересекаются, граница - по Белграду', () => {
  const tmp = mkdtempSync(join(TEST_TMP, 'claude-wt-period-'));
  try {
    const f = join(tmp, 'j.jsonl');
    writeFileSync(f, ['2026-12-06T22:59:59Z', '2026-12-06T23:00:00Z', '2026-12-02T10:00:00Z'].map((a) => `${JSON.stringify(row(a))}\n`).join(''));
    const run = (...a) => JSON.parse(runCli(['stats', 'models', '--file', f, '--json', ...a], { TZ: 'UTC' }).stdout);
    const w1 = run('--since', '2026-11-30', '--until', '2026-12-07');
    const w2 = run('--since', '2026-12-07', '--until', '2026-12-14');
    assert.deepEqual([w1.total.launches, w2.total.launches], [3 - 1, 1]);
    assert.deepEqual([w1.since, w1.until], ['2026-11-30', '2026-12-07']);
    const bad = runCli(['stats', 'models', '--file', f, '--until', 'x']);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--until must be a date/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test('stats decisions --until: поддержан; stats cost --until: отказ, а не молчаливое игнорирование', () => {
  const tmp = mkdtempSync(join(TEST_TMP, 'claude-wt-period-'));
  try {
    const f = join(tmp, 'd.jsonl');
    const d = (at, by) => `${JSON.stringify({ at, sessionId: 's', headId: null, rootHead: 's', project: 'p', cwd: '/p', by, kind: 'self', n: 1, source: 'hook' })}\n`;
    writeFileSync(f, d('2026-12-06T22:59:59Z', 'head') + d('2026-12-06T23:00:00Z', 'head'));
    const env = { TZ: 'UTC', CCFZF_DIVERGENCE_LOG: join(tmp, 'none.jsonl') };
    const r = JSON.parse(runCli(['stats', 'decisions', '--file', f, '--json', '--since', '2026-11-30', '--until', '2026-12-07'], env).stdout);
    assert.equal(r.total.decisions, 1);
    assert.equal(r.until, '2026-12-07');
    const cost = runCli(['stats', 'cost', '--until', '2026-12-07', 'x'], env);
    assert.equal(cost.status, 1);
    assert.match(cost.stderr, /does not take --until/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});
