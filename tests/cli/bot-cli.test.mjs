// claude-wt notify и claude-wt bot подпроцессом: фейковый Telegram по HTTP
// (CLAUDE_WT_BOT_API), подставной мир и фейковый ssh — печать идёт настоящим
// путём type-session.mjs до `wezterm cli` и пишет typed.jsonl.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, readdirSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { runCliAsync, world, now } from './helpers.mjs';
import { loadState, trackers, CHILDREN, HEADS, HEAD, CHILD1 } from './fixtures.mjs';
import { fakeTelegram, msgUpdate, cbUpdate, TOKEN, USER, STRANGER } from './tg-fake.mjs';
import { renderParts } from '../../cli/lib/bot/format.mjs';
import { procOf } from '../../cli/lib/bus/proc.mjs';

const RULE = '─'.repeat(60);
const screen = (box) => ['● Done.', '', `${RULE} .child-one ─`, `❯ ${box}`, RULE, ''].join('\r\n');
const LIST = JSON.stringify([{ window_id: 0, tab_id: 0, pane_id: 0, title: '✳ child-one' }]);
const ok = (o) => ({ stdout: `${JSON.stringify({ ok: true, ...o })}\r\n` });
const sent = (box) => ({ stdout: `SENT\r\n${JSON.stringify({ ok: true, sent: true, screen: screen(box) })}\r\n` });
const typing = (text) => ({ probe: [ok({ list: LIST, screen: screen('') })], text: [sent(text)], enter: [sent('')] });

const FAKE_SSH = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const dir = process.env.FAKE_SSH_DIR;
const input = fs.readFileSync(0, 'utf8');
const p = JSON.parse(input.slice(input.indexOf('\\n') + 1));
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ payload: p, env: Object.keys(process.env) }) + '\\n');
const all = JSON.parse(fs.readFileSync(path.join(dir, 'responses.json'), 'utf8'));
const q = all[p.mode] || [];
const r = (Array.isArray(q) ? q.shift() : q) || { stdout: '', stderr: 'no response', status: 1 };
fs.writeFileSync(path.join(dir, 'responses.json'), JSON.stringify(all));
process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || '');
process.exit(r.status ?? 0);
`;

// input - сколько секунд назад Стас трогал комп (в файле трекера lastInputAt), null - поля нет;
// polled - бот опрашивал Telegram только что (offset.json).
async function setup({ config = true, mode = 0o600, responses = {}, registry = {}, input = null, polled = false } = {}) {
  const tg = await fakeTelegram();
  const t = trackers(now());
  t['box-a'].windows[CHILD1] = { title: '└child-one', app: 'wezterm-gui.exe', pid: 4242 };
  if (input !== null) t['box-a'].lastInputAt = now() - input;
  const state = loadState();
  const w = world({ state, trackers: t, children: CHILDREN, heads: HEADS });
  const sessions = join(w.dir, '.claude', 'sessions');
  mkdirSync(sessions, { recursive: true });
  mkdirSync(join(w.dir, '.claude', 'claude-wt'), { recursive: true });
  writeFileSync(join(sessions, '2.json'), JSON.stringify({ pid: process.pid, sessionId: CHILD1, name: '.child-one', status: 'idle', ...registry }));
  writeFileSync(join(sessions, '1.json'), JSON.stringify({ pid: process.pid, sessionId: HEAD, name: 'demo-head', status: 'idle' }));
  const fake = join(w.dir, 'fake-ssh');
  writeFileSync(fake, FAKE_SSH);
  chmodSync(fake, 0o755);
  writeFileSync(join(w.dir, 'responses.json'), JSON.stringify(responses));
  const cfg = join(w.dir, 'bot.env');
  if (config) {
    writeFileSync(cfg, typeof config === 'string' ? config : `# bot\nTELEGRAM_BOT_TOKEN=${TOKEN}\nTELEGRAM_ALLOWED_USER_ID="${USER}"\nSTT=none\n`);
    chmodSync(cfg, mode);
  }
  const botDir = join(w.dir, '.ccfzf', 'bot');
  if (polled) {
    mkdirSync(botDir, { recursive: true });
    writeFileSync(join(botDir, 'offset.json'), JSON.stringify({ offset: 0, polledAt: Date.now() }));
  }
  const env = {
    ...w.env, CLAUDE_WT_SSH: fake, FAKE_SSH_DIR: w.dir,
    CLAUDE_WT_BOT_CONFIG: cfg, CLAUDE_WT_BOT_API: tg.url, CLAUDE_WT_BOT_DIR: botDir,
  };
  const outputs = [];
  const run = async (args, input) => {
    const r = await runCliAsync(args, env, input);
    outputs.push(r.stdout, r.stderr);
    return { ...r, o: (() => { try { return JSON.parse(r.stdout); } catch { return null; } })() };
  };
  const lines = (f) => (existsSync(join(w.dir, f)) ? readFileSync(join(w.dir, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return {
    tg, dir: w.dir, env, botDir, outputs, run,
    notify: (text, op = 'op-1', session = CHILD1, flags = []) => run(['notify', '--session', session, '--op', op, '--stdin', '--json', ...flags], text),
    stateDir: join(w.dir, '.claude', 'claude-wt'),
    journal: () => lines('.ccfzf/typed.jsonl'),
    calls: () => lines('calls.jsonl'),
    cleanup: async () => { await tg.close(); w.cleanup(); },
  };
}

async function withSetup(opts, fn) {
  const s = await setup(opts);
  try { await fn(s); } finally { await s.cleanup(); }
}

// Во всём, что видно снаружи, нет токена.
function noToken(s) {
  for (const o of s.outputs) assert.ok(!String(o).includes(TOKEN), `token leaked: ${o}`);
  const walk = (d) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)])) : []);
  for (const f of [...walk(s.botDir), join(s.dir, '.ccfzf', 'typed.jsonl')].filter(existsSync)) {
    assert.ok(!readFileSync(f, 'utf8').includes(TOKEN), `token in ${f}`);
  }
  for (const c of s.calls()) assert.ok(!c.env.includes('TELEGRAM_BOT_TOKEN'), 'token is not in the env of ssh');
}

// --- конфиг ---

test('нет конфига — понятная ошибка у bot и notify, сеть не трогается', () => withSetup({ config: false }, async (s) => {
  const b = await s.run(['bot', '--once']);
  assert.equal(b.status, 1);
  assert.match(b.stderr, /no bot config .*bot\.env: create it with chmod 600/);
  const n = await s.notify('Привет');
  assert.equal(n.status, 1);
  assert.match(n.stderr, /no bot config/);
  assert.equal(s.tg.calls.length, 0);
}));

