// claude-wt stats deploy: очереди и занятость целей выкатки по журналу deploy-queue.jsonl.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runCli } from './helpers.mjs';
import { TEST_TMP } from './tmp.mjs';
import { deployReport } from '../../cli/lib/deploy-stats.mjs';

const id = (n) => `77777777-0000-4000-8000-${String(n).padStart(12, '0')}`;
const H = id(1); // head задачи
const E = id(2); // его исполнитель
const X = id(3); // держатель
const Y = id(4); // второй держатель
const MINI = 'minipc:ccfzf-picker';
const NB = 'nb:ccfzf-picker';
const RUST = 'pc-virt:rust';
const at = (hm, day = 10) => `2026-12-${day}T${hm}:00.000Z`;
const NOW = Date.parse('2026-12-12T12:00:00Z');
const min = (s) => Math.round(s / 60);

let seq = 0;
const peer = (t) => ({ type: 'user', uuid: `s-${seq++}`, timestamp: t, cwd: '/work/home', entrypoint: 'cli', isMeta: true, origin: { kind: 'peer' }, message: { role: 'user', content: 'Another Claude session sent a message:\nx' } });
const say = (t) => ({ type: 'assistant', uuid: `s-${seq++}`, timestamp: t, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } });
const turn = (a, b) => [peer(a), say(b), { type: 'system', subtype: 'turn_duration', uuid: `s-${seq++}`, timestamp: b }];

const ev = (event, target, sessionId, name, t, extra = {}) => ({ at: t, event, target, sessionId, name, ...extra });
const wait = (sid, name, target, from, to) => [
  ev('queued', target, sid, name, from, { branch: 'b', pr: null, holder: null }),
  ev('left', target, sid, name, to, { queuedAt: from, outcome: 'claimed' }),
];
const held = (sid, name, target, from, to, how = 'released') => [
  ev('claimed', target, sid, name, from, { branch: 'b', pr: null }),
  ...(to ? [ev('released', target, sid, name, to, { since: from, how })] : []),
];

