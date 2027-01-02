// claude-wt telegram send [--check]: пикер отправляет вычитанное сообщение в чат. telegram-assistant подставной
// (telegram-world.mjs).
import './bus-guard.mjs';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { CHAT, TITLE, telegramWorld } from './telegram-world.mjs';
import { CLI } from './helpers.mjs';
import { LOOKUP_MS, SEND_MS } from '../../cli/lib/commands/telegram-send.mjs';

const BARE = 1234567890;

const SENT = {
  telegram_chat_id: BARE, telegram_topic_id: null, telegram_message_id: 555, telegram_message_ids: [555],
  replayed: false, chat_name: TITLE, operation_status: 'completed',
};

let e;
let sid;
let env;
let log;
let stateDir;
let plan;
let connect;
let run;
let calls;

beforeEach(() => {
  ({
    e, sid, env, log, plan, connect, run, calls,
  } = telegramWorld());
  stateDir = env.FAKE_STATE;
  plan({ send: { stdout: SENT } });
  connect();
});
afterEach(() => e.cleanup());

const body = (over = {}) => ({
  v: 1, key: 'k1', block: 0, source: 'src-hash', attempt: 0, chatId: CHAT, topic: null,
  text: 'Договор получил, проверю сегодня', ...over,
});

const send = (input = body(), opts = {}) => run('send', input, opts);

const argOf = (argv, flag) => argv[argv.indexOf(flag) + 1];
const opId = () => argOf(calls().at(-1).argv, '--operation-id');
const tgsent = () => {
  const p = join(stateDir, `${sid}.tgsent`);
  return existsSync(p) ? readFileSync(p, 'utf8') : '';
};
const marks = () => (existsSync(stateDir) ? readdirSync(stateDir).filter((n) => n.startsWith(`${sid}.`) && n.endsWith('.tgsending')) : []);
const marked = () => marks().length > 0;
const outcome = (r) => [r.code, r.json?.error];

test('удача: один ответ, точные аргументы, id дописан в .tgsent, метка стояла и снята', async () => {
  const r = await send();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trimEnd().split('\n').length, 1);
  assert.deepEqual(r.json, { ok: true, messageId: 555, title: TITLE, replayed: false });
  const [call, ...rest] = calls();
  assert.equal(rest.length, 0);
  assert.deepEqual(call.argv.slice(0, -1), [
    'messages', 'send', `--entity=${CHAT}`, '--text=Договор получил, проверю сегодня',
    '--parse-mode', 'plain', '--approved', '--operation-id',
  ]);
  assert.match(call.argv.at(-1), new RegExp(`^cwt-${sid.slice(0, 8)}-[0-9a-f]{16}$`));
  // Свой ./data/config.yml чужой папки не подхватывается.
  assert.equal(call.cwd, e.home);
  assert.equal(call.marked, true);
  assert.equal(marked(), false);
  assert.equal(tgsent(), `${BARE} 555\n`);
});

test('топик подписки - в --topic-id; дописанные строки .tgsent не теряются', async () => {
  connect({ sub: { topic: 7 } });
  e.write(`.claude/claude-wt/${sid}.tgsent`, `${BARE} 1\n`);
  plan({ send: { stdout: { ...SENT, telegram_message_ids: null, replayed: true } } });
  const r = await send(body({ topic: 7 }));
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.replayed, true);
  assert.equal(argOf(calls()[0].argv, '--topic-id'), '7');
  assert.equal(tgsent(), `${BARE} 1\n${BARE} 555\n`);
});

test('.tgsent обрезается до 200 строк, как у хука', async () => {
  e.write(`.claude/claude-wt/${sid}.tgsent`, Array.from({ length: 200 }, (_, i) => `${BARE} ${i + 1}\n`).join(''));
  await send();
  const lines = tgsent().trimEnd().split('\n');
  assert.equal(lines.length, 200);
  assert.deepEqual([lines[0], lines.at(-1)], [`${BARE} 2`, `${BARE} 555`]);
});

