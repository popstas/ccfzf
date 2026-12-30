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
import { cost } from '../../cli/lib/commands/stats.mjs';
import { fakeLoki } from './loki-fake.mjs';
import { procOf } from '../../cli/lib/bus/proc.mjs';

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
    // Живой Loki в тестах не трогаем: закрытый порт - Loki недоступен, `stats cost` идёт по status.json.
    CCFZF_LOKI_URL: 'http://127.0.0.1:1',
  };
  return { env, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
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

test('stats cost: по умолчанию - своя сессия (Claude, agy, codex); без неё и с мусорным --since - отказ', () => {
  const h = home();
  try {
    const r = runCli(['stats', 'cost', '--json'], { ...h.env, CLAUDE_CODE_SESSION_ID: COORD });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).root, COORD);
    const rAgy = runCli(['stats', 'cost', '--json'], { ...h.env, CLAUDE_CODE_SESSION_ID: HEAD, ANTIGRAVITY_CONVERSATION_ID: COORD.toUpperCase() });
    assert.equal(rAgy.status, 0, rAgy.stderr);
    assert.equal(JSON.parse(rAgy.stdout).root, COORD);
    const rCodex = runCli(['stats', 'cost', '--json'], { ...h.env, CLAUDE_CODE_SESSION_ID: HEAD, CODEX_THREAD_ID: COORD });
    assert.equal(rCodex.status, 0, rCodex.stderr);
    assert.equal(JSON.parse(rCodex.stdout).root, COORD);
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

// --- деньги из Loki ---

const EX3 = '11111111-0000-0000-0000-000000000006';
const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime();

// Дерево как в home() плюс EX3 только в журнале запусков (записи ребёнка нет). Расходы - события Loki.
function lokiHome() {
  const h = home({ agents: [{ sessionId: HEAD, name: 'proj-head' }] });
  const spawn = (row) => ({ at: '2026-12-05T10:00:00.000Z', ok: true, role: 'executor', model: 'sonnet', noAdvisor: false, effort: null, fork: false, project: 'proj', cwd: '/x', ...row });
  mkdirSync(join(h.dir, '.ccfzf', 'stats'), { recursive: true });
  writeFileSync(join(h.dir, '.ccfzf', 'stats', 'spawn-models.jsonl'), [
    spawn({ sessionId: EX3, name: '.ex3', headId: EX1 }),
    // Расхождение родителей: запись ребёнка (COORD) важнее журнала (HEAD).
    spawn({ sessionId: EX2, name: '.ex2', headId: HEAD }),
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  return h;
}
const events = [
  { at: at(2026, 12, 5), session: HEAD, usd: 5, model: 'claude-opus-5-5' },
  { at: at(2026, 12, 5), session: COORD, usd: 3, model: 'claude-sonnet-5-5' },
  { at: at(2026, 12, 5), session: EX1, usd: 0.4, model: 'claude-sonnet-5-5' },
  { at: at(2026, 12, 5), session: EX3, usd: 1, model: 'claude-haiku-5-5' },
  { at: at(2026, 12, 5), session: GONE, usd: 0.7, model: 'claude-sonnet-5-5' },
  { at: at(2026, 12, 5), session: 'ffffffff-0000-0000-0000-000000000000', usd: 99, model: 'claude-opus-5-5' },
];
const runCost = async (args, evs = events, extra = {}) => {
  const h = lokiHome();
  try {
    const fake = fakeLoki(evs, extra);
    const r = await cost(args, extra.opts ?? {}, h.env, { fetchImpl: fake.fetchImpl, now: at(2026, 12, 6, 12) });
    return { r, fake };
  } finally {
    h.cleanup();
  }
};

test('stats cost из Loki: сессия без status.json и потомок только из журнала в сумме, без ≥; старый coord, расход внутри периода', async () => {
  const { r } = await runCost([HEAD], events, { opts: { since: '2026-12-05' } });
  assert.equal(r.code, 0);
  assert.equal(r.source, 'loki');
  // 5 + 3 (coord создан в 1970, расход в периоде) + 0.4 + 1 (EX3 - только spawn-models) + 0.7 (GONE без status.json); EX2 в периоде не тратил.
  assert.equal(r.totalUsd, 10.1);
  assert.equal(r.lowerBound, false);
  assert.deepEqual(r.missing, []);
  const by = Object.fromEntries(r.sessions.map((s) => [s.id, s]));
  assert.equal(by[GONE].usd, 0.7);
  assert.equal(by[GONE].exact, true, 'без ≈: деньги из Loki точные');
  assert.equal(by[EX2].usd, 0);
  assert.equal(by[EX3].parentId, EX1);
  assert.equal(by[EX3].depth, 3);
  assert.equal(by[EX2].parentId, COORD, 'конфликт родителей: запись ребёнка важнее журнала');
  assert.equal(by[COORD].model, 'claude-sonnet-5-5', 'модель - фактическая из Loki');
  assert.equal(by[HEAD].name, 'proj-head');
  assert.equal(r.excluded.length, 0);
  assert.doesNotMatch(r.text, /≥|≈|head for all time|before-since/);
  assert.match(r.text, /^total \$10\.10$/m);
});

test('stats cost из Loki: итоги пересчитаны из тех же строк, что показаны (сумма строк = totalUsd)', async () => {
  const { r } = await runCost([HEAD], events, { opts: { since: '2026-12-05' } });
  const sum = r.sessions.filter((s) => s.counted).reduce((a, s) => a + Math.round(s.usd * 100), 0);
  assert.equal(sum, Math.round(r.totalUsd * 100));
});

test('stats cost из Loki: период [since, until) - событие на until не входит, до since - не входит', async () => {
  // Даты --since/--until - сутки Europe/Belgrade, а не местные: моменты заданы с зоной (в декабре +01:00).
  const bg = (s) => Date.parse(`${s}+01:00`);
  const evs = [
    { at: bg('2026-12-04T23:00'), session: HEAD, usd: 100 },
    { at: bg('2026-12-05T00:00'), session: HEAD, usd: 1 },
    { at: bg('2026-12-06T00:00') - 1, session: HEAD, usd: 2 },
    { at: bg('2026-12-06T00:00'), session: HEAD, usd: 200 },
  ];
  const { r } = await runCost([HEAD], evs, { opts: { since: '2026-12-05', until: '2026-12-06' } });
  assert.equal(r.totalUsd, 3);
  assert.equal(r.until, bg('2026-12-06T00:00') / 1000);
  assert.match(r.text, /since .* until .*: \$3\.00/);
});

test('stats cost: --until не позже --since и мусорный --until - отказ', async () => {
  const h = home();
  try {
    const a = runCli(['stats', 'cost', HEAD, '--since', '2026-12-06', '--until', '2026-12-06'], h.env);
    assert.equal(a.status, 1);
    assert.match(a.stderr, /--until must be after --since/);
    const b = runCli(['stats', 'cost', HEAD, '--until', 'yesterday'], h.env);
    assert.equal(b.status, 1);
    assert.match(b.stderr, /--until must be/);
  } finally {
    h.cleanup();
  }
});

test('stats cost: Loki недоступен, открытый период - status.json, предупреждение, head за всё время', () => {
  const r = run([HEAD, '--since', '2500', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.source, 'status.json');
  assert.equal(r.o.totalUsd, 8.1);
  assert.ok(r.o.warnings.some((w) => /^loki unavailable: /.test(w)), JSON.stringify(r.o.warnings));
  const t = run([HEAD, '--since', '2500']);
  assert.match(t.stdout, /head for all time/);
});

test('stats cost: Loki недоступен, закрытый период - деньги ?, предупреждение, код 0, без head за всё время', () => {
  const r = run([HEAD, '--since', '2500', '--until', '3500', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.source, 'none');
  assert.equal(r.o.totalUsd, null);
  assert.ok(r.o.sessions.every((s) => s.usd == null));
  assert.ok(r.o.warnings.some((w) => /^loki unavailable: /.test(w)));
  assert.ok(r.o.warnings.some((w) => /--until needs Loki/.test(w)));
  const t = run([HEAD, '--since', '2500', '--until', '3500']);
  assert.equal(t.status, 0);
  assert.match(t.stdout, /: \?$/m);
  assert.match(t.stdout, /^total \?$/m);
  assert.doesNotMatch(t.stdout, /head for all time/);
});

test('stats cost: без Loki и без периода - как раньше, по status.json', () => {
  const r = run([HEAD, '--json']);
  assert.equal(r.o.totalUsd, 12.7);
  assert.equal(r.o.source, 'status.json');
  assert.equal(r.o.lowerBound, true);
});

test('buildReport: ребёнок codex при деньгах из Loki - не в сумме, с пометкой; источник none - всё ?', () => {
  const tree = { root: HEAD, since: null, heads: [HEAD], nodes: [
    { id: HEAD, parentId: '', depth: 0, name: 'h', createdAt: 0, counted: true },
    { id: EX1, parentId: HEAD, depth: 1, name: '.cx', createdAt: 5, counted: true, agent: 'codex' },
  ] };
  const r = buildReport(tree, { costs: { byId: new Map([[HEAD, 2]]), rows: [] }, source: 'loki' });
  assert.equal(r.totalUsd, 2);
  assert.deepEqual(r.excluded, [{ id: EX1, name: '.cx', reason: 'codex' }]);
  assert.match(renderReport(r), /codex: not in Loki/);
  const none = buildReport(tree, { source: 'none' });
  assert.equal(none.totalUsd, null);
  assert.match(renderReport(none), /^total \?$/m);
});

test('buildReport: ребёнок agy - не в сумме Loki, своя пометка; open - по участнику шины', () => {
  const tree = { root: HEAD, since: null, heads: [HEAD], nodes: [
    { id: HEAD, parentId: '', depth: 0, name: 'h', createdAt: 0, counted: true },
    { id: EX1, parentId: HEAD, depth: 1, name: '.ag', createdAt: 5, counted: true, agent: 'agy' },
  ] };
  const live = new Map([[HEAD, {}], [EX1, {}]]);
  const costs = { byId: new Map([[HEAD, 2], [EX1, 7]]), rows: [] };
  const r = buildReport(tree, { live, costs, source: 'loki' });
  assert.equal(r.totalUsd, 2);
  assert.deepEqual(r.excluded, [{ id: EX1, name: '.ag', reason: 'agy' }]);
  assert.deepEqual([r.sessions[1].agent, r.sessions[1].open], ['agy', null]);
  assert.match(renderReport(r), /agy: not in Loki, not counted/);
  assert.equal(buildReport(tree, { live, liveBus: new Set([EX1]), source: 'none' }).sessions[1].open, true);
  assert.equal(buildReport(tree, { live, liveBus: new Set(), source: 'none' }).sessions[1].open, false);
});

test('stats cost: открытость codex-ребёнка - по живому участнику шины', () => {
  const h = home();
  try {
    const kid = '11111111-0000-0000-0000-00000000000c';
    writeFileSync(join(h.env.CCFZF_CHILDREN_DIR, `${kid}.json`),
      JSON.stringify({ sessionId: kid, name: '.cx', head: 'h', headId: HEAD, createdAt: 1, agent: 'codex', agentId: kid }));
    const proc = procOf(process.pid);
    mkdirSync(join(h.dir, '.ccfzf', 'bus', 'members'), { recursive: true });
    writeFileSync(join(h.dir, '.ccfzf', 'bus', 'members', `${kid}.json`), JSON.stringify({
      id: kid, tool: 'codex', name: '.cx', cwd: '/w', pid: process.pid, pidStarted: proc.started, boot: proc.boot,
      joinedAt: 1, updatedAt: 1, registeredAt: 1,
    }));
    const r = runCli(['stats', 'cost', HEAD, '--json'], h.env);
    assert.equal(r.status, 0, r.stderr);
    const node = JSON.parse(r.stdout).sessions.find((s) => s.id === kid);
    assert.deepEqual([node.agent, node.open], ['codex', true]);
  } finally {
    h.cleanup();
  }
});