test('конфиг читают другие — отказ с chmod 600; кривой токен — без значения', async () => {
  await withSetup({ mode: 0o644 }, async (s) => {
    const r = await s.run(['bot', '--once']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /readable by others .*chmod 600/);
    assert.equal(s.tg.calls.length, 0);
  });
  await withSetup({ config: 'TELEGRAM_BOT_TOKEN=not-a-token-SECRETVALUE\nTELEGRAM_ALLOWED_USER_ID=1\n' }, async (s) => {
    const r = await s.run(['bot', '--once']);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /does not look like a bot token/);
    assert.ok(!r.stderr.includes('SECRETVALUE'));
  });
});

test('AWAY_WITHIN_SEC не целое число секунд - ошибка конфига', async () => {
  for (const bad of ['0', '5m']) {
    await withSetup({ config: `TELEGRAM_BOT_TOKEN=${TOKEN}\nTELEGRAM_ALLOWED_USER_ID=1\nAWAY_WITHIN_SEC=${bad}\n` }, async (s) => {
      const r = await s.run(['bot', '--once']);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /AWAY_WITHIN_SEC must be a whole number of seconds above 0/);
    });
  }
});

// --- notify ---

test('notify: шапка с именем, кнопки по вопросам, повтор OP_ID — replayed без отправки', () => withSetup({}, async (s) => {
  const text = '**1.** Мержим?\n- a) Да (рекомендую)\n- b) Нет\n\n**2.** Куда?\n- a) main\n- b) dev\n- c) обе';
  const r = await s.notify(text);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.result, 'sent');
  assert.equal(r.o.questions, 2);
  const [call] = s.tg.of('sendRichMessage');
  assert.equal(String(call.body.chat_id), String(USER));
  // Markdown → Rich HTML, поле html.
  assert.deepEqual(Object.keys(call.body).sort(), ['chat_id', 'reply_markup', 'rich_message']);
  assert.deepEqual(call.body.rich_message, {
    html: '<p><code>.child-one</code></p><p><b>1.</b> Мержим?</p><ul><li>a) Да (рекомендую)</li><li>b) Нет</li></ul>'
      + '<p><b>2.</b> Куда?</p><ul><li>a) main</li><li>b) dev</li><li>c) обе</li></ul>',
  });
  const kb = call.body.reply_markup.inline_keyboard;
  assert.deepEqual(kb.map((row) => row.map((b) => b.callback_data)), [['p:1a', 'p:1b'], ['p:2a', 'p:2b', 'p:2c'], ['s']]);
  assert.equal(kb[0][0].text, '1a ⭐');
  const rec = JSON.parse(readFileSync(join(s.botDir, 'msg', `${r.o.messageId}.json`), 'utf8'));
  assert.equal(rec.sessionId, CHILD1);
  assert.deepEqual(JSON.parse(readFileSync(join(s.botDir, 'last.json'), 'utf8')).sessionId, CHILD1);

  const again = await s.run(['notify', '--session', CHILD1, '--op', 'op-1', '--stdin'], 'другой текст');
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /^replayed: message_id \d+/);
  assert.equal(s.tg.of('sendRichMessage').length, 1, 'повтор ничего не шлёт');
  noToken(s);
}));

test('notify: ADR автопилота - строка журнала решений; taste, report и повтор OP_ID - нет', () => withSetup({}, async (s) => {
  const log = join(s.dir, '.ccfzf', 'decisions', 'decisions.jsonl');
  const rows = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const op = 'autopilot-aaaaaaaa-windows11-manager-0005';
  const r = await s.notify('ADR 0005: решил сам.', op);
  assert.equal(r.status, 0, r.stderr);
  for (const other of ['autopilot-aaaaaaaa-taste-202612061200', 'autopilot-aaaaaaaa-report-202612061200']) {
    assert.equal((await s.notify('текст', other)).status, 0);
  }
  assert.equal((await s.notify('ADR 0005: решил сам.', op)).o.result, 'replayed');
  const got = rows();
  assert.equal(got.length, 1, JSON.stringify(got));
  const [row] = got;
  assert.deepEqual([row.by, row.kind, row.n, row.source, row.op, row.adr, row.project, row.sessionId],
    ['autopilot', 'adr', 1, 'ops', op, '0005', 'windows11-manager', CHILD1]);
  assert.equal(row.headId, HEAD);
}));

test('notify: имя уже в начале текста — шапка не дублируется; короткий вопрос — кнопки', () => withSetup({}, async (s) => {
  const r = await s.notify('.child-one: готово.\n\n**1.** Мержим?\n- a) Да\n- b) Нет');
  assert.equal(r.status, 0, r.stderr);
  const call = s.tg.of('sendRichMessage')[0].body;
  assert.ok(call.rich_message.html.startsWith('<p>.child-one: готово.</p>'));
  assert.deepEqual(call.reply_markup.inline_keyboard.map((row) => row.map((b) => b.text)), [['1a', '1b']]);
}));

test('notify: ADR в первой строке — «Вето», у head кнопки /rc нет; без вопросов кнопок ответа нет', () => withSetup({}, async (s) => {
  const r = await s.notify('ADR 0002: бот пишет в любую сессию\n\nПодробности ниже.', 'op-adr', HEAD);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.veto, '0002');
  assert.equal(r.o.head, true);
  const kb = s.tg.of('sendRichMessage')[0].body.reply_markup.inline_keyboard;
  assert.deepEqual(kb.map((row) => row.map((b) => [b.text, b.callback_data])), [[['Вето', 'v']]]);
  // Метка head в записи остаётся: по ней callback `rc` со старых сообщений.
  assert.equal(JSON.parse(readFileSync(join(s.botDir, 'msg', `${r.o.messageId}.json`), 'utf8')).head, true);
  const plain = await s.notify('Просто текст.', 'op-plain');
  assert.equal(plain.status, 0);
  assert.equal(s.tg.of('sendRichMessage')[1].body.reply_markup, undefined);
}));

const REFUSAL = (description) => ({ status: 400, body: { ok: false, error_code: 400, description } });

