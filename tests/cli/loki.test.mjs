// Клиент Loki: разбор ответа, ошибки, полуоткрытый период, сегменты по суткам, лимит серий, сутки перехода.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { costBySession, dayKey, daySegments, dayStartMs, lokiUrl } from '../../cli/lib/loki.mjs';
import { fakeLoki } from './loki-fake.mjs';

const URL_ = 'http://loki.test';
const mid = (key) => dayStartMs(key);
const run = (fake, from, to, extra = {}) => costBySession({ url: URL_, fromMs: from, toMs: to, fetchImpl: fake.fetchImpl, ...extra });

test('lokiUrl: по умолчанию 127.0.0.1:33100, CCFZF_LOKI_URL переопределяет, хвостовой / убирается', () => {
  assert.equal(lokiUrl({}), 'http://127.0.0.1:33100');
  assert.equal(lokiUrl({ CCFZF_LOKI_URL: 'http://x:1/' }), 'http://x:1');
  assert.equal(lokiUrl({ CCFZF_LOKI_URL: '' }), 'http://127.0.0.1:33100');
});

test('costBySession: vector разобран в rows и byId; запрос - sum by (session_id, project, model) по api_request', async () => {
  const day = mid('2026-12-05');
  const fake = fakeLoki([
    { at: day + 1000, session: 'a', usd: 1.5, project: 'p1', model: 'claude-opus-5-5' },
    { at: day + 2000, session: 'a', usd: 0.25, project: 'p1', model: 'claude-opus-5-5' },
    { at: day + 3000, session: 'b', usd: 2, project: 'p2', model: 'claude-haiku-5-5' },
  ]);
  const r = await run(fake, day, mid('2026-12-06'));
  assert.equal(r.ok, true);
  assert.deepEqual(r.rows.map((x) => [x.sessionId, x.project, x.model, x.usd]), [
    ['b', 'p2', 'claude-haiku-5-5', 2], ['a', 'p1', 'claude-opus-5-5', 1.75]]);
  assert.equal(r.byId.get('a'), 1.75);
  assert.equal(r.total, 3.75);
  const q = fake.calls[0].searchParams.get('query');
  assert.match(q, /^sum by \(session_id, project, model\) \(sum_over_time\(\{service_name="claude-code"\} \| event_name="api_request" \| unwrap cost_usd \[\d+ms\]\)\)$/);
  assert.equal(fake.calls[0].pathname, '/loki/api/v1/query');
});

test('costBySession: одна сессия с двумя моделями - две строки, сумма моделей = сумма сессии = итог', async () => {
  const day = mid('2026-12-05');
  const fake = fakeLoki([
    { at: day + 1, session: 's', usd: 3, model: 'claude-opus-5-5' },
    { at: day + 2, session: 's', usd: 0.5, model: 'claude-haiku-5-5' },
  ]);
  const r = await run(fake, day, day + 3600000);
  assert.equal(r.rows.length, 2);
  assert.equal(r.rows.reduce((s, x) => s + x.usd, 0), 3.5);
  assert.equal(r.byId.get('s'), 3.5);
  assert.equal(r.total, 3.5);
});

test('costBySession: HTTP 500, отказ соединения и таймаут - ok: false с текстом, без исключения', async () => {
  const day = mid('2026-12-05');
  const r500 = await run(fakeLoki([], { fail: () => new Response('boom', { status: 500 }) }), day, day + 1000);
  assert.equal(r500.ok, false);
  assert.match(r500.error, /HTTP 500: boom/);
  const refused = await costBySession({
    url: URL_, fromMs: day, toMs: day + 1000,
    fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); },
  });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /fetch failed \(ECONNREFUSED\)/);
  const slow = await costBySession({
    url: URL_, fromMs: day, toMs: day + 1000, timeoutMs: 20,
    fetchImpl: (u, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))),
  });
  assert.equal(slow.ok, false);
  assert.match(slow.error, /timeout after 20 ms/);
  const junk = await run(fakeLoki([], { fail: () => new Response('<html>', { status: 200 }) }), day, day + 1000);
  assert.equal(junk.ok, false);
  assert.match(junk.error, /bad JSON/);
});

test('период [from, to): событие ровно на from входит, ровно на to - нет, на полуночи стыка - один раз', async () => {
  const d1 = mid('2026-12-04');
  const d2 = mid('2026-12-05');
  const d3 = mid('2026-12-06');
  const d4 = mid('2026-12-07');
  const fake = fakeLoki([
    { at: d1 - 1, session: 'before', usd: 100 },
    { at: d1, session: 'from', usd: 1 },
    { at: d2 - 1, session: 'end-d1', usd: 2 },
    { at: d2, session: 'seam', usd: 4 },
    { at: d3, session: 'seam2', usd: 8 },
    { at: d4 - 1, session: 'last', usd: 16 },
    { at: d4, session: 'until', usd: 200 },
  ]);
  const r = await run(fake, d1, d4);
  assert.deepEqual([...r.byId.keys()].sort(), ['end-d1', 'from', 'last', 'seam', 'seam2']);
  assert.equal(r.total, 31);
  assert.equal(fake.calls.length, 3, 'по запросу на сутки');
  assert.deepEqual([...r.byDay.keys()], ['2026-12-04', '2026-12-05', '2026-12-06']);
  assert.deepEqual(r.byDay.get('2026-12-05').map((x) => x.sessionId).sort(), ['seam']);
});

