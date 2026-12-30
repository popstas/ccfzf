// Уровень пятичасового лимита по остатку и темпу (cli/lib/limits.mjs) и тексты подсказки.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { THRESHOLDS, readUsage, addSample, limitLevel, limitTexts } from '../../cli/lib/limits.mjs';

process.env.TZ = 'UTC';

const NOW = 1_800_000_000;
const u = (left, resetIn = 3600, age = 60) => ({ left, resetsAt: NOW + resetIn, at: NOW - age });
const s = (left, minAgo) => ({ left, at: NOW - minAgo * 60 - 60 });
const FAST = [s(40, 20), s(30, 10), s(20, 0)];
const level = (agent, usage, samples = [], prev = null) => limitLevel({ agent, usage, samples, now: NOW, prev })?.level ?? null;
const file = (left, resetsAt, updated = NOW - 60) => ({
  fiveHour: { remainingPercent: left, resetsAtUnix: resetsAt }, updated_at: new Date(updated * 1000).toISOString(),
});

test('пороги остатка', () => {
  assert.deepEqual(THRESHOLDS, { claude: 2, codex: 15, agy: 10 });
});

test('порог включительно, у каждого агента свой', () => {
  assert.equal(level('codex', u(15)), 'stop');
  assert.equal(level('codex', u(16)), null);
  assert.equal(level('agy', u(10)), 'stop');
  assert.equal(level('agy', u(11)), null);
  assert.equal(level('claude', u(2)), 'stop');
  assert.equal(level('claude', u(3)), null);
});

test('старые данные: ниже порога верны до сброса, выше - неизвестно', () => {
  assert.equal(level('codex', u(5, 3600, 7200)), 'stop');
  assert.equal(level('codex', u(20, 3600, 901), FAST), null);
});

test('soon: порог по темпу наступит раньше сброса', () => {
  assert.equal(level('codex', u(20), FAST), 'soon');
  const v = limitLevel({ agent: 'codex', usage: u(20), samples: FAST, now: NOW, prev: null });
  assert.deepEqual(v, { level: 'soon', left: 20, resetsAt: NOW + 3600, until: NOW + 3660, hitAt: NOW + 240 });
});

test('soon нет: сброс раньше порога, замеров мало, окно замеров короткое, расхода нет, порог далеко', () => {
  assert.equal(level('codex', u(20, 240), FAST), null);
  assert.equal(level('codex', u(20), FAST.slice(1)), null);
  assert.equal(level('codex', u(20), [s(29, 9), s(25, 5), s(20, 0)]), null);
  assert.equal(level('codex', u(20), [s(20, 20), s(20, 10), s(20, 0)]), null);
  assert.equal(level('codex', u(60), [s(62, 20), s(61, 10), s(60, 0)]), null);
});

test('soon: замеры старше 30 минут в темп не идут', () => {
  assert.equal(level('codex', u(20), [s(90, 90), s(21, 10), s(20, 0)]), null);
});

test('прошедший сброс и нет данных - уровня нет', () => {
  assert.equal(level('codex', u(0, 0)), null);
  assert.equal(level('codex', u(0, -5)), null);
  assert.equal(level('codex', null), null);
});

test('keeps until: сброс сдвинулся на секунды - until прежний', () => {
  const prev = { until: NOW + 3660 };
  assert.equal(limitLevel({ agent: 'codex', usage: u(5, 3603), samples: [], now: NOW, prev }).until, NOW + 3660);
  assert.equal(limitLevel({ agent: 'codex', usage: u(5, 3600 + 700), samples: [], now: NOW, prev }).until, NOW + 3600 + 700 + 60);
});

test('readUsage: остаток, сброс и время замера; прошедший сброс - 100; чисел нет - null', () => {
  assert.deepEqual(readUsage(file(12, NOW + 100), NOW), { left: 12, resetsAt: NOW + 100, at: NOW - 60 });
  assert.equal(readUsage(file(0, NOW), NOW).left, 100);
  assert.equal(readUsage({ updated_at: new Date().toISOString() }, NOW), null);
  assert.equal(readUsage(file(null, NOW + 100), NOW), null);
  assert.equal(readUsage(file(5, '1800'), NOW), null);
  assert.equal(readUsage({ ...file(5, NOW + 100), updated_at: 'вчера' }, NOW), null);
  assert.equal(readUsage(null, NOW), null);
  assert.equal(readUsage([], NOW), null);
});

test('addSample: только новый замер, новое окно начинает заново, старше 30 минут - долой', () => {
  const at = (min, left, resetsAt = NOW + 3600) => ({ left, resetsAt, at: NOW + min * 60 });
  let list = addSample([], at(0, 40));
  list = addSample(list, at(0, 39));
  assert.equal(list.length, 1);
  list = addSample(list, at(10, 30, NOW + 3603));
  assert.deepEqual(list.map((x) => x.left), [40, 30]);
  list = addSample(list, at(31, 20));
  assert.deepEqual(list.map((x) => x.left), [30, 20]);
  list = addSample(list, at(32, 99, NOW + 3600 + 18000));
  assert.deepEqual(list.map((x) => x.left), [99]);
});

const verdict = (level_, extra = {}) => ({ level: level_, left: 12, resetsAt: NOW + 3600, until: NOW + 3660, ...extra });
const hm = (sec) => new Date(sec * 1000).toISOString().slice(11, 16);
const RESET = hm(NOW + 3600);
const UNTIL = hm(NOW + 3660);

test('тексты stop: codex и agy ждут письмо, вне шины - скажи Стасу', () => {
  const head = `Лимит codex на исходе: осталось 12% пятичасового окна, сброс в ${RESET}. Останови работу и жди до ${UNTIL}: новых команд и детей не запускай, своё незакоммиченное закоммить в рабочую ветку, выполни \`claude-wt wait set --kind external --ask "лимит codex до ${UNTIL}"\` и закончи ход. `;
  assert.deepEqual(limitTexts('codex', verdict('stop')), {
    text: `${head}В ${UNTIL} тебя разбудит письмо, тогда продолжай с этого места.`,
    textAlone: `${head}Сам ты не проснёшься: скажи Стасу, что продолжить можно после ${UNTIL}.`,
  });
  assert.match(limitTexts('agy', verdict('stop')).text, /^Лимит agy на исходе/);
});

test('тексты stop: claude ставит себе CronCreate', () => {
  const t = limitTexts('claude', verdict('stop', { left: 1.6 }));
  assert.equal(t.text, t.textAlone);
  assert.match(t.text, /осталось 1% пятичасового окна/);
  assert.ok(t.text.endsWith(`и закончи ход. До этого поставь себе разовый CronCreate на ${UNTIL} с текстом «Лимит вернулся, продолжай с места остановки». Откажут в CronCreate - не обходи отказ, скажи Стасу, что продолжить можно после ${UNTIL}.`), t.text);
});

test('текст soon - прогноз, а не остановка: порог агента, без времени сброса', () => {
  for (const [agent, threshold] of [['claude', 2], ['codex', 15], ['agy', 10]]) {
    const text = `Прогноз по лимиту ${agent}: при нынешнем темпе к ${hm(NOW + 600)} останется ${threshold}%. Это прогноз, не остановка: продолжай, но небольшими шагами с коммитом после каждого. Останавливайся только по отдельной подсказке «Останови работу».`;
    assert.deepEqual(limitTexts(agent, verdict('soon', { hitAt: NOW + 600 })), { text, textAlone: text });
  }
});
