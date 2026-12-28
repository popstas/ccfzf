import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli, world } from './helpers.mjs';
import { closedTasks, tasksReport } from '../../cli/lib/tasks-stats.mjs';

// stats tasks: решения, время и деньги на закрытую задачу. Задачи в тестах выдуманные.

const NOW = Date.parse('2026-12-21T12:00:00+01:00');
const PERIOD = { since: '2026-12-19', until: '2026-12-21' };

function vault(dir, name, tasks, reports = {}) {
  const root = join(dir, name);
  mkdirSync(join(root, 'Log', 'Reports'), { recursive: true });
  if (tasks != null) writeFileSync(join(root, 'tasks.md'), tasks);
  for (const [file, text] of Object.entries(reports)) writeFileSync(join(root, 'Log', 'Reports', file), text);
  return { vault: root, tasks: 'tasks.md' };
}

// Мир с вольтами и поддельными отчётами: days - {день: {stas, ok, work, wait: [decision, ok, read], usd}}.
async function withWorld(fn) {
  const w = world();
  try { return await fn(w); } finally { w.cleanup(); }
}
function fakes(days, { usdDown = false } = {}) {
  const rows = Object.entries(days);
  const calls = {};
  const report = (name, body) => async (args, opts) => { calls[name] = opts; return { code: 0, warnings: [], ...body }; };
  return {
    calls,
    now: NOW,
    decisions: report('decisions', { groups: rows.map(([key, d]) => ({ key, roles: { stas: { decided: d.stas ?? 0, ok: d.ok ?? 0 } } })) }),
    durations: report('durations', {
      days: rows.flatMap(([day, d]) => ['work', 'own'].map((type, i) => ({
        day, type, work_sum_s: i ? 0 : d.work ?? 0,
        wait_decision_s: i ? d.wait?.[0] ?? 0 : 0, wait_ok_s: i ? 0 : d.wait?.[1] ?? 0, wait_read_s: i ? 0 : d.wait?.[2] ?? 0,
      }))),
    }),
    spend: usdDown
      ? async () => ({ code: 0, warnings: ['loki unavailable: refused'], total: null, groups: [] })
      : report('spend', { total: 1, groups: rows.map(([key, d]) => ({ key, usd: d.usd ?? 0 })) }),
  };
}
const run = (w, deps, opts = PERIOD) => tasksReport([], opts, w.env, deps);
const done = (text, day) => `- [x] ${text} ✅ ${day}\n`;

test('closed tasks: tasks.md and Log/Reports, moved task counts once', () => withWorld((w) => {
  const a = vault(w.dir, 'a', done('покрасить забор', '2026-12-19') + done('полить кактус', '2026-12-20'),
    { '2026-12-20.md': `## Done\n- Покрасить забор ➕ 2026-12-01 ✅ 2026-12-19\n` });
  const b = vault(w.dir, 'b', done('покрасить забор', '2026-12-19'));
  const warnings = [];
  assert.deepEqual([...closedTasks([a, b], warnings)].sort(), [['2026-12-19', 2], ['2026-12-20', 1]], 'два вольта - две задачи');
  assert.deepEqual(warnings, []);
}));

test('closed tasks: open, nested and dateless lines are not tasks', () => withWorld((w) => {
  const a = vault(w.dir, 'a', [
    '- [ ] открытая ✅ 2026-12-19', '- [-] отменённая ✅ 2026-12-19', '  - [x] вложенная ✅ 2026-12-19', '\t- вложенная табом ✅ 2026-12-19',
    '- без даты ✅', 'Баланс потока: пять дел (✅ 17-23.12)', '- Баланс потока: пять дел (✅ 17-23.12)', 'абзац ✅ 2026-12-19',
    '- [x] без галочки 2026-12-19', '- просто пункт ✅ 2026-12-19', '- [[заметка]] прочитана ✅ 2026-12-19', '',
  ].join('\r\n'));
  assert.deepEqual([...closedTasks([a], [])], [['2026-12-19', 2]]);
}));