test('текст доходит буквально', async () => {
  const text = '- **жирный** __init__ [a](b) `x` 🎉\n\n\nчерез пустую строку $HOME "кавычки"';
  const r = await send(body({ text }));
  assert.equal(r.code, 0, r.stdout);
  assert.ok(calls()[0].argv.includes(`--text=${text}`));
});

test('ключ операции: тот же stdin - тот же ключ; attempt, source, block, text - другой', async () => {
  await send();
  const first = opId();
  await send();
  assert.equal(opId(), first);
  // key (ключ черновика) в ключ операции не входит.
  await send(body({ key: 'k2' }));
  assert.equal(opId(), first);
  const seen = new Set([first]);
  for (const over of [{ attempt: 1 }, { source: 'other' }, { block: 1 }, { text: 'другой текст' }]) {
    await send(body(over));
    seen.add(opId());
  }
  assert.equal(seen.size, 5);
});

test('chat-changed: другой чат или топик - команда не вызвана', async () => {
  for (const over of [{ chatId: CHAT - 1 }, { chatId: BARE }, { topic: 7 }]) {
    assert.deepEqual(outcome(await send(body(over))), [1, 'chat-changed'], JSON.stringify(over));
  }
  connect({ state: { topic: 12 } });
  assert.deepEqual(outcome(await send()), [1, 'chat-changed']);
  assert.deepEqual(calls(), []);
  assert.equal(marked(), false);
});

test('not-connected: нет подписки, отказ resender, чужой ответ, нет chatId', async () => {
  for (const state of [{ ok: false }, { requestId: 'r0' }, { chatId: undefined }, { chatId: '-100' }]) {
    connect({ state });
    assert.deepEqual(outcome(await send()), [1, 'not-connected'], JSON.stringify(state));
  }
  assert.deepEqual(outcome(await send(body(), { session: randomUUID() })), [1, 'not-connected']);
  assert.deepEqual(calls(), []);
});

test('from-agent: из процесса сессии агента не шлётся и не проверяется', async () => {
  for (const name of ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'ANTIGRAVITY_CONVERSATION_ID']) {
    const vars = { [name]: randomUUID() };
    assert.deepEqual(outcome(await send(body(), { vars })), [1, 'from-agent'], name);
    assert.deepEqual(outcome(await send(body({ startedAt: Date.now() }), { vars, args: ['--check'] })), [1, 'from-agent'], name);
  }
  assert.deepEqual(calls(), []);
});

test('usage: кривые id, stdin и флаги - команда не вызвана', async () => {
  const bad = [
    'не json', 'null', body({ v: 0 }), body({ block: -1 }), body({ block: '0' }), body({ source: '' }),
    body({ attempt: 1.5 }), body({ chatId: '-100' }), body({ chatId: 0 }), body({ topic: 0 }), body({ text: ' \n ' }),
    body({ text: 'ы'.repeat(4097) }), body({ text: 'a\0b' }), body({ text: 7 }),
  ];
  for (const input of bad) assert.deepEqual(outcome(await send(input)), [1, 'usage'], JSON.stringify(input).slice(0, 80));
  assert.deepEqual(outcome(await send(body(), { session: 'x' })), [1, 'usage']);
  assert.deepEqual(outcome(await send(body(), { args: ['--force'] })), [1, 'usage']);
  assert.deepEqual(outcome(await send(body(), { args: ['--check'] })), [1, 'usage'], '--check без startedAt');
  assert.deepEqual(calls(), []);
  assert.equal((await send(body({ text: 'ы'.repeat(4096), topic: undefined }))).code, 0);
});

test('точно не ушло: отказ доступа, занятая сессия, FLOOD_WAIT, неверный ввод - код 1, метка снята', async () => {
  for (const [send_, error] of [
    [{ code: 3, stderr: 'access denied: chat requires human approval' }, 'denied'],
    [{ code: 1, stderr: "session locked: Telegram session 'x' is already locked by another process" }, 'busy'],
    [{ code: 1, stderr: 'messages send failed: FLOOD_WAIT 30.0s' }, 'flood'],
    [{ code: 1, stderr: 'messages send failed: A wait of 30 seconds is required (caused by ResolveUsernameRequest)' }, 'flood'],
    [{ code: 2, stderr: 'Usage: telegram-assistant messages send\nError: No such option: --approved' }, 'usage'],
    [{ code: 2, stderr: "no entity found for numeric reference '-1001234567890'" }, 'usage'],
  ]) {
    plan({ send: send_ });
    const r = await send();
    assert.deepEqual(outcome(r), [1, error], send_.stderr);
    assert.equal(r.json.ok, false);
    assert.ok(r.json.why, send_.stderr);
    assert.equal(marked(), false, send_.stderr);
  }
  assert.equal(tgsent(), '');
});

