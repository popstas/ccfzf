// Очередь придержанных вопросов (cli/lib/bot/held.mjs): решение по записи и обход
// очереди с гонками - упали посреди отправки, ответ во время хода, ход извне.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_TMP } from './tmp.mjs';
import { createStore } from '../../cli/lib/bot/store.mjs';
import { heldVerdict, sweepHeld, RETRY_AFTER_MS } from '../../cli/lib/bot/held.mjs';

const SID = '11111111-1111-4111-8111-111111111111';
const rec = (o = {}) => ({ op: 'op-1', sessionId: SID, text: 'Вопрос?', questions: 1, turnAt: 100, heldAt: 1, ...o });
const verdict = (o) => heldVerdict({ rec: rec(), state: { state: 'review', turnAt: 100, turnFrom: 'human' }, asked: true, live: true, away: true, ...o });

// --- правила ---

test('heldVerdict 1: сессия закрыта - drop closed, раньше всего', () => {
  assert.deepEqual(verdict({ live: false }), { action: 'drop', reason: 'closed' });
  assert.deepEqual(verdict({ live: false, state: { state: 'active', turnAt: 200, turnFrom: 'human' } }), { action: 'drop', reason: 'closed' });
});

test('heldVerdict 2: новый ход от Стаса или head - answered; от Стаса именно после ответа head работает, Стас ушёл - всё равно не шлём', () => {
  for (const turnFrom of ['human', 'head']) {
    assert.deepEqual(verdict({ state: { state: 'active', turnAt: 200, turnFrom } }), { action: 'drop', reason: 'answered' }, turnFrom);
    assert.deepEqual(verdict({ state: { state: 'review', turnAt: 200, turnFrom } }), { action: 'drop', reason: 'answered' }, turnFrom);
  }
});

test('heldVerdict 3: вопросы есть, asked.json нет - ход идёт: ждём; ход кончился: answered', () => {
  assert.deepEqual(verdict({ asked: false, state: { state: 'active', turnAt: 100, turnFrom: 'human' } }), { action: 'wait' });
  assert.deepEqual(verdict({ asked: false, state: { state: 'review', turnAt: 100, turnFrom: 'human' } }), { action: 'drop', reason: 'answered' });
  assert.deepEqual(verdict({ asked: false, state: { state: 'idle', turnAt: 100, turnFrom: 'human' } }), { action: 'drop', reason: 'answered' });
});

test('heldVerdict 4: уведомление без номеров конца хода не ждёт - решает away', () => {
  const r = rec({ questions: 0 });
  for (const state of [{ state: 'active', turnAt: 100, turnFrom: 'human' }, { state: 'review', turnAt: 100, turnFrom: 'human' }]) {
    assert.deepEqual(verdict({ rec: r, asked: false, state }), { action: 'send' }, state.state);
    assert.deepEqual(verdict({ rec: r, asked: false, away: false, state }), { action: 'wait' }, state.state);
  }
});

test('heldVerdict: уведомление без номеров новый ход Стаса снимает (answered)', () => {
  assert.deepEqual(verdict({ rec: rec({ questions: 0 }), asked: false, state: { state: 'active', turnAt: 200, turnFrom: 'human' } }), { action: 'drop', reason: 'answered' });
});

test('heldVerdict: уведомление без номеров не зависит от сессии - закрытая и неизвестная не снимают и не держат', () => {
  for (const live of [false, 'unknown']) {
    assert.deepEqual(verdict({ rec: rec({ questions: 0 }), asked: false, live }), { action: 'send' }, String(live));
    assert.deepEqual(verdict({ rec: rec({ questions: 0 }), asked: false, live, away: false }), { action: 'wait' }, String(live));
  }
  assert.deepEqual(verdict({ live: 'unknown' }), { action: 'wait' }, 'вопрос по-прежнему ждёт');
});

test('heldVerdict seen: ввод позже heldAt + окно - drop seen, даже если Стас снова отошёл; раньше или ровно - как было', () => {
  const at = { heldAt: 1_000_000 }; // мс; окно 300 с кончается на секунде 1300
  for (const questions of [0, 1]) {
    const r = rec({ ...at, questions });
    for (const away of [true, false]) {
      assert.deepEqual(verdict({ rec: r, away, inputAt: 1301, withinSec: 300 }), { action: 'drop', reason: 'seen' }, `${questions} ${away}`);
      assert.deepEqual(verdict({ rec: r, away, inputAt: 1300, withinSec: 300 }), { action: away ? 'send' : 'wait' }, `${questions} ${away}`);
    }
    assert.deepEqual(verdict({ rec: r, inputAt: null, withinSec: 300 }), { action: 'send' }, 'нет отметки - отошёл');
  }
});

test('heldVerdict 5: всё открыто - шлём, когда отошёл, иначе ждём', () => {
  assert.deepEqual(verdict({}), { action: 'send' });
  assert.deepEqual(verdict({ away: false }), { action: 'wait' });
});

