// deploy claim|release|check|status: захват цели выкатки (ADR 0002).
// Часть 2 из 5: deploy.test.mjs, deploy-check.test.mjs, deploy-wait.test.mjs, deploy-wait-holder.test.mjs, deploy-queue.test.mjs. Общее - deploy-world.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  A, B, DEAD, HEAD, KID, GRANDKID, KID2, T, BOOT, env, dep, OLD, qenv, waiter, SLOW, FAST, untilQueue,
} from './deploy-world.mjs';
import { CLI, runCli } from './helpers.mjs';

// --- Находки codex к #86 ---

test('check: захват сменился, пока шла проба ssh, — отказ, а не headVerified', () => {
  const x = env({ children: [{ sessionId: KID, headId: HEAD }] });
  try {
    assert.equal(dep(['claim', '--target', T, '--branch', 'feat/k'], x.as(KID)).status, 0);
    // Пока ребёнок ждёт ssh, предок берёт захват на master настоящим CLI.
    const hook = `CLAUDE_CODE_SESSION_ID=${HEAD} '${process.execPath}' '${CLI}' deploy claim --target ${T} --branch master > '${join(x.w.dir, 'hook.out')}'`;
    const r = dep(['check', '--target', T, '--branch', 'feat/k'], x.as(KID, { FAKE_BRANCH: 'feat/k', FAKE_SSH_HOOK: hook }));
    assert.equal(JSON.parse(readFileSync(join(x.w.dir, 'hook.out'), 'utf8')).takenFrom.sessionId, KID, 'предок взял захват во время пробы');
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.json.error, /claim changed while the working copy was checked, now held by coord/);
    assert.equal(r.json.holder.sessionId, HEAD);
    assert.equal(r.json.headVerified, undefined);
    assert.equal(x.record().branch, 'master');
    // Захват сняли во время пробы — тоже отказ.
    dep(['release', '--target', T], x.as(HEAD));
    dep(['claim', '--target', T, '--branch', 'feat/k'], x.as(KID));
    const rel = `CLAUDE_CODE_SESSION_ID=${KID} '${process.execPath}' '${CLI}' deploy release --target ${T} > /dev/null`;
    const gone = dep(['check', '--target', T, '--branch', 'feat/k'], x.as(KID, { FAKE_BRANCH: 'feat/k', FAKE_SSH_HOOK: rel }));
    assert.equal(gone.status, 1);
    assert.match(gone.json.error, /now not claimed/);
  } finally { x.w.cleanup(); }
});

test('нечитаемый или битый файл захвата — не «свободно»: отказ без изменений, status с ошибкой', () => {
  const x = env();
  try {
    const file = join(x.dir, `${T}.json`);
    for (const [what, make] of [
      ['битый JSON', () => writeFileSync(file, '{"sessionId": "eeee')],
      ['без sessionId', () => writeFileSync(file, '{"target":"x"}')],
      ['пустой', () => writeFileSync(file, '')],
      ['запись другой цели', () => writeFileSync(file, JSON.stringify({ target: 'nb:ccfzf-picker', sessionId: DEAD, branch: 'x', since: OLD, updated: OLD }))],
    ]) {
      mkdirSync(x.dir, { recursive: true });
      make();
      const before = readFileSync(file, 'utf8');
      const c = dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
      assert.equal(c.status, 1, `${what}: claim`);
      assert.match(c.json.error, /claim of mac:ccfzf-picker is broken/, what);
      assert.equal(readFileSync(file, 'utf8'), before, `${what}: файл не тронут`);
      assert.equal(dep(['release', '--target', T, '--force'], x.as(A)).status, 1, `${what}: release --force`);
      assert.equal(dep(['check', '--target', T, '--branch', 'feat/a', '--no-remote'], x.as(A)).status, 1, `${what}: check`);
      assert.equal(readFileSync(file, 'utf8'), before, what);
      const s = dep(['status'], x.as(A));
      assert.equal(s.status, 1, `${what}: status`);
      const row = s.json.targets.find((r) => r.target === T);
      assert.equal(row.holder, null);
      assert.match(row.error, /broken/);
      assert.equal(s.json.targets.find((r) => r.target === 'pc-virt:ccfzf').error, undefined, 'остальные цели читаются');
      rmSync(file);
    }
    mkdirSync(file); // не прочесть: EISDIR
    const d = dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    assert.equal(d.status, 1);
    assert.match(d.json.error, /cannot read the claim of mac:ccfzf-picker .*EISDIR/);
    assert.match(dep(['status', '--target', T], x.as(A)).json.targets[0].error, /EISDIR/);
  } finally { x.w.cleanup(); }
});

