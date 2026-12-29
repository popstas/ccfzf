// deploy claim --stand <репо>: первая свободная машина из списка стендов (minipc, потом nb).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  A, B, DEAD, HEAD, KID, env, dep, OLD, selfEntry,
} from './deploy-world.mjs';
import { runCliAsync } from './helpers.mjs';

const MINI = 'minipc:ccfzf-picker';
const NB = 'nb:ccfzf-picker';
const MINI_MGR = 'minipc:windows11-manager';

const stand = (x, id, repo = 'ccfzf-picker', extra = {}, branch = 'feat/x') => dep(['claim', '--stand', repo, '--branch', branch], x.as(id, extra));
const rec = (sessionId, name, branch = 'feat/held') => ({ sessionId, name, branch, pr: null, since: OLD, updated: OLD });
const claimed = (x, target) => existsSync(join(x.dir, `${target}.json`));
const skippedOf = (r) => (r.json.skipped ?? []).map((s) => [s.target, s.reason]);

test('--stand: всё свободно — первый стенд, цель и хост в ответе, захват записан', () => {
  const x = env();
  try {
    const r = stand(x, A);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.target, MINI);
    assert.equal(r.json.host, 'minipc.popstas.pro');
    assert.equal(r.json.created, true);
    assert.equal(x.record(MINI).sessionId, A);
    assert.equal(x.record(MINI).branch, 'feat/x');
    assert.equal(claimed(x, NB), false, 'занят один стенд, не оба');
  } finally { x.w.cleanup(); }
});

test('--stand: minipc занят живой сессией — nb, пропуск назван с держателем', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI);
    const r = stand(x, A);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.target, NB);
    assert.equal(r.json.host, 'nb.popstas.pro');
    assert.deepEqual(skippedOf(r), [[MINI, 'held']]);
    assert.equal(r.json.skipped[0].holder.name, 'beta');
    assert.equal(x.record(MINI).sessionId, B, 'чужой захват цел');
  } finally { x.w.cleanup(); }
});

test('--stand: заняты оба — отказ с держателями и очередью к minipc, ничего не меняется', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI);
    x.put(rec(HEAD, 'coord'), NB);
    const r = stand(x, A);
    assert.equal(r.status, 1);
    assert.deepEqual(skippedOf(r), [[MINI, 'held'], [NB, 'held']]);
    assert.match(r.json.error, /no free stand for ccfzf-picker/);
    assert.match(r.json.error, /beta/);
    assert.match(r.json.error, /coord/);
    assert.match(r.json.error, /claim --target minipc:ccfzf-picker --branch feat\/x --wait/);
    assert.equal(x.record(MINI).sessionId, B);
    assert.equal(x.record(NB).sessionId, HEAD);
  } finally { x.w.cleanup(); }
});

test('--stand: заняты оба, у minipc занят экран — ждать цель соседа, а не свободную свою', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI_MGR);
    x.put(rec(HEAD, 'coord'), NB);
    const r = stand(x, A);
    assert.equal(r.status, 1);
    assert.deepEqual(skippedOf(r), [[MINI, 'screen'], [NB, 'held']]);
    assert.equal(r.json.skipped[0].screen, MINI_MGR, 'какой целью занят экран');
    assert.match(r.json.error, /queue: deploy claim --target minipc:windows11-manager --branch feat\/x --wait/);
    assert.match(r.json.error, /then claim --stand again and release minipc:windows11-manager/);
    assert.doesNotMatch(r.json.error, /--target minipc:ccfzf-picker/, 'свободная цель захватилась бы сразу, поверх чужого экрана');
    assert.equal(claimed(x, MINI), false);

    // Как велит подсказка: дождались соседа, взяли стенд снова.
    assert.equal(dep(['release', '--target', MINI_MGR, '--force'], x.as(B)).status, 0);
    assert.equal(dep(['claim', '--target', MINI_MGR, '--branch', 'feat/x'], x.as(A)).status, 0);
    assert.equal(stand(x, A).json.target, MINI);
  } finally { x.w.cleanup(); }
});

test('--stand: мёртвый держатель minipc не занимает стенд', () => {
  const x = env();
  try {
    x.put(rec(DEAD, 'gone'), MINI);
    const r = stand(x, A);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.target, MINI);
    assert.equal(r.json.replaced.name, 'gone');
  } finally { x.w.cleanup(); }
});

test('--stand: машина не отвечает по ssh — следующая; не отвечают все — отказ без захватов', () => {
  const x = env();
  try {
    const r = stand(x, A, 'ccfzf-picker', { FAKE_SSH_DOWN: 'minipc.popstas.pro' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.target, NB);
    assert.deepEqual(skippedOf(r), [[MINI, 'unreachable']]);
    assert.equal(claimed(x, MINI), false);
    assert.equal(dep(['release', '--target', NB], x.as(A)).status, 0);

    const down = stand(x, A, 'ccfzf-picker', { FAKE_SSH_FAIL: '1' });
    assert.equal(down.status, 1);
    assert.deepEqual(skippedOf(down), [[MINI, 'unreachable'], [NB, 'unreachable']]);
    assert.doesNotMatch(down.json.error, /--wait/, 'в очередь к мёртвой машине не зовём');
    assert.equal(claimed(x, MINI) || claimed(x, NB), false);
  } finally { x.w.cleanup(); }
});

test('--stand: менеджер той же машины у чужого — экран занят; свой менеджер не мешает', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI_MGR);
    const r = stand(x, A);
    assert.equal(r.json.target, NB, r.stderr);
    assert.deepEqual(skippedOf(r), [[MINI, 'screen']]);
    assert.equal(r.json.skipped[0].holder.name, 'beta');
    assert.equal(claimed(x, MINI), false);
    assert.equal(dep(['release', '--target', NB], x.as(A)).status, 0);

    x.put(rec(A, 'alpha'), MINI_MGR);
    assert.equal(stand(x, A).json.target, MINI);
  } finally { x.w.cleanup(); }
});