test('heldVerdict: ход извне (peer, child, notice) после вопроса - вопрос остаётся, шлём', () => {
  for (const turnFrom of ['peer', 'child', 'notice', 'wrapper', 'subagent']) {
    assert.deepEqual(verdict({ state: { state: 'review', turnAt: 200, turnFrom } }), { action: 'send' }, turnFrom);
    assert.deepEqual(verdict({ state: { state: 'active', turnAt: 200, turnFrom } }), { action: 'send' }, `${turnFrom} идёт`);
    assert.deepEqual(verdict({ state: { state: 'review', turnAt: 200, turnFrom }, away: false }), { action: 'wait' }, `${turnFrom} за компом`);
  }
});

test('heldVerdict: файла состояния нет (хуков нет) - не теряем вопрос: решает только live и away', () => {
  assert.deepEqual(verdict({ state: null, asked: false }), { action: 'send' });
  assert.deepEqual(verdict({ state: null, asked: false, away: false }), { action: 'wait' });
  assert.deepEqual(verdict({ state: null, live: false }), { action: 'drop', reason: 'closed' });
});

test('heldVerdict: turnAt в записи null (состояния не было на notify), потом пошёл ход Стаса - answered', () => {
  assert.deepEqual(verdict({ rec: rec({ turnAt: null }), state: { state: 'active', turnAt: 5, turnFrom: 'human' } }), { action: 'drop', reason: 'answered' });
});

// --- обход очереди ---

function harness({ state = { state: 'review', turnAt: 100, turnFrom: 'human' }, asked = true, live = true, away = true, send } = {}) {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-held-'));
  const store = createStore(dir);
  const h = {
    dir, store, logs: [], sent: [], clock: { t: 1_000_000 }, retryAt: new Map(),
    world: { state, asked, live, away },
    queue(r = rec(), opState = 'held') {
      store.putOp(r.op, { state: opState, sessionId: r.sessionId, at: 1 });
      store.putHeld(r);
      return r;
    },
    sweep: (extra = {}) => sweepHeld({
      store, retryAt: h.retryAt, now: () => h.clock.t, log: (o) => h.logs.push(o),
      read: { state: () => h.world.state, asked: () => h.world.asked, live: () => h.world.live },
      away: () => h.world.away,
      send: send ?? (async (r) => {
        h.sent.push({ ...r, opDuring: store.getOp(r.op).state });
        store.putOp(r.op, { state: 'sent', sessionId: r.sessionId, messageId: 7, at: h.clock.t });
        return { code: 0, result: 'sent' };
      }),
      ...extra,
    }),
    held: () => readdirSync(join(dir, 'held')).filter((f) => f.endsWith('.json')),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
  return h;
}
async function withHarness(opts, fn) { const h = harness(opts); try { await fn(h); } finally { h.done(); } }
const events = (h) => h.logs.map((l) => `${l.event}:${l.op}${l.reason ? `:${l.reason}` : ''}`);

test('sweep: отошёл, вопрос открыт - op sending на время отправки, потом запись снята, лог held-sent без текста', () => withHarness({}, async (h) => {
  h.queue();
  await h.sweep();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].opDuring, 'sending');
  assert.deepEqual(h.held(), []);
  assert.deepEqual(events(h), ['held-sent:op-1']);
  assert.ok(!JSON.stringify(h.logs).includes('Вопрос?'));
}));

test('sweep: за компом - ничего не меняется', () => withHarness({ away: false }, async (h) => {
  h.queue();
  await h.sweep();
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.held(), ['op-1.json']);
  assert.equal(h.store.getOp('op-1').state, 'held');
  assert.deepEqual(h.logs, []);
}));

test('sweep: ответил в окне - op dropped answered, запись снята, не слали; повтор обхода тихий', () => withHarness({ state: { state: 'active', turnAt: 200, turnFrom: 'human' } }, async (h) => {
  h.queue();
  await h.sweep();
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.held(), []);
  assert.equal(h.store.getOp('op-1').state, 'dropped');
  assert.equal(h.store.getOp('op-1').reason, 'answered');
  assert.deepEqual(events(h), ['held-dropped:op-1:answered']);
  await h.sweep();
  assert.equal(h.logs.length, 1);
}));

test('sweep: Стас ответил, head работает над ответом, Стас ушёл - старый вопрос не уходит', () => withHarness({ state: { state: 'active', turnAt: 200, turnFrom: 'human' }, away: true }, async (h) => {
  h.queue();
  await h.sweep();
  assert.equal(h.sent.length, 0);
  h.world.state = { state: 'review', turnAt: 200, turnFrom: 'human' };
  await h.sweep();
  assert.equal(h.sent.length, 0);
}));

test('sweep: ход извне после вопроса - вопрос остаётся и уходит, когда отошёл', () => withHarness({ state: { state: 'review', turnAt: 200, turnFrom: 'notice' }, away: false }, async (h) => {
  h.queue();
  await h.sweep();
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.held(), ['op-1.json']);
  h.world.away = true;
  await h.sweep();
  assert.equal(h.sent.length, 1);
}));