test('нет самой команды - usage: ничего не уходило', async () => {
  const r = await send(body(), { vars: { TELEGRAM_ASSISTANT_BIN: join(e.home, 'нет') } });
  assert.deepEqual(outcome(r), [1, 'usage']);
  assert.match(r.json.why, /not found/);
  assert.equal(marked(), false);
});

test('исход неизвестен - код 3, метка остаётся против эха', async () => {
  for (const send_ of [
    { code: 1, stderr: 'messages send failed: connection reset' },
    { code: 2, stderr: 'FLOOD_WAIT during message send: FLOOD_WAIT 30.0s' },
    { code: 2, stderr: 'previous attempt failed' },
    { code: 130 },
    { code: 0, stdout: 'не json' },
    { code: 0, stdout: { telegram_chat_id: BARE, telegram_message_id: null } },
  ]) {
    plan({ send: send_ });
    const r = await send();
    assert.deepEqual(outcome(r), [3, 'unknown'], JSON.stringify(send_));
    assert.equal(r.json.ok, false);
    assert.equal(marked(), true, JSON.stringify(send_));
  }
  assert.equal(tgsent(), '');
});

test('таймаут - unknown, процесс telegram-assistant убит', async () => {
  plan({ send: { hang: true } });
  const r = await send(body(), { vars: { TELEGRAM_SEND_TIMEOUT_MS: '1500' } });
  assert.deepEqual(outcome(r), [3, 'unknown']);
  const pid = Number(readFileSync(`${log}.pid`, 'utf8'));
  let alive = true;
  try { alive = !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { alive = false; }
  assert.equal(alive, false);
});

// --- --check ---

const AT = Date.parse('2026-12-31T20:00:00Z');
const iso = (offset) => new Date(AT + offset * 1000).toISOString().replace('Z', '+00:00');
const msg = (id, text, offset = 5, over = {}) => ({
  id, sender: null, date: iso(offset), reply_to: null, text, ...over,
});
const page = (messages, over = {}) => ({ stdout: { count: messages.length, limit: 100, messages, ...over } });
const check = (over = {}, opts = {}) => send(body({ startedAt: AT, ...over }), { ...opts, args: ['--check'] });
const TEXT = body().text;
const check2 = (over = {}, opts = {}) => send(body2({ startedAt: AT, ...over }), { ...opts, args: ['--check'] });

test('--check: нашёл своё - found с messageId, эхо записано, метка снята', async () => {
  plan({
    recent: page([msg(901, 'другое'), msg(900, `${TEXT}  `)]),
    search: page([msg(900, TEXT)]),
  });
  const r = await check();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, { ok: true, found: true, messageId: 900, title: TITLE, replayed: false });
  const [recent, search] = calls();
  assert.deepEqual(recent.argv.slice(0, 5), ['messages', 'recent', `--entity=${CHAT}`, '--limit', '100']);
  assert.ok(Number(argOf(recent.argv, '--minutes')) * 60000 >= Date.now() - AT + 60000);
  assert.deepEqual(search.argv.slice(0, 5), ['messages', 'search', `--entity=${CHAT}`, '--from', 'me']);
  assert.ok(search.argv.includes('--query=Договор'), search.argv.join(' '));
  assert.ok(!search.argv.includes('--topic-id'));
  assert.equal(tgsent(), `${CHAT} 900\n`);
  assert.equal(marked(), false);
});

test('--check: топик попытки уходит в поиск своих', async () => {
  plan({ recent: page([msg(900, TEXT)]), search: page([msg(900, TEXT)]) });
  const r = await check({ topic: 7 });
  assert.equal(r.code, 0, r.stdout);
  assert.equal(argOf(calls()[1].argv, '--topic-id'), '7');
});