test('--stand windows11-manager: пикер той же машины у чужого — экран занят', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI);
    const r = stand(x, A, 'windows11-manager');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.target, 'nb:windows11-manager');
    assert.deepEqual(skippedOf(r), [[MINI_MGR, 'screen']]);
  } finally { x.w.cleanup(); }
});

test('--stand: у minipc живая очередь — не лезть вперёд неё', () => {
  const x = env();
  try {
    mkdirSync(x.dir, { recursive: true });
    delete x.env.CCFZF_PROC_DIR; // живость ждущего — по настоящему /proc
    writeFileSync(join(x.dir, `${MINI}.queue.json`), JSON.stringify({ target: MINI, queue: [selfEntry(B, 'feat/q')] }));
    const r = stand(x, A);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.target, NB);
    assert.deepEqual(skippedOf(r), [[MINI, 'queue']]);
  } finally { x.w.cleanup(); }
});

test('--stand: свой захват стенда остаётся своим, даже когда первый освободился', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI);
    assert.equal(stand(x, A).json.target, NB);
    assert.equal(dep(['release', '--target', MINI, '--force'], x.as(B)).status, 0);
    const again = stand(x, A, 'ccfzf-picker', {}, 'feat/y');
    assert.equal(again.json.target, NB, 'ветка уже на nb: второй стенд не берём');
    assert.equal(again.json.updated, true);
    assert.equal(x.record(NB).branch, 'feat/y');
    assert.equal(claimed(x, MINI), false);
  } finally { x.w.cleanup(); }
});

test('--stand: стенд потомка занят, а не «берётся по родству»', () => {
  const x = env({ children: [{ headId: HEAD, agentId: KID }] });
  try {
    x.put(rec(KID, 'kid'), MINI);
    const r = stand(x, HEAD, 'ccfzf-picker', { CCFZF_CHILDREN_DIR: x.w.childrenDir });
    assert.equal(r.json.target, NB, r.stderr);
    assert.equal(x.record(MINI).sessionId, KID);
  } finally { x.w.cleanup(); }
});

test('--stand: две сессии разом берут разные стенды', async () => {
  const x = env();
  try {
    const hook = { FAKE_SSH_HOOK: 'sleep 0.3' };
    const args = ['deploy', 'claim', '--stand', 'ccfzf-picker', '--branch', 'feat/r'];
    const rs = await Promise.all([runCliAsync(args, x.as(A, hook)), runCliAsync(args, x.as(B, hook))]);
    assert.deepEqual(rs.map((r) => r.status), [0, 0], rs.map((r) => r.stderr).join(''));
    assert.deepEqual(rs.map((r) => JSON.parse(r.stdout).target).sort(), [MINI, NB]);
  } finally { x.w.cleanup(); }
});

test('--stand: пикер и менеджер двух сессий разом не делят один экран', async () => {
  const x = env();
  try {
    const hook = { FAKE_SSH_HOOK: 'sleep 0.3' };
    const run = (id, repo) => runCliAsync(['deploy', 'claim', '--stand', repo, '--branch', 'feat/r'], x.as(id, hook));
    const rs = await Promise.all([run(A, 'ccfzf-picker'), run(B, 'windows11-manager')]);
    assert.deepEqual(rs.map((r) => r.status), [0, 0], rs.map((r) => r.stderr).join(''));
    assert.deepEqual(rs.map((r) => JSON.parse(r.stdout).target.split(':')[0]).sort(), ['minipc', 'nb']);
  } finally { x.w.cleanup(); }
});

test('--stand: плохой вызов — отказ без изменений', () => {
  const x = env();
  try {
    const unknown = stand(x, A, 'ccfzf');
    assert.equal(unknown.status, 2);
    assert.match(unknown.json.error, /ccfzf-picker, windows11-manager/);
    for (const extra of [['--target', MINI], ['--wait'], ['--timeout', '5']]) {
      const r = dep(['claim', '--stand', 'ccfzf-picker', '--branch', 'feat/x', ...extra], x.as(A));
      assert.equal(r.status, 1, extra.join(' '));
      assert.match(r.json.error, /nothing changed/);
    }
    assert.equal(dep(['claim', '--stand', 'ccfzf-picker'], x.as(A)).status, 1, 'без ветки');
    assert.equal(dep(['release', '--stand', 'ccfzf-picker'], x.as(A)).status, 1, '--stand только у claim');
    assert.equal(claimed(x, MINI) || claimed(x, NB), false);
  } finally { x.w.cleanup(); }
});
