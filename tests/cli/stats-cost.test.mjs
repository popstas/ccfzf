// stats cost: стоимость дерева head. Сумма - настоящим ccfzf --tree-cost в подставном HOME,
// имена и открытость - заглушкой `claude agents --json`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCli } from './helpers.mjs';
import { TEST_TMP } from './tmp.mjs';
import { buildReport, modelShort, parseSince, renderReport, roleOf } from '../../cli/lib/tree-cost.mjs';

const CCFZF = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'ccfzf');
const HEAD = '11111111-0000-0000-0000-000000000001';
const COORD = '11111111-0000-0000-0000-000000000002';
const EX1 = '11111111-0000-0000-0000-000000000003';
const EX2 = '11111111-0000-0000-0000-000000000004';
const GONE = '11111111-0000-0000-0000-000000000005';

function home({ agents = [] } = {}) {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-cost-'));
  const kids = join(dir, 'children');
  const st = join(dir, '.claude', 'claude-wt');
  const bin = join(dir, 'bin');
  for (const d of [kids, st, bin]) mkdirSync(d, { recursive: true });
  const child = (id, headId, name, createdAt) => writeFileSync(join(kids, `${id}.json`),
    JSON.stringify({ sessionId: id, name, head: 'h', headId, createdAt }));
  const status = (id, o) => writeFileSync(join(st, `${id}.status.json`), JSON.stringify({ sessionId: id, ...o }));
  child(COORD, HEAD, 'co-proj', 1000);
  child(EX1, COORD, '.ex1', 2000);
  child(EX2, COORD, '.ex2', 3000);
  child(GONE, COORD, '.gone', 3000);
  status(HEAD, { costUsd: 6, costUsdExact: 6.1, model: 'claude-opus-5-5' });
  status(COORD, { costUsd: 4, costUsdExact: 4.2, model: 'claude-sonnet-5-5' });
  status(EX1, { costUsd: 0, costUsdExact: 0.4, model: 'claude-sonnet-5-5' });
  status(EX2, { costUsd: 2, model: 'claude-haiku-5-5' });
  writeFileSync(join(dir, 'agents.json'), JSON.stringify(agents));
  const claude = join(bin, 'claude');
  writeFileSync(claude, `#!/bin/sh\ncat '${join(dir, 'agents.json')}'\n`);
  chmodSync(claude, 0o755);
  const env = {
    HOME: dir,
    CCFZF_BIN: CCFZF,
    CLAUDE_BIN: claude,
    CCFZF_CHILDREN_DIR: kids,
    FZF_MARKS_FILE: join(dir, 'no-marks'),
    CCFZF_SESSIONS_FILE: '',
    CCFZF_PROJECTS_FILE: '',
    CCFZF_WINDOWS_FILE: '',
    CCFZF_FACTS_FILE: join(dir, 'facts.json'),
    XDG_CACHE_HOME: join(dir, 'cache'),
  };
  return { env, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const run = (args, opts) => {
  const h = home(opts);
  try {
    const r = runCli(['stats', 'cost', ...args], h.env);
    return { ...r, o: r.stdout && args.includes('--json') ? JSON.parse(r.stdout) : null };
  } finally {
    h.cleanup();
  }
};

test('parseSince: дата и время - местные, зона - как есть, секунды, мусор', () => {
  assert.equal(parseSince('2026-12-06'), Math.floor(new Date(2026, 11, 6).getTime() / 1000));
  assert.equal(parseSince('2026-12-06T00:00'), Math.floor(new Date(2026, 11, 6, 0, 0).getTime() / 1000));
  assert.equal(parseSince('2026-12-06 13:45:10'), Math.floor(new Date(2026, 11, 6, 13, 45, 10).getTime() / 1000));
  assert.equal(parseSince('2026-12-06T00:00:00Z'), 1796515200);
  assert.equal(parseSince('2026-12-06T03:00+03:00'), 1796515200);
  assert.equal(parseSince('1796515200'), 1796515200);
  for (const bad of ['', 'yesterday', '2026-13-01', '2026-02-30', '2026-12-06T25:00']) assert.equal(parseSince(bad), null, bad);
});

test('roleOf и modelShort', () => {
  assert.equal(roleOf({ depth: 0 }, 'co-x'), 'head');
  assert.equal(roleOf({ depth: 1 }, 'co-x'), 'coord');
  assert.equal(roleOf({ depth: 2 }, '.ex'), 'executor');
  assert.equal(modelShort('claude-opus-5-5[1m]'), 'opus');
  assert.equal(modelShort('gpt-5'), 'gpt-5');
});

test('stats cost --json: три уровня, закрытые входят, центы, нижняя граница, обойдённые head', () => {
  const r = run([HEAD, '--json'], { agents: [{ sessionId: HEAD, name: 'proj-head' }, { sessionId: EX1, name: '.ex1-renamed' }] });
  assert.equal(r.status, 0, r.stderr);
  // 6.10 + 4.20 + 0.40 + 2 (целые старого status.json); у .gone данных нет.
  assert.equal(r.o.totalUsd, 12.7);
  assert.equal(r.o.lowerBound, true);
  assert.deepEqual(r.o.missing, [{ id: GONE, name: '.gone' }]);
  assert.deepEqual(r.o.heads.map((h) => h.id), [HEAD, COORD]);
  const by = Object.fromEntries(r.o.sessions.map((s) => [s.id, s]));
  assert.equal(by[HEAD].role, 'head');
  assert.equal(by[HEAD].name, 'proj-head', 'имя - живое из claude agents');
  assert.equal(by[COORD].role, 'coord');
  assert.equal(by[EX1].name, '.ex1-renamed');
  assert.equal(by[EX1].role, 'executor');
  assert.equal(by[EX1].open, true);
  assert.equal(by[EX2].open, false, 'закрытый исполнитель - в сумме');
  assert.equal(by[EX2].exact, false);
  assert.equal(by[EX1].usd, 0.4);
  assert.equal(by[COORD].model, 'claude-sonnet-5-5');
});

test('stats cost --since: только потомки не раньше, head целиком', () => {
  const r = run([HEAD, '--since', '2500', '--json']);
  assert.equal(r.status, 0, r.stderr);
  // head 6.10 + .ex2 2 (+ .gone без данных); coord и .ex1 созданы раньше.
  assert.equal(r.o.totalUsd, 8.1);
  assert.equal(r.o.since, 2500);
  assert.deepEqual(r.o.excluded.map((e) => e.id).sort(), [COORD, EX1].sort());
  assert.equal(r.o.lowerBound, true);
});

test('stats cost: текст - строка на сессию, итог, пропущенные, head за всё время', () => {
  const r = run([HEAD, '--since', '2500']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^tree of .* since .*: ≥\$8\.10$/m);
  assert.match(r.stdout, /head for all time/);
  assert.match(r.stdout, /^ {4}\.ex2 +executor +haiku +≈\$2\.00 +closed/m);
  assert.match(r.stdout, /^total ≥\$8\.10 \(lower bound/m);
  assert.match(r.stdout, /^no cost data: \.gone$/m);
  assert.match(r.stdout, /^heads walked: .*11111111-0000-0000-0000-000000000002/m);
});

test('stats cost: по умолчанию - своя сессия; без неё и с мусорным --since - отказ', () => {
  const h = home();
  try {
    const r = runCli(['stats', 'cost', '--json'], { ...h.env, CLAUDE_CODE_SESSION_ID: COORD });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).root, COORD);
    const none = runCli(['stats', 'cost'], h.env);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /no session/);
    const bad = runCli(['stats', 'cost', HEAD, '--since', 'yesterday'], h.env);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--since must be/);
  } finally {
    h.cleanup();
  }
});

