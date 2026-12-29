// deploy claim|release|check|status: захват цели выкатки (ADR 0002).
// Часть 4 из 5: deploy.test.mjs, deploy-check.test.mjs, deploy-wait.test.mjs, deploy-wait-holder.test.mjs, deploy-queue.test.mjs. Общее - deploy-world.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  A, B, HEAD, KID, GRANDKID, KID2, T, agent, dep, qenv, waiter, untilQueue, selfEntry,
} from './deploy-world.mjs';

test('claim --wait: держатель мёртв на одном снимке, на следующем жив — замены нет; два подряд — replaced', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    // Свой claude для ждущего: вызов номер N из списка dead — без A, остальные — с A.
    const all = [A, B, HEAD, KID, GRANDKID, KID2];
    const list = (ids) => JSON.stringify(ids.map((id) => agent(id, id === A ? 'alpha' : 'x')));
    writeFileSync(join(x.w.dir, 'alive.json'), list(all));
    writeFileSync(join(x.w.dir, 'dead.json'), list(all.filter((id) => id !== A)));
    const stub = (dead, tag) => {
      const p = join(x.w.dir, 'bin', `claude-${tag}`);
      const cnt = join(x.w.dir, `cnt-${tag}`);
      writeFileSync(p, `#!/bin/sh\nn=$(cat '${cnt}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${cnt}'\ncase " ${dead.join(' ')} " in *" $n "*) cat '${join(x.w.dir, 'dead.json')}';; *) cat '${join(x.w.dir, 'alive.json')}';; esac\n`);
      chmodSync(p, 0o755);
      return p;
    };
    // Вызов 1 — снимок до первого опроса, 2 — второй опрос: мёртв на одном опросе, на третьем снова жив.
    const one = await waiter(x, B, 'feat/b', ['--timeout', '1.5'], { CLAUDE_BIN: stub([2], 'one') }).done;
    assert.equal(one.status, 4, one.stdout + one.stderr);
    assert.equal(one.json.timedOut, true);
    assert.equal(x.record().sessionId, A, 'один «мёртв» — держатель на месте');
    // Мёртв на опросах 2 и 3 подряд — захват уходит ждущему.
    const two = await waiter(x, B, 'feat/b', [], { CLAUDE_BIN: stub([2, 3, 4, 5, 6, 7, 8, 9], 'two') }).done;
    assert.equal(two.status, 0, two.stdout + two.stderr);
    assert.equal(two.json.replaced.sessionId, A);
    assert.equal(x.record().sessionId, B);
  } finally { x.w.cleanup(); }
});

// --- Ревью codex этой ветки (очередь) ---

// Свой claude для одного процесса: вызов номер N из dead — без exclude, остальные — все живые.
function countingClaude(x, tag, exclude, dead) {
  const all = [A, B, HEAD, KID, GRANDKID, KID2];
  const list = (ids) => JSON.stringify(ids.map((id) => agent(id, 'x')));
  const alive = join(x.w.dir, `alive-${tag}.json`);
  const gone = join(x.w.dir, `gone-${tag}.json`);
  writeFileSync(alive, list(all));
  writeFileSync(gone, list(all.filter((id) => !exclude.includes(id))));
  const p = join(x.w.dir, 'bin', `claude-${tag}`);
  const cnt = join(x.w.dir, `cnt-${tag}`);
  const cond = dead === 'from2' ? '[ "$n" -ge 2 ]' : `case " ${dead.join(' ')} " in *" $n "*) true;; *) false;; esac`;
  writeFileSync(p, `#!/bin/sh\nn=$(cat '${cnt}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${cnt}'\nif ${cond}; then cat '${gone}'; else cat '${alive}'; fi\n`);
  chmodSync(p, 0o755);
  return p;
}

test('живого ждущего не снимает чужой неполный снимок claude agents, и сам он не уходит после одного', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    // У ждущего B его сессия пропадает только на втором опросе.
    const b = waiter(x, B, 'feat/b', [], { CLAUDE_BIN: countingClaude(x, 'b', [B], [2]) });
    await untilQueue(x, [B]);
    // Чужой claim видит снимок без B: процесс B жив — запись остаётся.
    const k = dep(['claim', '--target', T, '--branch', 'feat/k'], x.as(KID2, { CLAUDE_BIN: countingClaude(x, 'k', [B], [1, 2, 3]) }));
    assert.equal(k.status, 1);
    assert.deepEqual(JSON.parse(readFileSync(x.queueFile, 'utf8')).queue.map((e) => e.sessionId), [B]);
    await new Promise((r) => setTimeout(r, 500)); // опросы 2 (без B) и дальше
    assert.equal(dep(['release', '--target', T], x.as(A)).status, 0);
    const r = await b.done;
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.json.claim.sessionId, B);
  } finally { x.w.cleanup(); }
});