test('notify: 400 на sendRichMessage у части с кнопками — тот же текст простым sendMessage, кнопки у последнего', () => withSetup({}, async (s) => {
  const para = (i) => `Абзац ${i}: **жирный** и a < b & c ${'x'.repeat(80)}`;
  const text = `${Array.from({ length: 400 }, (_, i) => para(i)).join('\n\n')}\n\n**1.** Мержим?\n- a) Да\n- b) Нет`;
  const n = renderParts(text, { header: '[.child-one]\n\n' }).length;
  assert.ok(n >= 2);
  for (let i = 0; i < n - 1; i++) s.tg.fail('sendRichMessage', null); // эти части уходят Rich
  s.tg.fail('sendRichMessage', REFUSAL("Bad Request: can't parse rich message"));
  const r = await s.notify(text, 'op-fallback');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.result, 'sent');
  assert.equal(r.o.questions, 1, 'вопросы — по исходному тексту');
  assert.match(r.o.warnings.join('\n'), new RegExp(`part ${n}: .*can't parse rich message; sent as plain text`));
  assert.equal(s.tg.of('sendRichMessage').length, n);
  const calls = s.tg.of('sendMessage').map((c) => c.body);
  assert.ok(calls.length >= 2, 'простой текст режется по 4096');
  assert.ok(calls.every((c) => c.parse_mode === undefined && c.text.length <= 4096));
  // Простым текстом ушёл исходный markdown той же части - хвост текста, без потерь.
  assert.ok(calls.every((c) => text.includes(c.text)));
  assert.ok(calls.at(-1).text.endsWith('- b) Нет'));
  assert.equal(r.o.messageIds.length, n - 1 + calls.length);
  assert.equal(r.o.messageId, r.o.messageIds.at(-1));
  assert.ok(calls.slice(0, -1).every((c) => c.reply_markup === undefined));
  assert.deepEqual(calls.at(-1).reply_markup.inline_keyboard.map((row) => row.map((b) => b.callback_data)), [['p:1a', 'p:1b']]);
  const op = JSON.parse(readFileSync(join(s.botDir, 'ops', 'op-fallback.json'), 'utf8'));
  assert.deepEqual([op.state, op.messageIds], ['sent', r.o.messageIds]);
}));

test('notify: chat not found на оба метода — отказ, метка OP_ID снята', () => withSetup({}, async (s) => {
  for (const m of ['sendRichMessage', 'sendMessage']) s.tg.fail(m, REFUSAL('Bad Request: chat not found'));
  const r = await s.notify('**Текст**');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /chat not found/);
  assert.equal(s.tg.of('sendRichMessage').length, 1);
  assert.equal(s.tg.of('sendMessage').length, 1);
  assert.equal(existsSync(join(s.botDir, 'ops', 'op-1.json')), false);
}));

test('notify: отказ Telegram — метка снята, повтор шлёт; обрыв — код 3, повтор не шлёт', () => withSetup({}, async (s) => {
  s.tg.fail('sendRichMessage', { status: 400 });
  s.tg.fail('sendMessage', { status: 400 });
  const r1 = await s.notify('Текст');
  assert.equal(r1.status, 1);
  assert.match(r1.stderr, /telegram sendMessage: 400/);
  const r2 = await s.notify('Текст');
  assert.equal(r2.status, 0, r2.stderr);
  const plain = s.tg.of('sendMessage').length;
  s.tg.fail('sendRichMessage', 'destroy');
  const r3 = await s.notify('Текст', 'op-2');
  assert.equal(r3.status, 3, r3.stderr);
  assert.equal(s.tg.of('sendMessage').length, plain, 'после обрыва простым текстом не повторяем: был бы дубль');
  const sends = s.tg.of('sendRichMessage').length;
  const r4 = await s.notify('Текст', 'op-2');
  assert.equal(r4.status, 3);
  assert.match(r4.stderr, /unknown outcome/);
  assert.equal(s.tg.of('sendRichMessage').length, sends);
  noToken(s);
}));

