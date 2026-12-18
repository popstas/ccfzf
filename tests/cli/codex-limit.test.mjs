// Порог квоты codex перед claude-wt review: чистое решение «пускать / нет» по выводу `llm-usage codex --json`.
// Запуск CLI с проверкой и сбои самой команды - в review.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { limitVerdict } from '../../cli/lib/codex-limit.mjs';

// Вывод llm-usage: остаток 5h и недели (прошедший сброс уже учтён), минуты до сброса и возраст данных.
const usage = (five, week, over = {}) => ({
  name: 'codex', fiveHourLeft: five, weeklyLeft: week, fiveHourResetMin: 80, weeklyResetMin: 2 * 1440 + 5 * 60, ageMin: 1, ...over,
});

test('пороги: неделя < 10 - отказ, 10 пускает', () => {
  assert.ok(limitVerdict(usage(80, 9)).refuse);
  assert.deepEqual(limitVerdict(usage(80, 10)), {});
});

test('пороги: 5h < 15 - отказ, 15 пускает', () => {
  assert.ok(limitVerdict(usage(14, 80)).refuse);
  assert.deepEqual(limitVerdict(usage(15, 80)), {});
});

test('текст отказа: оба остатка и время до сброса того окна, что не пустило', () => {
  assert.equal(limitVerdict(usage(12, 40)).refuse,
    'codex limit: осталось 5h 12%, неделя 40%; сброс 5h через 1ч20м - ревью не запущено (--ignore-limit, чтобы обойти)');
  assert.match(limitVerdict(usage(80, 1)).refuse, /5h 80%, неделя 1%; сброс недели через 2д5ч - /);
  assert.match(limitVerdict(usage(1, 1)).refuse, /; сброс 5h через 1ч20м, недели через 2д5ч - /);
  assert.match(limitVerdict(usage(12, 40, { fiveHourResetMin: 5 })).refuse, /сброс 5h через 5м - /);
});

test('сброс окна неизвестен - отказ без времени сброса', () => {
  assert.equal(limitVerdict(usage(12, 40, { fiveHourResetMin: null })).refuse,
    'codex limit: осталось 5h 12%, неделя 40% - ревью не запущено (--ignore-limit, чтобы обойти)');
});

test('null у одного окна его не блокирует, другое - проверяется', () => {
  assert.deepEqual(limitVerdict(usage(80, null)), {});
  assert.deepEqual(limitVerdict(usage(null, 80)), {});
  assert.match(limitVerdict(usage(3, null)).refuse, /5h 3%, неделя н\/д/);
  assert.match(limitVerdict(usage(null, 3)).refuse, /5h н\/д, неделя 3%/);
});

test('данных нет - предупреждение, не отказ', () => {
  for (const data of [null, 'junk', [], {}, usage(null, null), usage(1, 1, { ageMin: null })]) {
    const v = limitVerdict(data);
    assert.equal(v.refuse, undefined, JSON.stringify(data));
    assert.match(v.warning, /^codex limit: .*без проверки/, JSON.stringify(data));
  }
});

test('данные старше 60 мин - предупреждение; ровно 60 ещё годятся', () => {
  const old = limitVerdict(usage(1, 1, { ageMin: 61 }));
  assert.equal(old.refuse, undefined);
  assert.match(old.warning, /старше 60 мин/);
  assert.ok(limitVerdict(usage(1, 1, { ageMin: 60 })).refuse);
});
