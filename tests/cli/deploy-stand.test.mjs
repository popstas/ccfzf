// deploy claim --stand <репо>: первая свободная машина из списка стендов (minipc, popstas-pc, nb).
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
const PC = 'popstas-pc:ccfzf-picker';
// Строки qwinsta: отключённая сессия — без имени сеанса, слова состояния бывают русскими.
const HEADER = ' SESSIONNAME               USERNAME                 ID  STATE   TYPE        DEVICE \r\n';
const qwinsta = (...lines) => HEADER + ['>services                                            0  Disc', ...lines, ' rdp-tcp                                         65536  Listen'].join('\r\n') + '\r\n';
const AWAY = qwinsta('                           popstas                   1  Диск', ' console                                             3  Conn');
const RDP = qwinsta(' rdp-tcp#3                 popstas                   1  Активно', ' console                                             3  Conn');
const AT_DESK = qwinsta(' console                   popstas                   1  Active');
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

test('--stand: minipc занят живой сессией — следующий стенд, пропуск назван с держателем', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI);
    const r = stand(x, A);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.target, PC);
    assert.equal(r.json.host, 'popstas-pc');
    assert.deepEqual(skippedOf(r), [[MINI, 'held']]);
    assert.equal(r.json.skipped[0].holder.name, 'beta');
    assert.equal(x.record(MINI).sessionId, B, 'чужой захват цел');
  } finally { x.w.cleanup(); }
});

test('--stand: заняты все — отказ с держателями и очередью к minipc, ничего не меняется', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI);
    x.put(rec(B, 'beta'), PC);
    x.put(rec(HEAD, 'coord'), NB);
    const r = stand(x, A);
    assert.equal(r.status, 1);
    assert.deepEqual(skippedOf(r), [[MINI, 'held'], [PC, 'held'], [NB, 'held']]);
    assert.match(r.json.error, /no free stand for ccfzf-picker/);
    assert.match(r.json.error, /beta/);
    assert.match(r.json.error, /coord/);
    assert.match(r.json.error, /claim --target minipc:ccfzf-picker --branch feat\/x --wait/);
    assert.equal(x.record(MINI).sessionId, B);
    assert.equal(x.record(NB).sessionId, HEAD);
  } finally { x.w.cleanup(); }
});

test('--stand: заняты все, у minipc занят экран — ждать цель соседа, а не свободную свою', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI_MGR);
    x.put(rec(HEAD, 'coord'), PC);
    x.put(rec(HEAD, 'coord'), NB);
    const r = stand(x, A);
    assert.equal(r.status, 1);
    assert.deepEqual(skippedOf(r), [[MINI, 'screen'], [PC, 'held'], [NB, 'held']]);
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

test('--stand: minipc занят — popstas-pc раньше nb, отключённая сессия человека не мешает', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI);
    const r = stand(x, A, 'ccfzf-picker', { FAKE_QWINSTA: AWAY });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.target, PC);
    assert.equal(r.json.host, 'popstas-pc');
    assert.deepEqual(skippedOf(r), [[MINI, 'held']]);
  } finally { x.w.cleanup(); }
});

test('--stand: к popstas-pc подключён человек (RDP или за самой машиной) — берётся nb', () => {
  for (const [listing, session] of [[RDP, 'rdp-tcp#3'], [AT_DESK, 'console']]) {
    const x = env();
    try {
      x.put(rec(B, 'beta'), MINI);
      const r = stand(x, A, 'ccfzf-picker', { FAKE_QWINSTA: listing });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.json.target, NB, session);
      assert.deepEqual(skippedOf(r), [[MINI, 'held'], [PC, 'connected']]);
      assert.deepEqual([r.json.skipped[1].user, r.json.skipped[1].session], ['popstas', session]);
      assert.equal(claimed(x, PC), false);
    } finally { x.w.cleanup(); }
  }
});

test('--stand: сессии popstas-pc не прочитать — стенд не берём', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI);
    const r = stand(x, A, 'ccfzf-picker', { FAKE_QWINSTA_FAIL: '1' });
    assert.equal(r.json.target, NB);
    assert.deepEqual(skippedOf(r), [[MINI, 'held'], [PC, 'error']]);
    assert.match(r.json.skipped[1].error, /qwinsta: denied/);
  } finally { x.w.cleanup(); }
});

