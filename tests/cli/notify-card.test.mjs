// notify-card: карточка на доске и рабочем столе nb через POST /claude-wt/notify-card.
// Менеджер - мок на случайном порту.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mockManager, now, runCliAsync, world } from './helpers.mjs';
import { codexHead, legacyWorld } from './legacy-world.mjs';
import { parseFor } from '../../cli/lib/commands/notify-card.mjs';

const ME = 'eeeeeeee-0000-4000-8000-000000000001';
const PID = 4243;
const ok = () => ({ status: 200, body: { ok: true, shown: true, count: 1 } });

async function setup(t, { reply = ok, name = 'fix-parser', tracker = true } = {}) {
  const m = await mockManager(reply);
  const trackers = tracker
    ? { 'popstas-nb': { host: 'popstas-nb', generated: now(), http: { host: '127.0.0.1', port: m.port }, windows: {}, projects: [{ cwd: '/p', name: 'root' }, { cwd: '/p/web', name: 'webapp' }] } }
    : {};
  const w = world({ trackers, caller: ME });
  t.after(async () => { w.cleanup(); await m.close(); });
  mkdirSync(join(w.dir, '.claude', 'sessions'), { recursive: true });
  writeFileSync(join(w.dir, '.claude', 'sessions', `${PID}.json`), JSON.stringify({ sessionId: ME, cwd: '/p/web/src', ...(name && { name }) }));
  const env = { ...w.env, CLAUDE_PID: String(PID) };
  const run = async (args, { input, env: e = env } = {}) => {
    const r = await runCliAsync(['notify-card', ...args, '--json'], e, input);
    return { ...r, o: r.stdout ? JSON.parse(r.stdout) : null };
  };
  return { m, env, run };
}

test('тело по контракту: срок 30 минут, who - проект ближайшего предка cwd', async (t) => {
  const { m, run } = await setup(t);
  const r = await run(['Нужен nb на 1 мин', '--type', 'alert']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(m.requests, [{ method: 'POST', path: '/claude-wt/notify-card', body: { id: ME, who: 'webapp', type: 'alert', text: 'Нужен nb на 1 мин', ttlMs: 1800000 } }]);
  assert.equal(r.o.shown, true);
  assert.equal(r.o.count, 1);
});

test('--for, --stdin и переводы строк в пробел, ровно 40 знаков', async (t) => {
  const { m, run } = await setup(t);
  assert.equal((await run(['--stdin', '--type', 'success', '--for', '30s'], { input: 'nb больше\r\nне нужен\n' })).status, 0);
  assert.equal((await run(['я'.repeat(40), '--type=busy', '--for=24h'])).status, 0);
  const [a, b] = m.requests.map((q) => q.body);
  assert.deepEqual([a.type, a.text, a.ttlMs], ['success', 'nb больше не нужен', 30000]);
  assert.deepEqual([b.type, b.text.length, b.ttlMs], ['busy', 40, 86400000]);
});

test('parseFor: s, m, h от 1 с до 24 ч, прочее - null', () => {
  assert.deepEqual(['1s', '5m', '1h', '1440m'].map(parseFor), [1000, 300000, 3600000, 86400000]);
  for (const s of ['0s', '2d', '25h', '86401s', '30', '1.5m', '', ' 5m', '-1s']) assert.equal(parseFor(s), null, s);
});

test('--clear шлёт {id, clear: true}, скрытая карточка не выдаётся за видимую', async (t) => {
  const { m, env } = await setup(t, { reply: () => ({ status: 200, body: { ok: true, shown: false, count: 2 } }) });
  const r = await runCliAsync(['notify-card', '--clear'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(m.requests.map((q) => q.body), [{ id: ME, clear: true }]);
  assert.equal(r.stdout, 'card cleared on nb, cards left: 2\n');
  const s = await runCliAsync(['notify-card', 'свободен', '--type', 'success'], env);
  assert.match(s.stdout, /accepted, not the visible card now/);
});

test('плохие аргументы - код 1, запроса нет', async (t) => {
  const { m, run } = await setup(t);
  for (const [args, want] of [
    [['текст'], /--type/],
    [['текст', '--type', 'info'], /--type/],
    [['текст', '--type', 'alert', '--for', '0s'], /bad --for/],
    [['текст', '--type', 'alert', '--for', '2d'], /bad --for/],
    [['я'.repeat(41), '--type', 'alert'], /41 chars.*40/],
    [['--type', 'alert'], /nothing to/],
    [['a', '--stdin', '--type', 'alert'], /one way/],
    [['текст', '--clear'], /--clear takes no/],
    [['--clear', '--type', 'alert'], /--clear takes no/],
    [['--clear', '--for', '5m'], /--clear takes no/],
    [['--clear', '--stdin'], /--clear takes no/],
    [['текст', '--type', 'alert', '--machine', 'box-a'], /popstas-nb only/],
  ]) {
    const r = await run(args);
    assert.equal(r.status, 1, `${args}: ${r.stdout}`);
    assert.match(r.o.error, want);
  }
  assert.deepEqual(m.requests, []);
});

test('отказ менеджера: 400 с error - как есть, 404 - старый менеджер', async (t) => {
  let res = { status: 400, body: { error: 'bad card' } };
  const { run } = await setup(t, { reply: () => res });
  const bad = await run(['текст', '--type', 'alert']);
  assert.equal(bad.status, 1);
  assert.equal(bad.o.error, 'bad card');
  res = { status: 404, body: { error: 'Not found' } };
  const old = await run(['--clear']);
  assert.equal(old.status, 1);
  assert.equal(old.o.error, 'manager has no /claude-wt/notify-card (old manager?)');
});

test('сессия не опознана - отказ, запроса нет', async (t) => {
  const { m, env, run } = await setup(t, { name: null });
  const noName = await run(['текст', '--type', 'alert']);
  assert.equal(noName.status, 1);
  assert.match(noName.o.error, /session not identified: no registry name/);
  const { CLAUDE_CODE_SESSION_ID, CLAUDE_PID, ...bare } = env;
  const outside = await run(['--clear'], { env: bare });
  assert.equal(outside.status, 1);
  assert.match(outside.o.error, /session not identified: not inside/);
  assert.deepEqual(m.requests, []);
});

test('без трекера nb: без --url - код 2, с --url - шлёт, who - имя каталога', async (t) => {
  const { m, run } = await setup(t, { tracker: false });
  const no = await run(['текст', '--type', 'alert']);
  assert.equal(no.status, 2, no.stdout);
  assert.match(no.o.error, /no tracker for popstas-nb/);
  const r = await run(['текст', '--type', 'alert', '--url', m.url]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(m.requests[0].body.who, 'src');
});

test('codex на шине: id треда и cwd участника', async (t) => {
  const bus = legacyWorld();
  const m = await mockManager(ok);
  t.after(async () => { bus.cleanup(); await m.close(); });
  const env = codexHead(bus);
  const r = await runCliAsync(['notify-card', 'готово', '--type', 'success', '--url', m.url], env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(m.requests[0].body.id, env.CODEX_THREAD_ID);
  assert.equal(m.requests[0].body.who, 'demo');
});
