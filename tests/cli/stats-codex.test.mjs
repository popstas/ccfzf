// claude-wt stats codex: отчёт по rollout-файлам codex (cli/lib/codex-usage.mjs). Фикстуры - синтетические.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_TMP } from './tmp.mjs';
import { runCli } from './helpers.mjs';
import { classify, summarizeCodex } from '../../cli/lib/codex-usage.mjs';
import { idN, reviewPromptText, writeRollout } from './codex-fixtures.mjs';

const R = 1796603814;
const W = 1796892389;

function world() {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-codex-'));
  const w = {
    dir,
    env: { CODEX_HOME: join(dir, 'codex'), CCFZF_REVIEWS_LOG: join(dir, 'reviews.jsonl'), CCFZF_CODEX_SESSIONS_FILE: join(dir, 'codex-sessions.jsonl'), CCFZF_WORKTREES_FILE: join(dir, 'wt.json'), TZ: 'UTC' },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
  w.rollout = (o) => writeRollout(join(dir, 'codex', 'sessions'), o);
  w.run = (...args) => {
    const r = runCli(['stats', 'codex', '--json', ...args], w.env);
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { /* не JSON */ }
    return { ...r, json };
  };
  return w;
}

test('classify: журнал ревью, промпт ревью, дочерний codex, exec, tui', () => {
  const base = { id: idN(1), originator: 'codex_exec', isReviewPrompt: false };
  const ctx = { reviewIds: new Set([idN(10)]), childIds: new Set([idN(20)]) };
  assert.equal(classify({ ...base, id: idN(10) }, ctx), 'review');
  assert.equal(classify({ ...base, isReviewPrompt: true }, ctx), 'review'); // без журнала - по промпту
  assert.equal(classify({ ...base, id: idN(20), originator: 'codex-tui' }, ctx), 'child');
  assert.equal(classify(base, ctx), 'exec');
  assert.equal(classify({ ...base, originator: 'codex-tui' }, ctx), 'tui');
  assert.equal(classify({ ...base, originator: 'codex_cli_rs' }, ctx), 'tui');
  // Промпт ревью в интерактивной сессии - не ревью claude-wt.
  assert.equal(classify({ ...base, originator: 'codex-tui', isReviewPrompt: true }, ctx), 'tui');
});

test('summarizeCodex: неизвестный расход считается по окнам отдельно', () => {
  const run = (p, w) => ({ kind: 'review', tokens: null, durationMs: 0, quota: { primary: { used: p }, secondary: { used: w } } });
  const s = summarizeCodex([run(1, null), run(null, 2), run(null, null), run(3, 4)]);
  assert.deepEqual([s.quotaUnknown5h, s.quotaUnknownWeek, s.quotaUnknown], [2, 2, 3]);
  assert.deepEqual([s.quota5h, s.quotaWeek], [4, 6]);
});

test('summarizeCodex: токены и квота суммируются, сброс окна - в quotaUnknown, не в сумму', () => {
  const run = (kind, used5, usedW, tokens) => ({ kind, tokens, durationMs: 60000, quota: used5 === undefined ? null : { primary: { used: used5 }, secondary: { used: usedW } } });
  const s = summarizeCodex([
    run('review', 4, 1, { input: 100, cached: 50, output: 10, reasoning: 1 }),
    run('review', null, 2, { input: 200, cached: 0, output: 20, reasoning: 2 }),
    run('tui', undefined, 0, null),
  ]);
  assert.equal(s.runs, 3);
  assert.deepEqual(s.tokens, { input: 300, cached: 50, output: 30, reasoning: 3 });
  assert.equal(s.quota5h, 4);
  assert.equal(s.quotaWeek, 3);
  assert.equal(s.quotaUnknown, 2);
  assert.equal(s.byKind.review.runs, 2);
  assert.equal(s.byKind.exec.runs, 0);
  assert.equal(s.durationMs, 180000);
});

function fill(w) {
  // review: id в журнале ревью; тот же вид по промпту без записи в журнале; child; exec; tui; codex_cli_rs.
  w.rollout({ id: idN(1), start: '2026-12-02T10:00:00Z', cwd: '/work/demo', prompts: [reviewPromptText()], snaps: [{ p: [10, R], s: [20, W] }, { p: [14, R], s: [21, W] }], tokens: [{ input: 1000 }, { input: 4000, cached: 3000, output: 100, reasoning: 50 }] });
  w.rollout({ id: idN(2), start: '2026-12-02T11:00:00Z', cwd: '/work/demo', prompts: [reviewPromptText()], snaps: [{ p: [14, R] }, { p: [15, R] }] });
  w.rollout({ id: idN(3), start: '2026-12-03T10:00:00Z', cwd: '/work/demo', originator: 'codex-tui', snaps: [{ p: [20, R], s: [30, W] }, { p: [30, R], s: [31, W] }], tokens: [{ input: 10 }, { input: 500 }] });
  w.rollout({ id: idN(4), start: '2026-12-03T11:00:00Z', cwd: '/work/other', prompts: ['do a thing'], snaps: [{ p: [30, R] }, { p: [35, R + 18000] }] }); // сброс окна
  w.rollout({ id: idN(5), start: '2026-12-04T11:00:00Z', cwd: '/work/other', originator: 'codex_cli_rs' });
  writeFileSync(w.env.CCFZF_REVIEWS_LOG, `${JSON.stringify({ at: '2026-12-02T10:00:00.000Z', cwd: '/work/demo', code: 0, codexSession: idN(1) })}\n`);
  writeFileSync(w.env.CCFZF_CODEX_SESSIONS_FILE, `${JSON.stringify({ id: idN(3), name: 'x-codex', cwd: '/work/demo', spawnId: null, at: 1 })}\n`);
}

test('stats codex --json: запуски по видам, токены, квота, сброс окна отдельно', () => {
  const w = world();
  try {
    fill(w);
    const r = w.run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.total.runs, 5);
    const k = r.json.byKind;
    assert.deepEqual([k.review.runs, k.child.runs, k.exec.runs, k.tui.runs], [2, 1, 1, 1]);
    assert.equal(k.review.quota5h, 5); // 4 + 1
    assert.equal(k.review.quotaWeek, 1);
    assert.deepEqual(k.review.tokens, { input: 4000, cached: 3000, output: 100, reasoning: 50 });
    assert.equal(k.child.quota5h, 10);
    assert.equal(k.exec.quota5h, 0); // сброс окна: в сумму не входит
    assert.ok(k.exec.quotaUnknown >= 1);
    assert.equal(r.json.groups.map((g) => g.key).join(), 'review,child,exec,tui');
    assert.equal(r.json.total.quotaUnknown, 3); // rollout 2 без недельного окна, 4 со сбросом, 5 без rate_limits
  } finally { w.cleanup(); }
});

