// deploy claim|release|check|status: захват цели выкатки (ADR 0002).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLI, runCli, runCliAsync, world } from './helpers.mjs';

const A = 'eeeeeeee-0000-4000-8000-00000000000a';
const B = 'eeeeeeee-0000-4000-8000-00000000000b';
const DEAD = 'eeeeeeee-0000-4000-8000-0000000000dd';
const HEAD = 'eeeeeeee-0000-4000-8000-000000000001';
const KID = 'eeeeeeee-0000-4000-8000-000000000002';
const GRANDKID = 'eeeeeeee-0000-4000-8000-000000000003';
const KID2 = 'eeeeeeee-0000-4000-8000-000000000004';
const T = 'mac:ccfzf-picker';

const agent = (sessionId, name) => ({ pid: 1, cwd: '/w', kind: 'interactive', sessionId, name, status: 'idle' });

// Подставной /proc (CCFZF_PROC_DIR): родитель CLI — этот процесс теста, над ним init или окно codex.
const BOOT = 'boot-deploy';
const statOf = (pid, comm, ppid) => `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${1000 + pid} 1000 100\n`;
function procRoot(dir) {
  const root = join(dir, 'proc');
  mkdirSync(join(root, 'self'), { recursive: true });
  mkdirSync(join(root, 'sys', 'kernel', 'random'), { recursive: true });
  writeFileSync(join(root, 'sys', 'kernel', 'random', 'boot_id'), `${BOOT}\n`);
  const set = (pid, comm, ppid, argv = [comm]) => {
    mkdirSync(join(root, String(pid)), { recursive: true });
    writeFileSync(join(root, String(pid), 'stat'), statOf(pid, comm, ppid));
    writeFileSync(join(root, String(pid), 'cmdline'), `${argv.join('\0')}\0`);
  };
  set(1, 'init', 0);
  set(process.pid, 'bash', 1);
  return {
    root,
    set,
    parent: (pid) => set(process.pid, 'bash', pid),
    codex: (pid) => set(pid, 'codex', 1, ['codex', '--no-daemon']), // окно, как его запускает claude-wt agent codex
    gone: (pid) => rmSync(join(root, String(pid)), { recursive: true, force: true }),
    // stat не прочесть (каталог на месте файла): процесс есть, время запуска не узнать.
    blur: (pid) => { rmSync(join(root, String(pid), 'stat')); mkdirSync(join(root, String(pid), 'stat')); },
  };
}

// Мир: живые сессии, дерево head → дети, свой каталог состояния, фейковый ssh, свой /proc и шина.
function env({ live = [A, B, HEAD, KID, GRANDKID, KID2], children = [] } = {}) {
  const names = { [A]: 'alpha', [B]: 'beta', [HEAD]: 'coord', [KID]: 'kid', [GRANDKID]: 'grandkid', [KID2]: 'kid2' };
  const w = world({ agents: live.map((id) => agent(id, names[id])), children });
  const proc = procRoot(w.dir);
  const bus = join(w.dir, 'bus');
  const ssh = join(w.dir, 'bin', 'fake-ssh');
  writeFileSync(ssh, `#!/bin/sh
printf '%s\\n' "$@" > '${join(w.dir, 'ssh-args')}'
if [ -n "$FAKE_SSH_HOOK" ]; then sh -c "$FAKE_SSH_HOOK"; fi
if [ -n "$FAKE_SSH_FAIL" ]; then echo "ssh: connect to host mac.popstas.pro port 22: Operation timed out" >&2; exit 255; fi
if [ -n "$FAKE_SSH_GIT_FAIL" ]; then echo "fatal: not a git repository" >&2; exit 128; fi
printf '%s\\r\\n' "$FAKE_BRANCH"
`);
  chmodSync(ssh, 0o755);
  const dir = join(w.dir, 'deploy');
  const e = { ...w.env, CCFZF_DEPLOY_DIR: dir, CLAUDE_WT_SSH: ssh, CCFZF_PROC_DIR: proc.root, CCFZF_BUS_DIR: bus };
  return {
    w,
    dir,
    proc,
    bus,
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
