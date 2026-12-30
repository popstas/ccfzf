import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli, world } from './helpers.mjs';
import { adrOfOp, appendDecisions, readJsonl, summarizeDecisions } from '../../cli/lib/decisions.mjs';

// Журнал решений (docs/hooks.md «Decisions journal»): decision count, stats decisions, бэкфилл по ops.
// Хуковая часть - tests/test_decisions_hook.py, ADR от notify - tests/cli/bot-cli.test.mjs.

const ROOT = 'aaaaaaaa-0000-4000-8000-000000000001';
const COORD = 'bbbbbbbb-0000-4000-8000-000000000002';
const EXEC = 'cccccccc-0000-4000-8000-000000000003';
const LONE = 'dddddddd-0000-4000-8000-000000000004';
const CHILDREN = [
  { sessionId: COORD, name: 'co-feature', headId: ROOT, cwd: '/p/demo' },
  { sessionId: EXEC, name: '.feature', headId: COORD, cwd: '/p/demo' },
];
const HEADS = [{ sessionId: ROOT, name: 'feature-head', cwd: '/p/vault' }];

function withWorld(fn) {
  const w = world({ children: CHILDREN, heads: HEADS });
  const log = join(w.dir, '.ccfzf', 'decisions', 'decisions.jsonl');
  try { return fn(w, log); } finally { w.cleanup(); }
}
const lines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const json = (r) => { try { return JSON.parse(r.stdout); } catch { return null; } };

test('adrOfOp: репо с дефисами, taste и report - не ADR', () => {
  assert.deepEqual(adrOfOp('autopilot-50b645a2-ccfzf-0003'), { sid8: '50b645a2', repo: 'ccfzf', adr: '0003' });
  assert.deepEqual(adrOfOp('autopilot-50b645a2-windows11-manager-0012'), { sid8: '50b645a2', repo: 'windows11-manager', adr: '0012' });
  for (const op of ['autopilot-054c673b-taste-202612050355', 'autopilot-054c673b-report-202612050340',
    'autopilot-054c673b-taste-0001', 'autopilot-054c673b-report-0001', 'co-bot-test-1', 'autopilot-XYZ-ccfzf-0001',
    'autopilot-50b645a2-ccfzf-12345', 'autopilot-50b645a2-ccfzf-001']) {
    assert.equal(adrOfOp(op), null, op);
  }
});

test('appendDecisions: одна запись на вызов, пустой путь - выключено, сбой - текст, не исключение', () => withWorld((w, log) => {
  assert.equal(appendDecisions(log, [{ at: 'x', n: 1 }, { at: 'y', n: 2 }]), undefined);
  assert.deepEqual(readJsonl(log).rows.map((r) => r.n), [1, 2]);
  assert.match(appendDecisions('', [{ at: 'x' }]), /off/);
  writeFileSync(join(w.dir, 'file'), 'x');
  assert.match(appendDecisions(join(w.dir, 'file', 'd.jsonl'), [{ at: 'x' }]), /not written/);
}));

test('decision count: строки self/up/veto с ролью и деревом, нули не пишутся', () => withWorld((w, log) => {
  const r = runCli(['decision', 'count', '--self', '3', '--up', '0', '--veto', '1', '--session', COORD, '--json'], w.env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(json(r).role, 'coord');
  const rows = lines(log);
  assert.deepEqual(rows.map((x) => [x.kind, x.n, x.by, x.source]), [['self', 3, 'coord', 'cli'], ['veto', 1, 'stas', 'cli']]);
  assert.equal(rows[0].sessionId, COORD);
  assert.equal(rows[0].headId, ROOT);
  assert.equal(rows[0].rootHead, ROOT);
  assert.equal(rows[0].cwd, '/p/demo', 'cwd из записи ребёнка');
  assert.equal(rows[1].reportedBy, 'coord');
}));

test('decision count --consultant: строка by consultant, дерево и проект - вызывающей сессии', () => withWorld((w, log) => {
  const r = runCli(['decision', 'count', '--self', '1', '--consultant', '2', '--session', COORD, '--json'], w.env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(json(r).role, 'coord');
  const rows = lines(log);
  assert.deepEqual(rows.map((x) => [x.kind, x.n, x.by, x.source]), [['self', 1, 'coord', 'cli'], ['self', 2, 'consultant', 'cli']]);
  assert.deepEqual([rows[1].sessionId, rows[1].headId, rows[1].rootHead, rows[1].project, rows[1].cwd],
    [rows[0].sessionId, rows[0].headId, rows[0].rootHead, rows[0].project, rows[0].cwd]);
  const only = runCli(['decision', 'count', '--consultant', '1', '--session', COORD], w.env);
  assert.equal(only.status, 0, only.stderr);
  assert.match(only.stdout, /recorded for coord bbbbbbbb: consultant 1/);
  assert.equal(runCli(['decision', 'count', '--consultant', 'x', '--session', COORD], w.env).status, 1);
  assert.equal(lines(log).length, 3);
}));

test('decision count: head по метке, executor, сессия из CLAUDE_CODE_SESSION_ID, cwd из meta.json', () => withWorld((w, log) => {
  const state = join(w.dir, '.claude', 'claude-wt');
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, `${ROOT}.meta.json`), JSON.stringify({ cwd: w.dir }));
  assert.equal(runCli(['decision', 'count', '--self', '2'], { ...w.env, CLAUDE_CODE_SESSION_ID: ROOT }).status, 0);
  assert.equal(runCli(['decision', 'count', '--up', '1', '--session', EXEC], w.env).status, 0);
  const rows = lines(log);
  assert.deepEqual(rows.map((x) => [x.sessionId, x.by, x.kind, x.rootHead]), [[ROOT, 'head', 'self', ROOT], [EXEC, 'executor', 'up', ROOT]]);
  assert.equal(rows[0].cwd, w.dir);
}));

