// Журнал очереди и захватов deploy: ~/.ccfzf/stats/deploy-queue.jsonl (claude-wt stats deploy).
// Общее - deploy-world.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { A, B, DEAD, HEAD, KID, T, env, dep, OLD, qenv, waiter, untilQueue, selfEntry } from './deploy-world.mjs';

const RUST = 'pc-virt:rust';
const journalFile = (x) => join(x.w.dir, '.ccfzf', 'stats', 'deploy-queue.jsonl');
const events = (x) => (existsSync(journalFile(x)) ? readFileSync(journalFile(x), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const kinds = (x) => events(x).map((e) => [e.event, e.sessionId, e.how ?? e.outcome ?? null]);
const claimArgs = (branch = 'feat/a', extra = []) => ['claim', '--target', T, '--branch', branch, ...extra];

test('новый захват и release: claimed и released; повтор своего захвата не пишет', () => {
  const x = env();
  try {
    assert.equal(dep(claimArgs('feat/a', ['--pr', '7']), x.as(A)).status, 0);
    const [c] = events(x);
    assert.deepEqual({ ...c, at: 0 }, { at: 0, event: 'claimed', target: T, sessionId: A, name: 'alpha', branch: 'feat/a', pr: 7 });
    assert.equal(c.at, x.record().since);
    dep(claimArgs('feat/a2'), x.as(A));
    assert.equal(events(x).length, 1, 'обновление своего захвата - не новый захват');
    assert.equal(dep(['release', '--target', T], x.as(A)).status, 0);
    const r = events(x)[1];
    assert.deepEqual({ ...r, at: 0 }, { at: 0, event: 'released', target: T, sessionId: A, name: 'alpha', since: c.at, how: 'released' });
    assert.ok(r.at >= c.at);
    dep(['release', '--target', T], x.as(A));
    assert.equal(events(x).length, 2, 'нечего отпускать - нет события');
  } finally { x.w.cleanup(); }
});

test('отказ без --wait: refused с держателем', () => {
  const x = env();
  try {
    dep(claimArgs('feat/a', ['--pr', '7']), x.as(A));
    assert.equal(dep(claimArgs('feat/b'), x.as(B)).status, 1);
    const e = events(x)[1];
    assert.deepEqual({ ...e, at: 0 }, { at: 0, event: 'refused', target: T, sessionId: B, name: 'beta', holder: { sessionId: A, name: 'alpha', branch: 'feat/a', pr: 7 } });
  } finally { x.w.cleanup(); }
});

test('отказ свободной цели из-за очереди: refused без держателя', () => {
  const x = env();
  try {
    mkdirSync(x.dir, { recursive: true });
    writeFileSync(join(x.dir, `${T}.queue.json`), JSON.stringify({ target: T, queue: [{ ...selfEntry(A, 'feat/a'), pidNs: 'pid:[1]' }] }));
    assert.equal(dep(claimArgs('feat/b'), x.as(B)).status, 1);
    assert.deepEqual(events(x).map((e) => [e.event, e.sessionId, e.holder]), [['refused', B, null]]);
  } finally { x.w.cleanup(); }
});

test('мёртвый держатель снят: released replaced и claimed', () => {
  const x = env();
  try {
    x.put({ sessionId: DEAD, name: 'gone', branch: 'feat/old', pr: 3, since: OLD, updated: OLD });
    assert.equal(dep(claimArgs('feat/b'), x.as(B)).status, 0);
    assert.deepEqual(kinds(x), [['released', DEAD, 'replaced'], ['claimed', B, null]]);
    assert.equal(events(x)[0].since, OLD);
    assert.equal(events(x)[0].name, 'gone');
  } finally { x.w.cleanup(); }
});

test('предок забирает захват потомка (claim, check, release) - taken; --force - forced', () => {
  const x = env({ children: [{ sessionId: KID, headId: HEAD }] });
  try {
    dep(claimArgs('feat/a'), x.as(KID));
    assert.equal(dep(claimArgs('feat/a'), x.as(HEAD)).status, 0);
    assert.deepEqual(kinds(x).slice(1), [['released', KID, 'taken'], ['claimed', HEAD, null]]);
    dep(['release', '--target', T], x.as(HEAD));

    dep(claimArgs('feat/a'), x.as(KID));
    assert.equal(dep(['check', '--target', T, '--branch', 'feat/a', '--no-remote'], x.as(HEAD)).status, 0);
    assert.deepEqual(kinds(x).slice(-2), [['released', KID, 'taken'], ['claimed', HEAD, null]]);
    assert.equal(events(x).at(-1).at, x.record().since);
    dep(['release', '--target', T], x.as(HEAD));

    dep(claimArgs('feat/a'), x.as(KID));
    dep(['release', '--target', T], x.as(HEAD));
    assert.deepEqual(kinds(x).at(-1), ['released', KID, 'taken']);

    dep(claimArgs('feat/a'), x.as(A));
    assert.equal(dep(['release', '--target', T, '--force'], x.as(B)).status, 0);
    assert.deepEqual(kinds(x).at(-1), ['released', A, 'forced']);
  } finally { x.w.cleanup(); }
});

test('claim --wait свободной цели: только claimed, без queued и left', () => {
  const x = env();
  try {
    delete x.env.CCFZF_PROC_DIR;
    assert.equal(dep(claimArgs('feat/a', ['--wait']), x.as(A)).status, 0);
    assert.deepEqual(kinds(x), [['claimed', A, null]]);
  } finally { x.w.cleanup(); }
});

test('ждал и получил: queued с держателем, left claimed с queuedAt', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    dep(claimArgs(), x.as(A));
    const b = waiter(x, B, 'feat/b', ['--pr', '8']);
    await untilQueue(x, [B]);
    dep(['release', '--target', T], x.as(A));
    const r = await b.done;
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // Строки пишутся после замка цели: порядок release и захвата ждущего в файле не задан.
    assert.deepEqual(kinds(x).sort(), [['claimed', A, null], ['claimed', B, null], ['left', B, 'claimed'], ['queued', B, null], ['released', A, 'released']]);
    const q = events(x).find((e) => e.event === 'queued');
    const left = events(x).find((e) => e.event === 'left');
    assert.deepEqual({ ...q, at: 0 }, { at: 0, event: 'queued', target: T, sessionId: B, name: 'beta', branch: 'feat/b', pr: 8, holder: { sessionId: A, name: 'alpha', branch: 'feat/a', pr: null } });
    assert.equal(left.queuedAt, q.at);
    assert.ok(left.at >= q.at);
  } finally { x.w.cleanup(); }
});

