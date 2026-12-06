// claude-wt stats review: отчёт по журналу ревью (cli/lib/review-stats.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_TMP } from './tmp.mjs';
import { runCli } from './helpers.mjs';
import { reviewsByBranch, runsToClean, summarizeReviews } from '../../cli/lib/review-stats.mjs';
import { idN, writeRollout } from './codex-fixtures.mjs';

let n = 0;
const row = (o) => ({ at: new Date(Date.UTC(2026, 11, 2, 10, ++n)).toISOString(), durationMs: 60000, mode: 'branch', sessionId: 's', cwd: '/work/demo', project: 'demo', repo: 'demo/app', branch: 'feat/a', base: 'origin/main', headSha: `sha${n}`, plan: null, model: 'gpt-6.2-sol', effort: 'high', code: 0, reason: null, critical: 0, major: 0, minor: 0, marker: true, codexSession: null, ...o });

test('summarizeReviews: доля с CRITICAL/MAJOR - только по code 0/1; лимит не чисто; неподтверждённые отдельно', () => {
  const s = summarizeReviews([
    row({ code: 0 }), row({ code: 0, minor: 1, marker: false }), row({ code: 1, major: 1 }), row({ code: 1, critical: 1 }),
    row({ code: 2, reason: 'limit' }), row({ code: 2, reason: 'timeout' }), row({ code: 2, reason: 'empty-diff', durationMs: 0 }),
    row({ code: 2, reason: 'failed' }), row({ code: 127, reason: 'not-found' }),
    row({ code: null, reason: 'unconfirmed', backfill: true }),
  ]);
  assert.equal(s.runs, 10);
  assert.equal(s.completed, 4);
  assert.deepEqual([s.clean, s.issues, s.issuesShare], [2, 2, 0.5]);
  assert.deepEqual(s.failures, { limit: 1, timeout: 1, emptyDiff: 1, failed: 1, notFound: 1 });
  assert.equal(s.unconfirmed, 1);
  assert.equal(s.backfill, 1);
  assert.equal(s.avgDurationMs, 60000); // пустой diff (0 мс) в среднее не входит
});

test('summarizeReviews: расход квоты на прогон - по прогонам, у которых он известен', () => {
  const rows = [row({ codexSession: idN(1) }), row({ codexSession: idN(2) }), row({})];
  const q = new Map([[idN(1), 4], [idN(2), 2]]);
  const s = summarizeReviews(rows, { quotaOf: (r) => q.get(r.codexSession) });
  assert.deepEqual([s.quotaPerRun, s.quotaRuns], [3, 2]);
  assert.equal(summarizeReviews(rows).quotaPerRun, null);
});

test('runsToClean: прогонов на ветку до первого code 0; лимит и plan - не круги; одноимённые ветки разных репо - разные', () => {
  const rows = [
    row({ branch: 'feat/a', code: 1 }), row({ branch: 'feat/a', code: 2, reason: 'limit' }), row({ branch: 'feat/a', code: 1 }), row({ branch: 'feat/a', code: 0 }),
    row({ branch: 'feat/b', code: 0 }),
    row({ branch: 'feat/c', code: 1 }), // не дошла до чистого
    row({ branch: 'feat/a', repo: 'demo/other', code: 0 }),
    row({ branch: 'feat/p', mode: 'plan', code: 0 }),
    row({ branch: null, code: 0 }),
  ];
  const r = runsToClean(rows);
  assert.equal(r.branches, 4); // a, b, c в demo/app и a в demo/other
  assert.deepEqual(r.values.sort(), [1, 1, 3]);
  assert.equal(r.avg, 1.67);
  assert.equal(r.median, 1);
  const s = summarizeReviews(rows);
  assert.equal(s.branches.total, 4);
  assert.equal(s.branches.clean, 3);
});

test('reviewsByBranch: список прогонов по времени, а не свёрнутая карта', () => {
  const a = row({ code: 1 });
  const b = row({ code: 2, reason: 'limit' });
  const list = reviewsByBranch([b, a]);
  assert.equal(list.length, 2);
  assert.deepEqual(Object.keys(list[0]).sort(), ['at', 'branch', 'code', 'headSha', 'mode', 'project', 'repo']);
  assert.deepEqual(list.map((x) => x.code), [1, 2]);
});

