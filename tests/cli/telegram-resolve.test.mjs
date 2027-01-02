// claude-wt telegram resolve: пикер спрашивает у Telegram настоящих адресатов всех карточек ответа одним вызовом.
// telegram-assistant подставной (telegram-world.mjs).
import './bus-guard.mjs';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { CHAT, TITLE, telegramWorld } from './telegram-world.mjs';
import { RESOLVE_MS } from '../../cli/lib/commands/telegram-resolve.mjs';

let e;
let env;
let plan;
let connect;
let run;
let calls;

beforeEach(() => {
  ({
    e, env, plan, connect, run, calls,
  } = telegramWorld());
});
afterEach(() => e.cleanup());

const chat = (over = {}) => ({
  chat_id: 555, kind: 'user', title: 'Анна Тестова', username: 'login', participants_count: null, ...over,
});
const message = (over = {}) => ({
  id: 12345, date: '2026-12-23T14:05:00+00:00', author: 'Анна', text: 'когда будет готово?', media: null,
  topic_id: null, ...over,
});
const found = (c = {}, m = null) => ({ ok: true, chat: chat(c), message: m && message(m) });
const OWN = { chat_id: 1234567890, kind: 'supergroup' }; // CHAT без метки -100, как отдаёт lookup
const answers = (...items) => plan({ lookup: { stdout: { items } } });
const item = (over = {}) => ({
  to: '@login', reply: null, topic: null, ...over,
});
const resolve = (items, opts) => run('resolve', { v: 1, items }, opts);
const asked = (i = 0) => JSON.parse(calls()[i].stdin);
const errors = (r) => r.json.items.map((x) => x.error ?? 'ok');
const outcome = (r) => [r.code, r.json?.error];

test('один вызов на весь список, ответы в том же порядке, точный вид пункта', async () => {
  answers(
    found(),
    found({
      chat_id: 777, kind: 'supergroup', title: 'Проект', username: null, participants_count: 34,
    }, { id: 12 }),
  );
  const r = await resolve([item(), item({ to: '777', reply: 12 })]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trimEnd().split('\n').length, 1);
  assert.deepEqual(r.json, {
    ok: true,
    items: [
      {
        ok: true, chatId: 555, topic: null, title: 'Анна Тестова', username: 'login', kind: 'user', members: null, reply: null,
      },
      {
        ok: true, chatId: 777, topic: null, title: 'Проект', username: null, kind: 'group', members: 34,
        reply: { id: 12, author: 'Анна', date: '2026-12-23T14:05:00+00:00', text: 'когда будет готово?' },
      },
    ],
  });
  const [call, ...rest] = calls();
  assert.equal(rest.length, 0);
  assert.deepEqual(call.argv, ['messages', 'lookup']);
  assert.deepEqual(asked(), [{ entity: '@login', message_id: null }, { entity: '777', message_id: 12 }]);
  assert.equal(call.cwd, e.home);
});

test('виды чата: basic_group и supergroup - group, остальные как есть', async () => {
  const kinds = ['user', 'bot', 'basic_group', 'supergroup', 'channel'];
  answers(...kinds.map((kind) => found({ kind })));
  const r = await resolve(kinds.map(() => item()));
  assert.deepEqual(r.json.items.map((x) => x.kind), ['user', 'bot', 'group', 'group', 'channel']);
});

test('title и author очищены, медиа без текста - пустой text', async () => {
  answers(found({ title: 'Анна\n\u2028Тестова' }, { author: 'Ан\u0007на\n', text: '', media: 'photo' }));
  const r = await resolve([item({ reply: 12345 })]);
  const [x] = r.json.items;
  assert.doesNotMatch(x.title + x.reply.author, /[\u0000-\u001f\u2028]/);
  assert.match(x.title, /^Анна +Тестова$/);
  assert.equal(x.reply.text, '');
});