test('срок и сигнал: left timeout и interrupted', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    dep(claimArgs(), x.as(A));
    const late = await waiter(x, B, 'feat/b', ['--timeout', '0.4']).done;
    assert.equal(late.status, 4, late.stdout + late.stderr);
    assert.deepEqual(kinds(x).slice(1), [['queued', B, null], ['left', B, 'timeout']]);
    const b = waiter(x, B, 'feat/b');
    await untilQueue(x, [B]);
    b.p.kill('SIGTERM');
    await b.done;
    assert.deepEqual(kinds(x).slice(3), [['queued', B, null], ['left', B, 'interrupted']]);
  } finally { x.w.cleanup(); }
});

test('своя сессия умерла: left gone', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    dep(claimArgs(), x.as(A));
    const b = waiter(x, B, 'feat/b');
    await untilQueue(x, [B]);
    x.agents([A]);
    const r = await b.done;
    assert.equal(r.json.sessionGone, true, r.stdout);
    assert.deepEqual(kinds(x).at(-1), ['left', B, 'gone']);
  } finally { x.w.cleanup(); }
});

test('убитый ждущий: left dead пишет снявший запись, время - последнее renewed', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    dep(claimArgs(), x.as(A));
    const b = waiter(x, B, 'feat/b');
    await untilQueue(x, [B]);
    b.p.kill('SIGKILL');
    await b.done;
    const renewed = JSON.parse(readFileSync(join(x.dir, `${T}.queue.json`), 'utf8')).queue[0].renewed;
    await new Promise((r) => setTimeout(r, 200));
    dep(claimArgs('feat/c'), x.as(HEAD));
    const left = events(x).find((e) => e.event === 'left');
    assert.equal(left.outcome, 'dead');
    assert.equal(left.sessionId, B);
    assert.equal(left.at, renewed);
    assert.equal(left.queuedAt, events(x).find((e) => e.event === 'queued').at);
  } finally { x.w.cleanup(); }
});

test('очередь pc-virt:rust тоже пишет захваты', () => {
  const x = env();
  try {
    assert.equal(dep(['claim', '--target', RUST, '--branch', 'build'], x.as(A)).status, 0);
    assert.equal(dep(['release', '--target', RUST], x.as(A)).status, 0);
    assert.deepEqual(events(x).map((e) => [e.event, e.target]), [['claimed', RUST], ['released', RUST]]);
  } finally { x.w.cleanup(); }
});