test('--stand: свободен только занятый человеком popstas-pc — в очередь к нему не зовём', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI);
    x.put(rec(HEAD, 'coord'), NB);
    const r = stand(x, A, 'ccfzf-picker', { FAKE_QWINSTA: RDP });
    assert.equal(r.status, 1);
    assert.match(r.json.error, /popstas-pc:ccfzf-picker has popstas connected \(rdp-tcp#3\)/);
    assert.match(r.json.error, /queue: deploy claim --target minipc:ccfzf-picker /);
  } finally { x.w.cleanup(); }
});

test('--stand: свой захват на popstas-pc при подключённом человеке — тот же ответ с пометкой connected', () => {
  const x = env();
  try {
    x.put(rec(A, 'alpha'), PC);
    const busy = stand(x, A, 'ccfzf-picker', { FAKE_QWINSTA: RDP });
    assert.equal(busy.status, 0, busy.stderr);
    assert.equal(busy.json.target, PC);
    assert.deepEqual(busy.json.connected, { user: 'popstas', session: 'rdp-tcp#3' });
    assert.equal(stand(x, A, 'ccfzf-picker', { FAKE_QWINSTA: AWAY }).json.connected, undefined);
    assert.match(stand(x, A, 'ccfzf-picker', { FAKE_QWINSTA_FAIL: '1' }).json.connected.error, /qwinsta: denied/);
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
    assert.equal(r.json.target, PC);
    assert.deepEqual(skippedOf(r), [[MINI, 'unreachable']]);
    assert.equal(claimed(x, MINI), false);
    assert.equal(dep(['release', '--target', PC], x.as(A)).status, 0);

    const down = stand(x, A, 'ccfzf-picker', { FAKE_SSH_FAIL: '1' });
    assert.equal(down.status, 1);
    assert.deepEqual(skippedOf(down), [[MINI, 'unreachable'], [PC, 'unreachable'], [NB, 'unreachable']]);
    assert.doesNotMatch(down.json.error, /--wait/, 'в очередь к мёртвой машине не зовём');
    assert.equal(claimed(x, MINI) || claimed(x, NB), false);
  } finally { x.w.cleanup(); }
});

test('--stand: менеджер той же машины у чужого — экран занят; свой менеджер не мешает', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI_MGR);
    const r = stand(x, A);
    assert.equal(r.json.target, PC, r.stderr);
    assert.deepEqual(skippedOf(r), [[MINI, 'screen']]);
    assert.equal(r.json.skipped[0].holder.name, 'beta');
    assert.equal(claimed(x, MINI), false);
    assert.equal(dep(['release', '--target', PC], x.as(A)).status, 0);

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
    assert.equal(r.json.target, 'popstas-pc:windows11-manager');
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
    assert.equal(r.json.target, PC);
    assert.deepEqual(skippedOf(r), [[MINI, 'queue']]);
  } finally { x.w.cleanup(); }
});

test('--stand: свой захват стенда остаётся своим, даже когда первый освободился', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI);
    assert.equal(stand(x, A).json.target, PC);
    assert.equal(dep(['release', '--target', MINI, '--force'], x.as(B)).status, 0);
    const again = stand(x, A, 'ccfzf-picker', {}, 'feat/y');
    assert.equal(again.json.target, PC, 'ветка уже на popstas-pc: второй стенд не берём');
    assert.equal(again.json.updated, true);
    assert.equal(x.record(PC).branch, 'feat/y');
    assert.equal(claimed(x, MINI), false);
  } finally { x.w.cleanup(); }
});

test('--stand: стенд потомка занят, а не «берётся по родству»', () => {
  const x = env({ children: [{ headId: HEAD, agentId: KID }] });
  try {
    x.put(rec(KID, 'kid'), MINI);
    const r = stand(x, HEAD, 'ccfzf-picker', { CCFZF_CHILDREN_DIR: x.w.childrenDir });
    assert.equal(r.json.target, PC, r.stderr);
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
    assert.deepEqual(rs.map((r) => JSON.parse(r.stdout).target).sort(), [MINI, PC]);
  } finally { x.w.cleanup(); }
});

test('--stand: пикер и менеджер двух сессий разом не делят один экран', async () => {
  const x = env();
  try {
    const hook = { FAKE_SSH_HOOK: 'sleep 0.3' };
    const run = (id, repo) => runCliAsync(['deploy', 'claim', '--stand', repo, '--branch', 'feat/r'], x.as(id, hook));
    const rs = await Promise.all([run(A, 'ccfzf-picker'), run(B, 'windows11-manager')]);
    assert.deepEqual(rs.map((r) => r.status), [0, 0], rs.map((r) => r.stderr).join(''));
    assert.deepEqual(rs.map((r) => JSON.parse(r.stdout).target.split(':')[0]).sort(), ['minipc', 'popstas-pc']);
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