test('decision count: agy (с протёкшим CLAUDE_CODE_SESSION_ID) и codex (с movedTo) + vendor agentId в readTree', () => withWorld((w, log) => {
  const AGY_SPAWN = '11111111-0000-4000-8000-000000000010';
  const AGY_REAL = '11111111-0000-4000-8000-000000000011';
  const CODEX_OLD = '22222222-0000-4000-8000-000000000020';
  const CODEX_NEW = '22222222-0000-4000-8000-000000000021';
  const CODEX_SPAWN = '22222222-0000-4000-8000-000000000022';
  writeFileSync(join(w.childrenDir, `${AGY_SPAWN}.json`), JSON.stringify({
    sessionId: AGY_SPAWN, name: 'co-agy', headId: ROOT, cwd: '/p/agy', agent: 'agy', agentId: AGY_REAL,
  }));
  writeFileSync(join(w.childrenDir, `${CODEX_SPAWN}.json`), JSON.stringify({
    sessionId: CODEX_SPAWN, name: 'co-codex', headId: ROOT, cwd: '/p/codex', agent: 'codex', agentId: CODEX_NEW,
  }));
  const busDir = join(w.dir, 'bus');
  mkdirSync(join(busDir, 'members'), { recursive: true });
  writeFileSync(join(busDir, 'members', `${CODEX_OLD}.json`), JSON.stringify({ id: CODEX_OLD, tool: 'codex', movedTo: CODEX_NEW }));
  writeFileSync(join(busDir, 'members', `${CODEX_NEW}.json`), JSON.stringify({ id: CODEX_NEW, tool: 'codex', movedTo: null }));

  const rAgy = runCli(['decision', 'count', '--self', '1', '--json'], {
    ...w.env,
    CLAUDE_CODE_SESSION_ID: EXEC,
    ANTIGRAVITY_CONVERSATION_ID: AGY_REAL.toUpperCase(),
  });
  assert.equal(rAgy.status, 0, rAgy.stderr);
  assert.equal(json(rAgy).role, 'coord');

  const rCodex = runCli(['decision', 'count', '--self', '2', '--json'], {
    ...w.env,
    CCFZF_BUS_DIR: busDir,
    CLAUDE_CODE_SESSION_ID: EXEC,
    CODEX_THREAD_ID: CODEX_OLD,
  });
  assert.equal(rCodex.status, 0, rCodex.stderr);
  assert.equal(json(rCodex).role, 'coord');

  const rows = lines(log);
  assert.deepEqual(rows.map((x) => [x.sessionId, x.headId, x.rootHead, x.by, x.cwd, x.n]), [
    [AGY_REAL, ROOT, ROOT, 'coord', '/p/agy', 1],
    [CODEX_NEW, ROOT, ROOT, 'coord', '/p/codex', 2],
  ]);
}));