test('notify: кривые аргументы и неживая сессия — отказ без сети', () => withSetup({}, async (s) => {
  for (const args of [
    ['notify', '--session', 'not-a-uuid', '--op', 'x', '--stdin'],
    ['notify', '--session', CHILD1, '--op', '../../etc/x', '--stdin'],
    ['notify', '--session', CHILD1, '--op', 'x'],
    ['notify', '--session', CHILD1, '--op', 'x', '--stdin', '--file', '/dev/null'],
  ]) {
    const r = await s.run(args, 'текст');
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stderr}`);
  }
  const dead = await s.notify('текст', 'op-dead', 'cccccccc-0000-4000-8000-000000000009');
  assert.equal(dead.status, 2);
  assert.equal(s.tg.calls.length, 0);
}));

// --- bot ---

test('bot --once: чужой отправитель (сообщение и кнопка) — ничего не напечатано и не отвечено', () => withSetup({ responses: typing('1a') }, async (s) => {
  const n = await s.notify('**1.** Мержим?\n- a) Да\n- b) Нет');
  const mid = n.o.messageId;
  s.tg.updates.push(msgUpdate({ from: STRANGER, text: 'ЧУЖОЙ ТЕКСТ' }));
  s.tg.updates.push(cbUpdate({ from: STRANGER, data: 'p:1a', messageId: mid }));
  const r = await s.run(['bot', '--once']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(s.calls().length, 0, 'ssh не вызывался');
  assert.equal(s.journal().length, 0);
  assert.deepEqual(s.tg.calls.map((c) => c.method).filter((m) => m !== 'getUpdates'), ['sendRichMessage'], 'только уведомление notify');
  assert.ok(!r.stderr.includes('ЧУЖОЙ ТЕКСТ'));
  assert.match(r.stderr, /"event":"ignored"/);
  noToken(s);
}));

test('bot --once: кнопка Стаса печатает 1a в сессию уведомления; journal command bot', () => withSetup({ responses: typing('1a') }, async (s) => {
  const n = await s.notify('**1.** Мержим?\n- a) Да\n- b) Нет');
  // Бот опрашивал только что: нажатие из очереди свежее.
  writeFileSync(join(s.botDir, 'offset.json'), JSON.stringify({ offset: 0, polledAt: Date.now() }));
  s.tg.updates.push(cbUpdate({ data: 'p:1a', messageId: n.o.messageId }));
  const r = await s.run(['bot', '--once']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(s.calls().map((c) => c.payload.mode), ['probe', 'text', 'enter']);
  assert.equal(Buffer.from(s.calls()[1].payload.text, 'base64').toString('utf8'), '1a');
  const j = s.journal();
  assert.deepEqual(j.map((e) => [e.result, e.step]), [['sending', 'text'], ['sending', 'enter'], ['ok', undefined]]);
  for (const e of j) {
    assert.equal(e.command, 'bot');
    assert.equal(e.from, 'telegram');
    assert.equal(e.id, CHILD1);
    assert.equal(e.text, '1a');
  }
  assert.match(s.tg.of('sendMessage').at(-1).body.text, /Отправил в \.child-one: 1a/);
  // offset сохранён: второй запуск тот же апдейт не печатает.
  const again = await s.run(['bot', '--once']);
  assert.equal(again.status, 0);
  assert.equal(s.calls().length, 3);
  noToken(s);
}));

test('bot: в поле уже ровно этот текст (прошлый Enter не прошёл) — только Enter', () => withSetup({ responses: { probe: [ok({ list: LIST, screen: screen('да, мержим') })], enter: [sent('')] } }, async (s) => {
  await s.notify('Мержим?');
  s.tg.updates.push(msgUpdate({ text: 'да, мержим' }));
  const r = await s.run(['bot', '--once']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(s.calls().map((c) => c.payload.mode), ['probe', 'enter']);
  assert.equal(s.journal().at(-1).already, true);
}));

test('bot: кнопка из очереди, а бот до этого не опрашивал больше 10 мин — «нажми ещё раз»', () => withSetup({ responses: typing('1a') }, async (s) => {
  const n = await s.notify('**1.** Мержим?\n- a) Да\n- b) Нет');
  writeFileSync(join(s.botDir, 'offset.json'), JSON.stringify({ offset: 0, polledAt: Date.now() - 11 * 60 * 1000 }));
  s.tg.updates.push(cbUpdate({ data: 'p:1a', messageId: n.o.messageId }));
  const r = await s.run(['bot', '--once']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(s.calls().length, 0);
  assert.match(s.tg.of('answerCallbackQuery')[0].body.text, /Нажми ещё раз/);
}));

test('notify: новое уведомление сессии снимает кнопки ответа у её прошлого, «Вето» остаётся', () => withSetup({ responses: typing('1a') }, async (s) => {
  const a = await s.notify('ADR 0003: решение\n\n**1.** Мержим?\n- a) Да\n- b) Нет', 'op-a', HEAD);
  const other = await s.notify('**1.** Чужой вопрос?\n- a) Да\n- b) Нет', 'op-other', CHILD1);
  assert.equal(other.o.retired, undefined, 'уведомление другой сессии не трогает');
  assert.equal(s.tg.of('editMessageReplyMarkup').length, 0);
  const b = await s.notify('**1.** Новый вопрос?\n- a) Да\n- b) Нет', 'op-b', HEAD);
  assert.equal(b.status, 0, b.stderr);
  assert.equal(b.o.retired, a.o.messageId);
  const [edit] = s.tg.of('editMessageReplyMarkup');
  assert.equal(edit.body.message_id, a.o.messageId);
  assert.deepEqual(edit.body.reply_markup.inline_keyboard.map((row) => row.map((x) => x.callback_data)), [['v']]);
  const rec = JSON.parse(readFileSync(join(s.botDir, 'msg', `${a.o.messageId}.json`), 'utf8'));
  assert.equal(rec.retired, true);
  // Поздний ответ на старый вопрос не печатается.
  writeFileSync(join(s.botDir, 'offset.json'), JSON.stringify({ offset: 0, polledAt: Date.now() }));
  s.tg.updates.push(cbUpdate({ data: 'p:1a', messageId: a.o.messageId }));
  const r = await s.run(['bot', '--once']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(s.calls().length, 0);
  assert.equal(s.tg.of('answerCallbackQuery').at(-1).body.text, 'Кнопка устарела');
  // Повтор notify (replayed) прошлое ещё раз не трогает.
  await s.notify('x', 'op-b', HEAD);
  assert.equal(s.tg.of('editMessageReplyMarkup').length, 1);
}));

// --- notify --when-away: за компом - вопрос в очередь, отошёл - сразу ---

const AWAY = ['--when-away'];
const Q = '**1.** Мержим?\n- a) Да\n- b) Нет';
const heldFiles = (s) => (existsSync(join(s.botDir, 'held')) ? readdirSync(join(s.botDir, 'held')).filter((f) => f.endsWith('.json')) : []);
const readOp = (s, op) => JSON.parse(readFileSync(join(s.botDir, 'ops', `${op}.json`), 'utf8'));
const writeTurn = (s, o) => writeFileSync(join(s.stateDir, `${CHILD1}.state.json`), JSON.stringify(o));

test('notify --when-away: ввод 10 с назад, бот опрашивал - held, в Telegram пусто, запись в held/', () => withSetup({ input: 10, polled: true }, async (s) => {
  writeTurn(s, { state: 'active', turnAt: 1796911277, turnFrom: 'human' });
  const r = await s.notify(Q, 'op-h', CHILD1, AWAY);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.result, 'held');
  assert.equal(s.tg.of('sendRichMessage').length, 0);
  assert.deepEqual(heldFiles(s), ['op-h.json']);
  const rec = JSON.parse(readFileSync(join(s.botDir, 'held', 'op-h.json'), 'utf8'));
  assert.equal(rec.op, 'op-h');
  assert.equal(rec.sessionId, CHILD1);
  assert.equal(rec.text, Q);
  assert.equal(rec.questions, 1);
  assert.equal(rec.turnAt, 1796911277);
  assert.ok(Number.isFinite(rec.heldAt));
  assert.equal(statSync(join(s.botDir, 'held', 'op-h.json')).mode & 0o777, 0o600);
  assert.equal(readOp(s, 'op-h').state, 'held');
  noToken(s);
}));

test('notify --when-away: нет файла состояния сессии - turnAt null; вопросов в тексте нет - questions 0', () => withSetup({ input: 10, polled: true }, async (s) => {
  const r = await s.notify('Готово, ждите.', 'op-h', CHILD1, AWAY);
  assert.equal(r.o.result, 'held');
  const rec = JSON.parse(readFileSync(join(s.botDir, 'held', 'op-h.json'), 'utf8'));
  assert.equal(rec.turnAt, null);
  assert.equal(rec.questions, 0);
}));

test('notify --when-away: ввод 130 с назад - ушло сразу, held/ пуст', () => withSetup({ input: 130, polled: true }, async (s) => {
  const r = await s.notify(Q, 'op-h', CHILD1, AWAY);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.result, 'sent');
  assert.equal(s.tg.of('sendRichMessage').length, 1);
  assert.deepEqual(heldFiles(s), []);
}));

test('notify --when-away: нет поля lastInputAt ни у кого - ушло сразу, как до флага', () => withSetup({ polled: true }, async (s) => {
  const r = await s.notify(Q, 'op-h', CHILD1, AWAY);
  assert.equal(r.o.result, 'sent');
}));

test('notify без флага: ввод 10 с назад - ушло сразу, held/ нет', () => withSetup({ input: 10, polled: true }, async (s) => {
  const r = await s.notify(Q);
  assert.equal(r.o.result, 'sent');
  assert.equal(s.tg.of('sendRichMessage').length, 1);
  assert.equal(existsSync(join(s.botDir, 'held')), false);
}));

test('notify --when-away: повтор того же OP_ID - held, запись одна, в Telegram пусто', () => withSetup({ input: 10, polled: true }, async (s) => {
  await s.notify(Q, 'op-h', CHILD1, AWAY);
  const again = await s.notify('другой текст', 'op-h', CHILD1, AWAY);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.o.result, 'held');
  assert.deepEqual(heldFiles(s), ['op-h.json']);
  assert.equal(JSON.parse(readFileSync(join(s.botDir, 'held', 'op-h.json'), 'utf8')).text, Q, 'запись не перезаписана');
  assert.equal(s.tg.of('sendRichMessage').length, 0);
}));

test('notify --when-away: повтор OP_ID, снятого ботом (dropped) - код 0, dropped, ничего не шлёт', () => withSetup({ input: 10, polled: true }, async (s) => {
  await s.notify(Q, 'op-h', CHILD1, AWAY);
  writeFileSync(join(s.botDir, 'ops', 'op-h.json'), JSON.stringify({ state: 'dropped', reason: 'answered', sessionId: CHILD1, at: Date.now() }));
  const again = await s.notify(Q, 'op-h', CHILD1, AWAY);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.o.result, 'dropped');
  assert.equal(s.tg.of('sendRichMessage').length, 0);
}));

test('notify --when-away: новый OP_ID той же сессии снимает прежнюю запись (superseded) - и когда новый встал в очередь, и когда ушёл сразу', async () => {
  await withSetup({ input: 10, polled: true }, async (s) => {
    await s.notify(Q, 'op-1', CHILD1, AWAY);
    await s.notify('**1.** Другой?\n- a) Да\n- b) Нет', 'op-2', CHILD1, AWAY);
    assert.deepEqual(heldFiles(s), ['op-2.json']);
    assert.deepEqual({ state: readOp(s, 'op-1').state, reason: readOp(s, 'op-1').reason }, { state: 'dropped', reason: 'superseded' });
    assert.equal(readOp(s, 'op-2').state, 'held');
  });
  // Новый ушёл сразу (Стас отошёл): прежний вопрос в очереди всё равно снят.
  await withSetup({ input: 10, polled: true }, async (s) => {
    await s.notify(Q, 'op-1', CHILD1, AWAY);
    writeFileSync(join(s.dir, 'windows', 'box-a.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(s.dir, 'windows', 'box-a.json'), 'utf8')), lastInputAt: now() - 500 }));
    const r = await s.notify('**1.** Другой?\n- a) Да\n- b) Нет', 'op-2', CHILD1, AWAY);
    assert.equal(r.o.result, 'sent');
    assert.deepEqual(heldFiles(s), []);
    assert.equal(readOp(s, 'op-1').reason, 'superseded');
  });
});

test('notify --when-away: запись другой сессии новый вопрос не снимает', () => withSetup({ input: 10, polled: true }, async (s) => {
  await s.notify(Q, 'op-1', HEAD, AWAY);
  await s.notify(Q, 'op-2', CHILD1, AWAY);
  assert.deepEqual(heldFiles(s).sort(), ['op-1.json', 'op-2.json']);
}));

const NOTE = 'Готово, ждите.';

test('notify --when-away: уведомление без номеров ничего не снимает; новый вопрос снимает вопрос, но не уведомление', () => withSetup({ input: 10, polled: true }, async (s) => {
  await s.notify(Q, 'op-q1', CHILD1, AWAY);
  await s.notify(NOTE, 'op-n', CHILD1, AWAY);
  assert.deepEqual(heldFiles(s).sort(), ['op-n.json', 'op-q1.json']);
  assert.equal(readOp(s, 'op-q1').state, 'held');
  await s.notify(Q, 'op-q2', CHILD1, AWAY);
  assert.deepEqual(heldFiles(s).sort(), ['op-n.json', 'op-q2.json']);
  assert.equal(readOp(s, 'op-q1').reason, 'superseded');
  assert.equal(readOp(s, 'op-n').state, 'held');
  // Уведомление, ушедшее сразу, вопрос из очереди тоже не снимает.
  setInput(s, 500);
  assert.equal((await s.notify(NOTE, 'op-n2', CHILD1, AWAY)).o.result, 'sent');
  assert.deepEqual(heldFiles(s).sort(), ['op-n.json', 'op-q2.json']);
}));

test('notify --when-away: бот не опрашивал (нет offset.json) или давно - ушло сразу и сказано, что бот не работает', async () => {
  await withSetup({ input: 10 }, async (s) => {
    const r = await s.notify(Q, 'op-h', CHILD1, AWAY);
    assert.equal(r.o.result, 'sent');
    assert.match(r.o.warnings.join('\n'), /bot is not running/);
    assert.deepEqual(heldFiles(s), []);
  });
  await withSetup({ input: 10 }, async (s) => {
    mkdirSync(s.botDir, { recursive: true });
    writeFileSync(join(s.botDir, 'offset.json'), JSON.stringify({ offset: 0, polledAt: Date.now() - 4 * 60 * 1000 }));
    const r = await s.notify(Q, 'op-h', CHILD1, AWAY);
    assert.equal(r.o.result, 'sent');
    assert.match(r.o.warnings.join('\n'), /bot is not running/);
  });
});

test('notify --when-away: отошёл и бот лежит - предупреждения нет (шлёт и так)', () => withSetup({ input: 500 }, async (s) => {
  const r = await s.notify(Q, 'op-h', CHILD1, AWAY);
  assert.equal(r.o.result, 'sent');
  assert.deepEqual(r.o.warnings, []);
}));

// --- bot: очередь held/ ---

const setInput = (s, secAgo) => {
  const f = join(s.dir, 'windows', 'box-a.json');
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), lastInputAt: now() - secAgo }));
};
const writeAsked = (s) => writeFileSync(join(s.stateDir, `${CHILD1}.asked.json`), JSON.stringify({ id: 'x', questions: [] }));
const STATE = { state: 'review', turnAt: 100, turnFrom: 'human' };
// Вопрос в очереди: ход 100 закончился вопросом, Стас за компом, потом ушёл (или нет).
async function queued(s, { away = true, turn = STATE, asked = true, text = Q } = {}) {
  writeTurn(s, { ...turn, turnAt: 100 });
  const r = await s.notify(text, 'op-h', CHILD1, AWAY);
  assert.equal(r.o.result, 'held', r.stderr);
  if (asked) writeAsked(s);
  writeTurn(s, turn);
  if (away) setInput(s, 500);
}
const logOf = (r) => r.stderr.trim().split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));

test('bot --once: Стас отошёл - вопрос дослан с кнопками 1a, 1b, op sent, запись снята, лог без текста', () => withSetup({ input: 10, polled: true }, async (s) => {
  await queued(s);
  const r = await s.run(['bot', '--once']);
  assert.equal(r.status, 0, r.stderr);
  const [call] = s.tg.of('sendRichMessage');
  assert.ok(call.body.rich_message.html.startsWith('<p><code>.child-one</code></p>'));
  assert.deepEqual(call.body.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['p:1a', 'p:1b']);
  assert.equal(s.tg.of('sendRichMessage').length, 1);
  assert.deepEqual(heldFiles(s), []);
  assert.equal(readOp(s, 'op-h').state, 'sent');
  const sentLog = logOf(r).find((l) => l.event === 'held-sent');
  assert.equal(sentLog.op, 'op-h');
  assert.ok(!r.stderr.includes('Мержим'), 'текста вопроса в логе нет');
  // Кнопка дослан­ного вопроса работает как обычно.
  const rec = JSON.parse(readFileSync(join(s.botDir, 'msg', `${JSON.parse(readFileSync(join(s.botDir, 'last.json'), 'utf8')).messageId}.json`), 'utf8'));
  assert.equal(rec.sessionId, CHILD1);
  noToken(s);
}));

test('bot --once: Стас за компом - 0 вызовов отправки, запись и op на месте', () => withSetup({ input: 10, polled: true }, async (s) => {
  await queued(s, { away: false });
  const r = await s.run(['bot', '--once']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(s.tg.of('sendRichMessage').length, 0);
  assert.deepEqual(heldFiles(s), ['op-h.json']);
  assert.equal(readOp(s, 'op-h').state, 'held');
}));

test('bot --once: Стас ответил в окне (новый ход human) - не слать, op dropped answered', () => withSetup({ input: 10, polled: true }, async (s) => {
  await queued(s, { turn: { state: 'active', turnAt: 200, turnFrom: 'human' } });
  const r = await s.run(['bot', '--once']);
  assert.equal(s.tg.of('sendRichMessage').length, 0);
  assert.deepEqual(heldFiles(s), []);
  assert.deepEqual({ state: readOp(s, 'op-h').state, reason: readOp(s, 'op-h').reason }, { state: 'dropped', reason: 'answered' });
  assert.deepEqual(logOf(r).filter((l) => l.event === 'held-dropped').map((l) => [l.op, l.reason]), [['op-h', 'answered']]);
  const again = await s.notify(Q, 'op-h', CHILD1, AWAY);
  assert.equal(again.o.result, 'dropped');
}));

test('bot --once: ход извне (notice) после вопроса - вопрос остаётся и уходит', () => withSetup({ input: 10, polled: true }, async (s) => {
  await queued(s, { turn: { state: 'review', turnAt: 200, turnFrom: 'notice' } });
  await s.run(['bot', '--once']);
  assert.equal(s.tg.of('sendRichMessage').length, 1);
  assert.equal(readOp(s, 'op-h').state, 'sent');
}));

test('bot --once: вопрос задан посреди хода - ждёт конца хода и asked.json, потом уходит', () => withSetup({ input: 10, polled: true }, async (s) => {
  await queued(s, { turn: { state: 'active', turnAt: 100, turnFrom: 'human' }, asked: false });
  await s.run(['bot', '--once']);
  assert.equal(s.tg.of('sendRichMessage').length, 0, 'ход идёт, asked.json ещё нет');
  assert.deepEqual(heldFiles(s), ['op-h.json']);
  writeAsked(s);
  writeTurn(s, STATE);
  await s.run(['bot', '--once']);
  assert.equal(s.tg.of('sendRichMessage').length, 1);
}));

test('bot --once: ход закончился без asked.json (ответили в окне) - снят answered', () => withSetup({ input: 10, polled: true }, async (s) => {
  await queued(s, { asked: false });
  await s.run(['bot', '--once']);
  assert.equal(s.tg.of('sendRichMessage').length, 0);
  assert.equal(readOp(s, 'op-h').reason, 'answered');
}));

test('bot --once: упали посреди отправки (op sending) - второго сообщения нет, запись снята', () => withSetup({ input: 10, polled: true }, async (s) => {
  await queued(s);
  writeFileSync(join(s.botDir, 'ops', 'op-h.json'), JSON.stringify({ state: 'sending', sessionId: CHILD1, at: Date.now() }));
  const r = await s.run(['bot', '--once']);
  assert.equal(s.tg.of('sendRichMessage').length, 0);
  assert.deepEqual(heldFiles(s), []);
  assert.equal(logOf(r).find((l) => l.event === 'held-dropped').reason, 'interrupted');
}));

test('bot --once: отказ Telegram - запись на месте, op снова held, следующий опрос шлёт', () => withSetup({ input: 10, polled: true }, async (s) => {
  await queued(s);
  for (const m of ['sendRichMessage', 'sendMessage']) s.tg.fail(m, REFUSAL('Bad Request: chat not found'));
  const r = await s.run(['bot', '--once']);
  assert.equal(s.tg.of('sendRichMessage').length, 1);
  assert.deepEqual(heldFiles(s), ['op-h.json']);
  assert.equal(readOp(s, 'op-h').state, 'held');
  assert.ok(logOf(r).some((l) => l.event === 'held-retry' && l.op === 'op-h'));
  await s.run(['bot', '--once']);
  assert.equal(s.tg.of('sendRichMessage').length, 2);
  assert.deepEqual(heldFiles(s), []);
}));

test('bot --once: уведомление без номеров - уходит без кнопок, не дожидаясь конца хода', () => withSetup({ input: 10, polled: true }, async (s) => {
  await queued(s, { turn: { state: 'active', turnAt: 100, turnFrom: 'human' }, asked: false, text: NOTE });
  await s.run(['bot', '--once']);
  const [call] = s.tg.of('sendRichMessage');
  assert.equal(call.body.reply_markup, undefined);
}));

// Запись встала в очередь `ago` секунд назад.
const age = (s, op, ago) => {
  const f = join(s.botDir, 'held', `${op}.json`);
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), heldAt: Date.now() - ago * 1000 }));
};

test('bot --once: ввод позже окна 300 с - вопрос и уведомление сняты seen, даже если Стас снова отошёл', () => withSetup({ input: 10, polled: true }, async (s) => {
  await queued(s, { away: false });
  assert.equal((await s.notify(NOTE, 'op-n', CHILD1, AWAY)).o.result, 'held');
  age(s, 'op-h', 600);
  age(s, 'op-n', 600);
  setInput(s, 200); // позже heldAt + 300 и давнее AWAY_AFTER_SEC
  const r = await s.run(['bot', '--once']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([readOp(s, 'op-h').reason, readOp(s, 'op-n').reason], ['seen', 'seen']);
  assert.deepEqual(heldFiles(s), []);
  assert.equal(s.tg.of('sendRichMessage').length, 0);
}));

test('bot --once: окно из AWAY_WITHIN_SEC - ввод внутри него, вопрос уходит', () => withSetup({
  input: 10, polled: true, config: `TELEGRAM_BOT_TOKEN=${TOKEN}\nTELEGRAM_ALLOWED_USER_ID=1\nAWAY_WITHIN_SEC=1000\n`,
}, async (s) => {
  await queued(s);
  age(s, 'op-h', 600);
  setInput(s, 200);
  await s.run(['bot', '--once']);
  assert.equal(readOp(s, 'op-h').state, 'sent');
}));

const closeClaude = (s) => {
  writeFileSync(join(s.dir, '.claude', 'sessions', '2.json'), JSON.stringify({ pid: 2 ** 22 + 12345, sessionId: CHILD1, name: '.child-one', status: 'idle' }));
};

test('bot --once: сессия закрыта - уведомление без номеров всё равно уходит с именем и меткой head из записи', () => withSetup({ input: 10, polled: true, registry: { cwd: '/srv/demo' } }, async (s) => {
  headMark(s, CHILD1);
  await queued(s, { asked: false, text: NOTE });
  const rec = readHeld(s, 'op-h');
  assert.deepEqual([rec.name, rec.head, rec.cwd], ['.child-one', true, '/srv/demo']);
  closeClaude(s);
  rmSync(join(s.env.CCFZF_HEADS_DIR, `${CHILD1}.json`));
  await s.run(['bot', '--once']);
  assert.equal(readOp(s, 'op-h').state, 'sent');
  const [call] = s.tg.of('sendRichMessage');
  assert.ok(call.body.rich_message.html.startsWith('<p><code>.child-one</code></p>'), call.body.rich_message.html);
  const msg = readMsg(s, readOp(s, 'op-h').messageId);
  assert.deepEqual([msg.sessionName, msg.head], ['.child-one', true]);
}));

test('bot --once: codex закрыт - уведомление уходит с именем из записи', () => withSetup({ input: 10, polled: true }, async (s) => {
  member(s, CODEX, 'codex', 'co-codex');
  await s.notify(NOTE, 'op-c', CODEX, AWAY);
  member(s, CODEX, 'codex', 'co-codex', gone);
  stepAway(s);
  await s.run(['bot', '--once']);
  assert.equal(readOp(s, 'op-c').state, 'sent');
  assert.match(s.tg.of('sendRichMessage')[0].body.rich_message.html, /^<p><code>co-codex<\/code>/);
}));

test('bot --once: сессия закрыта - вопрос снят closed', () => withSetup({ input: 10, polled: true }, async (s) => {
  await queued(s);
  writeFileSync(join(s.dir, '.claude', 'sessions', '2.json'), JSON.stringify({ pid: 2 ** 22 + 12345, sessionId: CHILD1, name: '.child-one', status: 'idle' }));
  await s.run(['bot', '--once']);
  assert.equal(s.tg.of('sendRichMessage').length, 0);
  assert.equal(readOp(s, 'op-h').reason, 'closed');
}));

// --- notify из Codex и agy: сессии нет в реестре Claude, есть участник шины ---

const CODEX = '01a00000-0000-7000-8000-00000000c0de';
const AGY = 'a9a9a9a9-1111-4222-8333-444444444444';
const SPAWN = 'b7b7b7b7-1111-4222-8333-555555555555';

// Участник шины с настоящим процессом (этот тест), чтобы /proc признал его живым.
function member(s, id, tool, name, over = {}) {
  const p = procOf(process.pid);
  const dir = join(s.dir, '.ccfzf', 'bus', 'members');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({
    id, tool, name, cwd: s.dir, pid: p.pid, pidStarted: p.started, boot: p.boot, joinedAt: Date.now(), updatedAt: Date.now(), ...over,
  }));
}
const gone = { pidStarted: 1 };
const headMark = (s, id) => writeFileSync(join(s.env.CCFZF_HEADS_DIR, `${id}.json`), JSON.stringify({ sessionId: id }));
const readMsg = (s, id) => JSON.parse(readFileSync(join(s.botDir, 'msg', `${id}.json`), 'utf8'));
const readHeld = (s, op) => JSON.parse(readFileSync(join(s.botDir, 'held', `${op}.json`), 'utf8'));
const stepAway = (s) => {
  const f = join(s.dir, 'windows', 'box-a.json');
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), lastInputAt: now() - 500 }));
};
const stateOf = (s, id, o) => writeFileSync(join(s.stateDir, `${id}.state.json`), JSON.stringify(o));

test('notify: codex - участник шины: имя в шапке, метка head, сессия в записи', () => withSetup({}, async (s) => {
  member(s, CODEX, 'codex', 'co-codex');
  headMark(s, CODEX);
  const r = await s.notify(Q, 'op-c', CODEX);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.result, 'sent');
  assert.equal(r.o.name, 'co-codex');
  assert.equal(r.o.head, true);
  assert.match(s.tg.of('sendRichMessage')[0].body.rich_message.html, /^<p><code>co-codex<\/code><\/p>/);
  assert.equal(readMsg(s, r.o.messageId).sessionId, CODEX);
  assert.equal(readOp(s, 'op-c').state, 'sent');
}));

test('notify: agy по id запуска из реестра детей - сессия записана под agentId', () => withSetup({}, async (s) => {
  member(s, AGY, 'agy', 'exec-agy');
  writeFileSync(join(s.env.CCFZF_CHILDREN_DIR, `${SPAWN}.json`), JSON.stringify({ sessionId: SPAWN, agent: 'agy', agentId: AGY }));
  const r = await s.notify('Готово.', 'op-a', SPAWN);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.sessionId, AGY);
  assert.equal(r.o.name, 'exec-agy');
  assert.equal(r.o.head, false);
  assert.match(s.tg.of('sendRichMessage')[0].body.rich_message.html, /^<p><code>exec-agy<\/code>/);
}));

test('notify: codex и agy, чей процесс закрыт, и переехавший id - отказ, в Telegram пусто', () => withSetup({}, async (s) => {
  member(s, CODEX, 'codex', 'co-codex', gone);
  member(s, AGY, 'agy', 'exec-agy', { movedTo: SPAWN });
  for (const [id, op] of [[CODEX, 'op-c'], [AGY, 'op-a']]) {
    const r = await s.notify('текст', op, id);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout + r.stderr, /no live session/);
    assert.equal(existsSync(join(s.botDir, 'ops', `${op}.json`)), false, 'OP_ID не занят');
  }
  assert.equal(s.tg.of('sendRichMessage').length, 0);
}));

test('notify: запись участника шины не читается - codex отказ, Claude шлётся как раньше', () => withSetup({}, async (s) => {
  member(s, CODEX, 'codex', 'co-codex');
  writeFileSync(join(s.dir, '.ccfzf', 'bus', 'members', `${AGY}.json`), '{');
  const r = await s.notify('текст', 'op-c', CODEX);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /member record unreadable/);
  assert.equal((await s.notify('текст', 'op-1')).o.result, 'sent');
}));

test('notify --when-away: вопрос agy с дробным turnAt не снимается посреди хода, уходит, когда Стас отошёл', () => withSetup({ input: 10, polled: true }, async (s) => {
  member(s, AGY, 'agy', 'exec-agy');
  stateOf(s, AGY, { state: 'active', turnAt: 1796911277.25, turnFrom: 'human' });
  assert.equal((await s.notify(Q, 'op-a', AGY, AWAY)).o.result, 'held');
  assert.deepEqual([readHeld(s, 'op-a').turnAt, readHeld(s, 'op-a').tool], [1796911277.25, 'agy']);
  assert.equal((await s.run(['bot', '--once'])).status, 0);
  assert.equal(readOp(s, 'op-a').state, 'held', 'за компом - ждёт');
  stepAway(s);
  // Подтверждение инструмента посреди того же хода - вопрос всё ещё ждёт конца хода.
  stateOf(s, AGY, { state: 'question', turnAt: 1796911277.25, turnFrom: 'human' });
  await s.run(['bot', '--once']);
  assert.equal(readOp(s, 'op-a').state, 'held');
  // Ход кончился с тем же вопросом (asked.json) - уходит.
  stateOf(s, AGY, { state: 'review', turnAt: 1796911277.25, turnFrom: 'human' });
  writeFileSync(join(s.stateDir, `${AGY}.asked.json`), '{}');
  await s.run(['bot', '--once']);
  assert.equal(readOp(s, 'op-a').state, 'sent');
  assert.match(s.tg.of('sendRichMessage')[0].body.rich_message.html, /^<p><code>exec-agy<\/code>/);
}));

test('notify --when-away: новый ход Стаса у agy снимает вопрос (answered)', () => withSetup({ input: 10, polled: true }, async (s) => {
  member(s, AGY, 'agy', 'exec-agy');
  stateOf(s, AGY, { state: 'active', turnAt: 1796911277.25, turnFrom: 'human' });
  await s.notify(Q, 'op-a', AGY, AWAY);
  stateOf(s, AGY, { state: 'active', turnAt: 1796911300.5, turnFrom: 'human' });
  await s.run(['bot', '--once']);
  assert.equal(readOp(s, 'op-a').reason, 'answered');
  assert.equal(s.tg.of('sendRichMessage').length, 0);
}));

test('notify --when-away: codex без файла состояния ждёт, живой уходит, закрытый снят (closed)', () => withSetup({ input: 10, polled: true }, async (s) => {
  member(s, CODEX, 'codex', 'co-codex');
  headMark(s, CODEX);
  await s.notify(Q, 'op-c', CODEX, AWAY);
  await s.run(['bot', '--once']);
  assert.equal(readOp(s, 'op-c').state, 'held');
  stepAway(s);
  await s.run(['bot', '--once']);
  assert.equal(readOp(s, 'op-c').state, 'sent');
  assert.match(s.tg.of('sendRichMessage')[0].body.rich_message.html, /^<p><code>co-codex<\/code>/);

  const inputNow = join(s.dir, 'windows', 'box-a.json');
  writeFileSync(inputNow, JSON.stringify({ ...JSON.parse(readFileSync(inputNow, 'utf8')), lastInputAt: now() }));
  await s.notify(Q, 'op-d', CODEX, AWAY);
  member(s, CODEX, 'codex', 'co-codex', gone);
  stepAway(s);
  await s.run(['bot', '--once']);
  assert.equal(readOp(s, 'op-d').reason, 'closed');
  assert.equal(s.tg.of('sendRichMessage').length, 1);
}));

test('notify --when-away: запись codex в шине не читается - вопрос остаётся в очереди', () => withSetup({ input: 10, polled: true }, async (s) => {
  member(s, CODEX, 'codex', 'co-codex');
  await s.notify(Q, 'op-c', CODEX, AWAY);
  writeFileSync(join(s.dir, '.ccfzf', 'bus', 'members', `${CODEX}.json`), '{');
  stepAway(s);
  await s.run(['bot', '--once']);
  assert.equal(readOp(s, 'op-c').state, 'held');
  assert.deepEqual(heldFiles(s), ['op-c.json']);
  assert.equal(s.tg.of('sendRichMessage').length, 0);
}));

// Ответ в окно codex/agy - отдельная задача: сейчас бот отказывает и ничего не печатает.
test('bot --once: кнопка под уведомлением codex - ничего не напечатано, отказ в чат', () => withSetup({ polled: true }, async (s) => {
  member(s, CODEX, 'codex', 'co-codex');
  const stateFile = join(s.dir, 'state.json');
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  state.sessions.push({ id: CODEX, title: 'co-codex', window: { host: 'box-a', title: 'co-codex' } });
  writeFileSync(stateFile, JSON.stringify(state));
  const n = await s.notify(Q, 'op-c', CODEX);
  s.tg.updates.push(cbUpdate({ data: 'p:1a', messageId: n.o.messageId }));
  const r = await s.run(['bot', '--once']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(s.calls(), [], 'ssh к окну не звали');
  assert.equal(s.tg.of('sendMessage').at(-1).body.text, 'Не удалось отправить в co-codex: session is not running (no registry record)');
}));

test('bot --once пишет уровень лимита; сбой лимитов - limits-failed и код 0', () => withSetup({}, async (s) => {
  mkdirSync(join(s.dir, 'log'), { recursive: true });
  writeFileSync(join(s.dir, 'log', 'codex-usage.json'), JSON.stringify({
    fiveHour: { remainingPercent: 3, resetsAtUnix: now() + 3600 }, updated_at: new Date().toISOString(),
  }));
  writeFileSync(join(s.stateDir, `${HEAD}.snooze.json`), JSON.stringify({ until: now() + 600, at: now() }));
  const r = await s.run(['bot', '--once']);
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(readFileSync(join(s.dir, '.ccfzf', 'limits', 'codex.json'), 'utf8')).level, 'stop');
  assert.ok(HEAD in JSON.parse(readFileSync(join(s.dir, '.ccfzf', 'hints', 'snoozed.json'), 'utf8')));
  // Каталог уровней занят файлом: лимиты падают, бот - нет.
  rmSync(join(s.dir, '.ccfzf', 'limits'), { recursive: true });
  writeFileSync(join(s.dir, '.ccfzf', 'limits'), 'x');
  const broken = await s.run(['bot', '--once']);
  assert.equal(broken.status, 0);
  assert.match(broken.stderr, /"event":"limits-failed","agent":"codex"/);
}));