test('осиротевший ждущий: сессия мертва два опроса — уходит, свободную цель не берёт', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    const b = waiter(x, B, 'feat/b', [], { CLAUDE_BIN: countingClaude(x, 'b', [B], 'from2'), CCFZF_DEPLOY_POLL_MS: '300' });
    await untilQueue(x, [B]);
    rmSync(x.queueFile); // запись сняли другие — проверка своей сессии всё равно идёт
    assert.equal(dep(['release', '--target', T], x.as(A)).status, 0);
    const r = await b.done;
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(r.json.sessionGone, true);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false, 'цель не взята мёртвой сессией');
    assert.equal(existsSync(x.queueFile), false);
  } finally { x.w.cleanup(); }
});

test('claim --wait: срок или сигнал, пока ждали flock, — захват не берётся', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    const lockFile = join(x.dir, 'locks', `deploy-${T.replace(/:/g, '.')}.lock`);
    for (const how of ['timeout', 'SIGTERM']) {
      dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
      const b = waiter(x, B, 'feat/b', how === 'timeout' ? ['--timeout', '1'] : []);
      await untilQueue(x, [B]);
      // Держим блокировку цели и освобождаем цель под ней — ждущий висит на flock.
      const holder = spawn('flock', ['-x', lockFile, 'sh', '-c', `rm -f '${join(x.dir, `${T}.json`)}'; sleep 2`]);
      const freed = new Promise((r) => holder.on('close', r));
      await new Promise((r) => setTimeout(r, 300));
      if (how === 'SIGTERM') b.p.kill('SIGTERM');
      const r = await b.done;
      await freed;
      assert.equal(existsSync(join(x.dir, `${T}.json`)), false, `${how}: захвата нет`);
      if (how === 'timeout') {
        assert.equal(r.status, 4, r.stdout + r.stderr);
        assert.equal(r.json.timedOut, true);
      } else {
        assert.equal(r.status, 1, r.stdout + r.stderr);
        assert.equal(r.json.interrupted, 'SIGTERM');
      }
    }
  } finally { x.w.cleanup(); }
});

test('ждущий в очереди, а его сессия взяла цель обычным claim на другую ветку — отказ, захват не затёрт', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    // Опрос реже, чем под нагрузкой идут release и claim (два запуска node): иначе ждущий возьмёт цель раньше.
    const b = waiter(x, B, 'feat/b', [], { CCFZF_DEPLOY_POLL_MS: '6000' });
    await untilQueue(x, [B]);
    assert.equal(dep(['release', '--target', T], x.as(A)).status, 0);
    // Обычный claim своей сессии при своём ждущем — отказ; захват на другую ветку появляется в обход
    // (рукой, старой версией CLI) — ждущий его не затирает.
    assert.equal(dep(['claim', '--target', T, '--branch', 'feat/c'], x.as(B)).status, 1);
    const now = new Date().toISOString();
    x.put({ sessionId: B, name: 'beta', branch: 'feat/c', pr: null, since: now, updated: now });
    const r = await b.done;
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.json.error, /took it meanwhile .*branch feat\/c.*not feat\/b; left the queue/);
    assert.equal(x.record().branch, 'feat/c');
    assert.equal(existsSync(x.queueFile), false);
  } finally { x.w.cleanup(); }
});

test('запись очереди без тождества процесса или аренды — битая очередь, отказ без изменений', () => {
  const x = qenv();
  try {
    mkdirSync(x.dir, { recursive: true });
    const full = selfEntry(B, 'feat/b');
    for (const drop of ['pidStarted', 'boot', 'pidNs', 'renewed', 'pollMs']) {
      const { [drop]: _gone, ...e } = full;
      writeFileSync(x.queueFile, JSON.stringify({ target: T, queue: [e] }));
      const before = readFileSync(x.queueFile, 'utf8');
      const r = dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
      assert.equal(r.status, 1, drop);
      assert.match(r.json.error, /queue of mac:ccfzf-picker is broken/, drop);
      assert.equal(readFileSync(x.queueFile, 'utf8'), before, drop);
    }
    // renewed не строкой (объект) — тоже битая; status отдаёт ошибку строки, а не падает целиком.
    writeFileSync(x.queueFile, JSON.stringify({ target: T, queue: [{ ...full, renewed: { a: 1 } }] }));
    assert.match(dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A)).json.error, /queue of mac:ccfzf-picker is broken/);
    const s = dep(['status'], x.as(A));
    assert.match(s.json.targets.find((r) => r.target === T).error, /broken/);
    assert.equal(s.json.targets.length, 11);
  } finally { x.w.cleanup(); }
});