test('manual-захват из терминала снимает только release --force (forced: true)', () => {
  const x = env();
  try {
    assert.equal(dep(['claim', '--target', T, '--branch', 'hotfix'], x.as(null)).status, 0);
    const r = dep(['release', '--target', T], x.as(null));
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.json.error, /manual claim goes only with release --force/);
    assert.equal(x.record().sessionId, 'manual');
    const f = dep(['release', '--target', T, '--force'], x.as(null));
    assert.equal(f.status, 0, f.stderr);
    assert.equal(f.json.forced, true);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});

test('чужие флаги и лишние слова действия — отказ до изменений', () => {
  const x = env();
  try {
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    for (const args of [
      ['release', '--target', T, '--dry-run'],
      ['release', '--target', T, '--branch', 'feat/a'],
      ['release', '--target', T, 'now'],
      ['claim', '--target', T, '--branch', 'feat/b', '--force'],
      ['claim', '--target', T, '--branch', 'feat/b', '--no-remote'],
      ['check', '--target', T, '--branch', 'feat/a', '--dry-run'],
      ['check', '--target', T, '--branch', 'feat/a', '--pr', '3'],
      ['status', '--force'],
    ]) {
      const r = dep(args, x.as(A));
      assert.equal(r.status, 1, args.join(' '));
      assert.match(r.json.error, /does not take|takes no arguments/, args.join(' '));
      assert.match(r.json.error, /nothing changed/);
    }
    assert.deepEqual([x.record().sessionId, x.record().branch], [A, 'feat/a']);
  } finally { x.w.cleanup(); }
});

test('ошибки разбора и неизвестное действие deploy — тоже одна JSON-строка, справка в stderr', () => {
  const x = env();
  try {
    for (const [args, re] of [
      [['claim', '--target'], /--target needs a value/],
      [['claim', '--target', T, '--branch', '--pr', '3'], /--branch needs a value/],
      [['claim', '--bogus'], /unknown option: --bogus/],
      [['frob'], /unknown command: deploy frob/],
      [[], /unknown command: deploy/],
    ]) {
      const r = dep(args, x.as(A));
      assert.equal(r.status, 1, args.join(' '));
      assert.equal(r.stdout.trim().split('\n').length, 1, `${args.join(' ')}: одна строка`);
      assert.equal(r.json.code, 1);
      assert.match(r.json.error, re);
      assert.match(r.stderr, /usage: claude-wt/);
    }
    // Остальные группы — как раньше: stdout пустой.
    const other = runCli(['wait', 'set', '--kind'], x.as(A));
    assert.equal(other.status, 1);
    assert.equal(other.stdout, '');
  } finally { x.w.cleanup(); }
});

// codex: держатель — участник шины своего окна (claude-wt agent codex).
const CX1 = 7101;
const CX2 = 7102;
const CX3 = 7103;
const T1 = '019ae000-0000-7000-8000-0000000000c1';
const T1B = '019ae000-0000-7000-8000-0000000001c1';
const T2 = '019ae000-0000-7000-8000-0000000000c2';
const T3 = '019ae000-0000-7000-8000-0000000000c3';
const SPAWN = 'eeeeeeee-0000-4000-8000-0000000005a1';

function member(x, id, pid, extra = {}) {
  mkdirSync(join(x.bus, 'members'), { recursive: true });
  writeFileSync(join(x.bus, 'members', `${id}.json`), JSON.stringify({
    id, tool: 'codex', name: `cx-${pid}`, cwd: '/w', pid, pidStarted: 1000 + pid, boot: BOOT, joinedAt: 1, registeredAt: 1, updatedAt: 1, ...extra,
  }));
}
// Вызов из окна codex: родитель CLI — процесс codex, CODEX_THREAD_ID — его тред.
const fromCodex = (x, pid, thread) => {
  x.proc.codex(pid);
  x.proc.parent(pid);
  return x.as(null, { CODEX_THREAD_ID: thread, CLAUDE_WT_AGENT: 'codex' });
};

