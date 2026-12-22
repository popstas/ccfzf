// Часть 3 из 5: bell-mail.test.mjs, bell-mail-slow.test.mjs, bell-mail-down.test.mjs, bell-mail-retire.test.mjs, bell-mail-act.test.mjs. Общее - bell-mail-world.mjs.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SID, OLD, LETTER, TURN, ack, scaled, world, manager, gatedManager,
} from './bell-mail-world.mjs';
import { gate, soon } from './bus-fake.mjs';

test('bell-mail: запрос в полёте к медленному живому менеджеру не укорачивает срок другим', async (t) => {
  const w = world();
  const arrived = gate();
  let humans = 0;
  const port = await gatedManager(t, async (req) => {
    if (req.operation === 'human' && ++humans === 1) arrived.open();
    // Живой, но медленнее короткого срока 150 мс.
    await new Promise((resolve) => setTimeout(resolve, scaled(300)));
    return ack(req);
  });
  w.tracker('a', port);
  await w.deliver();
  const human = { operation: 'human', sessionId: SID, turnId: TURN };
  const first = w.hook(human);
  await soon(arrived.opened);
  const second = await w.hook(human);
  assert.equal(second.ok, true, 'второй human получил полный срок');
  assert.equal((await first).ok, true);
  assert.equal(humans, 2);
});

test('bell-mail: сбой кеша недоступности не мешает human', async (t) => {
  const w = world();
  const a = await manager(t);
  const seen = [];
  const port = await gatedManager(t, (req) => { seen.push(req); return new Promise(() => {}); });
  w.tracker('a', a.port);
  await w.deliver();
  const registry = JSON.parse(readFileSync(w.registry(), 'utf8'));
  registry[`http://127.0.0.1:${port}`] = Date.now() + 60000;
  writeFileSync(w.registry(), JSON.stringify(registry));
  // Кеш нельзя ни прочитать, ни записать.
  const cache = join(w.env.CLAUDE_WT_STATE_DIR, 'bell-mail-down.json');
  if (existsSync(cache)) unlinkSync(cache);
  mkdirSync(cache);
  const human = { operation: 'human', sessionId: SID, turnId: TURN };
  for (let i = 0; i < 2; i++) {
    assert.equal((await w.hook(human)).ok, false);
    assert.deepEqual(a.requests.at(-1).body, human);
  }
  assert.deepEqual(seen, [human, human]);
});

test('bell-mail: долгий обход трекеров не оставляет предка без очистки по registry', async (t) => {
  const w = world();
  const old = await manager(t);
  w.member(OLD);
  w.tracker('old', old.port, { [OLD]: { pid: 42 } });
  await w.deliver(LETTER, {}, OLD);
  // Адрес предка остаётся только в его registry.
  w.tracker('old', old.port, {});
  w.member(OLD, SID);
  w.journal([{ id: SID, movedFrom: [OLD] }]);
  const file = join(w.env.CCFZF_WINDOWS_DIR, 'slow.json');
  writeFileSync(file, JSON.stringify({ windows: {}, padding: 'x'.repeat(2000000) }));
  for (let i = 0; i < scaled(512); i++) linkSync(file, join(w.env.CCFZF_WINDOWS_DIR, i + '.json'));
  const human = { operation: 'human', sessionId: SID, turnId: TURN };
  assert.equal((await w.hook(human)).ok, false);
  assert.deepEqual(old.requests.slice(1).map((r) => r.body.operation), ['retire']);
  assert.deepEqual(old.requests[1].body, { operation: 'retire', sessionId: OLD, movedTo: SID, generation: 123 });
});