test('--check: такого текста с начала попытки нет - found:false, поиск своих не нужен', async () => {
  plan({ recent: page([msg(1, `${TEXT}!`), msg(2, TEXT, -61), msg(3, 'x')]) });
  const r = await check();
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json, { ok: true, found: false });
  assert.equal(calls().length, 1);
  assert.equal(tgsent(), '');
});

test('--check: в оживлённом чате, где окно не дочитано, своё всё равно находится поиском', async () => {
  plan({ recent: page(Array.from({ length: 100 }, (_, i) => msg(1000 - i, 'x'))), search: page([msg(900, TEXT)]) });
  assert.equal((await check()).json.messageId, 900);
});

test('--check: 60 с до startedAt ещё считаются', async () => {
  plan({ recent: page([msg(900, TEXT, -60)]), search: page([msg(900, TEXT, -60)]) });
  assert.equal((await check()).json.messageId, 900);
});

test('--check не уверен - unknown: окно не дочитано, чьё сообщение - неизвестно, чтение не удалось', async () => {
  const many = Array.from({ length: 100 }, (_, i) => msg(1000 - i, 'x'));
  for (const p of [
    { recent: page(many) },
    { recent: page([msg(900, TEXT)]), search: page([msg(899, 'другое своё')]) },
    { recent: page([msg(900, TEXT)]), search: { code: 1, stderr: 'messages search failed: x' } },
    { recent: { code: 1, stderr: 'messages recent failed: x' } },
    { recent: { code: 3, stderr: 'access denied: read' } },
    { recent: { stdout: 'не json' } },
    { recent: { stdout: {} } },
  ]) {
    plan(p);
    const r = await check();
    assert.deepEqual(outcome(r), [3, 'unknown'], JSON.stringify(p).slice(0, 100));
    assert.ok(r.json.why);
  }
  assert.equal(tgsent(), '');
});

test('--check: текст без слов нельзя найти среди своих - unknown без поиска', async () => {
  plan({ recent: page([msg(900, '🎉🎉')]) });
  assert.deepEqual(outcome(await check({ text: '🎉🎉' })), [3, 'unknown']);
  assert.equal(calls().length, 1);
});

test('--check: прошлая отправка этой сессии с тем же текстом не засчитывается', async () => {
  e.write(`.claude/claude-wt/${sid}.tgsent`, `${BARE} 900\n`);
  plan({ recent: page([msg(900, TEXT, -30)]) });
  assert.deepEqual((await check()).json, { ok: true, found: false });
});

test('--check после удачной отправки той же попытки отвечает по записи, не читая чат, и повторяется', async () => {
  assert.equal((await send(body({ startedAt: Date.now() }))).code, 0);
  for (let i = 0; i < 2; i++) {
    const r = await check();
    assert.deepEqual(r.json, { ok: true, found: true, messageId: 555, title: TITLE, replayed: false }, r.stdout);
  }
  assert.equal(calls().length, 1);
  // Следующая попытка с тем же текстом - не она: 555 уже занят.
  plan({ recent: page([msg(555, TEXT)]) });
  assert.deepEqual((await check({ attempt: 1 })).json, { ok: true, found: false });
});

test('--check нашёл и повторён: тот же ответ, а не found:false', async () => {
  plan({ recent: page([msg(900, TEXT)]), search: page([msg(900, TEXT)]) });
  const first = await check();
  assert.deepEqual((await check()).json, first.json);
  assert.equal(calls().length, 2);
});

