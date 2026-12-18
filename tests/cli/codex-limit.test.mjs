// Порог квоты codex перед claude-wt review: чистое решение «пускать / нет» по JSON и времени.
// Запуск CLI с проверкой - в review.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limitVerdict } from '../../cli/lib/codex-limit.mjs';

const NOW = Date.parse('2026-12-18T12:00:00Z');
const inSec = (sec) => NOW / 1000 + sec;

// Ответ codex-usage.json: остаток 5h и недели, по умолчанию свежий и с сбросом впереди.
const usage = (five, week, { fiveReset = inSec(4800), weekReset = inSec(2 * 86400 + 5 * 3600), updatedAt = NOW - 60000 } = {}) => ({
  fiveHour: { remainingPercent: five, resetsAtUnix: fiveReset },
  weekly: { remainingPercent: week, resetsAtUnix: weekReset },
  updated_at: new Date(updatedAt).toISOString(),
});

test('пороги: неделя < 10 - отказ, 10 пускает', () => {
  assert.ok(limitVerdict(usage(80, 9), NOW).refuse);
  assert.deepEqual(limitVerdict(usage(80, 10), NOW), {});
});

test('пороги: 5h < 15 - отказ, 15 пускает', () => {
  assert.ok(limitVerdict(usage(14, 80), NOW).refuse);
  assert.deepEqual(limitVerdict(usage(15, 80), NOW), {});
});

test('текст отказа: оба остатка и время до сброса того окна, что не пустило', () => {
  assert.equal(limitVerdict(usage(12, 40), NOW).refuse,
    'codex limit: осталось 5h 12%, неделя 40%; сброс 5h через 1ч20м - ревью не запущено (--ignore-limit, чтобы обойти)');
  assert.match(limitVerdict(usage(80, 1), NOW).refuse, /5h 80%, неделя 1%; сброс недели через 2д5ч - /);
  assert.match(limitVerdict(usage(1, 1), NOW).refuse, /; сброс 5h через 1ч20м, недели через 2д5ч - /);
  assert.match(limitVerdict(usage(12, 40, { fiveReset: inSec(300) }), NOW).refuse, /сброс 5h через 5м - /);
});

test('сброс окна неизвестен - отказ без времени сброса', () => {
  const data = usage(12, 40);
  delete data.fiveHour.resetsAtUnix;
  assert.equal(limitVerdict(data, NOW).refuse,
    'codex limit: осталось 5h 12%, неделя 40% - ревью не запущено (--ignore-limit, чтобы обойти)');
});

test('окно, чей сброс уже прошёл, считается полным', () => {
  assert.deepEqual(limitVerdict(usage(1, 80, { fiveReset: inSec(-1) }), NOW), {});
  assert.deepEqual(limitVerdict(usage(80, 1, { weekReset: inSec(0) }), NOW), {});
  // Неделя всё ещё пуста: сброс 5h её не пополняет.
  assert.match(limitVerdict(usage(1, 1, { fiveReset: inSec(-1) }), NOW).refuse, /5h 100%, неделя 1%; сброс недели через/);
});

test('окно без remainingPercent не блокирует, другое - проверяется', () => {
  const data = usage(80, 80);
  delete data.weekly.remainingPercent;
  assert.deepEqual(limitVerdict(data, NOW), {});
  data.fiveHour.remainingPercent = 3;
  assert.match(limitVerdict(data, NOW).refuse, /5h 3%, неделя н\/д/);
});

test('данных нет - предупреждение, не отказ', () => {
  const noDate = usage(1, 1);
  delete noDate.updated_at;
  for (const data of [null, 'junk', [], {}, noDate, { ...usage(1, 1), updated_at: 'yesterday' }, { updated_at: new Date(NOW).toISOString() }]) {
    const v = limitVerdict(data, NOW);
    assert.equal(v.refuse, undefined, JSON.stringify(data));
    assert.match(v.warning, /^codex limit: .*без проверки/, JSON.stringify(data));
  }
});

test('данные старше 60 мин - предупреждение; ровно 60 ещё годятся', () => {
  const old = limitVerdict(usage(1, 1, { updatedAt: NOW - 61 * 60000 }), NOW);
  assert.equal(old.refuse, undefined);
  assert.match(old.warning, /старше 60 мин/);
  assert.ok(limitVerdict(usage(1, 1, { updatedAt: NOW - 60 * 60000 }), NOW).refuse);
});
