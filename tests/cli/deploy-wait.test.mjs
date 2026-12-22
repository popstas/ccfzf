// deploy claim|release|check|status: захват цели выкатки (ADR 0002).
// Часть 3 из 5: deploy.test.mjs, deploy-check.test.mjs, deploy-wait.test.mjs, deploy-wait-holder.test.mjs, deploy-queue.test.mjs. Общее - deploy-world.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  A, B, HEAD, KID, GRANDKID, KID2, T, dep, qenv, waiter, SLOW, FAST, untilQueue, selfEntry,
} from './deploy-world.mjs';

test('claim --wait свободной цели и своей — сразу, как обычный claim', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    const r = await waiter(x, A, 'feat/a').done;
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.created, true);
    assert.equal(r.json.waited, undefined);
    const u = await waiter(x, A, 'feat/a2').done;
    assert.equal(u.status, 0, u.stderr);
    assert.equal(u.json.updated, true);
    assert.equal(x.record().branch, 'feat/a2');
    assert.equal(existsSync(x.queueFile), false);
  } finally { x.w.cleanup(); }
});

test('обычный claim свободной цели при живой очереди — отказ, и своей сессии, чей ждущий в очереди', () => {
  const x = qenv();
  try {
    mkdirSync(x.dir, { recursive: true });
    writeFileSync(x.queueFile, JSON.stringify({ target: T, queue: [selfEntry(B, 'feat/b')] }));
    const r = dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.json.error, /free, but 1 session\(s\) wait in its queue, first .*eeeeeeee-0000-4000-8000-00000000000b.*claim --wait/);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
    const own = dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B));
    assert.equal(own.status, 1, own.stdout);
    assert.match(own.json.error, /this session waits in it \(pid \d+\): its claim --wait takes the target, or stop that process first/);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});

test('умерший ждущий снимается: процесс убит (SIGKILL) и сессия пропала при живом процессе', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    const b = waiter(x, B, 'feat/b');
    await untilQueue(x, [B]);
    b.p.kill('SIGKILL');
    await b.done;
    await untilQueue(x, []);
    assert.equal(existsSync(x.queueFile), true, 'status не пишет: файл снимет следующий claim');
    assert.equal(dep(['claim', '--target', T, '--branch', 'feat/x'], x.as(KID2)).status, 1);
    assert.equal(existsSync(x.queueFile), false, 'claim снял мёртвую запись');

    // Сессия B ушла из claude agents, а процесс жив: другие её не видят, сам ждущий уходит.
    const b2 = waiter(x, B, 'feat/b');
    await untilQueue(x, [B]);
    x.agents([A, KID2, HEAD, KID, GRANDKID]);
    const r = await b2.done;
    assert.equal(r.status, 1, r.stdout);
    assert.equal(r.json.sessionGone, true);
    assert.equal(existsSync(x.queueFile), false);
  } finally { x.w.cleanup(); }
});

test('claim --wait --timeout: код 4, timedOut, запись ушла из очереди', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    const t0 = Date.now();
    const r = await waiter(x, B, 'feat/b', ['--timeout', '0.6']).done;
    assert.equal(r.status, 4, r.stdout + r.stderr);
    assert.equal(r.json.code, 4);
    assert.equal(r.json.timedOut, true);
    assert.equal(r.json.holder.sessionId, A);
    assert.deepEqual(r.json.queue, []);
    assert.match(r.stderr, /gave up waiting after 0.6 s/);
    assert.ok(Date.now() - t0 >= 600);
    assert.equal(existsSync(x.queueFile), false);
    assert.equal(x.record().sessionId, A);
    // --timeout без --wait и кривой --timeout — отказ до изменений.
    assert.match(dep(['claim', '--target', T, '--branch', 'feat/b', '--timeout', '5'], x.as(B)).json.error, /--timeout goes only with --wait/);
    assert.match((await waiter(x, B, 'feat/b', ['--timeout', 'x']).done).json.error, /--timeout must be seconds/);
  } finally { x.w.cleanup(); }
});

test('claim --wait: SIGTERM снимает запись сразу; второй ждущий той же сессии — отказ', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    const b = waiter(x, B, 'feat/b');
    await untilQueue(x, [B]);
    const twin = await waiter(x, B, 'feat/b2').done;
    assert.equal(twin.status, 1, twin.stdout);
    assert.match(twin.json.error, /already waits in its queue \(pid \d+\)/);
    b.p.kill('SIGTERM');
    const r = await b.done;
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(r.json.interrupted, 'SIGTERM');
    assert.equal(r.stdout.trim().split('\n').length, 1, 'одна JSON-строка');
    assert.equal(existsSync(x.queueFile), false, 'снята сразу, не опросом');
  } finally { x.w.cleanup(); }
});

