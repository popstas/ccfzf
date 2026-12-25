// Ядро бота claude-wt (cli/lib/bot/core.mjs): фейковый Telegram (настоящий
// fetch по HTTP), фейковая печать, ускоренное время. Главный риск — чужой или
// не тот ввод в сессии: отправитель, маршрут, одноразовые кнопки.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_TMP } from './tmp.mjs';
import { fakeTelegram, msgUpdate, cbUpdate, TOKEN, USER, STRANGER } from './tg-fake.mjs';
import { createServer } from 'node:net';
import { createApi } from '../../cli/lib/bot/api.mjs';
import { createStore } from '../../cli/lib/bot/store.mjs';
import { createBot, TEXTS, VOICE_MARK } from '../../cli/lib/bot/core.mjs';
import { sttLoader } from '../../cli/lib/bot/stt.mjs';

const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';
const HEAD = '33333333-3333-4333-8333-333333333333';
const NAMES = { [S1]: 'child-one', [S2]: 'child-two', [HEAD]: 'wt-bot-head' };
const HEADS = new Set([HEAD]);
const OK = (id) => ({ ok: true, code: 0, result: 'ok', name: NAMES[id] });
const BUSY = { ok: false, code: 1, result: 'refused', reason: 'not-idle', error: 'session is busy, not idle' };