test('to: null - чат подписки в его форме id, а топик - подписки', async () => {
  connect({ sub: { topic: 7 } });
  answers(found({ chat_id: 1234567890, kind: 'supergroup', title: TITLE, username: null }), found());
  const r = await resolve([item({ to: null }), item()]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(asked(), [{ entity: String(CHAT), message_id: null }, { entity: '@login', message_id: null }]);
  assert.deepEqual([r.json.items[0].chatId, r.json.items[0].topic], [CHAT, 7]);
  assert.deepEqual([r.json.items[1].chatId, r.json.items[1].topic], [555, null]);
});

test('to: null без подписки - not-connected только у этого пункта, его не спрашивают', async () => {
  answers(found());
  const r = await resolve([item({ to: null }), item()]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(errors(r), ['not-connected', 'ok']);
  assert.ok(r.json.items[0].why);
  assert.deepEqual(asked(), [{ entity: '@login', message_id: null }]);
});

test('все пункты без подписки - telegram-assistant не вызван', async () => {
  const r = await resolve([item({ to: null })]);
  assert.deepEqual(errors(r), ['not-connected']);
  assert.deepEqual(calls(), []);
});

test('ошибки пункта: message_not_found - reply-gone, not_found - not-found, denied и failed как есть', async () => {
  const no = (error) => ({ ok: false, error, why: `why ${error}` });
  answers(no('message_not_found'), no('not_found'), no('denied'), no('failed'), found());
  const r = await resolve([item({ reply: 1 }), item(), item(), item(), item()]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(errors(r), ['reply-gone', 'not-found', 'denied', 'failed', 'ok']);
  assert.deepEqual(r.json.items[0], { ok: false, error: 'reply-gone', why: 'why message_not_found' });
});

test('топик: не задан - берётся у сообщения; задан тот же - он; другой - wrong-topic', async () => {
  answers(
    found({}, { topic_id: 12 }), found({}, { topic_id: 12 }), found({}, { topic_id: 12 }), found({}, {}), found(),
  );
  const r = await resolve([
    item({ reply: 12345 }), item({ reply: 12345, topic: 12 }), item({ reply: 12345, topic: 7 }),
    item({ reply: 12345, topic: 7 }), item({ topic: 7 }),
  ]);
  assert.deepEqual(r.json.items.map((x) => x.error ?? x.topic), [12, 12, 'wrong-topic', 'wrong-topic', 7]);
});

test('топик подписки против reply: без to сообщение из другого топика - wrong-topic; весь форум - топик сообщения', async () => {
  connect({ sub: { topic: 7 } });
  answers(found(OWN, { topic_id: 12 }));
  assert.deepEqual(errors(await resolve([item({ to: null, reply: 12345 })])), ['wrong-topic']);
  // Топик карточки против топика подписки: send такую пару отверг бы, значит и отдавать её нельзя.
  answers(found(OWN));
  assert.deepEqual(errors(await resolve([item({ to: null, topic: 12 })])), ['wrong-topic']);
  connect();
  answers(found(OWN, { topic_id: 12 }));
  const r = await resolve([item({ to: null, reply: 12345 })]);
  assert.deepEqual([r.json.items[0].chatId, r.json.items[0].topic], [CHAT, 12]);
});

test('ответ без спрошенного сообщения или с другим - failed, а не отправка без reply', async () => {
  answers(found(), found({}, { id: 1 }), { ok: true }, { ok: true, chat: chat({ kind: 'secret' }) }, null);
  const r = await resolve([item({ reply: 12345 }), item({ reply: 12345 }), item(), item(), item()]);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(errors(r), ['failed', 'failed', 'failed', 'failed', 'failed']);
});

test('lookup по числу вернул другой чат - failed: имя и цитата чужие', async () => {
  connect();
  answers(found({ chat_id: 999 }), found({ chat_id: 999 }, {}), found({ chat_id: 999 }), found({ chat_id: 555 }));
  const r = await resolve([item({ to: null }), item({ to: '555', reply: 12345 }), item(), item({ to: '-555' })]);
  assert.deepEqual(errors(r), ['failed', 'failed', 'ok', 'ok']);
});

test('без имени чата карточки нет; незнакомое имя ошибки - failed', async () => {
  answers(found({ title: '' }), found({ title: ' \n ' }), found({ title: null }), { ok: false, error: 'constructor' });
  const r = await resolve([item(), item(), item(), item()]);
  assert.deepEqual(errors(r), ['failed', 'failed', 'failed', 'failed']);
});

test('session locked: до 3 повторов с паузой 1 с, потом busy', async () => {
  const locked = { code: 1, stderr: "session locked: Telegram session 'x' is already locked by another process" };
  plan({ lookup: [locked, locked, locked, { stdout: { items: [found()] } }] });
  let t0 = Date.now();
  const r = await resolve([item()]);
  assert.deepEqual(errors(r), ['ok'], r.stdout);
  assert.equal(calls().length, 4);
  assert.ok(Date.now() - t0 >= 3000, 'паузы между повторами');
  plan({ lookup: locked });
  t0 = Date.now();
  const busy = await resolve([item()]);
  assert.deepEqual(outcome(busy), [1, 'busy']);
  assert.match(busy.json.why, /session locked/);
  assert.equal(calls().length, 8);
});

test('flood, старый telegram-assistant, кривой ответ, прочий сбой - код 1, без повторов', async () => {
  for (const [lookup, error] of [
    [{ code: 1, stderr: 'messages lookup failed: A wait of 30 seconds is required' }, 'flood'],
    [{ code: 1, stderr: 'messages lookup rate-limited by Telegram: x. Retry after 30s' }, 'flood'],
    [{ code: 2, stderr: "Usage: telegram-assistant messages\nError: No such command 'lookup'." }, 'usage'],
    [{ code: 1, stderr: 'messages lookup failed: connection reset' }, 'failed'],
    [{ stdout: 'не json' }, 'failed'],
    [{ stdout: { items: [] } }, 'failed'],
    [{ stdout: { items: [found(), found()] } }, 'failed'],
  ]) {
    const before = calls().length;
    plan({ lookup });
    const r = await resolve([item()]);
    assert.deepEqual(outcome(r), [1, error], JSON.stringify(lookup));
    assert.equal(r.json.ok, false);
    assert.ok(r.json.why);
    assert.equal(calls().length, before + 1);
  }
  const gone = await resolve([item()], { vars: { TELEGRAM_ASSISTANT_BIN: join(e.home, 'нет') } });
  assert.deepEqual(outcome(gone), [1, 'usage']);
  assert.match(gone.json.why, /not found/);
});

test('потолок команды 30 с, повторы в него входят', async () => {
  assert.equal(RESOLVE_MS, 30000);
  plan({ lookup: { hang: true } });
  const t0 = Date.now();
  const r = await resolve([item()], { vars: { TELEGRAM_RESOLVE_TIMEOUT_MS: '1500' } });
  assert.deepEqual(outcome(r), [1, 'failed']);
  assert.match(r.json.why, /timeout/);
  assert.ok(Date.now() - t0 < 10000);
});

test('usage: кривые id, stdin и флаги - команда не вызвана', async () => {
  const bad = [
    'не json', 'null', { v: 2, items: [item()] }, { v: 1 }, { v: 1, items: [] }, { v: 1, items: Array(21).fill(item()) },
    { v: 1, items: [null] }, { v: 1, items: ['@login'] }, { v: 1, items: [true] }, { v: 1, items: [[]] },
    { v: 1, items: [item({ to: '' })] }, { v: 1, items: [item({ to: 555 })] },
    { v: 1, items: [item({ reply: 0 })] }, { v: 1, items: [item({ reply: '12' })] }, { v: 1, items: [item({ topic: -1 })] },
  ];
  for (const input of bad) assert.deepEqual(outcome(await run('resolve', input)), [1, 'usage'], JSON.stringify(input).slice(0, 80));
  assert.deepEqual(outcome(await resolve([item()], { session: 'x' })), [1, 'usage']);
  assert.deepEqual(outcome(await resolve([item()], { args: ['--force'] })), [1, 'usage']);
  assert.deepEqual(outcome(await resolve([item()], { args: ['--check'] })), [1, 'usage']);
  assert.deepEqual(calls(), []);
  answers(...Array(20).fill(found()));
  assert.equal((await resolve(Array(20).fill({ to: '@login' }), { session: randomUUID(), vars: env })).code, 0);
});