function world(t) {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-stats-deploy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agents = join(dir, 'agents.json');
  const claude = join(dir, 'claude');
  writeFileSync(agents, '[]');
  writeFileSync(claude, `#!/bin/sh\ncat '${agents}'\n`);
  chmodSync(claude, 0o755);
  const env = {
    HOME: dir, CCFZF_CHILDREN_DIR: join(dir, 'children'), CCFZF_HEADS_DIR: join(dir, 'heads'), CCFZF_VAULT_DIR: join(dir, 'vault'),
    CCFZF_SLEEP_LOG: join(dir, 'sleep.jsonl'), CCFZF_DEPLOY_DIR: join(dir, 'deploy'), CCFZF_WORKTREES_FILE: join(dir, 'wt.json'),
    CLAUDE_WT_STATE_DIR: join(dir, 'state'), CCFZF_BUS_DIR: join(dir, 'bus'), CLAUDE_BIN: claude, CCFZF_BIN: '/nonexistent/ccfzf',
  };
  for (const d of ['children', 'heads', 'vault', 'deploy', '.ccfzf/stats']) mkdirSync(join(dir, d), { recursive: true });
  const lines = (rel, rows) => {
    const file = join(dir, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  };
  const w = {
    dir, env,
    session: (sid, rows) => lines(`.claude/projects/-work/${sid}.jsonl`, rows),
    child: (sid, headId) => writeFileSync(join(dir, 'children', `${sid}.json`), JSON.stringify({ sessionId: sid, name: '.x-impl', headId, createdAt: 1 })),
    journal: (rows) => lines('.ccfzf/stats/deploy-queue.jsonl', rows),
    claim: (target, rec) => writeFileSync(join(env.CCFZF_DEPLOY_DIR, `${target}.json`), JSON.stringify({ target, ...rec })),
    agents: (list) => writeFileSync(agents, JSON.stringify(list)),
    run: async (opts = {}) => {
      const r = await deployReport([], { since: '2026-12-10', until: '2026-12-13', ...opts }, env,
        { now: NOW, readState: () => ({ sessions: [], projects: [] }), readAgents: () => [], readHidden: () => new Set(), gh: async () => ({ ok: false }) });
      assert.equal(r.code, 0, r.error);
      return r;
    },
  };
  return w;
}
const row = (r, key) => r.groups.find((g) => g.key === key);

// H (+исполнитель E) ждёт mini, пока её держит X, потом Y; E ждёт nb внахлёст; rust - отдельно.
function scene(w) {
  w.session(H, [{ type: 'custom-title', customTitle: 'x-head' }, ...turn(at('09:55'), at('09:56')), ...turn(at('11:00'), at('11:01'))]);
  w.session(E, turn(at('10:30'), at('10:40')));
  w.child(E, H);
  w.journal([
    ...held(X, '.holder-x', MINI, at('10:00'), at('10:20')),
    ...held(Y, '.holder-y', MINI, at('10:20'), at('10:50')),
    ...held(H, 'x-head', MINI, at('10:50'), at('10:55')),
    ...wait(H, 'x-head', MINI, at('10:00'), at('10:50')),
    ...wait(E, '.x-impl', NB, at('10:10'), at('10:25')),
    ...wait(H, 'x-head', RUST, at('10:56'), at('10:59')),
    ev('refused', MINI, E, '.x-impl', at('10:05'), { holder: null }),
    ...held(X, '.holder-x', NB, at('10:00'), at('10:30')),
  ]);
}

test('по целям: ожидания, отказы, очередь, потерянное, медиана, занятость, держатели', async (t) => {
  const w = world(t);
  scene(w);
  const r = await w.run({ json: true });
  const m = row(r, MINI);
  assert.deepEqual([m.waits, m.refused, min(m.queue_s), min(m.median_s), min(m.max_s), min(m.busy_s)], [1, 1, 50, 50, 50, 55]);
  // 50 минут очереди H минус 10 минут работы E.
  assert.equal(min(m.lost_s), 40);
  assert.deepEqual(m.holders.map((h) => [h.name, min(h.blocked_s)]), [['.holder-y', 30], ['.holder-x', 20]]);
  const n = row(r, NB);
  assert.deepEqual([n.waits, min(n.queue_s), min(n.lost_s), min(n.busy_s)], [1, 15, 15, 30]);
  assert.equal(row(r, RUST), undefined, 'rust - не строка целей');
  assert.deepEqual([r.rust.waits, min(r.rust.queue_s)], [1, 3]);
  // Итог - без двойного счёта и без rust: 10:00-10:50 без 10:30-10:40.
  assert.deepEqual([r.total.waits, min(r.total.queue_s), min(r.total.lost_s), min(r.total.busy_s)], [2, 65, 40, 85]);
  assert.match(r.text, /top holders/);
  assert.match(r.text, /\.holder-y 30m, \.holder-x 20m/);
  assert.match(r.text, /pc-virt:rust/);
});

test('--by holder, task, day', async (t) => {
  const w = world(t);
  scene(w);
  const holder = await w.run({ by: 'holder', json: true });
  assert.deepEqual(holder.groups.map((g) => [g.key, min(g.queue_s), g.waits]), [['.holder-x', 35, 2], ['.holder-y', 30, 1]]);
  const task = await w.run({ by: 'task', json: true });
  assert.deepEqual(task.groups.map((g) => [g.key, g.waits, g.refused, min(g.queue_s), min(g.lost_s)]), [['x-head', 2, 1, 65, 40]]);
  const day = await w.run({ by: 'day', json: true });
  assert.deepEqual(day.groups.map((g) => [g.key, g.waits, min(g.queue_s), min(g.lost_s), min(g.busy_s)]), [['2026-12-10', 2, 65, 40, 85]]);
  assert.equal((await deployReport([], { by: 'week' }, w.env)).code, 1);
});

test('--by task: отказы без ожиданий - тоже на задачу, а не на ребёнка', async (t) => {
  const w = world(t);
  w.session(H, [{ type: 'custom-title', customTitle: 'x-head' }, ...turn(at('09:55'), at('09:56'))]);
  w.session(E, turn(at('10:00'), at('10:10')));
  w.child(E, H);
  w.journal([ev('refused', MINI, E, '.x-impl', at('10:05'), { holder: null }), ev('refused', NB, H, 'x-head', at('10:06'), { holder: null })]);
  const r = await w.run({ by: 'task', json: true });
  assert.deepEqual(r.groups.map((g) => [g.key, g.waits, g.refused]), [['x-head', 0, 2]]);
});

test('дни до журнала: busy и держатели - «-»; история из бэкфилла - только очереди', async (t) => {
  const w = world(t);
  w.journal([
    ...wait(H, 'x-head', MINI, at('10:00'), at('10:30')).map((r) => ({ ...r, backfill: true })),
    ...held(X, '.holder-x', MINI, at('10:00', 11), at('10:20', 11)),
  ]);
  const r = await w.run({ by: 'day', json: true });
  assert.deepEqual(r.groups.map((g) => [g.key, g.waits, g.busy_s == null ? null : min(g.busy_s)]), [['2026-12-10', 1, null], ['2026-12-11', 0, 20]]);
  assert.equal((await w.run({ until: '2026-12-11', json: true })).groups[0].busy_s, null);
  assert.match((await w.run({ until: '2026-12-11' })).text, /\s-\s+-$/m);
});

test('захват без released: живой - до сейчас, закрытой сессии - до её последнего хода', async (t) => {
  const w = world(t);
  w.session(X, turn(at('10:00'), at('10:45')));
  w.journal([...held(X, '.holder-x', MINI, at('10:00')), ...held(Y, '.holder-y', NB, at('11:00', 12))]);
  w.claim(MINI, { sessionId: X, name: '.holder-x', branch: 'b', since: at('10:00'), updated: at('10:00') });
  w.claim(NB, { sessionId: Y, name: '.holder-y', branch: 'b', since: at('11:00', 12), updated: at('11:00', 12) });
  w.agents([{ sessionId: Y, name: '.holder-y', pid: 1, cwd: '/w', kind: 'interactive', status: 'idle' }]);
  const r = await w.run({ json: true });
  assert.equal(min(row(r, MINI).busy_s), 45);
  assert.equal(min(row(r, NB).busy_s), 60);
});

test('пустой журнал и CLI', async (t) => {
  const w = world(t);
  const out = runCli(['stats', 'deploy', '--json', '--since', '2026-12-01'], w.env);
  assert.equal(out.status, 0, out.stderr || out.stdout);
  const j = JSON.parse(out.stdout);
  assert.deepEqual([j.total.waits, j.total.queue_s, j.total.lost_s, j.total.busy_s, j.groups], [0, 0, 0, null, []]);
  const text = runCli(['stats', 'deploy'], w.env);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(runCli(['stats', 'deploy', 'x'], w.env).status, 1);
});
