// snapshot list / restore: снимки трекеров с http, восстановление только своих сессий.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCliAsync, world, mockManager, now } from './helpers.mjs';
import { loadState, trackers, CHILDREN, HEADS, HEAD, CHILD1, CHILD2, OTHER } from './fixtures.mjs';

const OWN_SNAP = '2026-01-01T10-00-00'; // HEAD + CHILD1, box-a, created 200
const MIXED_SNAP = '2026-01-01T11-00-00'; // HEAD + OTHER, box-a, created 300
const MAC_SNAP = '2026-01-01T12-00-00'; // box-m без http, created 400

async function cli(args, { reply = () => ({ status: 200, body: { ok: true } }), caller = HEAD, state = loadState(), macHttp = false } = {}) {
  const m = await mockManager(reply);
  const t = trackers(now(), { port: m.port });
  if (macHttp) t['box-m'].http = { port: m.port, host: '127.0.0.1' };
  const w = world({ state, trackers: t, children: CHILDREN, heads: HEADS, caller });
  try {
    const r = await runCliAsync([...args, '--json'], w.env);
    return { ...r, o: r.stdout ? JSON.parse(r.stdout) : null, requests: m.requests };
  } finally {
    w.cleanup();
    await m.close();
  }
}

test('list без снимков мака', async () => {
  const r = await cli(['snapshot', 'list']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.o.snapshots.map((x) => x.id), [MIXED_SNAP, OWN_SNAP], 'свежие сверху, мака нет');
  assert.equal(r.o.snapshots[1].own, true);
  assert.equal(r.o.snapshots[0].own, false);
  assert.deepEqual(r.o.snapshots[1].sessions, [HEAD, CHILD1]);
});

test('мак с http, но openSession: false — его снимков нет и восстановить нельзя', async () => {
  const l = await cli(['snapshot', 'list'], { macHttp: true });
  assert.deepEqual(l.o.snapshots.map((x) => x.id), [MIXED_SNAP, OWN_SNAP]);
  const r = await cli(['snapshot', 'restore', MAC_SNAP], { macHttp: true });
  assert.equal(r.status, 2, r.stdout);
  assert.equal(r.requests.length, 0);
});

test('list работает и без вызывающей сессии', async () => {
  const r = await cli(['snapshot', 'list'], { caller: null });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.snapshots.length, 2);
});

test('last — свежий свой', async () => {
  const r = await cli(['snapshot', 'restore', 'last']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0].path, '/claude-wt/snapshot-restore');
  assert.deepEqual(r.requests[0].body, { id: OWN_SNAP, sessionIds: [HEAD, CHILD1] }, 'не MIXED, хоть он свежее');
});

test('успех — pending и код 0', async () => {
  const r = await cli(['snapshot', 'restore', OWN_SNAP]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.pending, true);
  assert.equal(r.o.id, OWN_SNAP);
  const h = await (async () => {
    const m = await mockManager(() => ({ status: 200, body: { ok: true } }));
    const w = world({ state: loadState(), trackers: trackers(now(), { port: m.port }), children: CHILDREN, heads: HEADS, caller: HEAD });
    try { return await runCliAsync(['snapshot', 'restore', OWN_SNAP], w.env); } finally { w.cleanup(); await m.close(); }
  })();
  assert.match(h.stdout, /accepted, outcome unknown — see tracker log/);
});

test('чужая сессия в снимке — отказ', async () => {
  const r = await cli(['snapshot', 'restore', MIXED_SNAP]);
  assert.equal(r.status, 1);
  assert.match(r.o.error, /not yours/);
  assert.match(r.o.error, new RegExp(OTHER));
  assert.deepEqual(r.o.foreign, [OTHER]);
  assert.equal(r.requests.length, 0);
});

test('--sessions — только названные свои из снимка', async () => {
  const r = await cli(['snapshot', 'restore', MIXED_SNAP, '--sessions', 'demo-head']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.requests[0].body, { id: MIXED_SNAP, sessionIds: [HEAD] });
});

test('--sessions с неоднозначным именем — отказ с candidates', async () => {
  const st = loadState();
  st.sessions.push({ id: 'cccccccc-0000-4000-8000-000000000001', title: 'demo-head', live: false, window: null });
  const r = await cli(['snapshot', 'restore', OWN_SNAP, '--sessions', 'demo-head'], { state: st });
  assert.equal(r.status, 1);
  assert.match(r.o.error, /ambiguous/);
  assert.deepEqual(r.o.candidates.map((c) => c.id).sort(), [HEAD, 'cccccccc-0000-4000-8000-000000000001'].sort());
  assert.equal(r.requests.length, 0);
});

test('--sessions вне снимка — отказ', async () => {
  const r = await cli(['snapshot', 'restore', OWN_SNAP, '--sessions', `${HEAD},${CHILD2}`]);
  assert.equal(r.status, 1);
  assert.match(r.o.error, /not in snapshot/);
  assert.equal(r.requests.length, 0);
});

test('--sessions с чужой — отказ', async () => {
  const r = await cli(['snapshot', 'restore', MIXED_SNAP, '--sessions', `${HEAD},${OTHER}`]);
  assert.equal(r.status, 1);
  assert.match(r.o.error, /not your session/);
  assert.equal(r.requests.length, 0);
});

test('снимок без сессий или с записями без id — отказ, запроса нет', async () => {
  // Пустой sessionIds менеджер читает как «все сессии снимка» — чужие тоже.
  for (const sessions of [[], [{ title: 'someone-else' }]]) {
    const st = loadState();
    st.snapshots.push({ id: 'EMPTY', created: 999, host: 'box-a', sessions });
    const r = await cli(['snapshot', 'restore', 'EMPTY'], { state: st });
    assert.equal(r.status, 1, JSON.stringify(sessions));
    assert.match(r.o.error, /no sessions/);
    assert.equal(r.requests.length, 0);
    const last = await cli(['snapshot', 'restore', 'last'], { state: st });
    assert.notEqual(last.o.id, 'EMPTY', 'last не берёт пустой снимок');
  }
});

test('снимок мака или неизвестный — код 2', async () => {
  for (const id of [MAC_SNAP, 'no-such-snapshot']) {
    const r = await cli(['snapshot', 'restore', id]);
    assert.equal(r.status, 2, id);
    assert.match(r.o.error, /snapshot not found/);
  }
});

test('своих снимков нет — last отказывает кодом 2', async () => {
  const r = await cli(['snapshot', 'restore', 'last'], { caller: CHILD1 });
  assert.equal(r.status, 2);
  assert.match(r.o.error, /no snapshot of your own/);
});

test('без вызывающей сессии restore отказывает', async () => {
  const r = await cli(['snapshot', 'restore', OWN_SNAP], { caller: null });
  assert.equal(r.status, 1);
  assert.match(r.o.error, /CLAUDE_CODE_SESSION_ID/);
  assert.match(r.o.error, /only tree and snapshot list work/);
  assert.equal(r.requests.length, 0);
});

test('throttled restore — код 1', async () => {
  const r = await cli(['snapshot', 'restore', OWN_SNAP], { reply: () => ({ status: 429, body: { ok: false, reason: 'throttled' } }) });
  assert.equal(r.status, 1);
  assert.equal(r.o.error, 'throttled');
});