test('closed tasks: text after the date tells tasks apart', () => withWorld((w) => {
  const a = vault(w.dir, 'a', '- [x] выкатить ✅ 2026-12-19 прод\n- [x] выкатить ✅ 2026-12-19 стенд\n',
    { 'r.md': '- выкатить ➕ 2026-12-01 ✅ 2026-12-19 прод\n' });
  assert.deepEqual([...closedTasks([a], [])], [['2026-12-19', 2]]);
}));

test('closed tasks: a longer number is not a date', () => withWorld((w) => {
  assert.deepEqual([...closedTasks([vault(w.dir, 'a', '- [x] кривая ✅ 2026-12-190\n')], [])], []);
}));

test('per task is a ratio of sums', () => withWorld(async (w) => {
  const deps = fakes({
    '2026-12-19': { stas: 10, ok: 4, work: 3600, wait: [600, 0, 0], usd: 0.1 },
    '2026-12-20': { stas: 0, work: 32400, wait: [0, 1200, 1800], usd: 0.2 },
  });
  const nine = Array.from({ length: 9 }, (_, i) => done(`задача ${i}`, '2026-12-20')).join('');
  deps.vaults = [vault(w.dir, 'a', done('одна', '2026-12-19') + nine + done('вне периода', '2026-12-18'))];
  const r = await run(w, deps);
  assert.equal(r.code, 0);
  assert.deepEqual(r.total, {
    tasks_closed: 10, stas: 10, stas_ok: 4, work_sum_s: 36000, wait_s: 3600, usd: 0.3,
    per_task: { stas: 1, stas_ok: 0.4, work_sum_s: 3600, wait_s: 360, usd: 0.03 },
  });
  assert.deepEqual(r.days.map((d) => [d.day, d.tasks_closed, d.stas, d.wait_s, d.per_task.stas]),
    [['2026-12-19', 1, 10, 600, 10], ['2026-12-20', 9, 0, 3000, 0]]);
  assert.deepEqual([r.since, r.until, r.by], ['2026-12-19', '2026-12-21', null]);
  assert.match(r.text, /^10 tasks closed in \[2026-12-19, 2026-12-21\); per task: Stas 1\.0, ok 0\.4, agents 1\.0h, waiting 0\.1h, \$0\.03$/);
  for (const name of ['decisions', 'durations', 'spend']) assert.deepEqual(deps.calls[name], { ...PERIOD, by: 'day' }, name);
}));

test('default period: 7 days ending today, the same since goes to every report', () => withWorld(async (w) => {
  const deps = fakes({});
  deps.vaults = [vault(w.dir, 'a', '')];
  const r = await run(w, deps, {});
  assert.deepEqual([r.since, r.until, r.days.length, r.days[0].day, r.days.at(-1).day], ['2026-12-15', null, 7, '2026-12-15', '2026-12-21']);
  for (const name of ['decisions', 'durations', 'spend']) assert.deepEqual(deps.calls[name], { since: '2026-12-15', by: 'day' }, name);
}));

test('no closed tasks: per_task null, "-" in the table', () => withWorld(async (w) => {
  const deps = fakes({ '2026-12-19': { stas: 3, ok: 1, work: 7200, usd: 5 } });
  deps.vaults = [vault(w.dir, 'a', '')];
  const r = await run(w, deps, { ...PERIOD, by: 'day' });
  assert.deepEqual(r.total.per_task, { stas: null, stas_ok: null, work_sum_s: null, wait_s: null, usd: null });
  assert.equal(r.days[0].per_task.stas, null);
  const [head, cols, first, , total] = r.text.split('\n');
  assert.equal(head, '0 tasks closed in [2026-12-19, 2026-12-21); per task: Stas -, ok -, agents -, waiting -, -');
  assert.deepEqual(cols.split(/\s+/), ['day', 'closed', 'stas', 'ok', 'agents', 'wait', '$', 'stas/t', 'ok/t', 'agents/t', 'wait/t', '$/t']);
  assert.deepEqual(first.split(/\s+/), ['2026-12-19', '0', '3', '1', '2.0h', '0.0h', '$5.00', '-', '-', '-', '-', '-']);
  assert.match(total, /^total\s+0\s+3\s+1\s/);
}));