test('держатель умер во время ожидания — захват первому в очереди (replaced), второй ждёт дальше', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    const b = waiter(x, B, 'feat/b');
    await untilQueue(x, [B]);
    const k = waiter(x, KID2, 'feat/k2');
    await untilQueue(x, [B, KID2]);
    x.agents([B, KID2, HEAD, KID, GRANDKID]); // A ушла из claude agents
    const rb = await b.done;
    assert.equal(rb.status, 0, rb.stdout + rb.stderr);
    assert.equal(rb.json.replaced.sessionId, A);
    assert.equal(rb.json.replaced.alive, false);
    const row = await untilQueue(x, [KID2]);
    assert.equal(row.holder.sessionId, B);
    k.p.kill('SIGTERM');
    assert.equal((await k.done).json.interrupted, 'SIGTERM');
  } finally { x.w.cleanup(); }
});

test('предок берёт захват потомка мимо очереди; ждущий получает цель после release предка', { timeout: 60000 }, async () => {
  const x = qenv({ children: [{ sessionId: KID, headId: HEAD }] });
  try {
    dep(['claim', '--target', T, '--branch', 'feat/k'], x.as(KID));
    const b = waiter(x, B, 'feat/b');
    await untilQueue(x, [B]);
    const h = dep(['claim', '--target', T, '--branch', 'master'], x.as(HEAD));
    assert.equal(h.status, 0, h.stderr);
    assert.equal(h.json.takenFrom.sessionId, KID);
    const row = await untilQueue(x, [B]);
    assert.equal(row.holder.sessionId, HEAD);
    // Предок с --wait тоже мимо очереди.
    dep(['release', '--target', T], x.as(HEAD));
    await b.done.then((r) => assert.equal(r.json.claim.sessionId, B));
    dep(['release', '--target', T], x.as(B));
    dep(['claim', '--target', T, '--branch', 'feat/k'], x.as(KID));
    const b2 = waiter(x, B, 'feat/b');
    await untilQueue(x, [B]);
    const hw = await waiter(x, HEAD, 'master').done;
    assert.equal(hw.status, 0, hw.stderr);
    assert.equal(hw.json.takenFrom.sessionId, KID);
    await untilQueue(x, [B]);
    b2.p.kill('SIGTERM');
    await b2.done;
  } finally { x.w.cleanup(); }
});

test('гонка двух ждущих за освободившуюся цель: захват ровно у одного, первого', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    for (let i = 0; i < 4; i++) {
      dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
      // Чётные круги: первый опрашивает реже второго — тот приходит к свободной цели раньше.
      const b = waiter(x, B, 'feat/b', [], i % 2 ? {} : SLOW);
      await untilQueue(x, [B]);
      const k = waiter(x, KID2, 'feat/k2', [], i % 2 ? {} : FAST);
      await untilQueue(x, [B, KID2]);
      assert.equal(dep(['release', '--target', T], x.as(A)).status, 0);
      const rb = await b.done;
      assert.equal(rb.status, 0, `повтор ${i}: ${rb.stdout}`);
      assert.equal(x.record().sessionId, B, `повтор ${i}`);
      const row = await untilQueue(x, [KID2]);
      assert.equal(row.holder.sessionId, B);
      k.p.kill('SIGTERM');
      const rk = await k.done;
      assert.equal(rk.json.interrupted, 'SIGTERM', `повтор ${i}: второй не взял цель`);
      assert.equal(x.record().sessionId, B);
      dep(['release', '--target', T], x.as(B));
    }
  } finally { x.w.cleanup(); }
});

test('битый файл очереди — отказ claim без изменений, status с ошибкой', () => {
  const x = qenv();
  try {
    mkdirSync(x.dir, { recursive: true });
    writeFileSync(x.queueFile, '{"target":"x"');
    const r = dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    assert.equal(r.status, 1);
    assert.match(r.json.error, /queue of mac:ccfzf-picker is broken/);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
    const s = dep(['status', '--target', T], x.as(A));
    assert.equal(s.status, 1);
    assert.match(s.json.targets[0].error, /queue .* is broken/);
  } finally { x.w.cleanup(); }
});