async function setup({ stt = 'none', results = [], loadStt, typeInto } = {}) {
  const tg = await fakeTelegram();
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-bot-'));
  const store = createStore(dir);
  const api = createApi({ token: TOKEN, base: tg.url });
  const clock = { t: Date.now() };
  const typed = [];
  const logs = [];
  const bot = createBot({
    api, store, config: { userId: String(USER), stt, token: TOKEN },
    typeInto: typeInto ?? ((id, text, meta) => {
      typed.push({ id, text, kind: meta.kind });
      const r = results.shift();
      return typeof r === 'function' ? r(id) : (r ?? OK(id));
    }),
    sessionName: (id) => NAMES[id] ?? null,
    isHead: (id) => HEADS.has(id),
    headOf: (id) => (HEADS.has(id) ? id : (id === S1 ? HEAD : null)),
    findHead: (name) => (name === 'wt-bot-head' ? { id: HEAD } : name === 'child-one' ? { error: 'child-one is not a head session (no head mark)' } : { error: `no session ${name}` }),
    loadStt,
    now: () => clock.t,
    // Ускоренное время: ожидание повтора сразу сдвигает часы.
    setTimer: (fn, ms) => { clock.t += ms; setImmediate(fn); },
    log: (o) => logs.push(o),
  });
  // Уведомление — так его записывает notify.
  const notice = (messageId, o = {}) => {
    const rec = { messageId, sessionId: S1, sessionName: NAMES[S1], op: `op${messageId}`, head: false, questions: [], selected: {}, answer: null, veto: null, vetoSent: false, at: clock.t, ...o };
    store.putMessage(rec);
    store.putLast({ sessionId: rec.sessionId, messageId });
    return rec;
  };
  const texts = () => tg.of('sendMessage').map((c) => c.body.text);
  return {
    tg, store, bot, typed, logs, clock, notice, texts,
    run: async (u, o) => { await bot.handleUpdate(u, o); await bot.idle(); },
    cleanup: async () => { await tg.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

async function withSetup(opts, fn) {
  const s = await setup(opts);
  try { await fn(s); } finally { await s.cleanup(); }
}

const Q1 = [{ n: 1, options: ['a', 'b'], recommended: 'a' }];
const Q2 = [{ n: 1, options: ['a', 'b'], recommended: null }, { n: 2, options: ['a', 'b', 'c'], recommended: 'b' }];

// --- отправитель: приёмочные ---

test('сообщение не от Стаса: ни ответа, ни печати, в логе без текста', () => withSetup({}, async (s) => {
  s.notice(10);
  await s.run(msgUpdate({ from: STRANGER, text: 'секретный текст rm -rf' }));
  // Свой user id, но чужой чат (группа): тоже мимо.
  await s.run(msgUpdate({ from: USER, chat: -1001234, text: 'секретный текст в группе' }));
  // Без from вовсе.
  const noFrom = msgUpdate({ text: 'секретный без from' });
  delete noFrom.message.from;
  await s.run(noFrom);
  assert.equal(s.typed.length, 0);
  assert.equal(s.tg.calls.length, 0, JSON.stringify(s.tg.calls));
  assert.equal(s.logs.filter((l) => l.event === 'ignored').length, 3);
  assert.ok(!JSON.stringify(s.logs).includes('секретный'), 'текст не попадает в лог');
}));

test('нажатие кнопки не от Стаса: ни answerCallbackQuery, ни печати, запись не тронута', () => withSetup({}, async (s) => {
  s.notice(10, { questions: Q1 });
  await s.run(cbUpdate({ from: STRANGER, data: 'p:1a', messageId: 10 }));
  await s.run(cbUpdate({ from: USER, chat: STRANGER, data: 'p:1b', messageId: 10 }));
  assert.equal(s.typed.length, 0);
  assert.equal(s.tg.calls.length, 0, JSON.stringify(s.tg.calls));
  assert.equal(s.store.getMessage(10).answer, null);
  assert.equal(s.logs.filter((l) => l.event === 'ignored' && l.kind === 'callback_query').length, 2);
}));

test('прочие виды апдейтов (edited_message) игнорируются', () => withSetup({}, async (s) => {
  s.notice(10);
  await s.run({ update_id: 1, edited_message: { message_id: 5, from: { id: USER }, chat: { id: USER }, text: 'x' } });
  assert.equal(s.typed.length, 0);
  assert.equal(s.tg.calls.length, 0);
}));

// --- кнопки ---

test('один вопрос: нажатие сразу печатает ответ, второе нажатие — уже отправлено', () => withSetup({}, async (s) => {
  s.notice(10, { questions: Q1 });
  await s.run(cbUpdate({ data: 'p:1b', messageId: 10 }));
  assert.deepEqual(s.typed, [{ id: S1, text: '1b', kind: 'answer' }]);
  assert.equal(s.store.getMessage(10).answer.text, '1b');
  const edit = s.tg.of('editMessageReplyMarkup').at(-1).body;
  assert.equal(edit.message_id, 10);
  assert.deepEqual(edit.reply_markup, { inline_keyboard: [] }, 'кнопки ответа сняты');
  assert.match(s.texts().at(-1), /Отправил в child-one: 1b/);
  await s.run(cbUpdate({ data: 'p:1a', messageId: 10 }));
  assert.equal(s.typed.length, 1, 'второй раз не печатается');
  assert.equal(s.tg.of('answerCallbackQuery').at(-1).body.text, TEXTS.already('1b'));
}));

test('несколько вопросов: отметки видны в кнопках, «Отправить» шлёт 1a 2c', () => withSetup({}, async (s) => {
  s.notice(10, { questions: Q2 });
  await s.run(cbUpdate({ data: 'p:1a', messageId: 10 }));
  assert.equal(s.typed.length, 0, 'отметка не печатает');
  const kb = s.tg.of('editMessageReplyMarkup').at(-1).body.reply_markup.inline_keyboard;
  assert.deepEqual(kb[0].map((b) => b.text), ['✅ 1a', '1b']);
  assert.deepEqual(kb[1].map((b) => b.text), ['2a', '2b ⭐', '2c']);
  assert.deepEqual(kb[2].map((b) => b.callback_data), ['s']);
  await s.run(cbUpdate({ data: 's', messageId: 10 }));
  assert.equal(s.typed.length, 0);
  assert.equal(s.tg.of('answerCallbackQuery').at(-1).body.text, TEXTS.missing([2]));
  await s.run(cbUpdate({ data: 'p:2b', messageId: 10 }));
  await s.run(cbUpdate({ data: 'p:2c', messageId: 10 })); // перевыбор
  await s.run(cbUpdate({ data: 'p:1b', messageId: 10 }));
  await s.run(cbUpdate({ data: 'p:1b', messageId: 10 })); // снять
  await s.run(cbUpdate({ data: 'p:1a', messageId: 10 }));
  await s.run(cbUpdate({ data: 's', messageId: 10 }));
  assert.deepEqual(s.typed, [{ id: S1, text: '1a 2c', kind: 'answer' }]);
  await s.run(cbUpdate({ data: 's', messageId: 10 }));
  assert.equal(s.typed.length, 1);
}));

test('подделанные и устаревшие кнопки ничего не печатают', () => withSetup({}, async (s) => {
  s.notice(10, { questions: Q1 });
  for (const data of ['p:3a', 'p:1c', 'x', 'p:1a; rm -rf /', '', 'v', 'rc', 's']) {
    await s.run(cbUpdate({ data, messageId: 10 }));
  }
  await s.run(cbUpdate({ data: 'p:1a', messageId: 999 })); // неизвестное сообщение
  assert.equal(s.typed.length, 0);
  assert.equal(s.tg.of('answerCallbackQuery').length, 9);
}));

// --- текст ---

test('reply на сообщение бота — в его сессию, а не в последнюю', () => withSetup({}, async (s) => {
  s.notice(10, { sessionId: S2, sessionName: NAMES[S2] });
  s.notice(11); // последнее — S1
  await s.run(msgUpdate({ text: 'делай вариант B', reply: 10 }));
  assert.deepEqual(s.typed, [{ id: S2, text: 'делай вариант B', kind: 'text' }]);
  assert.match(s.texts().at(-1), /Отправил в child-two/);
  // Reply на ответ бота «Отправил в …» — туда же.
  const botMsg = s.tg.of('sendMessage').length + 99;
  await s.run(msgUpdate({ text: 'и ещё', reply: botMsg }));
  assert.equal(s.typed.at(-1).id, S2);
}));

test('reply на неизвестное сообщение — не печатать', () => withSetup({}, async (s) => {
  s.notice(10);
  await s.run(msgUpdate({ text: 'куда это?', reply: 5 }));
  assert.equal(s.typed.length, 0);
  assert.equal(s.texts().at(-1), TEXTS.unknownReply);
}));

test('текст без reply — в сессию последнего уведомления, бот называет её', () => withSetup({}, async (s) => {
  s.notice(10, { sessionId: S2, sessionName: NAMES[S2] });
  s.notice(11);
  await s.run(msgUpdate({ text: '/compact' }));
  assert.deepEqual(s.typed, [{ id: S1, text: '/compact', kind: 'text' }]);
  assert.equal(s.texts().at(-1), TEXTS.sent('child-one', '/compact'));
}));

test('без уведомлений текст без reply не печатается', () => withSetup({}, async (s) => {
  await s.run(msgUpdate({ text: 'привет' }));
  assert.equal(s.typed.length, 0);
  assert.equal(s.texts().at(-1), TEXTS.noLast);
}));

test('сообщение старше 10 минут (бот лежал) не печатается', () => withSetup({}, async (s) => {
  s.notice(10);
  await s.run(msgUpdate({ text: 'старое', date: Math.floor(Date.now() / 1000) - 11 * 60 }));
  assert.equal(s.typed.length, 0);
  assert.match(s.texts().at(-1), /11 мин назад/);
}));

test('кнопка из очереди после долгого простоя бота не печатается', () => withSetup({}, async (s) => {
  s.notice(10, { questions: Q1 });
  await s.run(cbUpdate({ data: 'p:1a', messageId: 10 }), { backlogStale: true });
  assert.equal(s.typed.length, 0);
  assert.equal(s.tg.of('answerCallbackQuery').at(-1).body.text, TEXTS.backlog);
  assert.equal(s.store.getMessage(10).answer, null);
}));

// --- занята → повтор ---

test('сессия занята: «занята, повторю», повтор через 30 с, потом печать', () => withSetup({ results: [BUSY, { ...BUSY, reason: 'input-busy' }] }, async (s) => {
  s.notice(10, { questions: Q1 });
  const t0 = s.clock.t;
  await s.run(cbUpdate({ data: 'p:1a', messageId: 10 }));
  assert.equal(s.typed.length, 3);
  assert.equal(s.clock.t - t0, 60 * 1000);
  const t = s.texts();
  assert.equal(t.filter((x) => x === TEXTS.busy('child-one', 'работает')).length, 1, 'сообщает один раз');
  assert.match(t.at(-1), /Отправил в child-one: 1a/);
}));

test('занята 10 минут: «не удалось» с причиной, кнопки возвращаются', () => withSetup({ results: Array(100).fill({ ...BUSY, reason: 'question' }) }, async (s) => {
  s.notice(10, { questions: Q1 });
  const t0 = s.clock.t;
  await s.run(cbUpdate({ data: 'p:1a', messageId: 10 }));
  assert.equal(s.typed.length, 21);
  assert.ok(s.clock.t - t0 <= 10 * 60 * 1000);
  assert.equal(s.texts().at(-1), TEXTS.gaveUp('child-one', 'ждёт ответа в диалоге'));
  assert.equal(s.store.getMessage(10).answer, null, 'можно нажать снова');
  const kb = s.tg.of('editMessageReplyMarkup').at(-1).body.reply_markup.inline_keyboard;
  assert.deepEqual(kb[0].map((b) => b.callback_data), ['p:1a', 'p:1b']);
}));

test('исход неизвестен (код 3): без повтора, кнопки не возвращаются', () => withSetup({ results: [{ ok: false, code: 3, result: 'unknown', reason: 'unknown', error: 'ssh: timeout' }] }, async (s) => {
  s.notice(10, { questions: Q1 });
  await s.run(cbUpdate({ data: 'p:1a', messageId: 10 }));
  assert.equal(s.typed.length, 1);
  assert.match(s.texts().at(-1), /Не знаю, дошло ли до child-one: ssh: timeout/);
  assert.equal(s.store.getMessage(10).answer.text, '1a');
}));

test('отказ без повтора (нет окна): «не удалось» с причиной', () => withSetup({ results: [{ ok: false, code: 2, reason: 'no-window', error: 'session has no window' }] }, async (s) => {
  s.notice(10);
  await s.run(msgUpdate({ text: 'да' }));
  assert.equal(s.typed.length, 1);
  assert.equal(s.texts().at(-1), TEXTS.failed('child-one', 'session has no window'));
}));

test('второй ответ в занятую сессию ждёт в очереди за первым', () => withSetup({ results: [BUSY, OK(S1), OK(S1)] }, async (s) => {
  s.notice(10);
  await s.bot.handleUpdate(msgUpdate({ text: 'первый' }));
  await s.bot.handleUpdate(msgUpdate({ text: 'второй' }));
  await s.bot.idle();
  assert.deepEqual(s.typed.map((x) => x.text), ['первый', 'первый', 'второй']);
}));

// --- вето и /rc ---

test('вето: кнопка печатает «вето NNNN» один раз', () => withSetup({}, async (s) => {
  s.notice(10, { veto: '0001' });
  await s.run(cbUpdate({ data: 'v', messageId: 10 }));
  assert.deepEqual(s.typed, [{ id: S1, text: 'вето 0001', kind: 'veto' }]);
  await s.run(cbUpdate({ data: 'v', messageId: 10 }));
  assert.equal(s.typed.length, 1);
  assert.equal(s.tg.of('answerCallbackQuery').at(-1).body.text, TEXTS.vetoSent);
}));

test('/rc кнопкой у head: /remote-control и «смотри приложение Claude, вкладка Code»', () => withSetup({}, async (s) => {
  s.notice(10, { sessionId: HEAD, sessionName: NAMES[HEAD], head: true });
  await s.run(cbUpdate({ data: 'rc', messageId: 10 }));
  assert.deepEqual(s.typed, [{ id: HEAD, text: '/remote-control', kind: 'rc' }]);
  assert.equal(s.texts().at(-1), TEXTS.rcOn('wt-bot-head'));
  assert.match(s.texts().at(-1), /приложение Claude, вкладка Code/);
}));

test('/rc без имени — в head последнего уведомления; с именем — только head', () => withSetup({}, async (s) => {
  s.notice(10); // от ребёнка S1, его head — HEAD
  await s.run(msgUpdate({ text: '/rc' }));
  assert.deepEqual(s.typed, [{ id: HEAD, text: '/remote-control', kind: 'rc' }]);
  await s.run(msgUpdate({ text: '/rc@popstas_claude_wt_bot wt-bot-head' }));
  assert.equal(s.typed.length, 2);
  assert.equal(s.typed[1].id, HEAD);
  await s.run(msgUpdate({ text: '/rc child-one' }));
  assert.equal(s.typed.length, 2, 'не head — не печатать');
  assert.match(s.texts().at(-1), /not a head/);
}));

test('/rc без head по реестру — «не нашёл», не печатать', () => withSetup({}, async (s) => {
  s.notice(10, { sessionId: S2, sessionName: NAMES[S2] });
  await s.run(msgUpdate({ text: '/rc' }));
  assert.equal(s.typed.length, 0);
  assert.equal(s.texts().at(-1), TEXTS.rcNoHead);
}));

test('/start — справка, не печать', () => withSetup({}, async (s) => {
  s.notice(10);
  await s.run(msgUpdate({ text: '/start' }));
  assert.equal(s.typed.length, 0);
  assert.equal(s.texts().at(-1), TEXTS.help);
}));

// --- голос ---

const VOICE = { file_id: 'v1', duration: 5, mime_type: 'audio/ogg' };

test('голос при STT=none: «голос пока не подключён», файл не качается', () => withSetup({ stt: 'none' }, async (s) => {
  s.notice(10);
  await s.run(msgUpdate({ voice: VOICE }));
  assert.equal(s.texts().at(-1), TEXTS.voiceOff);
  assert.equal(s.tg.of('getFile').length, 0);
  assert.equal(s.typed.length, 0);
}));

test('голос → распознанный текст → печать в сессию по правилам текста', async () => {
  const seen = [];
  const loadStt = async () => ({ ok: true, transcribe: async (file, { config, signal }) => { seen.push({ file, config, signal }); return { ok: true, text: ' сделай 1a ' }; } });
  await withSetup({ stt: 'whisper', loadStt }, async (s) => {
    s.tg.files['voice/v1.oga'] = 'OGGDATA';
    s.notice(10, { sessionId: S2, sessionName: NAMES[S2] });
    s.notice(11);
    await s.run(msgUpdate({ voice: VOICE, reply: 10 }));
    assert.deepEqual(s.typed, [{ id: S2, text: '🎤 сделай 1a', kind: 'voice' }]);
    assert.equal(VOICE_MARK, '🎤 ');
    const t = s.texts();
    // «Распознал» — без пометки, в сессию — с ней.
    assert.deepEqual(t.slice(-3), [TEXTS.voiceWait, TEXTS.voiceText('сделай 1a'), TEXTS.sent('child-two', '🎤 сделай 1a')]);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].config.token, undefined, 'провайдеру — конфиг без токена');
    assert.ok(seen[0].signal);
  });
});

test('голос длиннее 2 минут: отказ, файл не качается', async () => {
  let called = 0;
  const loadStt = async () => ({ ok: true, transcribe: async () => { called++; return { ok: true, text: 'x' }; } });
  await withSetup({ stt: 'whisper', loadStt }, async (s) => {
    s.notice(10);
    await s.run(msgUpdate({ voice: { ...VOICE, duration: 121 } }));
    assert.equal(s.texts().at(-1), TEXTS.voiceLong(121));
    assert.equal(s.tg.of('getFile').length, 0);
    assert.equal(called, 0);
    assert.equal(s.typed.length, 0);
  });
});

test('провайдер ответил ошибкой: «распознавание недоступно», не печатать', async () => {
  const loadStt = async () => ({ ok: true, transcribe: async () => ({ ok: false, error: 'service down' }) });
  await withSetup({ stt: 'whisper', loadStt }, async (s) => {
    s.tg.files['voice/v1.oga'] = 'OGG';
    s.notice(10);
    await s.run(msgUpdate({ voice: VOICE }));
    assert.equal(s.texts().at(-1), TEXTS.voiceFail('service down'));
    assert.equal(s.typed.length, 0);
  });
});

test('голосовые по одному, остальные апдейты не ждут распознавания', async () => {
  let active = 0;
  let maxActive = 0;
  const gates = [];
  const loadStt = async () => ({
    ok: true,
    transcribe: async () => {
      active++; maxActive = Math.max(maxActive, active);
      await new Promise((r) => gates.push(r));
      active--;
      return { ok: true, text: `голос ${gates.length}` };
    },
  });
  await withSetup({ stt: 'whisper', loadStt }, async (s) => {
    s.tg.files['voice/v1.oga'] = 'OGG';
    s.notice(10);
    await s.bot.handleUpdate(msgUpdate({ voice: VOICE }));
    await s.bot.handleUpdate(msgUpdate({ voice: VOICE }));
    await s.bot.handleUpdate(msgUpdate({ text: 'текст, пока идёт распознавание' }));
    for (let i = 0; i < 50 && s.typed.length === 0; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(s.typed.map((x) => x.text), ['текст, пока идёт распознавание']);
    for (let i = 0; i < 100 && gates.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    gates.shift()();
    for (let i = 0; i < 100 && gates.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    gates.shift()();
    await s.bot.idle();
    assert.equal(maxActive, 1);
    assert.equal(s.typed.length, 3);
  });
});

test('STT=whisper без модуля провайдера — понятная ошибка, не падение', async () => {
  const load = sttLoader({ stt: 'whisper' }, { CLAUDE_WT_BOT_STT_MODULE: join(TEST_TMP, 'no-such-stt-provider.mjs') });
  const r = await load();
  assert.equal(r.ok, false);
  assert.match(r.error, /not installed|failed to load/);
  // Без переопределения грузится настоящий cli/lib/stt-whisper.mjs.
  const real = await sttLoader({ stt: 'whisper' }, {})();
  assert.equal(real.ok, true);
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-stt-'));
  try {
    const mod = join(dir, 'fake-stt.mjs');
    writeFileSync(mod, 'export async function transcribe(f, { config }) { return { ok: true, text: "из файла " + config.STT_URL }; }\n');
    const r2 = await sttLoader({ stt: 'whisper' }, { CLAUDE_WT_BOT_STT_MODULE: mod })();
    assert.equal(r2.ok, true);
    assert.deepEqual(await r2.transcribe('/x.oga', { config: { STT_URL: 'http://h' } }), { ok: true, text: 'из файла http://h' });
    const off = await sttLoader({ stt: 'none' }, { CLAUDE_WT_BOT_STT_MODULE: mod })();
    assert.equal(off.ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- токен ---

test('токен не попадает в ошибки API и лог', async () => {
  const tg = await fakeTelegram();
  try {
    const api = createApi({ token: TOKEN, base: tg.url });
    tg.fail('sendMessage', 'destroy');
    await assert.rejects(api.call('sendMessage', { chat_id: 1, text: 'x' }), (e) => !e.message.includes(TOKEN) && !e.stack.includes(TOKEN) && e.delivered === null);
    tg.fail('sendMessage', { status: 400 });
    await assert.rejects(api.call('sendMessage', { chat_id: 1, text: 'x' }), (e) => !e.message.includes(TOKEN) && e.delivered === false);
    const dead = createApi({ token: TOKEN, base: 'http://127.0.0.1:1' });
    await assert.rejects(dead.call('getMe'), (e) => !e.message.includes(TOKEN) && /network error/.test(e.message));
  } finally { await tg.close(); }
});

test('соединения не было - delivered false: сообщение точно не ушло', async () => {
  // Порт освобождён только что: на нём никто не слушает, ECONNREFUSED.
  const port = await new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const api = createApi({ token: TOKEN, base: `http://127.0.0.1:${port}` });
  await assert.rejects(api.call('sendMessage', { chat_id: 1, text: 'x' }), (e) => e.delivered === false && /ECONNREFUSED/.test(e.message));
});

test('сбой фоновой работы (голос) — в лог, процесс не падает', async () => {
  const loadStt = async () => ({ ok: true, transcribe: async () => ({ ok: true, text: 'x' }) });
  await withSetup({ stt: 'whisper', loadStt }, async (s) => {
    s.notice(10);
    s.store.voicePath = () => { throw new Error('mkdir failed'); };
    await s.run(msgUpdate({ voice: VOICE }));
    assert.equal(s.typed.length, 0);
    assert.ok(s.logs.some((l) => l.event === 'background-failed' && /mkdir failed/.test(l.error)), JSON.stringify(s.logs));
  });
});

test('снятое новым уведомлением: ответ не печатается, «Вето» и «/rc» работают', () => withSetup({}, async (s) => {
  s.notice(10, { sessionId: HEAD, sessionName: NAMES[HEAD], head: true, questions: Q2, veto: '0004', retired: true });
  await s.run(cbUpdate({ data: 'p:1a', messageId: 10 }));
  await s.run(cbUpdate({ data: 's', messageId: 10 }));
  assert.equal(s.typed.length, 0);
  assert.equal(s.tg.of('answerCallbackQuery').at(-1).body.text, TEXTS.oldButton);
  await s.run(cbUpdate({ data: 'v', messageId: 10 }));
  await s.run(cbUpdate({ data: 'rc', messageId: 10 }));
  assert.deepEqual(s.typed.map((x) => x.text), ['вето 0004', '/remote-control']);
}));