test('codex: два codex — разные держатели, второй получает отказ с первым', () => {
  const x = env();
  try {
    member(x, T1, CX1);
    member(x, T2, CX2);
    const a = dep(['claim', '--target', T, '--branch', 'feat/c1'], fromCodex(x, CX1, T1));
    assert.equal(a.status, 0, a.stderr);
    assert.deepEqual([a.json.claim.sessionId, a.json.claim.agent, a.json.claim.name], [T1, 'codex', `cx-${CX1}`]);
    const b = dep(['claim', '--target', T, '--branch', 'feat/c2'], fromCodex(x, CX2, T2));
    assert.equal(b.status, 1, b.stdout);
    assert.deepEqual([b.json.holder.sessionId, b.json.holder.agent, b.json.holder.alive], [T1, 'codex', true]);
    assert.equal(dep(['release', '--target', T], fromCodex(x, CX2, T2)).status, 1, 'release чужого codex');
    assert.equal(dep(['release', '--target', T], fromCodex(x, CX1, T1)).status, 0, 'release своего');
  } finally { x.w.cleanup(); }
});

test('codex-держатель: жив — отказ, unknown — отказ с aliveUnknown, процесса нет — replaced', () => {
  const x = env();
  try {
    member(x, T1, CX1);
    x.proc.codex(CX1);
    const put = () => x.put({ sessionId: T1, agent: 'codex', name: 'cx', branch: 'feat/c1', pr: null, since: OLD, updated: OLD });
    put();
    const alive = dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B));
    assert.equal(alive.status, 1, alive.stdout);
    assert.equal(alive.json.holder.alive, true);
    assert.equal(alive.json.holder.name, `cx-${CX1}`);
    x.proc.blur(CX1);
    const unknown = dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B));
    assert.equal(unknown.status, 1, unknown.stdout);
    assert.equal(unknown.json.holder.aliveUnknown, true);
    const st = dep(['status', '--target', T], x.as(B));
    assert.equal(st.json.targets[0].holder.alive, true);
    x.proc.gone(CX1);
    const dead = dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B));
    assert.equal(dead.status, 0, dead.stderr);
    assert.equal(dead.json.replaced.sessionId, T1);
    assert.equal(dead.json.claim.agent, undefined, 'у Claude-держателя нет agent');
    // Участника нет совсем — тоже не жив.
    rmSync(join(x.bus, 'members', `${T1}.json`));
    put();
    assert.equal(dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B)).status, 0);
  } finally { x.w.cleanup(); }
});

test('codex после /clear: цепочка movedTo ведёт к живому окну — захват свой, чужим отказ', () => {
  const x = env();
  try {
    member(x, T1, null, { pid: null, pidStarted: null, boot: null, movedTo: T1B });
    member(x, T1B, CX1);
    x.proc.codex(CX1);
    x.put({ sessionId: T1, agent: 'codex', name: 'cx', branch: 'feat/c1', pr: 5, since: OLD, updated: OLD });
    const other = dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B));
    assert.equal(other.status, 1, other.stdout);
    assert.equal(other.json.holder.alive, true);
    const c = dep(['check', '--target', T, '--branch', 'feat/c1', '--no-remote'], fromCodex(x, CX1, T1B));
    assert.equal(c.status, 0, c.stderr);
    assert.equal(c.json.takenFrom, undefined, 'свой, не потомка');
    assert.deepEqual([x.record().sessionId, x.record().since, x.record().pr], [T1B, OLD, 5]);
    x.put({ sessionId: T1, agent: 'codex', name: 'cx', branch: 'feat/c1', pr: 5, since: OLD, updated: OLD });
    const u = dep(['claim', '--target', T, '--branch', 'feat/c2'], fromCodex(x, CX1, T1B));
    assert.equal(u.status, 0, u.stderr);
    assert.equal(u.json.updated, true);
    assert.equal(x.record().sessionId, T1B);
    x.put({ sessionId: T1, agent: 'codex', name: 'cx', branch: 'feat/c1', pr: 5, since: OLD, updated: OLD });
    assert.equal(dep(['release', '--target', T], fromCodex(x, CX1, T1B)).status, 0, 'release под новым id');
  } finally { x.w.cleanup(); }
});