test('sweep: упали между op sending и отправкой/записью исхода - op sending в очереди: не слать, запись снять', () => withHarness({}, async (h) => {
  h.queue(rec(), 'sending');
  await h.sweep();
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.held(), []);
  assert.equal(h.store.getOp('op-1').state, 'sending', 'исход неизвестен, op не трогаем');
  assert.deepEqual(events(h), ['held-dropped:op-1:interrupted']);
}));

test('sweep: упали после отправки, до снятия записи (op sent) - второго сообщения нет', () => withHarness({}, async (h) => {
  h.queue(rec(), 'sent');
  await h.sweep();
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.held(), []);
  assert.deepEqual(events(h), ['held-dropped:op-1:sent']);
}));

test('sweep: notify снял op (superseded) и упал, не снявши запись - запись снимается, не шлём', () => withHarness({}, async (h) => {
  h.queue(rec(), 'dropped');
  await h.sweep();
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.held(), []);
  assert.equal(h.store.getOp('op-1').state, 'dropped');
}));

test('sweep: записи есть, op-файла нет - снять, не слать', () => withHarness({}, async (h) => {
  h.store.putHeld(rec());
  await h.sweep();
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.held(), []);
  assert.deepEqual(events(h), ['held-dropped:op-1:op-missing']);
}));

test('sweep: send бросил - op остался sending, запись не снята; следующий обход снимает её как interrupted и не шлёт', () => withHarness({
  send: async () => { throw new Error('disk'); },
}, async (h) => {
  h.queue();
  await h.sweep();
  assert.equal(h.store.getOp('op-1').state, 'sending');
  assert.equal(h.logs[0].event, 'held-failed');
  await h.sweep({ send: async () => assert.fail('второй раз слать нельзя') });
  assert.deepEqual(h.held(), []);
}));

test('sweep: отказ Telegram (delivered false) - op снова held, запись на месте, повтор не раньше 60 с', () => withHarness({
  send: async () => ({ code: 1, error: 'telegram sendMessage: 400', delivered: false }),
}, async (h) => {
  h.queue();
  await h.sweep();
  assert.deepEqual(h.held(), ['op-1.json']);
  assert.equal(h.store.getOp('op-1').state, 'held');
  assert.deepEqual(events(h), ['held-retry:op-1']);
  let calls = 0;
  const counting = async () => { calls++; return { code: 1, error: 'x', delivered: false }; };
  h.clock.t += RETRY_AFTER_MS - 1;
  await h.sweep({ send: counting });
  assert.equal(calls, 0);
  h.clock.t += 1;
  await h.sweep({ send: counting });
  assert.equal(calls, 1);
}));

test('sweep: исход неизвестен (обрыв сети) - запись снята, второй раз не шлём', () => withHarness({}, async (h) => {
  h.queue();
  await h.sweep({ send: async (r) => { h.store.putOp(r.op, { state: 'unknown', sessionId: r.sessionId, at: 1 }); return { code: 3, error: 'timeout' }; } });
  assert.deepEqual(h.held(), []);
  assert.equal(h.store.getOp('op-1').state, 'unknown');
  assert.deepEqual(events(h), ['held-dropped:op-1:unknown']);
}));

test('sweep: одна сессия закрыта, другая открыта - каждая запись по своему', () => withHarness({}, async (h) => {
  const S2 = '22222222-2222-4222-8222-222222222222';
  h.queue(rec({ op: 'op-a', sessionId: SID }));
  h.queue(rec({ op: 'op-b', sessionId: S2 }));
  const read = { state: () => h.world.state, asked: () => true, live: (id) => id === S2 };
  await h.sweep({ read });
  assert.deepEqual(h.sent.map((x) => x.op), ['op-b']);
  assert.deepEqual(events(h).sort(), ['held-dropped:op-a:closed', 'held-sent:op-b']);
}));

test('sweep: служба останавливается - новую запись не начинаем', () => withHarness({}, async (h) => {
  h.queue(rec({ op: 'op-a' }));
  h.queue(rec({ op: 'op-b' }));
  await h.sweep({ stopping: () => true });
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.held().sort(), ['op-a.json', 'op-b.json']);
}));

test('sweep: битый файл в held/ и чужой мусор пропускаются, очередь не встаёт', () => withHarness({}, async (h) => {
  h.queue();
  writeFileSync(join(h.dir, 'held', 'broken.json'), '{oops');
  writeFileSync(join(h.dir, 'held', 'note.txt'), 'x');
  await h.sweep();
  assert.equal(h.sent.length, 1);
}));

test('sweep: Стас был за компом после окна - op dropped seen, не шлём', () => withHarness({}, async (h) => {
  h.queue(rec({ heldAt: 1_000_000 }));
  await h.sweep({ inputAt: () => 1301, withinSec: 300 });
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.held(), []);
  assert.deepEqual([h.store.getOp('op-1').state, h.store.getOp('op-1').reason], ['dropped', 'seen']);
  assert.deepEqual(events(h), ['held-dropped:op-1:seen']);
}));

test('sweep: пустая очередь - ничего не читает (away не считается)', () => withHarness({}, async (h) => {
  await h.sweep({ away: () => assert.fail('away без записей не нужен') });
}));