test('период не на границе суток: обрезанные первый и последний сегменты, наносекунда до to входит', async () => {
  const from = mid('2026-12-05') + 10 * 3600000;
  const to = mid('2026-12-06') + 3600000;
  const fake = fakeLoki([
    { at: from - 1, session: 'x', usd: 1 },
    { at: BigInt(to) * 1000000n - 1n, session: 'edge', usd: 2 },
    { at: to, session: 'out', usd: 4 },
    { at: from, session: 'in', usd: 8 },
  ]);
  const r = await run(fake, from, to);
  assert.deepEqual([...r.byId.keys()].sort(), ['edge', 'in']);
});

test('сутки перехода на летнее время: 23 и 25 часов, полночь по Europe/Belgrade, без потерь на стыках', async () => {
  const segs = daySegments(mid('2026-03-28'), mid('2026-03-31'));
  assert.deepEqual(segs.map((s) => (s.toMs - s.fromMs) / 3600000), [24, 23, 24]);
  const autumn = daySegments(mid('2026-10-24'), mid('2026-10-27'));
  assert.deepEqual(autumn.map((s) => (s.toMs - s.fromMs) / 3600000), [24, 25, 24]);
  assert.equal(dayKey(mid('2026-03-29')), '2026-03-29');
  assert.equal(dayKey(mid('2026-03-29') - 1), '2026-03-28');
  const events = [];
  for (const d of ['2026-03-28', '2026-03-29', '2026-03-30', '2026-03-31']) events.push({ at: mid(d), session: d, usd: 1 }, { at: mid(d) - 1, session: `${d}-1ms`, usd: 1 });
  const fake = fakeLoki(events);
  const r = await run(fake, mid('2026-03-28'), mid('2026-03-31'));
  assert.deepEqual([...r.byId.keys()].sort(), ['2026-03-28', '2026-03-29', '2026-03-29-1ms', '2026-03-30', '2026-03-30-1ms', '2026-03-31-1ms'].sort());
  assert.equal(r.total, 6);
});

test('лимит max-query-series: сегмент делится пополам, сумма полная, лишних потерь нет', async () => {
  const day = mid('2026-12-05');
  const events = [];
  for (let i = 0; i < 8; i++) events.push({ at: day + i * 3 * 3600000 + 60000, session: `s${i}`, usd: 1 });
  const fake = fakeLoki(events, { maxSeries: 3 });
  const r = await run(fake, day, mid('2026-12-06'));
  assert.equal(r.ok, true, r.error);
  assert.equal(r.byId.size, 8);
  assert.equal(r.total, 8);
  assert.ok(fake.calls.length > 1, 'были повторные запросы половинами');
});

test('лимит серий на неделе: каждые сутки - свой запрос, отвергнутые делятся, итог = сумма событий', async () => {
  const start = mid('2026-11-25');
  const events = [];
  let sum = 0;
  for (let d = 0; d < 7; d++) {
    for (let i = 0; i < 5; i++) { events.push({ at: start + d * 86400000 + i * 3600000 + 1, session: `d${d}s${i}`, usd: 0.1 * (i + 1) }); sum += 0.1 * (i + 1); }
  }
  const fake = fakeLoki(events, { maxSeries: 2 });
  const r = await run(fake, start, start + 7 * 86400000);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.byId.size, 35);
  assert.ok(Math.abs(r.total - sum) < 1e-9);
});

test('пустой период и сегмент, который не делится: ok: false', async () => {
  const day = mid('2026-12-05');
  assert.equal((await run(fakeLoki([]), day, day)).ok, false);
  const stuck = fakeLoki([], { fail: () => new Response('maximum number of series (5000) reached for a single query; consider reducing query cardinality', { status: 400 }) });
  const r = await run(stuck, day, day + 2);
  assert.equal(r.ok, false);
  assert.match(r.error, /maximum number of series/);
});

test('costBySession: sessions - фильтр session_id=~ в запросе, чужие сессии не считаются; пустой список - пусто без запроса', async () => {
  const a = '11111111-0000-4000-8000-000000000001';
  const b = '11111111-0000-4000-8000-000000000002';
  const c = '11111111-0000-4000-8000-000000000003';
  const from = Date.parse('2026-12-03T00:00:00+01:00');
  const { fetchImpl, calls } = fakeLoki([
    { at: from + 1000, session: a, usd: 1 }, { at: from + 2000, session: b, usd: 2 }, { at: from + 3000, session: c, usd: 4 },
  ]);
  const r = await costBySession({ url: 'http://loki', fromMs: from, toMs: from + 3600000, fetchImpl, sessions: [a, b] });
  assert.equal(r.ok, true);
  assert.equal(r.total, 3);
  assert.deepEqual([...r.byId.keys()].sort(), [a, b]);
  assert.match(calls[0].searchParams.get('query'), /\| session_id=~"[0-9a-f-]+\|[0-9a-f-]+" \|/);
  const none = await costBySession({ url: 'http://loki', fromMs: from, toMs: from + 3600000, fetchImpl, sessions: [] });
  assert.equal(none.ok, true);
  assert.equal(none.total, 0);
  assert.equal(calls.length, 1);
  const bad = await costBySession({ url: 'http://loki', fromMs: from, toMs: from + 3600000, fetchImpl, sessions: ['x"|.*'] });
  assert.equal(bad.ok, false);
});