test('codex вне шины и codex, чью сессию не узнать, — отказ, а не manual', () => {
  const x = env();
  try {
    const r = dep(['claim', '--target', T, '--branch', 'feat/c3'], fromCodex(x, CX3, T3));
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.json.error, /codex session 019ae000-0000-7000-8000-0000000000c3 cannot hold a deploy claim .*not a member.*claude-wt agent codex/);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
    // Переменные codex есть, а окна codex в дереве нет.
    x.proc.parent(1);
    const lost = dep(['claim', '--target', T, '--branch', 'feat/c3'], x.as(null, { CODEX_THREAD_ID: T3 }));
    assert.equal(lost.status, 1, lost.stdout);
    assert.match(lost.json.error, /run from codex, but .*refusing to act as manual/);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
    // Терминал без признаков codex — manual, как раньше.
    assert.equal(dep(['claim', '--target', T, '--branch', 'hotfix'], x.as(null)).json.claim.sessionId, 'manual');
  } finally { x.w.cleanup(); }
});

test('предок берёт захват codex-ребёнка (agentId в записи) и после его /clear', () => {
  const children = [{ sessionId: SPAWN, headId: HEAD, agent: 'codex', agentId: T1 }];
  const x = env({ children });
  try {
    member(x, T1, CX1);
    assert.equal(dep(['claim', '--target', T, '--branch', 'feat/c1', '--pr', '4'], fromCodex(x, CX1, T1)).status, 0);
    const c = dep(['check', '--target', T, '--branch', 'feat/c1', '--no-remote'], x.as(HEAD));
    assert.equal(c.status, 0, c.stderr);
    assert.equal(c.json.takenFrom.sessionId, T1);
    assert.deepEqual([x.record().sessionId, x.record().agent, x.record().pr], [HEAD, undefined, 4]);
    dep(['release', '--target', T], x.as(HEAD));
    // /clear: окно держит T1B, в записи ребёнка по-прежнему T1.
    member(x, T1, null, { pid: null, pidStarted: null, boot: null, movedTo: T1B });
    member(x, T1B, CX1);
    assert.equal(dep(['claim', '--target', T, '--branch', 'feat/c2'], fromCodex(x, CX1, T1B)).status, 0);
    const g = dep(['claim', '--target', T, '--branch', 'master'], x.as(HEAD));
    assert.equal(g.status, 0, g.stderr);
    assert.equal(g.json.takenFrom.sessionId, T1B);
  } finally { x.w.cleanup(); }
});

// --- Ревью codex этой ветки ---

test('check: держатель обновил свой захват во время пробы (тот же держатель и ветка) — отказ', () => {
  const x = env();
  try {
    dep(['claim', '--target', T, '--branch', 'feat/a', '--pr', '1'], x.as(A));
    const hook = `CLAUDE_CODE_SESSION_ID=${A} '${process.execPath}' '${CLI}' deploy claim --target ${T} --branch feat/a --pr 2 > /dev/null`;
    const r = dep(['check', '--target', T, '--branch', 'feat/a'], x.as(A, { FAKE_BRANCH: 'feat/a', FAKE_SSH_HOOK: hook }));
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.json.error, /claim changed while the working copy was checked/);
    assert.equal(x.record().pr, 2);
  } finally { x.w.cleanup(); }
});

test('check pc-virt:ccfzf: GIT_DIR/GIT_WORK_TREE вызывающего не подменяют рабочую копию', () => {
  const x = env();
  try {
    const repo = join(x.w.dir, 'projects', 'shell', 'ccfzf');
    const other = join(x.w.dir, 'other');
    for (const [dir, br] of [[repo, 'feat/local'], [other, 'feat/other']]) {
      mkdirSync(dir, { recursive: true });
      const g = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
      g('init', '-q', '-b', br);
      g('commit', '-q', '--allow-empty', '-m', 'x');
    }
    dep(['claim', '--target', 'pc-virt:ccfzf', '--branch', 'feat/other'], x.as(A));
    const r = dep(['check', '--target', 'pc-virt:ccfzf', '--branch', 'feat/other'], x.as(A, { GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other, GIT_INDEX_FILE: join(other, '.git', 'index') }));
    assert.equal(r.status, 1, r.stdout);
    assert.equal(r.json.head, 'feat/local');
  } finally { x.w.cleanup(); }
});