const until = async (cond) => {
  const t0 = Date.now();
  while (!cond()) {
    assert.ok(Date.now() - t0 < 10000, 'не дождались');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('отправка ещё идёт (ssh оборвался): --check - unknown; отказ второй отправки метку первой не снимает', async () => {
  plan({ send: { hang: true }, recent: page([]) });
  const first = send(body(), { vars: { TELEGRAM_SEND_TIMEOUT_MS: '6000' } });
  await until(() => existsSync(`${log}.pid`));
  const r = await check();
  assert.deepEqual(outcome(r), [3, 'unknown']);
  assert.match(r.json.why, /still running/);
  assert.equal(calls().length, 1);
  plan({ send: { code: 1, stderr: "session locked: Telegram session 'x' is already locked" } });
  assert.deepEqual(outcome(await send(body({ text: 'вторая карточка' }))), [1, 'busy']);
  assert.equal(marks().length, 1);
  assert.deepEqual(outcome(await first), [3, 'unknown']);
  // Процесс отправки кончился: метка держит эхо, но проверке больше не мешает.
  assert.equal(marks().length, 1);
  plan({ recent: page([]) });
  assert.deepEqual((await check()).json, { ok: true, found: false });
});

test('процесс отправки убит жёстко, а telegram-assistant жив: --check - unknown, а не found:false', async () => {
  plan({ send: { hang: true }, recent: page([]) });
  const c = spawn(process.execPath, [CLI, 'telegram', 'send', '--session-id', sid], { env });
  c.stdin.end(JSON.stringify(body()));
  await until(() => existsSync(`${log}.pid`));
  const gone = new Promise((r) => c.on('exit', r));
  c.kill('SIGKILL');
  await gone;
  try {
    assert.deepEqual(outcome(await check()), [3, 'unknown']);
    assert.equal(calls().length, 1);
  } finally {
    process.kill(Number(readFileSync(`${log}.pid`, 'utf8')), 'SIGKILL');
  }
});

test('--check: нечитаемая запись попыток и кривой ответ telegram-assistant - unknown, а не found:false', async () => {
  plan({ recent: page([]) });
  for (const messages of [[{ id: 1, date: iso(5) }], [{ text: TEXT, date: iso(5) }], [null]]) {
    plan({ recent: page(messages) });
    assert.deepEqual(outcome(await check()), [3, 'unknown'], JSON.stringify(messages));
  }
  plan({ recent: page([]) });
  mkdirSync(join(stateDir, `${sid}.tgops`), { recursive: true });
  const r = await check();
  assert.deepEqual(outcome(r), [3, 'unknown']);
  assert.match(r.json.why, /EISDIR/);
});

test('метку не переписать после неясного исхода - всё равно unknown, а не код 1', async () => {
  plan({ send: { code: 1, stderr: 'messages send failed: connection reset', breakMark: true } });
  assert.deepEqual(outcome(await send()), [3, 'unknown']);
});

test('--check: метка или .tgsent не читаются - unknown, а не ответ наугад', async () => {
  plan({ send: { code: 130 } });
  await send();
  const [mark] = marks();
  rmSync(join(stateDir, mark));
  mkdirSync(join(stateDir, mark));
  plan({ recent: page([msg(900, TEXT)]), search: page([msg(900, TEXT)]) });
  assert.deepEqual(outcome(await check()), [3, 'unknown']);
  rmSync(join(stateDir, mark), { recursive: true });
  mkdirSync(join(stateDir, `${sid}.tgsent`));
  const r = await check();
  assert.deepEqual(outcome(r), [3, 'unknown']);
  assert.match(r.json.why, /EISDIR/);
  assert.equal(calls().length, 1);
});

test('пустой список id при удаче: пишется главный id', async () => {
  plan({ send: { stdout: { ...SENT, telegram_message_ids: [] } } });
  assert.equal((await send()).json.messageId, 555);
  assert.equal(tgsent(), `${BARE} 555\n`);
  assert.equal((await check()).json.messageId, 555);
});

test('битый UTF-8 и одиночный суррогат не отправляются: ушёл бы не тот текст', async () => {
  const raw = JSON.stringify(body({ text: 'a@b' }));
  const broken = Buffer.from(raw);
  broken[broken.indexOf('@')] = 0xff;
  for (const input of [broken, raw.replace('@', '\\ud800')]) {
    const r = await new Promise((resolve) => {
      const c = spawn(process.execPath, [CLI, 'telegram', 'send', '--session-id', sid], { env });
      let stdout = '';
      c.stdout.on('data', (d) => (stdout += d));
      c.stdin.end(input);
      c.on('close', (code) => resolve({ code, json: JSON.parse(stdout) }));
    });
    assert.deepEqual(outcome(r), [1, 'usage']);
  }
  assert.deepEqual(calls(), []);
  assert.equal((await send(body({ text: 'эмодзи 🎉' }))).code, 0);
});

test('--check не требует подписки: ищет в чате попытки', async () => {
  connect({ state: { chatId: CHAT - 5, title: 'Другой' } });
  plan({ recent: page([msg(900, TEXT)]), search: page([msg(900, TEXT)]) });
  const r = await check();
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json, { ok: true, found: true, messageId: 900, title: String(CHAT), replayed: false });
  assert.ok(calls()[0].argv.includes(`--entity=${CHAT}`));
});

// --- v:2: адресат и reply названы в блоке сообщения ---

const body2 = (over = {}) => body({
  v: 2, to: '@login', reply: null, chatId: 555, ...over,
});
const answer = (over = {}) => ({
  ok: true,
  chat: {
    chat_id: 555, kind: 'user', title: 'Тест Адресат', username: 'login', participants_count: null,
  },
  message: {
    id: 12, date: iso(-100), author: 'Тест Адресат', text: 'когда?', media: null, topic_id: null,
  },
  ...over,
});
const replied = (over) => ({ stdout: { items: [answer(over)] } });
const commands = () => calls().map((c) => c.argv[1]);

test('v:2 с to: подписка не нужна и не сверяется, без reply lookup не зовётся', async () => {
  for (const session of [sid, randomUUID()]) {
    const r = await send(body2(), { session });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json, { ok: true, messageId: 555, title: TITLE, replayed: false });
  }
  assert.deepEqual(commands(), ['send', 'send']);
  assert.equal(argOf(calls()[0].argv, '--operation-id').slice(0, 4), 'cwt-');
  assert.ok(calls()[0].argv.includes('--entity=555'));
  assert.ok(!calls()[0].argv.includes('--reply-to'));
});