function world() {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-sr-'));
  const w = { dir, file: join(dir, 'reviews.jsonl'), env: { CODEX_HOME: join(dir, 'codex'), TZ: 'UTC', CCFZF_REVIEWS_LOG: '' }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  w.write = (rows, extra = '') => writeFileSync(w.file, rows.map((r) => `${JSON.stringify(r)}\n`).join('') + extra);
  w.run = (...args) => {
    const r = runCli(['stats', 'review', '--json', '--file', w.file, ...args], w.env);
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { /* не JSON */ }
    return { ...r, json };
  };
  return w;
}
const day = (d, o) => row({ at: `2026-12-0${d}T12:00:00.000Z`, ...o });

test('stats review --json: итоги, квота прогона из rollout по codexSession, битая строка - предупреждение', () => {
  const w = world();
  try {
    writeRollout(join(w.dir, 'codex', 'sessions'), { id: idN(1), start: '2026-12-02T10:00:00Z', snaps: [{ p: [10, 1796603814] }, { p: [16, 1796603814] }] });
    w.write([day(2, { code: 1, major: 1, codexSession: idN(1) }), day(2, { code: 0 }), day(3, { code: 2, reason: 'limit' })], '{"at": broken\n');
    const r = w.run();
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([r.json.total.runs, r.json.total.issues, r.json.total.failures.limit], [3, 1, 1]);
    assert.equal(r.json.total.quotaPerRun, 6);
    assert.match(r.stderr, /1 unreadable line skipped/);
    const text = runCli(['stats', 'review', '--file', w.file], w.env);
    assert.match(text.stdout, /3 review runs/);
    assert.match(text.stdout, /with CRITICAL\/MAJOR 1 \(50%\)/);
    assert.match(text.stdout, /limit 1/);
    assert.match(text.stdout, /≈6%/);
  } finally { w.cleanup(); }
});

test('stats review: --by day и --by project; период [since, until)', () => {
  const w = world();
  try {
    w.write([day(2, { code: 0 }), day(2, { code: 1, major: 1 }), day(3, { code: 0, project: 'other' }), day(4, { code: 2, reason: 'timeout' })]);
    const d = w.run('--by', 'day').json;
    assert.deepEqual(d.groups.map((g) => [g.key, g.runs]), [['2026-12-02', 2], ['2026-12-03', 1], ['2026-12-04', 1]]);
    const p = w.run('--by', 'project').json;
    assert.deepEqual(p.groups.map((g) => [g.key, g.runs]), [['demo', 3], ['other', 1]]);
    assert.equal(w.run('--since', '2026-12-03', '--until', '2026-12-04').json.total.runs, 1);
    assert.match(runCli(['stats', 'review', '--file', w.file, '--by', 'day'], w.env).stdout, /^total\s+4/m);
    assert.equal(runCli(['stats', 'review', '--file', w.file, '--by', 'tree'], w.env).status, 1);
  } finally { w.cleanup(); }
});

test('stats review: нет журнала - пусто, предупреждение, код 0; журнал по умолчанию - CCFZF_REVIEWS_LOG', () => {
  const w = world();
  try {
    const r = w.run();
    assert.equal(r.status, 0);
    assert.equal(r.json.total.runs, 0);
    assert.match(r.stderr, /no journal yet/);
    writeFileSync(join(w.dir, 'other.jsonl'), `${JSON.stringify(day(2, {}))}\n`);
    const viaEnv = runCli(['stats', 'review', '--json'], { ...w.env, CCFZF_REVIEWS_LOG: join(w.dir, 'other.jsonl') });
    assert.equal(JSON.parse(viaEnv.stdout).total.runs, 1);
  } finally { w.cleanup(); }
});

test('stats review: дубли на чтении - живая строка важнее строки истории с тем же ключом', () => {
  const w = world();
  try {
    const live = day(2, { codexSession: idN(1), code: 1, major: 1 });
    w.write([{ ...live, backfill: true, code: 0, major: 0 }, live, { ...live, codexSession: null, code: 0, major: 0, at: '2026-12-02T13:00:00.000Z' }]);
    const t = w.run().json.total;
    assert.deepEqual([t.runs, t.issues, t.clean], [2, 1, 1]);
  } finally { w.cleanup(); }
});