test('codex: тред обслуживает другой процесс — отказ; --session чужого id из codex — отказ', () => {
  const x = env();
  try {
    member(x, T1, CX2); // запись треда T1 за окном CX2, а вызывают из CX1
    x.proc.codex(CX2);
    const r = dep(['claim', '--target', T, '--branch', 'feat/c1'], fromCodex(x, CX1, T1));
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.json.error, /cannot hold a deploy claim .*served by another process/);
    member(x, T1, CX1);
    const s = dep(['claim', '--target', T, '--branch', 'feat/c1', '--session', A], fromCodex(x, CX1, T1));
    assert.equal(s.status, 1, s.stdout);
    assert.match(s.json.error, /codex acts only as itself/);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
    const own = dep(['claim', '--target', T, '--branch', 'feat/c1', '--session', T1], fromCodex(x, CX1, T1));
    assert.equal(own.status, 0, own.stderr);
    assert.equal(own.json.claim.agent, 'codex');
  } finally { x.w.cleanup(); }
});

test('захват codex без agent (через --session, до этой версии): живость по шине, не по claude agents', () => {
  const x = env();
  try {
    member(x, T1, CX1);
    x.proc.codex(CX1);
    x.put({ sessionId: T1, name: 'cx', branch: 'feat/c1', pr: null, since: OLD, updated: OLD });
    const r = dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B));
    assert.equal(r.status, 1, r.stdout);
    assert.equal(r.json.holder.alive, true);
    x.proc.gone(CX1);
    assert.equal(dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B)).status, 0);
    // --session codex-треда получает agent: "codex".
    member(x, T2, CX2);
    x.proc.codex(CX2);
    dep(['release', '--target', T], x.as(B));
    const s = dep(['claim', '--target', T, '--branch', 'feat/c2', '--session', T2], x.as(null));
    assert.equal(s.status, 0, s.stderr);
    assert.equal(s.json.claim.agent, 'codex');
  } finally { x.w.cleanup(); }
});

test('--session, чью запись в шине не прочесть, — отказ, а не захват как Claude', () => {
  const x = env();
  try {
    mkdirSync(join(x.bus, 'members'), { recursive: true });
    writeFileSync(join(x.bus, 'members', `${T3}.json`), '{broken');
    const r = dep(['claim', '--target', T, '--branch', 'feat/x', '--session', T3], x.as(null));
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.json.error, /cannot read its bus member/);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});

test('ошибка разбора до слова группы: значение общего флага — не группа', () => {
  const x = env();
  try {
    const d = runCli(['--bogus', 'deploy', 'status'], x.as(A));
    assert.equal(d.status, 1);
    assert.match(JSON.parse(d.stdout).error, /unknown option: --bogus/);
    const w = runCli(['--url', 'deploy', '--bogus', 'wait', 'show'], x.as(A));
    assert.equal(w.status, 1);
    assert.equal(w.stdout, '', 'группа wait, не deploy');
  } finally { x.w.cleanup(); }
});

test('claim --wait: FIFO из двух ждущих, release отдаёт цель первому, потом второму', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    assert.equal(dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A)).status, 0);
    // Первый опрашивает редко, второй часто: после release второй приходит раньше и обязан уступить.
    const b = waiter(x, B, 'feat/b', ['--pr', '5'], SLOW);
    await untilQueue(x, [B]);
    const k = waiter(x, KID2, 'feat/k2', [], FAST);
    const row = await untilQueue(x, [B, KID2]);
    assert.deepEqual({ ...row.queue[0], since: 0, pid: 0 }, { name: 'beta', sessionId: B, branch: 'feat/b', pr: 5, since: 0, pid: 0 });
    assert.equal(row.holder.sessionId, A);
    const held = dep(['claim', '--target', T, '--branch', 'feat/g'], x.as(GRANDKID));
    assert.equal(held.status, 1, 'обычный claim занятой цели — отказ, как раньше');
    assert.deepEqual(held.json.queue.map((e) => e.sessionId), [B, KID2]);

    assert.equal(dep(['release', '--target', T], x.as(A)).status, 0);
    const rb = await b.done;
    assert.equal(rb.status, 0, rb.stdout + rb.stderr);
    assert.equal(rb.json.claim.sessionId, B);
    assert.equal(rb.json.claim.pr, 5);
    assert.equal(rb.json.created, true);
    assert.equal(typeof rb.json.waited, 'number');
    assert.equal(x.record().sessionId, B);
    const mid = await untilQueue(x, [KID2]);
    assert.equal(mid.holder.sessionId, B);

    assert.equal(dep(['release', '--target', T], x.as(B)).status, 0);
    const rk = await k.done;
    assert.equal(rk.status, 0, rk.stdout + rk.stderr);
    assert.equal(x.record().sessionId, KID2);
    assert.equal(existsSync(x.queueFile), false, 'пустая очередь — без файла');
  } finally { x.w.cleanup(); }
});