test('v:2 с to: топик - в --topic-id; без имени чата в ответе title - id', async () => {
  plan({ send: { stdout: { ...SENT, chat_name: null } } });
  const r = await send(body2({ topic: 7 }));
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.title, '555');
  assert.equal(argOf(calls()[0].argv, '--topic-id'), '7');
});

test('v:2 без to: прежние not-connected и chat-changed', async () => {
  const own = (over = {}) => body2({ to: null, chatId: CHAT, ...over });
  assert.deepEqual(outcome(await send(own(), { session: randomUUID() })), [1, 'not-connected']);
  assert.deepEqual(outcome(await send(own({ chatId: CHAT - 1 }))), [1, 'chat-changed']);
  connect({ sub: { topic: 7 } });
  for (const topic of [null, 12]) assert.deepEqual(outcome(await send(own({ topic }))), [1, 'chat-changed'], String(topic));
  assert.deepEqual(calls(), []);
  assert.equal((await send(own({ topic: 7 }))).json.title, TITLE);
});

test('v:2 без to: подключён весь форум - топик карточки или reply не считается сменой чата', async () => {
  const r = await send(body2({ to: null, chatId: CHAT, topic: 12 }));
  assert.equal(r.code, 0, r.stdout);
  assert.equal(argOf(calls()[0].argv, '--topic-id'), '12');
  // v:1 - как раньше.
  assert.deepEqual(outcome(await send(body({ topic: 12 }))), [1, 'chat-changed']);
});

test('v:2 reply: сверяется lookup до отправки, под меткой, и уходит флагом --reply-to', async () => {
  plan({ lookup: replied(), send: { stdout: SENT } });
  const r = await send(body2({ reply: 12 }));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const [look, sent] = calls();
  assert.deepEqual(look.argv, ['messages', 'lookup']);
  assert.deepEqual(JSON.parse(look.stdin), [{ entity: '555', message_id: 12 }]);
  assert.deepEqual([look.marked, sent.marked], [true, true]);
  assert.equal(argOf(sent.argv, '--reply-to'), '12');
  assert.equal(marked(), false);
  assert.equal(tgsent(), `${BARE} 555\n`);
});

