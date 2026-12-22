// Чистые части бота claude-wt (cli/lib/bot/message.mjs) и разбор конфига.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withHeader, vetoOf, splitText, keyboard, parseData, answerOf, storeQuestions, ANSWER } from '../../cli/lib/bot/message.mjs';
import { parseEnv, publicConfig } from '../../cli/lib/bot/config.mjs';

test('шапка: [имя], а если текст уже начинается с имени — без неё', () => {
  assert.equal(withHeader('child-one', 'Готово.'), '[child-one]\n\nГотово.');
  assert.equal(withHeader('wt-bot-head', 'wt-bot-head: готово'), 'wt-bot-head: готово');
  assert.equal(withHeader('wt-bot-head', 'wt-bot-head готово'), 'wt-bot-head готово');
  // Имя — целым словом: другая сессия не выдаст себя за head.
  assert.equal(withHeader('wt-bot', 'wt-bot-head: готово'), '[wt-bot]\n\nwt-bot-head: готово');
  assert.equal(withHeader(null, 'x'), 'x');
});

test('вето — только по ADR NNNN в первой строке', () => {
  assert.equal(vetoOf('ADR 0001: бот\nтекст'), '0001');
  assert.equal(vetoOf('  Предлагаю ADR-0012 про шину'), '0012');
  assert.equal(vetoOf('Текст\nADR 0001'), null);
  assert.equal(vetoOf('ADR 12'), null);
});

test('нарезка: части не длиннее предела, текст сохраняется', () => {
  const text = Array.from({ length: 300 }, (_, i) => `строка ${i} ${'x'.repeat(30)}`).join('\n');
  const parts = splitText(text, 1000);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 1000));
  assert.equal(parts.join('\n'), text);
  const long = 'y'.repeat(2500);
  assert.deepEqual(splitText(long, 1000).map((p) => p.length), [1000, 1000, 500]);
  assert.deepEqual(splitText('коротко'), ['коротко']);
});

test('callback_data: только свои формы', () => {
  assert.deepEqual(parseData('p:12c'), { kind: 'pick', n: 12, letter: 'c' });
  for (const bad of ['p:0a', 'p:1000a', 'p:1A', 'p:1ab', 'p:1a ', 'vv', 'rc2', null, undefined, '']) assert.equal(parseData(bad), null, String(bad));
  assert.deepEqual(parseData('p:101a'), { kind: 'pick', n: 101, letter: 'a' });
  assert.deepEqual(parseData('s'), { kind: 'send' });
  assert.deepEqual(parseData('v'), { kind: 'veto' });
  assert.deepEqual(parseData('rc'), { kind: 'rc' });
});

test('ответ: порядок вопросов, недостающие названы; формат печати узкий', () => {
  const rec = { questions: [{ n: 2, options: ['a', 'b'] }, { n: 1, options: ['a', 'b'] }], selected: { 1: 'b' } };
  assert.deepEqual(answerOf(rec), { missing: [2] });
  rec.selected[2] = 'a';
  assert.deepEqual(answerOf(rec), { text: '2a 1b' });
  assert.ok(ANSWER.test('1a 2b'));
  assert.ok(!ANSWER.test('1a; rm'));
  assert.ok(ANSWER.test('101a 102b'));
  assert.ok(!ANSWER.test('1000a'));
});

test('вопросы из choices.py: мусор отбрасывается', () => {
  assert.deepEqual(storeQuestions([
    { n: 1, options: { a: 'x', b: 'y' }, recommended: 'b' },
    { n: 2, options: { a: 'x' } },
    { n: 'x', options: { a: 1, b: 2 } },
    { n: 3, options: { a: 'x', B: 'y', b: 'z' }, recommended: '<script>' },
  ]), [{ n: 1, options: ['a', 'b'], recommended: 'b' }, { n: 3, options: ['a', 'b'], recommended: null }]);
  assert.deepEqual(storeQuestions(null), []);
  const ab = { a: 'x', b: 'y' };
  assert.deepEqual(storeQuestions([100, 999, 1000].map((n) => ({ n, options: ab }))).map((q) => q.n), [100, 999]);
});

test('клавиатура: кнопки /rc нет и у head; после ответа и вето — пусто', () => {
  const rec = { questions: [{ n: 1, options: ['a', 'b'] }], head: true, veto: '0001', answer: { text: '1a' }, vetoSent: true };
  assert.equal(keyboard(rec), null);
  assert.deepEqual(keyboard({ questions: [], head: true, veto: '0001' }), { inline_keyboard: [[{ text: 'Вето', callback_data: 'v' }]] });
  assert.equal(keyboard({ questions: [] }), null);
  // Снятое новым уведомлением: без кнопок ответа, «Вето» на месте.
  const retired = { questions: [{ n: 1, options: ['a', 'b'] }, { n: 2, options: ['a', 'b'] }], head: true, veto: '0001', retired: true };
  assert.deepEqual(keyboard(retired).inline_keyboard.map((r) => r.map((b) => b.callback_data)), [['v']]);
  assert.equal(keyboard({ questions: [{ n: 1, options: ['a', 'b'] }], retired: true }), null);
});

test('конфиг: KEY=VALUE, кавычки, комментарии; publicConfig без токена', () => {
  assert.deepEqual(parseEnv('# c\nexport A=1\nB="два"\nC=\'3\'\n\nbroken line\n'), { A: '1', B: 'два', C: '3' });
  assert.deepEqual(publicConfig({ token: 't', TELEGRAM_BOT_TOKEN: 't', STT_URL: 'u', userId: '1' }), { STT_URL: 'u', userId: '1' });
});