test('stats codex: --by day и --by project, текст таблицей, --by kind - по умолчанию', () => {
  const w = world();
  try {
    fill(w);
    const day = w.run('--by', 'day').json;
    assert.deepEqual(day.groups.map((g) => [g.key, g.runs]), [['2026-12-02', 2], ['2026-12-03', 2], ['2026-12-04', 1]]);
    const proj = w.run('--by', 'project').json;
    assert.deepEqual(proj.groups.map((g) => [g.key, g.runs]), [['demo', 3], ['other', 2]]);
    assert.equal(proj.by, 'project');
    const text = runCli(['stats', 'codex'], w.env);
    assert.equal(text.status, 0);
    assert.match(text.stdout, /5 codex runs \(review 2, child 1, exec 1, tui 1\)/);
    assert.match(text.stdout, /^review\s+2/m);
    assert.match(text.stdout, /^total\s+5/m);
    assert.match(text.stdout, /≈5%/);
  } finally { w.cleanup(); }
});

test('stats codex: период [since, until) - день по Белграду, граница исключительно', () => {
  const w = world();
  try {
    w.rollout({ id: idN(1), start: '2026-12-02T22:59:59Z' }); // 23:59:59 2 декабря по Белграду
    w.rollout({ id: idN(2), start: '2026-12-02T23:00:00Z' }); // 00:00:00 3 декабря
    w.rollout({ id: idN(3), start: '2026-12-03T10:00:00Z' });
    const a = w.run('--since', '2026-12-01', '--until', '2026-12-03').json;
    const b = w.run('--since', '2026-12-03', '--until', '2026-12-04').json;
    assert.deepEqual([a.total.runs, b.total.runs], [1, 2]);
    assert.equal(w.run('--until', '2026-12-03').json.total.runs, 1);
  } finally { w.cleanup(); }
});

test('stats codex: нет rollout - пусто, код 0; отказы на --file, --by и аргументы', () => {
  const w = world();
  try {
    const r = w.run();
    assert.equal(r.status, 0);
    assert.equal(r.json.total.runs, 0);
    assert.equal(runCli(['stats', 'codex', '--file', 'x'], w.env).status, 1);
    assert.equal(runCli(['stats', 'codex', '--by', 'week'], w.env).status, 1);
    assert.equal(runCli(['stats', 'codex', 'extra'], w.env).status, 1);
    assert.equal(runCli(['stats', 'codex', '--since', 'x'], w.env).status, 1);
  } finally { w.cleanup(); }
});

test('stats codex: недописанный rollout не роняет отчёт', () => {
  const w = world();
  try {
    w.rollout({ id: idN(1), start: '2026-12-02T10:00:00Z', cut: true, snaps: [{ p: [1, R] }] });
    const r = w.run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.total.runs, 1);
  } finally { w.cleanup(); }
});

test('stats codex: журнал ревью не читается - предупреждение, ревью узнаются по промпту, отчёт есть', () => {
  const w = world();
  try {
    mkdirSync(w.env.CCFZF_REVIEWS_LOG); // каталог на месте журнала: чтение даёт EISDIR
    w.rollout({ id: idN(1), start: '2026-12-02T10:00:00Z', prompts: [reviewPromptText()] });
    const r = w.run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.byKind.review.runs, 1);
    assert.match(r.stderr, /reviews journal unreadable/);
  } finally { w.cleanup(); }
});
