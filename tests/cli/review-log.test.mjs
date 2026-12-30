// Мелкие части журнала ревью (cli/lib/review-log.mjs): адрес репо, заголовок и лимит в stderr, приоритет при дедупе.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dedupeReviews, limitInStderr, rankOf, repoFromUrl, reviewKey, reviewRow, sessionIdFromStderr } from '../../cli/lib/review-log.mjs';

test('repoFromUrl: ssh, https, ssh://, с .git и без', () => {
  assert.equal(repoFromUrl('git@github.com:demo/app.git'), 'demo/app');
  assert.equal(repoFromUrl('https://github.com/demo/app'), 'demo/app');
  assert.equal(repoFromUrl('https://github.com/demo/app.git\n'), 'demo/app');
  assert.equal(repoFromUrl('ssh://git@host.example/demo/app.git'), 'demo/app');
  assert.equal(repoFromUrl(null), null);
  assert.equal(repoFromUrl('nothing'), null);
});

test('sessionIdFromStderr: только заголовок между строками --------', () => {
  const id = '00000000-0000-7000-8000-000000000001';
  assert.equal(sessionIdFromStderr(`v\n--------\nworkdir: /x\nsession id: ${id}\n--------\nuser\n`), id);
  assert.equal(sessionIdFromStderr(`v\n--------\nworkdir: /x\n--------\nuser\nsession id: ${id}\n`), null);
  assert.equal(sessionIdFromStderr(''), null);
});

test('limitInStderr: начало строки, хвост, оба апострофа', () => {
  assert.equal(limitInStderr('x\nERROR: You’ve hit your usage limit. Later.\n'), true);
  assert.equal(limitInStderr("ERROR: You've hit your usage limit\n"), true);
  assert.equal(limitInStderr('log: ERROR: You’ve hit your usage limit\n'), false);
  assert.equal(limitInStderr(`ERROR: You’ve hit your usage limit\n${'y'.repeat(5000)}`), false);
});

test('dedupeReviews: живая > rollout > /tmp, порядок строк в файле не важен', () => {
  const base = { at: '2026-12-02T10:00:00.000Z', cwd: '/w', headSha: 'a', codexSession: 's1' };
  const live = { ...base, code: 1 };
  const roll = { ...base, backfill: true, code: 0 };
  const tmp = { ...base, backfill: true, code: null, reason: 'unconfirmed' };
  assert.deepEqual([rankOf(live), rankOf(roll), rankOf(tmp)], [3, 2, 1]);
  for (const order of [[live, roll, tmp], [tmp, roll, live], [roll, tmp, live], [tmp, live, roll]]) {
    assert.deepEqual(dedupeReviews(order).map((r) => r.code), [1]);
  }
  assert.deepEqual(dedupeReviews([tmp, roll]).map((r) => r.code), [0]);
  assert.equal(reviewKey({ at: 'a', cwd: 'b', headSha: 'c' }), 'a|b|c');
});

test('reviewRow: ветка из ctx (снята до запуска codex), а не из git после него', () => {
  const row = reviewRow({ env: {}, ctx: { top: '/нет/такого', startMs: 1, endMs: 2, mode: 'branch', branch: 'feat/original', stderrText: '' }, res: { code: 0, counts: { critical: 0, major: 0, minor: 0 }, marker: true, headSha: 'abc' } });
  assert.equal(row.branch, 'feat/original');
  const none = reviewRow({ env: {}, ctx: { top: '/нет/такого', startMs: 1, endMs: 2, mode: 'branch', branch: null, stderrText: '' }, res: { code: 0 } });
  assert.equal(none.branch, null);
});

test('reviewRow: sessionId берётся из agy / codex / claude с приоритетом agy > codex > claude', () => {
  const ctx = { top: '/нет/такого', startMs: 1, endMs: 2, mode: 'branch', branch: 'b', stderrText: '' };
  const res = { code: 0 };
  const A = 'aaaaaaaa-0000-4000-8000-000000000001';
  const T = 'bbbbbbbb-0000-4000-8000-000000000002';
  const C = 'cccccccc-0000-4000-8000-000000000003';
  assert.equal(reviewRow({ env: { ANTIGRAVITY_CONVERSATION_ID: A.toUpperCase(), CLAUDE_CODE_SESSION_ID: C }, ctx, res }).sessionId, A);
  assert.equal(reviewRow({ env: { CODEX_THREAD_ID: T, CLAUDE_CODE_SESSION_ID: C }, ctx, res }).sessionId, T);
  assert.equal(reviewRow({ env: { CLAUDE_CODE_SESSION_ID: C }, ctx, res }).sessionId, C);
});