test('decision count: отказы - без чисел, кривое число, без сессии, лишний аргумент; все нули - без записи', () => withWorld((w, log) => {
  const env = { ...w.env, CLAUDE_CODE_SESSION_ID: '' };
  for (const args of [[], ['--self', '-1'], ['--self', 'x'], ['--self', '2.5'], ['--self', '1', 'extra']]) {
    const r = runCli(['decision', 'count', ...args, '--session', COORD], env);
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}`);
  }
  assert.equal(runCli(['decision', 'count', '--self', '1', '--session', 'nope'], env).status, 1, 'не UUID');
  assert.equal(runCli(['decision', 'count', '--self', '1'], env).status, 1, 'нет сессии');
  const zero = runCli(['decision', 'count', '--self', '0', '--session', COORD], w.env);
  assert.equal(zero.status, 0);
  assert.match(zero.stdout, /nothing to record/);
  assert.deepEqual(lines(log), []);
}));

test('decision count: журнал не пишется - отказ с причиной', () => withWorld((w) => {
  writeFileSync(join(w.dir, 'file'), 'x');
  const r = runCli(['decision', 'count', '--self', '1', '--session', COORD], { ...w.env, CCFZF_DECISIONS_LOG: join(w.dir, 'file', 'd.jsonl') });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not written/);
}));

// --- stats decisions ---

const at = (d, h = 12) => `2026-12-0${d}T${String(h).padStart(2, '0')}:00:00.000Z`;
const D = (d, fields) => ({ at: at(d), sessionId: COORD, headId: ROOT, rootHead: ROOT, project: 'demo', by: 'coord', n: 1, source: 'hook', ...fields });
const DECISIONS = [
  D(4, { kind: 'self', n: 3, source: 'cli' }),
  D(4, { kind: 'up', n: 2, ok: 1 }),
  D(4, { kind: 'up', n: 5, source: 'cli' }),
  D(5, { sessionId: ROOT, by: 'head', kind: 'answer', n: 1, ok: 1, relayed: 1, childId: COORD }),
  D(5, { sessionId: ROOT, by: 'head', kind: 'self', n: 2, source: 'cli', project: 'vault' }),
  D(5, { sessionId: ROOT, by: 'autopilot', kind: 'adr', n: 1, source: 'ops', project: 'ccfzf', op: 'autopilot-aaaaaaaa-ccfzf-0001' }),
  D(6, { sessionId: ROOT, by: 'autopilot', kind: 'adr', n: 1, source: 'backfill', backfill: true }),
  D(6, { sessionId: ROOT, by: 'stas', kind: 'veto', n: 1, adr: '0001' }),
  D(6, { sessionId: ROOT, by: 'stas', kind: 'veto', n: 1, source: 'cli', reportedBy: 'head' }),
  D(6, { sessionId: EXEC, by: 'executor', kind: 'up', n: 1 }),
];
const DIV = (d, fields) => ({ ts: `2026-12-0${d}T13:00:00+01:00`, session: ROOT, cwd: '/nonexistent/vault', n: 1, kind: 'match', ...fields });
const DIVERGENCE = [DIV(4, { chosen: 'a', options: { a: 'x', b: 'y' } }), DIV(5, { kind: 'norec', ok: true }),
  DIV(6, { kind: 'diverge', session: LONE, cwd: '/nonexistent/other' }),
  DIV(6, { kind: 'diverge', chosen: 'z', options: { a: 'x', b: 'y' } })];

function files(w) {
  const dir = join(w.dir, '.ccfzf', 'decisions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'decisions.jsonl'), `${DECISIONS.map((r) => JSON.stringify(r)).join('\n')}\n{"at": broken\n`);
  writeFileSync(join(dir, 'divergence.jsonl'), `${DIVERGENCE.map((r) => JSON.stringify(r)).join('\n')}\n`);
}
const stats = (w, args) => {
  const r = runCli(['stats', 'decisions', ...args], { ...w.env, TZ: 'UTC' });
  return { ...r, json: json(r) };
};

test('stats decisions --json: роли, доля Стаса, вето и самоотчёт отдельно, битая строка - предупреждение', () => withWorld((w) => {
  files(w);
  const r = stats(w, ['--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /1 unreadable line skipped/);
  const t = r.json.total;
  assert.deepEqual(t.roles.stas, { decided: 2, self: 0, answered: 2, adr: 0, up: 0, upReported: 0, ok: 1, relayed: 0 });
  assert.deepEqual(t.roles.coord, { decided: 3, self: 3, answered: 0, adr: 0, up: 2, upReported: 5, ok: 1, relayed: 0 });
  assert.deepEqual(t.roles.head, { decided: 3, self: 2, answered: 1, adr: 0, up: 0, upReported: 0, ok: 1, relayed: 1 });
  assert.equal(t.roles.autopilot.decided, 2);
  assert.equal(t.roles.executor.up, 1);
  assert.equal(t.roles.executor.decided, 0, 'вопрос вверх - не решение');
  assert.equal(t.decisions, 10);
  assert.equal(t.stasShare, 0.2);
  assert.equal(t.veto, 1);
  assert.equal(t.vetoReported, 1);
  assert.equal(t.backfill, 1);
}));

test('stats decisions: текст, --since, --by tree/day/project, отказы', () => withWorld((w) => {
  files(w);
  const text = stats(w, []);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^10 decisions: Stas 2 \(20%\), veto 1 \(reported 1\), backfill 1\n/);
  assert.match(text.stdout, /^coord\s+3\s+3\s+0\s+0\s+2\s+5\s+1\s+0$/m);

  const since = stats(w, ['--since', '2026-12-06', '--json']).json.total;
  assert.equal(since.decisions, 2, 'adr бэкфилла и ответ Стаса 06.12');

  const tree = stats(w, ['--by', 'tree', '--json']).json;
  assert.deepEqual(tree.groups.map((g) => [g.key, g.decisions]), [['dddddddd', 1], ['feature-head', 9]]);
  // Корень без записи ребёнка и метки - живое имя из реестра Claude Code.
  mkdirSync(join(w.dir, '.claude', 'sessions'), { recursive: true });
  writeFileSync(join(w.dir, '.claude', 'sessions', '9.json'), JSON.stringify({ pid: 9, sessionId: LONE, name: 'lone-head' }));
  assert.deepEqual(stats(w, ['--by', 'tree', '--json']).json.groups.map((g) => g.key), ['feature-head', 'lone-head']);
  const day = stats(w, ['--by', 'day', '--json']).json;
  assert.deepEqual(day.groups.map((g) => g.key), ['2026-12-04', '2026-12-05', '2026-12-06']);
  const project = stats(w, ['--by', 'project']);
  assert.match(project.stdout, /^total\s+10\s+2\s+20%/m);
  assert.match(project.stdout, /^vault\s/m);

  for (const args of [['--by', 'week'], ['--since', '2026-13-01'], ['extra']]) {
    assert.equal(stats(w, args).status, 1, args.join(' '));
  }
}));

// Закрытый ребёнок: записи в children уже нет, родитель остался только в журнале запусков.
function journal(w, rows) {
  mkdirSync(join(w.dir, '.ccfzf', 'stats'), { recursive: true });
  writeFileSync(join(w.dir, '.ccfzf', 'stats', 'spawn-models.jsonl'), rows.map((r) => `${JSON.stringify({ at: at(1), ...r })}\n`).join(''));
}
const byTree = (w, session) => {
  mkdirSync(join(w.dir, '.ccfzf', 'decisions'), { recursive: true });
  writeFileSync(join(w.dir, '.ccfzf', 'decisions', 'divergence.jsonl'), `${JSON.stringify(DIV(4, { session }))}\n`);
  return stats(w, ['--by', 'tree', '--json']).json.groups.map((g) => [g.rootHead, g.decisions]);
};

test('tree: closed child is joined to its head by the spawn journal', () => withWorld((w) => {
  journal(w, [{ sessionId: LONE, headId: EXEC, role: 'executor' }, { sessionId: LONE, headId: ROOT, role: 'executor' }]);
  assert.deepEqual(byTree(w, LONE), [[ROOT, 1]], 'последняя строка журнала');
}));

test('tree: a child record wins over the spawn journal, itself is not a parent', () => withWorld((w) => {
  journal(w, [{ sessionId: EXEC, headId: LONE }, { sessionId: LONE, headId: LONE }]);
  assert.deepEqual(byTree(w, EXEC), [[ROOT, 1]]);
  assert.deepEqual(byTree(w, LONE), [[LONE, 1]]);
}));

test('stats decisions: консультант - своя роль и своё вето, в общий veto не входит', () => withWorld((w) => {
  files(w);
  const rows = [D(5, { by: 'consultant', kind: 'self', n: 4, source: 'cli' }),
    D(6, { by: 'stas', kind: 'veto', of: 'consultant', k: 2 }), D(6, { by: 'stas', kind: 'veto', of: 'consultant', k: 3 })];
  appendDecisions(join(w.dir, '.ccfzf', 'decisions', 'decisions.jsonl'), rows);
  const t = stats(w, ['--json']).json.total;
  assert.deepEqual(t.roles.consultant, { decided: 4, self: 4, answered: 0, adr: 0, up: 0, upReported: 0, ok: 0, relayed: 0 });
  assert.equal(t.decisions, 14);
  assert.equal(t.stasShare, 0.143, 'доля Стаса - от общей суммы с консультантом');
  assert.deepEqual([t.veto, t.vetoReported, t.vetoConsultant], [1, 1, 2]);

  const text = stats(w, []);
  assert.match(text.stdout, /^14 decisions: Stas 2 \(14%\), veto 1 \(reported 1\), consultant veto 2, backfill 1\n/);
  assert.match(text.stdout, /^consultant\s+4\s+4\s+0\s+0\s+0\s+0\s+0\s+0$/m);

  for (const by of ['day', 'project', 'tree']) {
    const r = stats(w, ['--by', by]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^${by}\\s+decided\\s+stas\\s+%\\s+autopilot\\s+head\\s+coord\\s+executor\\s+consultant\\s+veto\\s+veto\\(cons\\)$`, 'm'));
    assert.match(r.stdout, /^total\s+14\s+2\s+14%\s+2\s+3\s+3\s+0\s+4\s+1\s+2$/m);
    const groups = stats(w, ['--by', by, '--json']).json.groups;
    assert.equal(groups.reduce((a, g) => a + g.roles.consultant.decided, 0), 4, by);
    assert.equal(groups.reduce((a, g) => a + g.vetoConsultant, 0), 2, by);
  }
}));