test('v:2 reply: сообщения нет или lookup не ответил как надо - отправки не было, метка снята', async () => {
  const locked = { code: 1, stderr: "session locked: Telegram session 'x' is already locked" };
  const item = (error) => ({ stdout: { items: [{ ok: false, error, why: `why ${error}` }] } });
  for (const [lookup, error] of [
    [item('message_not_found'), 'reply-gone'],
    [item('denied'), 'denied'],
    [item('not_found'), 'lookup'],
    [item('failed'), 'lookup'],
    [replied({ message: null }), 'lookup'],
    [replied({ message: { id: 13 } }), 'lookup'],
    [{ stdout: 'не json' }, 'lookup'],
    [{ code: 1, stderr: 'messages lookup failed: connection reset' }, 'lookup'],
    [{ code: 1, stderr: 'messages lookup failed: A wait of 30 seconds is required' }, 'flood'],
    [{ code: 2, stderr: "Error: No such command 'lookup'." }, 'usage'],
    [locked, 'busy'],
  ]) {
    plan({ lookup });
    const r = await send(body2({ reply: 12 }));
    assert.deepEqual(outcome(r), [1, error], JSON.stringify(lookup));
    assert.ok(r.json.why);
    assert.equal(marked(), false);
  }
  assert.ok(!commands().includes('send'));
  assert.equal(tgsent(), '');
});

test('v:2 reply: lookup вернул другой чат или другой топик - отправки не было', async () => {
  const topic = (topic_id) => replied({ message: { id: 12, topic_id } });
  for (const [lookup, over, error] of [
    [replied({ chat: { chat_id: 999, kind: 'user' } }), {}, 'lookup'],
    [topic(9), {}, 'reply-gone'],
    [topic(9), { topic: 7 }, 'reply-gone'],
    [topic(null), { topic: 7 }, 'reply-gone'],
  ]) {
    plan({ lookup });
    const r = await send(body2({ reply: 12, ...over }));
    assert.deepEqual(outcome(r), [1, error], JSON.stringify(lookup));
    assert.equal(marked(), false);
  }
  assert.ok(!commands().includes('send'));
  plan({ lookup: topic(7), send: { stdout: SENT } });
  assert.equal((await send(body2({ reply: 12, topic: 7 }))).code, 0);
});

test('v:2 без to: подписку сменили, пока сверялся reply, - отправки нет', async () => {
  const chat = { chat_id: BARE, kind: 'supergroup' };
  const state = join(e.home, 'tg', 'state', `${sid}.json`);
  const other = JSON.stringify({
    v: 1, requestId: 'r1', ok: true, chatId: CHAT - 1, title: 'Другой', topic: null,
  });
  for (const [content, error] of [[other, 'chat-changed'], ['{}', 'not-connected']]) {
    connect();
    plan({ lookup: { ...replied({ chat }), write: [state, content] } });
    const r = await send(body2({ to: null, chatId: CHAT, reply: 12 }));
    assert.deepEqual(outcome(r), [1, error], r.stdout);
    assert.equal(marked(), false);
  }
  assert.ok(!commands().includes('send'));
});

test('v:2 reply: занятая сессия освободилась - отправка идёт', async () => {
  plan({ lookup: [{ code: 1, stderr: "session locked: x" }, replied()], send: { stdout: SENT } });
  assert.equal((await send(body2({ reply: 12 }))).code, 0);
  assert.deepEqual(commands(), ['lookup', 'lookup', 'send']);
});

test('v:2 reply: lookup молчит - lookup; пока он идёт, --check не говорит found:false', async () => {
  assert.equal(LOOKUP_MS, 12000);
  assert.ok(LOOKUP_MS + SEND_MS < 55000);
  plan({ lookup: { hang: true }, recent: page([]) });
  const first = send(body2({ reply: 12 }), { vars: { TELEGRAM_LOOKUP_TIMEOUT_MS: '4000' } });
  await until(() => existsSync(`${log}.pid`));
  const r = await check2({ reply: 12 });
  assert.deepEqual(outcome(r), [3, 'unknown']);
  assert.match(r.json.why, /still running/);
  const done = await first;
  assert.deepEqual(outcome(done), [1, 'lookup']);
  assert.match(done.json.why, /timeout/);
  assert.equal(marked(), false);
  assert.ok(!commands().includes('send'));
});