test('renderReport: без потомков и без данных о живых', () => {
  const r = buildReport({ root: HEAD, since: null, totalUsd: 1.5, lowerBound: false, missing: [], heads: [],
    nodes: [{ id: HEAD, parentId: '', depth: 0, name: '', createdAt: 0, counted: true, usd: 1.5, exact: true, model: '' }] });
  assert.equal(r.sessions[0].open, null);
  const text = renderReport(r);
  assert.match(text, /\$1\.50 +\?/);
  assert.match(text, /heads walked: none/);
});

test('renderReport: дерево в глубину - дети под своим coord, а не в порядке обхода в ширину', () => {
  const H = 'h0000000', C1 = 'c1000000', C2 = 'c2000000';
  const node = (id, parentId, depth, name) => ({ id, parentId, depth, name, createdAt: 1, counted: true, usd: 1, exact: true, model: 'claude-sonnet-5-5' });
  // ccfzf отдаёт узлы в ширину: оба coord, потом все внуки.
  const r = buildReport({ root: H, since: null, totalUsd: 7, lowerBound: false, missing: [], heads: [H, C1, C2],
    nodes: [node(H, '', 0, 'head'), node(C1, H, 1, 'co-one'), node(C2, H, 1, 'co-two'),
      node('e1000000', C1, 2, '.one-a'), node('e2000000', C1, 2, '.one-b'), node('e3000000', C2, 2, '.two-a')] });
  const names = renderReport(r).split('\n').slice(2, 8).map((l) => l.trim().split(/\s{2,}/)[0]);
  assert.deepEqual(names, ['head', 'co-one', '.one-a', '.one-b', 'co-two', '.two-a']);
  assert.deepEqual(r.sessions.map((s) => s.name), ['head', 'co-one', 'co-two', '.one-a', '.one-b', '.two-a'], 'JSON - как отдал ccfzf');
});
