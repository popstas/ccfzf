// stats spend: деньги Claude из Loki по разрезам. Loki - подставной (loki-fake.mjs), журналы и записи - во временном HOME.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli } from './helpers.mjs';
import { TEST_TMP } from './tmp.mjs';
import { spend } from '../../cli/lib/commands/stats.mjs';
import { dayStartMs } from '../../cli/lib/loki.mjs';
import { SPEND_ROLES, buildTree, periodOf, rolesOf, summarizeSpend } from '../../cli/lib/spend.mjs';
import { fakeLoki } from './loki-fake.mjs';

const id = (n) => `22222222-0000-0000-0000-${String(n).padStart(12, '0')}`;
const HEAD = id(1);
const COORD = id(2);
const EX = id(3);
const OTHER = id(4);
const CODEX = id(5);
const KID = id(6); // запись ребёнка без журнала
const NOW = dayStartMs('2026-12-06') + 12 * 3600000;
const D = (key, h = 12) => dayStartMs(key) + h * 3600000;

function home() {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-spend-'));
  const kids = join(dir, 'children');
  const heads = join(dir, 'heads');
  mkdirSync(kids, { recursive: true });
  mkdirSync(heads, { recursive: true });
  mkdirSync(join(dir, '.ccfzf', 'stats'), { recursive: true });
  const row = (r) => ({ at: '2026-11-30T10:00:00.000Z', ok: true, headId: HEAD, noAdvisor: false, effort: null, fork: false, model: null, cwd: '/x', ...r });
  writeFileSync(join(dir, '.ccfzf', 'stats', 'spawn-models.jsonl'), [
    row({ sessionId: COORD, name: 'co-proj', role: 'coord', project: 'proj-main' }),
    row({ sessionId: EX, name: '.ex', role: 'executor', headId: COORD, project: 'proj-main' }),
    row({ sessionId: CODEX, name: '.cx', role: 'codex', headId: COORD, project: 'proj-main' }),
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(join(heads, `${HEAD}.json`), JSON.stringify({ sessionId: HEAD }));
  writeFileSync(join(heads, `${COORD}.json`), JSON.stringify({ sessionId: COORD }));
  writeFileSync(join(kids, `${KID}.json`), JSON.stringify({ sessionId: KID, name: 'co-legacy', headId: HEAD, createdAt: 1 }));
  return {
    dir,
    env: { HOME: dir, CCFZF_CHILDREN_DIR: kids, CCFZF_HEADS_DIR: heads, CCFZF_LOKI_URL: 'http://127.0.0.1:1' },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const events = [
  { at: D('2026-12-04'), session: HEAD, usd: 10, project: 'proj-wt', model: 'claude-opus-5-5' },
  { at: D('2026-12-04'), session: COORD, usd: 4, project: 'proj-wt', model: 'claude-sonnet-5-5' },
  { at: D('2026-12-05'), session: EX, usd: 2, project: 'proj-wt-feature', model: 'claude-haiku-5-5' },
  { at: D('2026-12-05'), session: EX, usd: 1, project: 'proj-wt-feature', model: 'claude-sonnet-5-5' },
  { at: D('2026-12-05'), session: OTHER, usd: 0.5, project: 'loose', model: 'claude-opus-5-5' },
  { at: D('2026-12-05'), session: KID, usd: 0.25, project: 'legacy', model: null },
];

async function run(opts, evs = events, fail = null) {
  const h = home();
  try {
    const fake = fakeLoki(evs, { fail });
    return await spend([], opts, h.env, { fetchImpl: fake.fetchImpl, now: NOW });
  } finally {
    h.cleanup();
  }
}
const asMap = (r) => Object.fromEntries(r.groups.map((g) => [g.key, g.usd]));

test('--by role: head по метке heads, coord и executor по журналу запусков, coord по co- у записи без журнала, прочие other', async () => {
  const r = await run({ since: '2026-12-04', by: 'role' });
  assert.equal(r.code, 0);
  assert.deepEqual(asMap(r), { head: 10, coord: 4.25, executor: 3, other: 0.5 });
  assert.equal(r.total, 17.75);
  assert.deepEqual(r.groups.map((g) => g.key), ['head', 'coord', 'executor', 'other'], 'порядок ролей фиксирован');
  assert.equal(r.groups.reduce((s, g) => s + Math.round(g.usd * 100), 0), Math.round(r.total * 100), 'сумма групп = total');
  assert.match(r.text, /^spend since 2026-12-04: \$17\.75$/m);
});

test('без --by - по ролям; сумма групп = total для каждого разреза', async () => {
  const dflt = await run({ since: '2026-12-04' });
  assert.equal(dflt.by, 'role');
  for (const by of ['day', 'project', 'model', 'role']) {
    const r = await run({ since: '2026-12-04', by });
    assert.equal(r.groups.reduce((s, g) => s + Math.round(g.usd * 100), 0), 1775, by);
    assert.equal(r.total, 17.75, by);
  }
});

test('--by day: сутки по Europe/Belgrade, строки по дням', async () => {
  const r = await run({ since: '2026-12-04', until: '2026-12-06', by: 'day' });
  assert.deepEqual(r.groups.map((g) => [g.key, g.usd]), [['2026-12-04', 14], ['2026-12-05', 3.75]]);
  assert.match(r.text, /^2026-12-05 +\$3\.75 +3/m);
});

test('--by model: фактическая модель из Loki (семейство), одна сессия с двумя моделями делится по строкам', async () => {
  const r = await run({ since: '2026-12-04', by: 'model' });
  assert.deepEqual(asMap(r), { opus: 10.5, sonnet: 5, haiku: 2, '?': 0.25 });
  assert.equal(r.groups.find((g) => g.key === 'sonnet').sessions, 2, 'coord и executor');
});

test('--by project: проект из журнала запусков (worktree склеен), без журнала - метка project из Loki', async () => {
  const r = await run({ since: '2026-12-04', by: 'project' });
  // EX и COORD в журнале: proj-main; HEAD, OTHER, KID вне журнала - метки Loki.
  assert.deepEqual(asMap(r), { 'proj-wt': 10, 'proj-main': 7, loose: 0.5, legacy: 0.25 });
});

test('--until исключительно: события за границей не входят; --since включительно', async () => {
  const evs = [
    { at: dayStartMs('2026-12-05') - 1, session: HEAD, usd: 100 },
    { at: dayStartMs('2026-12-05'), session: HEAD, usd: 1 },
    { at: dayStartMs('2026-12-06') - 1, session: HEAD, usd: 2 },
    { at: dayStartMs('2026-12-06'), session: HEAD, usd: 200 },
  ];
  const r = await run({ since: '2026-12-05', until: '2026-12-06' }, evs);
  assert.equal(r.total, 3);
  // Соседняя неделя - без пересечения.
  const a = await run({ since: '2026-12-04', until: '2026-12-05' }, evs);
  assert.equal(a.total, 100);
});

test('Loki недоступен: код 0, total null, предупреждение, группы пусты', async () => {
  const r = await run({ since: '2026-12-04', by: 'model' }, events, () => new Response('down', { status: 503 }));
  assert.equal(r.code, 0);
  assert.equal(r.total, null);
  assert.deepEqual(r.groups, []);
  assert.ok(r.warnings.some((w) => /^loki unavailable: .*HTTP 503/.test(w)));
  assert.match(r.text, /: \? \(Loki unavailable\)/);
});

test('CLI: закрытый порт - код 0, деньги ?, --json; мусор в аргументах - отказ', () => {
  const h = home();
  try {
    const ok = runCli(['stats', 'spend', '--since', '2026-12-04', '--json'], h.env);
    assert.equal(ok.status, 0, ok.stderr);
    const o = JSON.parse(ok.stdout);
    assert.equal(o.total, null);
    assert.ok(o.warnings.some((w) => /loki unavailable/.test(w)));
    const bad = (args, re) => {
      const r = runCli(['stats', 'spend', ...args], h.env);
      assert.equal(r.status, 1, args.join(' '));
      assert.match(r.stderr, re);
    };
    bad(['--by', 'tree'], /--by must be day, project, model or role/);
    bad(['--since', '2026-13-01'], /--since must be a date YYYY-MM-DD/);
    bad(['--until', 'x'], /--until must be a date/);
    bad(['--since', '2026-12-06', '--until', '2026-12-05'], /--until must be after --since/);
    bad(['extra'], /takes no arguments/);
    bad(['--file', 'x'], /takes no --file/);
  } finally {
    h.cleanup();
  }
});

test('periodOf: даты - общий parsePeriod, полночь Belgrade; нет since - с начала Loki; until не позже since - ошибка; rich - время и unix', () => {
  const p = periodOf({}, { now: 5000 });
  assert.equal(p.toMs, 5000);
  assert.equal(p.fromMs, dayStartMs('2026-07-01'));
  const d = periodOf({ since: '2026-12-05', until: '2026-12-06' });
  assert.deepEqual([d.fromMs, d.toMs], [dayStartMs('2026-12-05'), dayStartMs('2026-12-06')]);
  assert.match(periodOf({ since: 'x' }).error, /^--since must be a date YYYY-MM-DD/);
  assert.match(periodOf({ since: '2026-02-30' }).error, /^--since must be a date/);
  assert.match(periodOf({ since: '2026-12-05', until: '2026-12-05' }).error, /^--until must be after --since/);
  assert.match(periodOf({ since: '2026-12-05T10:00' }).error, /^--since must be a date/, 'без rich время не принимается');
  const r = periodOf({ since: '2026-12-05T10:00Z', until: '1796600000' }, { rich: true });
  assert.deepEqual([r.fromMs, r.toMs], [Date.parse('2026-12-05T10:00Z'), 1796600000000]);
  assert.match(periodOf({ since: '1796600000', until: '1796600000' }, { rich: true }).error, /^--until must be after --since/);
  assert.match(periodOf({ until: 'yesterday' }, { rich: true }).error, /^--until must be YYYY-MM-DD\[THH/);
});

test('rolesOf: журнал важнее метки head; head по потомкам без метки; неизвестная и пустая - other', () => {
  const role = rolesOf({
    spawns: [{ sessionId: COORD, role: 'coord', headId: HEAD }],
    children: [{ sessionId: EX, name: '.ex', headId: COORD }, { sessionId: KID, name: 'co-x', headId: HEAD }],
    heads: new Set([COORD]),
  });
  assert.equal(role(COORD), 'coord');
  assert.equal(role(HEAD), 'head', 'у него есть потомки');
  assert.equal(role(EX), 'executor');
  assert.equal(role(KID), 'coord');
  assert.equal(role(OTHER), 'other');
  assert.equal(role(null), 'other');
});

test('summarizeSpend: сессия без session_id - в total и группах, но не в числе сессий', () => {
  const loki = { rows: [{ sessionId: null, project: null, model: null, usd: 1 }, { sessionId: HEAD, project: 'p', model: 'claude-opus-5-5', usd: 2 }], byDay: new Map() };
  const s = summarizeSpend(loki, { roleOf: (x) => (x ? 'head' : 'other'), projectOf: () => null }, 'role');
  assert.equal(s.total, 3);
  assert.equal(s.sessions, 1);
  assert.deepEqual(s.groups.map((g) => [g.key, g.usd, g.sessions]), [['head', 2, 1], ['other', 1, 0]]);
});

test('buildTree: цикл в записях обходится один раз; запись без headId берёт его из журнала', () => {
  const A = id(10);
  const B = id(11);
  const t = buildTree({
    root: A,
    children: [{ sessionId: B, name: 'b', headId: A }, { sessionId: A, name: 'a', headId: B, createdAt: 5 }],
    spawns: [],
  });
  assert.deepEqual(t.nodes.map((n) => n.id), [A, B]);
  const u = buildTree({ root: A, children: [{ sessionId: B, name: 'b' }], spawns: [{ sessionId: B, headId: A, name: 'b', at: '2026-12-01T00:00:00Z', role: 'codex' }] });
  assert.deepEqual(u.nodes.map((n) => [n.id, n.agent]), [[A, undefined], [B, 'codex']]);
});

// Транскрипт с именем: по нему `ccfzf --hidden` решает, служебная ли сессия.
function named(dir, sid, name) {
  const d = join(dir, '.claude', 'projects', '-w');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, `${sid}.jsonl`), `${JSON.stringify({ type: 'custom-title', customTitle: name })}\n`);
}

for (const by of ['role', 'day']) {
  test(`скрытая по имени сессия не считается и названа в отчёте (--by ${by})`, async () => {
    const h = home();
    try {
      named(h.dir, OTHER, 'srb-app-1207-1435');
      named(h.dir, HEAD, 'srb-app-head');
      const r = await spend([], { since: '2026-12-04', by }, h.env, { fetchImpl: fakeLoki(events).fetchImpl, now: NOW });
      assert.deepEqual(r.warnings, []);
      assert.equal(r.total, 17.25);
      assert.equal(r.sessions, 4);
      assert.deepEqual(r.hidden, { sessions: 1, usd: 0.5 });
      assert.match(r.text, /hidden by name, not counted: 1 session, \$0\.50/);
    } finally {
      h.cleanup();
    }
  });
}

test('ccfzf --hidden не ответил или ответил не списком: считаются все, с предупреждением', async () => {
  const h = home();
  try {
    named(h.dir, OTHER, 'srb-app-1207-1435');
    const odd = join(h.dir, 'odd-ccfzf');
    writeFileSync(odd, '#!/bin/sh\necho null\n');
    chmodSync(odd, 0o755);
    for (const bin of [join(h.dir, 'no-ccfzf'), odd]) {
      const env = { ...h.env, CCFZF_BIN: bin };
      const r = await spend([], { since: '2026-12-04' }, env, { fetchImpl: fakeLoki(events).fetchImpl, now: NOW });
      assert.equal(r.code, 0);
      assert.equal(r.total, 17.75);
      assert.match(r.warnings.join('\n'), /hidden sessions are counted/, bin);
    }
  } finally {
    h.cleanup();
  }
});

test('agy: агент узла дерева и своя роль в разрезе', () => {
  const [A, B, C] = [id(20), id(21), id(22)];
  const t = buildTree({
    root: A,
    children: [{ sessionId: B, name: 'b', headId: A, agent: 'agy' }],
    spawns: [{ sessionId: C, headId: A, name: 'c', role: 'agy' }],
  });
  assert.deepEqual(t.nodes.slice(1).map((n) => [n.id, n.agent]), [[B, 'agy'], [C, 'agy']]);
  const roleOf = rolesOf({ spawns: [{ sessionId: C, headId: A, role: 'agy' }] });
  assert.equal(roleOf(C), 'agy');
  assert.deepEqual(SPEND_ROLES, ['head', 'coord', 'executor', 'codex', 'agy', 'other']);
});