test('ключ v:1 - прежний знак в знак, to и reply в нём не читаются', async () => {
  const fixed = '00000000-0000-4000-8000-000000000001';
  connect({ id: fixed });
  for (const over of [{}, { to: '@login', reply: 12 }]) {
    const r = await send(body(over), { session: fixed });
    assert.equal(r.code, 0, r.stdout);
    assert.equal(opId(), 'cwt-00000000-035f01e6ad4fb6ec');
  }
  assert.deepEqual(commands(), ['send', 'send']);
  assert.ok(!calls()[1].argv.includes('--reply-to'));
});

test('ключ v:2: тот же stdin - тот же; другие to, reply, chatId, topic - другой', async () => {
  plan({ lookup: [replied()], send: { stdout: SENT } });
  await send(body2());
  const first = opId();
  await send(body2());
  assert.equal(opId(), first);
  const seen = new Set([first]);
  for (const over of [{ to: '555' }, { to: null, chatId: CHAT }, { chatId: 556 }, { topic: 7 }, { reply: 12 }]) {
    const r = await send(body2(over));
    assert.equal(r.code, 0, r.stdout);
    seen.add(opId());
  }
  assert.equal(seen.size, 6);
});

test('--check v:2: тот же текст двоим - каждый находит только своё, подписка не нужна', async () => {
  const session = randomUUID();
  const marina = { telegram_chat_id: 555, telegram_message_id: 901, telegram_message_ids: [901] };
  plan({ send: { stdout: { ...SENT, ...marina } } });
  assert.equal((await send(body2({ startedAt: Date.now() }), { session })).code, 0);
  // Второму не ушло: исход неизвестен, в его чате пусто.
  const other = { to: '@other', chatId: 777 };
  plan({ send: { code: 130 }, recent: page([]) });
  assert.deepEqual(outcome(await send(body2(other), { session })), [3, 'unknown']);
  const r = await check2(other, { session });
  assert.deepEqual(r.json, { ok: true, found: false }, r.stdout);
  assert.equal(argOf(calls().at(-1).argv, '--limit'), '100');
  assert.ok(calls().at(-1).argv.includes('--entity=777'));
  const before = calls().length;
  assert.deepEqual((await check2({}, { session })).json, {
    ok: true, found: true, messageId: 901, title: '555', replayed: false,
  });
  assert.equal(calls().length, before);
});

test('--check v:2 с reply: тот же текст в ответ на другое сообщение - не эта попытка и не found:false', async () => {
  const other = msg(900, TEXT, 5, { reply_to: 11 });
  plan({ recent: page([other]), search: page([other]) });
  assert.deepEqual(outcome(await check2({ reply: 12 })), [3, 'unknown']);
  assert.equal(tgsent(), '');
  const own = msg(901, TEXT, 5, { reply_to: 12 });
  plan({ recent: page([other, own]), search: page([other, own]) });
  assert.equal((await check2({ reply: 12 })).json.messageId, 901);
  // Без reply поле не сверяется: в топике форума там корень топика.
  plan({ recent: page([msg(902, TEXT, 5, { reply_to: 7 })]), search: page([msg(902, TEXT, 5, { reply_to: 7 })]) });
  assert.equal((await check2({ topic: 7 })).json.messageId, 902);
});

test('--check v:2: найденное пишется в .tgsent, метка снимается', async () => {
  plan({ send: { code: 130 }, recent: page([msg(900, TEXT)]), search: page([msg(900, TEXT)]) });
  await send(body2());
  assert.equal(marked(), true);
  const r = await check2();
  assert.equal(r.json.messageId, 900, r.stdout);
  assert.equal(tgsent(), '555 900\n');
  assert.equal(marked(), false);
});

test('usage: кривые to, reply и версия - команда не вызвана', async () => {
  const bad = [
    body2({ v: 3 }), body2({ to: 555 }), body2({ to: '' }), body2({ reply: 0 }), body2({ reply: '12' }),
    body2({ reply: -1 }),
  ];
  for (const input of bad) assert.deepEqual(outcome(await send(input)), [1, 'usage'], JSON.stringify(input));
  assert.deepEqual(calls(), []);
});
