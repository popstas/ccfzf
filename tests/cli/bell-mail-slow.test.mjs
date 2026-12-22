// Часть 2 из 5: bell-mail.test.mjs, bell-mail-slow.test.mjs, bell-mail-down.test.mjs, bell-mail-retire.test.mjs, bell-mail-act.test.mjs. Общее - bell-mail-world.mjs.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  SID, TURN, ack, scaled, world, manager,
} from './bell-mail-world.mjs';
import { until } from './bus-fake.mjs';

test('bell-mail: медленный обход tracker не лишает human адреса из registry', async (t) => {
  const w = world();
  const a = await manager(t);
  w.tracker('a', a.port);
  await w.deliver();
  // Один файл на диске, много чтений и разборов JSON в пределах лимита 2 МиБ.
  const file = join(w.env.CCFZF_WINDOWS_DIR, 'a.json');
  writeFileSync(file, JSON.stringify({ windows: {}, padding: 'x'.repeat(2000000) }));
  for (let i = 0; i < scaled(512); i++) linkSync(file, join(w.env.CCFZF_WINDOWS_DIR, i + '.json'));
  const request = { operation: 'human', sessionId: SID, turnId: TURN };
  const start = performance.now();
  assert.equal((await w.hook(request)).ok, false);
  assert.deepEqual(a.requests.slice(1).map((r) => r.body), [request]);
  assert.ok(performance.now() - start < scaled(1300));
});

test('bell-mail: недоступный менеджер из registry не держит каждый human до конца срока', async (t) => {
  const w = world();
  const a = await manager(t);
  // Менеджер молчит (спит, пакеты теряются), потом отвечает быстро, потом медленно.
  let mode = 'silent';
  const seen = [];
  // Сколько клиент держал молчащий запрос: это и есть его срок, без учёта запуска процессов.
  const held = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push(mode);
    if (mode === 'silent') {
      const start = performance.now();
      res.on('close', () => held.push(Math.round(performance.now() - start)));
      return;
    }
    if (mode === 'slow') await new Promise((resolve) => setTimeout(resolve, scaled(300)));
    res.end(JSON.stringify(ack(JSON.parse(raw))));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  w.tracker('a', a.port);
  await w.deliver();
  const registry = JSON.parse(readFileSync(w.registry(), 'utf8'));
  registry[`http://127.0.0.1:${port}`] = Date.now() + 60000;
  writeFileSync(w.registry(), JSON.stringify(registry));
  const human = { operation: 'human', sessionId: SID, turnId: TURN };
  const timed = async () => {
    const start = performance.now();
    const { ok } = await w.hook(human);
    return { ok, ms: Math.round(performance.now() - start) };
  };
  const first = await timed();
  const second = await timed();
  await until(() => held.length === 2);
  t.diagnostic(JSON.stringify({ first, second, held }));
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);
  // Запрос всё равно уходит, но с коротким сроком.
  assert.deepEqual(seen, ['silent', 'silent']);
  assert.ok(held[0] > scaled(400), `первый запрос ждал полный срок: ${held[0]} мс`);
  assert.ok(held[1] < scaled(400), `повторный запрос с коротким сроком: ${held[1]} мс`);
  assert.equal(a.requests.length, 3);
  // Вернувшийся менеджер получает human, успех снимает отметку.
  mode = 'fast';
  assert.equal((await timed()).ok, true);
  mode = 'slow';
  assert.equal((await timed()).ok, true);
  assert.deepEqual(seen, ['silent', 'silent', 'fast', 'slow']);
});