test('stats decisions: нет журналов - пустой отчёт с предупреждениями', () => withWorld((w) => {
  const r = stats(w, ['--json']);
  assert.equal(r.status, 0);
  assert.equal(r.json.total.decisions, 0);
  assert.equal(r.json.total.stasShare, null);
  assert.match(r.stderr, /no journal yet/);
}));

test('stats decisions --by tree: корни с одним именем не сливаются, кривой rootHead не роняет отчёт', () => withWorld((w) => {
  const dir = join(w.dir, '.ccfzf', 'decisions');
  mkdirSync(dir, { recursive: true });
  const twin = 'eeeeeeee-0000-4000-8000-000000000005';
  const other = 'ffffffff-0000-4000-8000-000000000006';
  writeFileSync(join(w.dir, 'heads', `${twin}.json`), JSON.stringify({ sessionId: twin, name: 'feature-head' }));
  const rows = [D(4, { kind: 'self', n: 1, source: 'cli' }), D(4, { rootHead: twin, kind: 'self', n: 2, source: 'cli' }),
    D(4, { rootHead: 42, project: 7, kind: 'self', n: 4, source: 'cli' }), D(4, { rootHead: other, kind: 'self', n: 8, source: 'cli' })];
  writeFileSync(join(dir, 'decisions.jsonl'), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  const r = stats(w, ['--by', 'tree', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json.groups.map((g) => [g.key, g.decisions, g.rootHead ?? null]), [
    ['?', 4, null], ['feature-head (aaaaaaaa)', 1, ROOT], ['feature-head (eeeeeeee)', 2, twin], ['ffffffff', 8, other]]);
  assert.equal(stats(w, ['--by', 'project', '--json']).status, 0);
}));

test('stats decisions: ADR одного op из notify и бэкфилла - один', () => withWorld((w) => {
  const dir = join(w.dir, '.ccfzf', 'decisions');
  mkdirSync(dir, { recursive: true });
  const op = 'autopilot-aaaaaaaa-ccfzf-0001';
  const rows = [D(5, { by: 'autopilot', kind: 'adr', source: 'backfill', backfill: true, op }),
    D(5, { by: 'autopilot', kind: 'adr', source: 'ops', op }), D(5, { by: 'autopilot', kind: 'adr', source: 'ops', op: 'autopilot-aaaaaaaa-ccfzf-0002' })];
  writeFileSync(join(dir, 'decisions.jsonl'), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  const t = stats(w, ['--json']).json.total;
  assert.equal(t.roles.autopilot.adr, 2);
  assert.equal(t.backfill, 0, 'осталась живая строка');
}));

test('decision count: роль coord по имени из реестра, чужая метка head не делает head', () => withWorld((w, log) => {
  const sid = 'eeeeeeee-0000-4000-8000-000000000005';
  mkdirSync(join(w.dir, '.claude', 'sessions'), { recursive: true });
  writeFileSync(join(w.dir, '.claude', 'sessions', '5.json'), JSON.stringify({ pid: 5, sessionId: sid, name: 'co-live' }));
  writeFileSync(join(w.dir, 'heads', `${LONE}.json`), JSON.stringify({ sessionId: 'someone-else' }));
  assert.equal(runCli(['decision', 'count', '--self', '1', '--session', sid], w.env).status, 0);
  assert.equal(runCli(['decision', 'count', '--self', '1', '--session', LONE], w.env).status, 0);
  assert.deepEqual(lines(log).map((r) => r.by), ['coord', 'executor']);
}));

test('summarizeDecisions: неизвестная роль и кривой n не ломают сумму', () => {
  const s = summarizeDecisions([{ by: 'alien', kind: 'self', n: 5 }, { by: 'head', kind: 'self', n: -2 }, { by: 'head', kind: 'self', n: '3' }]);
  assert.equal(s.decisions, 0);
});

// --- бэкфилл ---

const SCRIPT = new URL('../../cli/scripts/decisions-backfill.mjs', import.meta.url).pathname;

test('бэкфилл работает по пути с пробелом и не-ASCII и через симлинк', () => withWorld((w) => {
  const dir = join(w.dir, 'мой каталог');
  cpSync(new URL('../../cli', import.meta.url).pathname, join(dir, 'cli'), { recursive: true });
  const link = join(dir, 'link.mjs');
  symlinkSync(SCRIPT, link);
  for (const script of [join(dir, 'cli/scripts/decisions-backfill.mjs'), link]) {
    const r = spawnSync(process.execPath, [script, '--out', join(w.dir, 'o.jsonl'), '--ops', join(w.dir, 'none'), '--dry-run'],
      { encoding: 'utf8', env: { ...w.env, PATH: process.env.PATH } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout || '{}').rows, 0, script);
  }
}));

test('бэкфилл: ADR из ops - строки backfill, taste/report/неотправленные мимо, повтор не дублирует', () => withWorld((w) => {
  const ops = join(w.dir, 'ops');
  mkdirSync(ops);
  const op = (name, rec) => writeFileSync(join(ops, `${name}.json`), JSON.stringify(rec));
  op('autopilot-aaaaaaaa-ccfzf-0002', { state: 'sent', sessionId: ROOT, at: Date.UTC(2026, 11, 5, 3, 0) });
  op('autopilot-bbbbbbbb-windows11-manager-0007', { state: 'sent', sessionId: COORD, at: Date.UTC(2026, 11, 5, 1, 0) });
  op('autopilot-aaaaaaaa-taste-202612050355', { state: 'sent', sessionId: ROOT, at: 1 });
  op('autopilot-aaaaaaaa-report-202612050340', { state: 'sent', sessionId: ROOT, at: 1 });
  op('autopilot-aaaaaaaa-home-0009', { state: 'unknown', sessionId: ROOT, at: 1 });
  op('autopilot-aaaaaaaa-home-0010', { broken: true });
  const out = join(w.dir, 'copy', 'decisions.jsonl');
  const run = (...extra) => spawnSync(process.execPath, [SCRIPT, '--out', out, '--ops', ops, ...extra], { encoding: 'utf8', env: { ...w.env, PATH: process.env.PATH } });

  const dry = run('--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).rows, 2);
  assert.equal(existsSync(out), false, '--dry-run ничего не пишет');

  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).skipped, { notAdr: 2, notSent: 1, known: 0, bad: 1 });
  const rows = lines(out);
  assert.deepEqual(rows.map((x) => [x.op, x.project, x.adr, x.by, x.kind, x.source, x.backfill]), [
    ['autopilot-bbbbbbbb-windows11-manager-0007', 'windows11-manager', '0007', 'autopilot', 'adr', 'backfill', true],
    ['autopilot-aaaaaaaa-ccfzf-0002', 'ccfzf', '0002', 'autopilot', 'adr', 'backfill', true],
  ]);
  assert.equal(rows[0].at, '2026-12-05T01:00:00.000Z');
  assert.equal(rows[0].rootHead, ROOT);

  const again = run();
  assert.equal(JSON.parse(again.stdout).written, 0);
  assert.equal(JSON.parse(again.stdout).skipped.known, 2);
  assert.equal(lines(out).length, 2);
}));

test('бэкфилл: без --out - отказ', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--out/);
});
