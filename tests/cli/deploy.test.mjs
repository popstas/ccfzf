// deploy claim|release|check|status: захват цели выкатки (ADR 0002).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli, runCliAsync, world } from './helpers.mjs';

const A = 'eeeeeeee-0000-4000-8000-00000000000a';
const B = 'eeeeeeee-0000-4000-8000-00000000000b';
const DEAD = 'eeeeeeee-0000-4000-8000-0000000000dd';
const HEAD = 'eeeeeeee-0000-4000-8000-000000000001';
const KID = 'eeeeeeee-0000-4000-8000-000000000002';
const GRANDKID = 'eeeeeeee-0000-4000-8000-000000000003';
const KID2 = 'eeeeeeee-0000-4000-8000-000000000004';
const T = 'mac:ccfzf-picker';

const agent = (sessionId, name) => ({ pid: 1, cwd: '/w', kind: 'interactive', sessionId, name, status: 'idle' });

// Мир: живые сессии, дерево head → дети, свой каталог состояния, фейковый ssh.
function env({ live = [A, B, HEAD, KID, GRANDKID, KID2], children = [] } = {}) {
  const names = { [A]: 'alpha', [B]: 'beta', [HEAD]: 'coord', [KID]: 'kid', [GRANDKID]: 'grandkid', [KID2]: 'kid2' };
  const w = world({ agents: live.map((id) => agent(id, names[id])), children });
  const ssh = join(w.dir, 'bin', 'fake-ssh');
  writeFileSync(ssh, `#!/bin/sh
printf '%s\\n' "$@" > '${join(w.dir, 'ssh-args')}'
if [ -n "$FAKE_SSH_FAIL" ]; then echo "ssh: connect to host mac.popstas.pro port 22: Operation timed out" >&2; exit 255; fi
if [ -n "$FAKE_SSH_GIT_FAIL" ]; then echo "fatal: not a git repository" >&2; exit 128; fi
printf '%s\\r\\n' "$FAKE_BRANCH"
`);
  chmodSync(ssh, 0o755);
  const dir = join(w.dir, 'deploy');
  const e = { ...w.env, CCFZF_DEPLOY_DIR: dir, CLAUDE_WT_SSH: ssh };
  return {
    w,
    dir,
    env: e,
    as: (id, extra = {}) => ({ ...e, ...(id ? { CLAUDE_CODE_SESSION_ID: id } : {}), ...extra }),
    record: (target = T) => JSON.parse(readFileSync(join(dir, `${target}.json`), 'utf8')),
    put: (rec, target = T) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${target}.json`), JSON.stringify({ target, ...rec })); },
    sshArgs: () => readFileSync(join(w.dir, 'ssh-args'), 'utf8').trim().split('\n'),
  };
}
const dep = (args, e) => {
  const r = runCli(['deploy', ...args], e);
  let json = null;
  try { json = JSON.parse(r.stdout); } catch {}
  return { ...r, json };
};
const OLD = '2026-12-01T00:00:00.000Z';

test('claim свободной цели, повтор своей обновляет ветку и PR и хранит since', () => {
  const x = env();
  try {
    const r = dep(['claim', '--target', T, '--branch', 'feat/a', '--pr', '7'], x.as(A));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim().split('\n').length, 1, 'одна JSON-строка без --json');
    assert.equal(r.json.created, true);
    assert.deepEqual({ ...r.json.claim, since: 0, updated: 0 }, { target: T, sessionId: A, name: 'alpha', branch: 'feat/a', pr: 7, since: 0, updated: 0 });
    const since = x.record().since;
    const u = dep(['claim', '--target', T, '--branch', 'feat/a2', '--pr', '8'], x.as(A));
    assert.equal(u.status, 0, u.stderr);
    assert.equal(u.json.updated, true);
    assert.equal(x.record().branch, 'feat/a2');
    assert.equal(x.record().pr, 8);
    assert.equal(x.record().since, since);
  } finally { x.w.cleanup(); }
});

test('claim цели живой чужой сессии — отказ с держателем', () => {
  const x = env();
  try {
    assert.equal(dep(['claim', '--target', T, '--branch', 'feat/a', '--pr', '7'], x.as(A)).status, 0);
    const r = dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B));
    assert.equal(r.status, 1);
    assert.equal(r.json.code, 1);
    assert.match(r.json.error, /held by alpha/);
    assert.match(r.stderr, /held by alpha/);
    assert.deepEqual({ ...r.json.holder, since: 0 }, { name: 'alpha', sessionId: A, branch: 'feat/a', pr: 7, since: 0, alive: true });
    assert.equal(x.record().sessionId, A);
  } finally { x.w.cleanup(); }
});

test('мёртвый держатель снимается: replaced, claim проходит', () => {
  const x = env();
  try {
    x.put({ sessionId: DEAD, name: 'gone', branch: 'feat/old', pr: 3, since: OLD, updated: OLD });
    const r = dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B));
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.json.replaced, { name: 'gone', sessionId: DEAD, branch: 'feat/old', pr: 3, since: OLD, alive: false, reason: 'holder session is not live' });
    assert.equal(x.record().sessionId, B);
  } finally { x.w.cleanup(); }
});

test('claude agents не ответил — держатель живой, отказ', () => {
  const x = env();
  try {
    x.put({ sessionId: DEAD, name: 'gone', branch: 'feat/old', pr: null, since: OLD, updated: OLD });
    const r = dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B, { CLAUDE_BIN: '/nonexistent/claude' }));
    assert.equal(r.status, 1);
    assert.equal(r.json.holder.alive, true);
    assert.equal(r.json.holder.aliveUnknown, true);
    assert.equal(x.record().sessionId, DEAD);
  } finally { x.w.cleanup(); }
});

test('manual держатель живой всегда: claim сессии — отказ, release без --force — отказ, --force снимает', () => {
  const x = env();
  try {
    const m = dep(['claim', '--target', T, '--branch', 'hotfix'], x.as(null));
    assert.equal(m.status, 0, m.stderr);
    assert.equal(m.json.claim.sessionId, 'manual');
    assert.equal(dep(['claim', '--target', T, '--branch', 'hotfix2'], x.as(null)).status, 0, 'повтор manual — свой');
    const r = dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B));
    assert.equal(r.status, 1);
    assert.equal(r.json.holder.name, 'manual');
    assert.equal(r.json.holder.alive, true);
    assert.equal(dep(['release', '--target', T], x.as(B)).status, 1);
    assert.equal(dep(['release', '--target', T], x.as(HEAD, { CCFZF_CHILDREN_DIR: x.w.childrenDir })).status, 1, 'manual ничей не потомок');
    const f = dep(['release', '--target', T, '--force'], x.as(B));
    assert.equal(f.status, 0, f.stderr);
    assert.equal(f.json.forced, true);
    assert.equal(f.json.released.name, 'manual');
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});

test('release: свой снимает, чужой — отказ, --force снимает и называет держателя, пусто — no-op', () => {
  const x = env();
  try {
    const n = dep(['release', '--target', T], x.as(A));
    assert.equal(n.status, 0);
    assert.equal(n.json.released, null);
    dep(['claim', '--target', T, '--branch', 'feat/a', '--pr', '7'], x.as(A));
    const r = dep(['release', '--target', T], x.as(B));
    assert.equal(r.status, 1);
    assert.match(r.json.error, /held by alpha/);
    assert.equal(r.json.holder.sessionId, A);
    assert.equal(x.record().sessionId, A);
    const f = dep(['release', '--target', T, '--force'], x.as(B));
    assert.equal(f.status, 0);
    assert.equal(f.json.forced, true);
    assert.equal(f.json.released.name, 'alpha');
    assert.equal(f.json.released.branch, 'feat/a');
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    const own = dep(['release', '--target', T], x.as(A));
    assert.equal(own.status, 0);
    assert.equal(own.json.released.sessionId, A);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});

test('неизвестная цель — exit 2 со списком; без --target — отказ со списком', () => {
  const x = env();
  try {
    for (const action of [['claim', '--branch', 'b'], ['release'], ['check', '--branch', 'b'], ['status']]) {
      const r = dep([action[0], '--target', 'macbook:ccfzf-picker', ...action.slice(1)], x.as(A));
      assert.equal(r.status, 2, action[0]);
      assert.match(r.json.error, /unknown target macbook:ccfzf-picker/);
      assert.deepEqual(r.json.targets, ['pc-virt:ccfzf', 'nb:windows11-manager', 'nb:ccfzf-picker', 'mac:ccfzf-picker', 'mac:macos-windows-manager']);
    }
    const m = dep(['claim', '--branch', 'b'], x.as(A));
    assert.equal(m.status, 1);
    assert.ok(Array.isArray(m.json.targets));
    assert.equal(dep(['claim', '--target', T], x.as(A)).status, 1, 'без --branch');
    assert.equal(dep(['claim', '--target', T, '--branch', 'b', '--pr', 'x'], x.as(A)).status, 1, 'кривой --pr');
  } finally { x.w.cleanup(); }
});

test('status: все цели и одна, с живостью держателя', () => {
  const x = env();
  try {
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    x.put({ sessionId: DEAD, name: 'gone', branch: 'feat/old', pr: null, since: OLD, updated: OLD }, 'nb:windows11-manager');
    const s = dep(['status'], x.as(A));
    assert.equal(s.status, 0);
    const by = Object.fromEntries(s.json.targets.map((r) => [r.target, r.holder]));
    assert.equal(by[T].name, 'alpha');
    assert.equal(by[T].alive, true);
    assert.equal(by['nb:windows11-manager'].alive, false);
    assert.equal(by['pc-virt:ccfzf'], null);
    const one = dep(['status', '--target', T], x.as(A));
    assert.deepEqual(one.json.targets.map((r) => r.target), [T]);
  } finally { x.w.cleanup(); }
});

test('check: свой и та же ветка — ok; чужой, другая ветка, не захвачено — отказ', () => {
  const x = env();
  try {
    const none = dep(['check', '--target', T, '--branch', 'feat/a', '--no-remote'], x.as(A));
    assert.equal(none.status, 1);
    assert.match(none.json.error, /not claimed/);
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    const ok = dep(['check', '--target', T, '--branch', 'feat/a', '--no-remote'], x.as(A));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.json.headVerified, false);
    assert.equal(ok.json.remote, 'skipped');
    const other = dep(['check', '--target', T, '--branch', 'feat/a', '--no-remote'], x.as(B));
    assert.equal(other.status, 1);
    assert.match(other.json.error, /held by alpha/);
    const wrong = dep(['check', '--target', T, '--branch', 'feat/z', '--no-remote'], x.as(A));
    assert.equal(wrong.status, 1);
    assert.match(wrong.json.error, /claimed for branch feat\/a, not feat\/z/);
  } finally { x.w.cleanup(); }
});

test('check по ssh: ветка совпала — headVerified; другая — отказ; ssh недоступен — предупреждение', () => {
  const x = env();
  try {
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    const ok = dep(['check', '--target', T, '--branch', 'feat/a'], x.as(A, { FAKE_BRANCH: 'feat/a' }));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.json.headVerified, true);
    assert.equal(ok.json.head, 'feat/a');
    assert.deepEqual(x.sshArgs(), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', 'mac.popstas.pro', 'git -C ~/projects/ccfzf-picker rev-parse --abbrev-ref HEAD']);
    const bad = dep(['check', '--target', T, '--branch', 'feat/a'], x.as(A, { FAKE_BRANCH: 'feat/other' }));
    assert.equal(bad.status, 1);
    assert.match(bad.json.error, /working copy is on feat\/other, not feat\/a/);
    assert.equal(bad.json.headVerified, true);
    const down = dep(['check', '--target', T, '--branch', 'feat/a'], x.as(A, { FAKE_SSH_FAIL: '1' }));
    assert.equal(down.status, 0, down.stderr);
    assert.equal(down.json.headVerified, false);
    assert.match(down.json.warnings[0], /not reachable/);
    assert.match(down.stderr, /warning: .*not reachable/);
    const git = dep(['check', '--target', T, '--branch', 'feat/a'], x.as(A, { FAKE_SSH_GIT_FAIL: '1' }));
    assert.equal(git.status, 0);
    assert.equal(git.json.headVerified, false);
    assert.match(git.json.warnings[0], /not a git repository/);
  } finally { x.w.cleanup(); }
});

test('check на Windows: cd /d и путь с обратными слэшами', () => {
  const x = env();
  try {
    dep(['claim', '--target', 'nb:windows11-manager', '--branch', 'feat/a'], x.as(A));
    const r = dep(['check', '--target', 'nb:windows11-manager', '--branch', 'feat/a'], x.as(A, { FAKE_BRANCH: 'feat/a' }));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.headVerified, true);
    assert.equal(x.sshArgs().at(-1), 'cd /d C:\\projects\\js\\windows11-manager && git rev-parse --abbrev-ref HEAD');
    assert.equal(x.sshArgs().at(-2), 'nb.popstas.pro');
  } finally { x.w.cleanup(); }
});

test('check pc-virt:ccfzf — локальный git в ~/projects/shell/ccfzf', () => {
  const x = env();
  try {
    const repo = join(x.w.dir, 'projects', 'shell', 'ccfzf');
    mkdirSync(repo, { recursive: true });
    const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { stdio: 'ignore' });
    g('init', '-q', '-b', 'feat/local');
    g('commit', '-q', '--allow-empty', '-m', 'x');
    dep(['claim', '--target', 'pc-virt:ccfzf', '--branch', 'feat/local'], x.as(A));
    const ok = dep(['check', '--target', 'pc-virt:ccfzf', '--branch', 'feat/local'], x.as(A));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.json.headVerified, true);
    g('checkout', '-q', '-b', 'master');
    const bad = dep(['check', '--target', 'pc-virt:ccfzf', '--branch', 'feat/local'], x.as(A));
    assert.equal(bad.status, 1);
    assert.match(bad.json.error, /working copy is on master/);
  } finally { x.w.cleanup(); }
});

test('предок берёт захват ребёнка и внука без --force; братья и ребёнок у предка — отказ', () => {
  const children = [{ sessionId: KID, headId: HEAD }, { sessionId: GRANDKID, headId: KID }, { sessionId: KID2, headId: HEAD }];
  const x = env({ children });
  try {
    dep(['claim', '--target', T, '--branch', 'feat/k', '--pr', '9'], x.as(KID));
    const sib = dep(['claim', '--target', T, '--branch', 'feat/k2'], x.as(KID2));
    assert.equal(sib.status, 1, 'брат у брата');
    assert.equal(dep(['release', '--target', T], x.as(KID2)).status, 1, 'release брата');
    assert.equal(dep(['check', '--target', T, '--branch', 'feat/k', '--no-remote'], x.as(KID2)).status, 1, 'check брата');

    const c = dep(['check', '--target', T, '--branch', 'feat/k', '--no-remote'], x.as(HEAD));
    assert.equal(c.status, 0, c.stderr);
    assert.deepEqual({ ...c.json.takenFrom, since: 0 }, { name: 'kid', sessionId: KID, branch: 'feat/k', pr: 9, since: 0, alive: true });
    assert.equal(x.record().sessionId, HEAD);
    assert.equal(x.record().pr, 9);
    const after = dep(['check', '--target', T, '--branch', 'feat/k', '--no-remote'], x.as(KID));
    assert.equal(after.status, 1, 'check исполнителя после взятия');
    assert.match(after.json.error, /held by coord/);
    assert.equal(dep(['claim', '--target', T, '--branch', 'feat/k'], x.as(KID)).status, 1, 'ребёнок у предка');

    dep(['release', '--target', T], x.as(HEAD));
    dep(['claim', '--target', T, '--branch', 'feat/g'], x.as(GRANDKID));
    const g = dep(['claim', '--target', T, '--branch', 'master'], x.as(HEAD));
    assert.equal(g.status, 0, g.stderr);
    assert.equal(g.json.takenFrom.sessionId, GRANDKID);
    assert.equal(x.record().branch, 'master');

    dep(['release', '--target', T], x.as(HEAD));
    dep(['claim', '--target', T, '--branch', 'feat/k'], x.as(KID));
    const rel = dep(['release', '--target', T], x.as(HEAD));
    assert.equal(rel.status, 0, rel.stderr);
    assert.equal(rel.json.takenFrom.sessionId, KID);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});

// Гонка: два claim разных сессий одновременно — ровно один выигрывает.
async function race(x, prepare) {
  for (let i = 0; i < 15; i++) {
    prepare();
    const [a, b] = await Promise.all([
      runCliAsync(['deploy', 'claim', '--target', T, '--branch', 'feat/a'], x.as(A)),
      runCliAsync(['deploy', 'claim', '--target', T, '--branch', 'feat/b'], x.as(B)),
    ]);
    const codes = [a.status, b.status].sort();
    assert.deepEqual(codes, [0, 1], `повтор ${i}: ${a.stdout} ${b.stdout}`);
    const winner = a.status === 0 ? A : B;
    assert.equal(x.record().sessionId, winner, `повтор ${i}: на диске победитель`);
    const loser = JSON.parse((a.status === 0 ? b : a).stdout);
    assert.equal(loser.holder.sessionId, winner);
  }
}

test('гонка двух claim на свободную цель: ровно один ok', async () => {
  const x = env();
  try {
    await race(x, () => { try { execFileSync('rm', ['-f', join(x.dir, `${T}.json`)]); } catch {} });
  } finally { x.w.cleanup(); }
});

test('гонка двух claim поверх мёртвого держателя: ровно один ok', async () => {
  const x = env();
  try {
    await race(x, () => x.put({ sessionId: DEAD, name: 'gone', branch: 'feat/old', pr: null, since: OLD, updated: OLD }));
  } finally { x.w.cleanup(); }
});