test('журнал не записать: захват и release проходят, в ответе предупреждение', () => {
  const x = env();
  try {
    // Каталог на месте файла журнала.
    mkdirSync(journalFile(x), { recursive: true });
    const c = dep(claimArgs(), x.as(A));
    assert.equal(c.status, 0, c.stdout + c.stderr);
    assert.match(c.json.warnings.join(), /journal not written/);
    assert.equal(x.record().sessionId, A);
    const refused = dep(claimArgs('feat/b'), x.as(B));
    assert.equal(refused.status, 1);
    assert.match(refused.json.warnings.join(), /journal not written/);
    const r = dep(['release', '--target', T], x.as(A));
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.json.warnings.join(), /journal not written/);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});

test('CCFZF_DEPLOY_LOG: свой путь; пустой - журнал выключен без предупреждения', () => {
  const x = env();
  try {
    const file = join(x.w.dir, 'other.jsonl');
    dep(claimArgs(), x.as(A, { CCFZF_DEPLOY_LOG: file }));
    assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1);
    const off = dep(['release', '--target', T], x.as(A, { CCFZF_DEPLOY_LOG: '' }));
    assert.equal(off.status, 0);
    assert.equal(off.json.warnings, undefined);
    assert.equal(existsSync(journalFile(x)), false);
  } finally { x.w.cleanup(); }
});

// --- claim --stand: отказ - один на команду, а не на каждый пропущенный стенд ---
const MINI = 'minipc:ccfzf-picker';
const PC = 'popstas-pc:ccfzf-picker';
const NB = 'nb:ccfzf-picker';
const MINI_MGR = 'minipc:windows11-manager';
const PC_MGR = 'popstas-pc:windows11-manager';
const NB_MGR = 'nb:windows11-manager';
const stand = (x, id, extra = {}) => dep(['claim', '--stand', 'ccfzf-picker', '--branch', 'feat/x'], x.as(id, extra));
const rec = (sessionId, name) => ({ sessionId, name, branch: 'feat/held', pr: null, since: OLD, updated: OLD });
const brief = (x) => events(x).map((e) => [e.event, e.target, e.sessionId, e.holder === undefined ? null : (e.holder?.sessionId ?? 'nobody')]);

test('--stand: взял стенд после пропуска - claimed, отказа нет; свой захват не пишет', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI);
    assert.equal(stand(x, A).status, 0);
    assert.deepEqual(brief(x), [['claimed', PC, A, null]]);
    assert.equal(stand(x, A).status, 0);
    assert.equal(events(x).length, 1);
  } finally { x.w.cleanup(); }
});

test('--stand: все стенды заняты - один refused на первую цель с её держателем', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI);
    x.put(rec(HEAD, 'coord'), PC);
    x.put(rec(HEAD, 'coord'), NB);
    assert.equal(stand(x, A).status, 1);
    assert.deepEqual(brief(x), [['refused', MINI, A, B]]);
  } finally { x.w.cleanup(); }
});

test('--stand: занят экран - refused на цель соседа, её держит он', () => {
  const x = env();
  try {
    x.put(rec(B, 'beta'), MINI_MGR);
    x.put(rec(HEAD, 'coord'), PC_MGR);
    x.put(rec(HEAD, 'coord'), NB_MGR);
    assert.equal(stand(x, A).status, 1);
    assert.deepEqual(brief(x), [['refused', MINI_MGR, A, B]]);
  } finally { x.w.cleanup(); }
});

test('--stand: ни один стенд не отвечает - это не «занято», журнал пуст', () => {
  const x = env();
  try {
    assert.equal(stand(x, A, { FAKE_SSH_FAIL: '1' }).status, 1);
    assert.deepEqual(events(x), []);
  } finally { x.w.cleanup(); }
});

test('--stand: мёртвый держатель - released replaced и claimed; журнал не записать - предупреждение', () => {
  const x = env();
  try {
    x.put(rec(DEAD, 'gone'), MINI);
    assert.equal(stand(x, A).status, 0);
    assert.deepEqual(kinds(x), [['released', DEAD, 'replaced'], ['claimed', A, null]]);
  } finally { x.w.cleanup(); }
  const y = env();
  try {
    mkdirSync(journalFile(y), { recursive: true });
    const r = stand(y, A);
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.json.warnings.join(), /journal not written/);
  } finally { y.w.cleanup(); }
});