// durations разбирает транскрипты синхронно: рядом с ним запросы spend к Loki выходят за таймаут, денег нет.
test('spend is finished before durations starts', () => withWorld(async (w) => {
  const deps = fakes({ '2026-12-19': { usd: 1 } });
  deps.vaults = [vault(w.dir, 'a', '')];
  const { spend, durations } = deps;
  let spent = false;
  deps.spend = async (...a) => { await new Promise((r) => setTimeout(r, 20)); spent = true; return spend(...a); };
  deps.durations = async (...a) => { assert.equal(spent, true, 'durations started while spend was still reading'); return durations(...a); };
  assert.equal((await run(w, deps)).total.usd, 1);
}));

test('loki down: usd null, the rest is counted', () => withWorld(async (w) => {
  const deps = fakes({ '2026-12-19': { stas: 2, work: 3600 } }, { usdDown: true });
  deps.vaults = [vault(w.dir, 'a', done('одна', '2026-12-19'))];
  const r = await run(w, deps, { ...PERIOD, by: 'day' });
  assert.equal(r.code, 0);
  assert.deepEqual([r.total.usd, r.total.per_task.usd, r.days[0].usd, r.total.stas, r.total.per_task.stas], [null, null, null, 2, 2]);
  assert.deepEqual(r.warnings, ['loki unavailable: refused']);
  assert.match(r.text, /agents 1\.0h, waiting 0\.0h, -$/m);
}));

test('unreadable vault: a warning that starts with "vault unreadable"', () => withWorld(async (w) => {
  const noTasks = vault(w.dir, 'a', null);
  const noReports = vault(w.dir, 'b', done('одна', '2026-12-19'));
  rmSync(join(noReports.vault, 'Log'), { recursive: true });
  const deps = fakes({});
  deps.vaults = [noTasks, noReports];
  const r = await run(w, deps);
  assert.equal(r.warnings.length, 2, r.warnings.join('\n'));
  for (const x of r.warnings) assert.match(x, /^vault unreadable/);
  assert.equal(r.total.tasks_closed, 1);
}));

test('task texts are not in the output', () => withWorld(async (w) => {
  const deps = fakes({});
  deps.vaults = [vault(w.dir, 'a', done('уникальныйтекст', '2026-12-19'))];
  const r = await run(w, deps, { ...PERIOD, by: 'day' });
  assert.equal(r.total.tasks_closed, 1);
  assert.doesNotMatch(JSON.stringify(r), /уникальныйтекст/i);
}));

test('refusals: --by project, --file, an extra argument', () => withWorld(async (w) => {
  for (const [args, opts] of [[[], { by: 'project' }], [[], { file: 'x' }], [['extra'], {}], [[], { 'cap-wait': '5' }], [[], { since: '2026-13-01' }]]) {
    const r = await tasksReport(args, opts, w.env, fakes({}));
    assert.equal(r.code, 1, JSON.stringify([args, opts]));
  }
}));

// Без подмен: команда зарегистрирована и читает ответы настоящих отчётов.
test('stats tasks: CLI over the live reports', () => withWorld((w) => {
  const a = vault(w.dir, 'a', done('одна', '2026-12-19'));
  mkdirSync(join(w.dir, '.ccfzf', 'decisions'), { recursive: true });
  writeFileSync(join(w.dir, '.ccfzf', 'decisions', 'divergence.jsonl'),
    `${JSON.stringify({ ts: '2026-12-19T13:00:00+01:00', session: 'x', n: 1, kind: 'match' })}\n`);
  const env = { ...w.env, CCFZF_VAULT_DIR: a.vault, CCFZF_LOKI_URL: 'http://127.0.0.1:1' };
  const r = runCli(['stats', 'tasks', '--since', '2026-12-19', '--until', '2026-12-21', '--json'], env);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual([j.total.tasks_closed, j.total.stas, j.total.usd, j.days.length], [1, 1, null, 2]);
  assert.match(r.stderr, /loki unavailable/);
}));
