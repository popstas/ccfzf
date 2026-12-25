import './bus-guard.mjs';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { legacyWorld, runAsync } from './legacy-world.mjs';
import { detect } from '../../cli/lib/task-status/jev.mjs';
import { saveKey } from '../../cli/lib/task-status/jev-key.mjs';
import { DEFAULTS } from '../../cli/lib/task-status/statuses.mjs';

// Запрос к Jev - только поддельный сервер на 127.0.0.1.

const KEY = 'test-key-0123456789abcdef-WXYZ';
let server;
let url;
let seen;
let reply;
before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ method: req.method, auth: req.headers.authorization, body: JSON.parse(body) });
      if (reply) reply(res);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}/v1/systemone`;
});
after(() => { server.closeAllConnections(); server.close(); });

const send = (status, data, type = 'application/json') => (res) => {
  res.writeHead(status, { 'content-type': type });
  res.end(typeof data === 'string' ? data : JSON.stringify(data));
};
const answer = (choice, probabilities) => send(200, { answers: { status: { choice, probabilities, confidence: 0.1 } }, usage: { input_tokens: 321 } });

let e;
beforeEach(() => {
  e = legacyWorld();
  saveKey(e.env, KEY);
  Object.assign(e.env, { CLAUDE_WT_JEV_URL: url, CLAUDE_WT_JEV_TIMEOUT_MS: '2000' });
  seen = [];
  reply = answer('decide', { working: 0.04, decide: 0.93, run: 0.02, done: 0.01 });
});
afterEach(() => e.cleanup());

const opts = { owner: 'Stas', statuses: DEFAULTS.statuses };

test('тело запроса: model jev-1.16.0, criteria в порядке списка с подставленным owner', async () => {
  const r = await detect(e.env, 'ответ агента', opts);
  assert.equal(seen.length, 1);
  const { method, auth, body } = seen[0];
  assert.equal(method, 'POST');
  assert.equal(auth, `Bearer ${KEY}`);
  assert.equal(body.model, 'jev-1.16.0');
  assert.equal(body.state, 'ответ агента');
  const q = body.questions.status;
  assert.equal(q.type, 'choice');
  assert.match(q.instructions, /^This is the last message .* Stas is the user, the owner of the tasks\. What is the next move on this task\? /);
  assert.deepEqual(Object.keys(q.criteria), DEFAULTS.statuses.map((s) => s.id));
  assert.ok(q.criteria.decide.startsWith('Stas has to answer'));
  assert.ok(!JSON.stringify(q).includes('{owner}'));
  assert.equal(r.id, 'decide');
  assert.equal(r.confidence, 0.93);
  assert.equal(r.tokens, 321);
  assert.ok(r.ms >= 0);
  assert.deepEqual(r.top, [{ id: 'decide', p: 0.93 }, { id: 'working', p: 0.04 }, { id: 'run', p: 0.02 }]);
});

test('маска: "token: abc" и строка из 40 знаков уходят как ***', async () => {
  const long = 'a1B2'.repeat(10);
  await detect(e.env, `token: abc\nПАРОЛЬ = hunter2\nApi-Key:zzz\nхвост ${long} конец`, opts);
  assert.equal(seen[0].body.state, 'token: ***\nПАРОЛЬ = ***\nApi-Key:***\nхвост *** конец');
});

test('401 → key-refused, 429 → limit, HTML с кодом 200 → failed, молчание → timeout; без ключа в ошибке', async () => {
  const cases = [
    [send(401, { error: KEY }), 'key-refused'],
    [send(403, ''), 'key-refused'],
    [send(402, ''), 'limit'],
    [send(429, KEY), 'limit'],
    [send(500, KEY), 'failed'],
    [send(200, `<html>${KEY}</html>`, 'text/html'), 'failed'],
    [send(200, {}), 'failed'],
    [answer('nonsense', { nonsense: 1 }), 'failed'],
    [answer('decide', {}), 'failed'],
    [null, 'timeout'],
  ];
  e.env.CLAUDE_WT_JEV_TIMEOUT_MS = '300';
  for (const [handler, error] of cases) {
    reply = handler;
    await assert.rejects(detect(e.env, 'x', opts), (err) => {
      assert.equal(err.error, error, `${error}: ${err.message}`);
      assert.ok(!`${err.message}${err.stack}`.includes(KEY), err.message);
      return true;
    });
  }
});

test('нет ключа - no-key без запроса; нет связи - failed', async () => {
  await assert.rejects(detect({ ...e.env, HOME: `${e.home}/none` }, 'x', opts), { error: 'no-key' });
  assert.equal(seen.length, 0);
  await assert.rejects(detect({ ...e.env, CLAUDE_WT_JEV_URL: 'http://127.0.0.1:1/' }, 'x', opts), { error: 'failed' });
});

test('jev-key --test: один запрос с ping, ok и ms; отказ - error', async () => {
  const ok = await runAsync(['task', 'jev-key'], ['--test'], e.env);
  assert.equal(ok.code, 0, ok.stdout + ok.stderr);
  assert.equal(ok.json.ok, true);
  assert.ok(ok.json.ms >= 0);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].body.state, 'ping');
  reply = send(401, '');
  const no = await runAsync(['task', 'jev-key'], ['--test'], e.env);
  assert.equal(no.code, 1);
  assert.equal(no.json.error, 'key-refused');
  assert.ok(!(no.stdout + no.stderr).includes(KEY));
});

test('маска: пароль в JSON и Bearer', async () => {
  await detect(e.env, '{"password":"hunter2", \'api_key\': \'zz9\'}\nAuthorization: Bearer abc123def', opts);
  const sent = seen[0].body.state;
  for (const secret of ['hunter2', 'zz9', 'abc123def']) assert.ok(!sent.includes(secret), sent);
});

test('confidence - вероятность выбранного статуса; вне 0..1 - failed', async () => {
  reply = answer('decide', { working: 0.9, decide: 0.05 });
  assert.equal((await detect(e.env, 'x', opts)).confidence, 0.05);
  reply = answer('decide', { decide: 7 });
  await assert.rejects(detect(e.env, 'x', opts), { error: 'failed' });
});
