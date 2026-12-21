// deploy claim|release|check|status: захват цели выкатки (ADR 0002).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
    agy: (pid, sid, agyDir) => {
      set(pid, 'agy', 1, ['agy']);
      const fdDir = join(root, String(pid), 'fd');
      mkdirSync(fdDir, { recursive: true });
      const lockDir = join(agyDir, 'presence');
      mkdirSync(lockDir, { recursive: true });
      const lock = join(lockDir, `${sid}.lock`);
      writeFileSync(lock, '');
      symlinkSync(lock, join(fdDir, '19'));
    },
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
if [ -n "$FAKE_SSH_OUT" ]; then printf '%s' "$FAKE_SSH_OUT"; exit 0; fi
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
      assert.deepEqual(r.json.targets, ['pc-virt:ccfzf', 'nb:windows11-manager', 'nb:ccfzf-picker', 'mac:ccfzf-picker', 'mac:macos-windows-manager', 'nb:streamdock-http-button']);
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

// --- Очередь к занятой цели: claim --wait (ADR 0003) ---
// Ждущий — настоящий процесс CLI: его живость по /proc, поэтому без подставного CCFZF_PROC_DIR.
function qenv(opts) {
  const x = env(opts);
  delete x.env.CCFZF_PROC_DIR;
  x.env.CCFZF_DEPLOY_POLL_MS = '100';
  x.agents = (ids) => writeFileSync(join(x.w.dir, 'agents.json'), JSON.stringify(ids.map((id) => agent(id, { [A]: 'alpha', [B]: 'beta', [HEAD]: 'coord', [KID]: 'kid', [KID2]: 'kid2', [GRANDKID]: 'grandkid' }[id]))));
  x.queueFile = join(x.dir, `${T}.queue.json`);
  const cleanup = x.w.cleanup;
  x.w.cleanup = () => { for (const p of spawned) p.kill('SIGKILL'); cleanup(); };
  return x;
}

// Фоновый claim --wait: {p, done} — done resolve-ится {status, signal, json} по выходу.
// Страховочный --timeout 20: сломанная очередь роняет тест, а не вешает его; процессы убивает уборка.
const spawned = new Set();
function waiter(x, id, branch, extra = [], envExtra = {}) {
  const guard = extra.includes('--timeout') ? [] : ['--timeout', '20'];
  const p = spawn(process.execPath, [CLI, 'deploy', 'claim', '--target', T, '--branch', branch, '--wait', ...guard, ...extra], {
    env: { PATH: process.env.PATH, LANG: 'C.UTF-8', ...x.as(id, envExtra) },
  });
  let stdout = '';
  let stderr = '';
  p.stdout.on('data', (d) => { stdout += d; });
  p.stderr.on('data', (d) => { stderr += d; });
  spawned.add(p);
  const done = new Promise((resolve) => p.on('close', (status, signal) => {
    spawned.delete(p);
    let json = null;
    try { json = JSON.parse(stdout); } catch {}
    resolve({ status, signal, json, stdout, stderr });
  }));
  return { p, done };
}

const statusOf = async (x) => JSON.parse((await runCliAsync(['deploy', 'status', '--target', T], x.as(A))).stdout).targets[0];

const SLOW = { CCFZF_DEPLOY_POLL_MS: '1500' };
const FAST = { CCFZF_DEPLOY_POLL_MS: '50' };

// Ждать, пока status покажет очередь из этих сессий (по порядку).
async function untilQueue(x, ids, ms = 10000) {
  const end = Date.now() + ms;
  let row;
  while (Date.now() < end) {
    row = await statusOf(x);
    if (JSON.stringify(row.queue.map((e) => e.sessionId)) === JSON.stringify(ids)) return row;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`очередь ${JSON.stringify(row?.queue?.map((e) => e.sessionId))}, ждали ${JSON.stringify(ids)}`);
}

// Запись очереди от имени этого процесса теста (живой pid) — для отказа обычного claim.
function selfEntry(sessionId, branch) {
  const stat = readFileSync('/proc/self/stat', 'utf8');
  const started = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]);
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  let pidNs = null;
  try { pidNs = readlinkSync('/proc/self/ns/pid'); } catch {}
  return { sessionId, name: null, branch, pr: null, pid: process.pid, pidStarted: started, boot, pidNs, since: new Date().toISOString(), updated: new Date().toISOString(), renewed: new Date().toISOString(), pollMs: 5000 };
}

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
    const b = waiter(x, B, 'feat/b', [], SLOW);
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
    assert.equal(s.json.targets.length, 6);
  } finally { x.w.cleanup(); }
});

test('ждущий из чужого пространства pid: живёт по аренде renewed, просроченная — снимается', () => {
  const x = qenv();
  try {
    mkdirSync(x.dir, { recursive: true });
    const foreign = { ...selfEntry(B, 'feat/b'), pid: 999999, pidNs: 'pid:[1]' };
    writeFileSync(x.queueFile, JSON.stringify({ target: T, queue: [foreign] }));
    const fresh = dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    assert.equal(fresh.status, 1, 'аренда свежая — ждущий живой, обычный claim уступает');
    assert.equal(dep(['status', '--target', T], x.as(A)).json.targets[0].queue.length, 1);
    const stale = new Date(Date.now() - (3 * 5000 + 31000)).toISOString();
    writeFileSync(x.queueFile, JSON.stringify({ target: T, queue: [{ ...foreign, renewed: stale }] }));
    assert.equal(dep(['status', '--target', T], x.as(A)).json.targets[0].queue.length, 0);
    const r = dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    assert.equal(r.status, 0, r.stdout);
    assert.equal(existsSync(x.queueFile), false);
  } finally { x.w.cleanup(); }
});

test('срок --wait считается от начала команды: медленный снимок живости съел срок — захвата нет', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    const slow = join(x.w.dir, 'bin', 'claude-slow');
    writeFileSync(slow, `#!/bin/sh\nsleep 0.6\ncat '${join(x.w.dir, 'agents.json')}'\n`);
    chmodSync(slow, 0o755);
    const r = await waiter(x, B, 'feat/b', ['--timeout', '0.3'], { CLAUDE_BIN: slow }).done;
    assert.equal(r.status, 4, r.stdout + r.stderr);
    assert.equal(r.json.timedOut, true);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});

test('второй claim --wait той же сессии не берёт захват потомка мимо проверки двойника', { timeout: 60000 }, async () => {
  const x = qenv({ children: [{ sessionId: KID, headId: B }] });
  try {
    dep(['claim', '--target', T, '--branch', 'feat/a'], x.as(A));
    const b = waiter(x, B, 'feat/b', [], SLOW);
    await untilQueue(x, [B]);
    const now = new Date().toISOString();
    x.put({ sessionId: KID, name: 'kid', branch: 'feat/k', pr: null, since: now, updated: now });
    const twin = await waiter(x, B, 'feat/b').done;
    assert.equal(twin.status, 1, twin.stdout);
    assert.match(twin.json.error, /already waits in its queue/);
    const r = await b.done; // первый ждущий берёт захват потомка на своём опросе
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.json.takenFrom.sessionId, KID);
  } finally { x.w.cleanup(); }
});

test('claim --wait: SIGTERM во время первого снимка claude agents — всё равно одна JSON-строка', { timeout: 60000 }, async () => {
  const x = qenv();
  try {
    const slow = join(x.w.dir, 'bin', 'claude-slow');
    writeFileSync(slow, `#!/bin/sh\nsleep 1\ncat '${join(x.w.dir, 'agents.json')}'\n`);
    chmodSync(slow, 0o755);
    const b = waiter(x, B, 'feat/b', [], { CLAUDE_BIN: slow });
    await new Promise((r) => setTimeout(r, 400));
    b.p.kill('SIGTERM');
    const r = await b.done;
    assert.equal(r.signal, null, 'не убит сигналом');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(r.json.interrupted, 'SIGTERM');
    assert.equal(r.stdout.trim().split('\n').length, 1);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});

// --- nb:streamdock-http-button: сборка без git-репо на цели, check по штампам плагинов ---
const SD = 'nb:streamdock-http-button';
const P1 = 'pro.popstas.httpbutton';
const P2 = 'pro.popstas.claude-wt';
const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const stampOf = (plugin, over = {}) => JSON.stringify({ commit: SHA, branch: 'feat/a', dirty: false, plugin, builtAt: '2026-12-07T10:00:00Z', ...over });
// Что напечатает cmd на nb: маркер, файл (null — файла нет, type молчит), пустая строка от echo., в конце ##end.
const listing = (files, { eol = '\r\n' } = {}) => [P1, P2].map((p) => `##stamp ${p} ${eol}${files[p] ?? ''}${files[p] == null ? '' : eol}${eol}`).join('') + `##end ${eol}`;
const both = (over1 = {}, over2 = {}) => listing({ [P1]: stampOf(P1, over1), [P2]: stampOf(P2, over2) });
const sdCheck = (x, out, extra = {}) => dep(['check', '--target', SD, '--branch', 'feat/a'], x.as(A, { FAKE_SSH_OUT: out, ...extra }));
function sdWorld() {
  const x = env();
  assert.equal(dep(['claim', '--target', SD, '--branch', 'feat/a'], x.as(A)).status, 0);
  return x;
}

test('цель nb:streamdock-http-button: claim, status, release, отказ чужому, захват свободной цели', () => {
  const x = env();
  try {
    const c = dep(['claim', '--target', SD, '--branch', 'feat/a', '--pr', '12'], x.as(A));
    assert.equal(c.status, 0, c.stderr);
    assert.equal(c.json.created, true);
    assert.equal(x.record(SD).branch, 'feat/a');
    const st = dep(['status', '--target', SD], x.as(B));
    assert.equal(st.json.targets[0].target, SD);
    assert.equal(st.json.targets[0].holder.name, 'alpha');
    const other = dep(['claim', '--target', SD, '--branch', 'feat/b'], x.as(B));
    assert.equal(other.status, 1);
    assert.match(other.json.error, /held by alpha/);
    assert.equal(dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B)).status, 0, 'соседняя цель свободна');
    const nr = dep(['check', '--target', SD, '--branch', 'feat/a', '--no-remote'], x.as(A));
    assert.equal(nr.status, 0);
    assert.equal(nr.json.headVerified, false);
    assert.equal(dep(['release', '--target', SD], x.as(B)).status, 1);
    assert.equal(dep(['release', '--target', SD], x.as(A)).status, 0);
    assert.equal(existsSync(join(x.dir, `${SD}.json`)), false);
    const all = dep(['status'], x.as(A));
    assert.ok(all.json.targets.some((r) => r.target === SD && r.holder === null));
  } finally { x.w.cleanup(); }
});

test('check штампов: оба плагина с веткой захвата — headVerified, штампы в ответе, ssh одним вызовом type', () => {
  const x = sdWorld();
  try {
    const r = sdCheck(x, both());
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.headVerified, true);
    assert.equal(r.json.head, 'feat/a');
    assert.equal(r.json.warnings, undefined);
    assert.deepEqual(Object.keys(r.json.stamps), [P1, P2]);
    assert.deepEqual(r.json.stamps[P1], { commit: SHA, branch: 'feat/a', dirty: false, builtAt: '2026-12-07T10:00:00Z' });
    const a = x.sshArgs();
    assert.equal(a.at(-2), 'nb.popstas.pro');
    assert.equal(a.at(-1), `echo ##stamp ${P1} & type "%APPDATA%\\opendeck\\plugins\\${P1}.sdPlugin\\deploy-stamp.json" 2>nul & echo. & echo ##stamp ${P2} & type "%APPDATA%\\opendeck\\plugins\\${P2}.sdPlugin\\deploy-stamp.json" 2>nul & echo. & echo ##end`);
    assert.deepEqual(a.slice(0, 4), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5']);
  } finally { x.w.cleanup(); }
});

test('check штампов: один плагин совпал, второй без штампа — warning, не отказ', () => {
  const x = sdWorld();
  try {
    const r = sdCheck(x, listing({ [P1]: stampOf(P1), [P2]: null }));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.headVerified, true);
    assert.deepEqual(Object.keys(r.json.stamps), [P1]);
    assert.equal(r.json.warnings.length, 1);
    assert.match(r.json.warnings[0], /pro\.popstas\.claude-wt is not stamped/);
    assert.match(r.stderr, /warning: .*not stamped/);
  } finally { x.w.cleanup(); }
});

test('check штампов: ни одного штампа — headVerified false и warning', () => {
  const x = sdWorld();
  try {
    const r = sdCheck(x, listing({ [P1]: null, [P2]: null }));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.headVerified, false);
    assert.equal(r.json.head, null);
    assert.equal(r.json.stamps, undefined);
    assert.ok(r.json.warnings.some((w) => /no plugin of nb:streamdock-http-button carries a deploy stamp/.test(w)));
  } finally { x.w.cleanup(); }
});

test('check штампов: ветка не совпала — отказ с веткой и коммитом каждого плагина', () => {
  const x = sdWorld();
  try {
    const r = sdCheck(x, both({}, { branch: 'feat/other', commit: SHA2 }));
    assert.equal(r.status, 1);
    assert.match(r.json.error, /the deployed build is from pro\.popstas\.claude-wt feat\/other \(bbbbbbbbb\), not feat\/a/);
    assert.equal(r.json.headVerified, true);
    assert.equal(r.json.head, 'feat/other');
    assert.equal(r.json.stamps[P1].branch, 'feat/a');
    assert.equal(r.json.stamps[P2].commit, SHA2);
    assert.equal(r.json.claim.sessionId, A);
    // detached: git rev-parse --abbrev-ref даёт HEAD
    const d = sdCheck(x, both({ branch: 'HEAD' }, { branch: 'HEAD' }));
    assert.equal(d.status, 1);
    assert.equal(d.json.head, 'HEAD');
    // HEAD отказ и при --branch HEAD; ветка сравнивается как есть, без обрезки пробелов
    dep(['claim', '--target', SD, '--branch', 'HEAD'], x.as(A));
    const head = dep(['check', '--target', SD, '--branch', 'HEAD'], x.as(A, { FAKE_SSH_OUT: both({ branch: 'HEAD' }, { branch: 'HEAD' }) }));
    assert.equal(head.status, 1);
    assert.match(head.json.error, /detached HEAD/);
    dep(['claim', '--target', SD, '--branch', 'feat/a'], x.as(A));
    const nbsp = sdCheck(x, both({ branch: 'feat/a\u00a0' }));
    assert.equal(nbsp.status, 1);
    // отказ не прячет предупреждения о соседях
    const warn = sdCheck(x, listing({ [P1]: stampOf(P1, { branch: 'feat/z', dirty: true }), [P2]: null }));
    assert.equal(warn.status, 1);
    assert.equal(warn.json.warnings.length, 2);
    // чужая ветка у единственного штампа — тоже отказ
    const one = sdCheck(x, listing({ [P1]: stampOf(P1, { branch: 'feat/z' }), [P2]: null }));
    assert.equal(one.status, 1);
  } finally { x.w.cleanup(); }
});

test('check штампов: dirty — warning, разные коммиты одной ветки — warning', () => {
  const x = sdWorld();
  try {
    const d = sdCheck(x, both({ dirty: true }));
    assert.equal(d.status, 0, d.stderr);
    assert.equal(d.json.headVerified, true);
    assert.match(d.json.warnings.join('\n'), /pro\.popstas\.httpbutton was built from a dirty working tree \(commit aaaaaaaaa\)/);
    const diff = sdCheck(x, both({}, { commit: SHA2 }));
    assert.equal(diff.status, 0);
    assert.match(diff.json.warnings.join('\n'), /different commits/);
  } finally { x.w.cleanup(); }
});

test('check штампов: битый штамп — warning и пропуск, не падение и не «ок» по нему', () => {
  const x = sdWorld();
  try {
    const deep = `{"commit":"${SHA}","branch":"feat/a","dirty":false,"plugin":${'['.repeat(20000)}${']'.repeat(20000)}}`;
    const broken = [deep, `\u00a0${stampOf(P1)}\u00a0`, `\uFEFF\uFEFF${stampOf(P1)}`, '{"commit": ', '[]', JSON.stringify({ branch: 'feat/a', dirty: false, plugin: P1 }), stampOf(P1, { commit: 'abc' }), stampOf(P1, { commit: 'a'.repeat(41) }), stampOf(P1, { dirty: 'no' }), 'Access is denied.'];
    for (const bad of broken) {
      const one = sdCheck(x, listing({ [P1]: bad, [P2]: stampOf(P2) }));
      assert.equal(one.status, 0, `${bad}: ${one.stderr}`);
      assert.deepEqual(Object.keys(one.json.stamps), [P2], bad);
      assert.match(one.json.warnings[0], /the stamp of pro\.popstas\.httpbutton .*skipped/, bad);
      const both2 = sdCheck(x, listing({ [P1]: bad, [P2]: bad }));
      assert.equal(both2.status, 0, bad);
      assert.equal(both2.json.headVerified, false, bad);
      assert.equal(both2.json.stamps, undefined);
    }
    // битый штамп не прячет чужую ветку соседнего
    const wrong = sdCheck(x, listing({ [P1]: '{"commit": ', [P2]: stampOf(P2, { branch: 'feat/other' }) }));
    assert.equal(wrong.status, 1);
  } finally { x.w.cleanup(); }
});

test('check штампов: BOM и CRLF, JSON в несколько строк и без перевода строки в конце файла', () => {
  const x = sdWorld();
  try {
    const bom = sdCheck(x, listing({ [P1]: `\uFEFF${stampOf(P1)}`, [P2]: stampOf(P2) }, { eol: '\r\n' }));
    assert.equal(bom.status, 0, bom.stderr);
    assert.equal(bom.json.headVerified, true);
    assert.deepEqual(Object.keys(bom.json.stamps), [P1, P2]);
    assert.equal(bom.json.warnings, undefined);
    const lf = sdCheck(x, listing({ [P1]: stampOf(P1), [P2]: stampOf(P2) }, { eol: '\n' }));
    assert.equal(lf.json.headVerified, true);
    const multi = sdCheck(x, listing({ [P1]: JSON.stringify(JSON.parse(stampOf(P1)), null, 2).replace(/\n/g, '\r\n'), [P2]: stampOf(P2) }));
    assert.equal(multi.json.headVerified, true);
    assert.deepEqual(Object.keys(multi.json.stamps), [P1, P2]);
    // BOM перед маркером первого плагина (вывод ssh начался с него)
    const lead = sdCheck(x, `\uFEFF${both()}`);
    assert.equal(lead.json.headVerified, true);
    // type не дописал перевод строки: маркер следующего плагина не слипается с JSON (echo. ставит пустую строку)
    const raw = `##stamp ${P1} \r\n${stampOf(P1)}\r\n##stamp ${P2} \r\n${stampOf(P2)}\r\n\r\n##end \r\n`;
    assert.equal(sdCheck(x, raw).json.headVerified, true);
  } finally { x.w.cleanup(); }
});

test('check штампов: один плагин на ветке, второй на master — ок с нотой; все на master при --branch X — отказ', () => {
  const x = sdWorld();
  try {
    const ok = sdCheck(x, both({}, { branch: 'master', commit: SHA2 }));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.json.headVerified, true);
    assert.equal(ok.json.head, 'feat/a');
    assert.equal(ok.json.stamps[P2].branch, 'master');
    assert.deepEqual(ok.json.warnings, [`${P2} is on master (bbbbbbbbb): not part of this branch's deploy`]);
    const main = sdCheck(x, both({ branch: 'main' }, {}));
    assert.equal(main.status, 0, 'main — тоже ветка по умолчанию');
    assert.match(main.json.warnings[0], new RegExp(`${P1} is on main`));
    // все штампы на master: ветку не выкатили
    const none = sdCheck(x, both({ branch: 'master' }, { branch: 'master' }));
    assert.equal(none.status, 1);
    assert.match(none.json.error, /branch feat\/a is not deployed: every stamped plugin is on master/);
    assert.equal(none.json.head, 'master');
    assert.equal(none.json.headVerified, true);
    // единственный штамп на master, второй не выкатывался — тоже не выкатили
    const solo = sdCheck(x, listing({ [P1]: stampOf(P1, { branch: 'master' }), [P2]: null }));
    assert.equal(solo.status, 1);
    assert.match(solo.json.error, /is not deployed/);
    assert.ok(solo.json.warnings.some((w) => /not stamped/.test(w)));
    // X + третья ветка Y — отказ, master рядом ничего не меняет
    const third = sdCheck(x, both({}, { branch: 'feat/y' }));
    assert.equal(third.status, 1);
    assert.match(third.json.error, /pro\.popstas\.claude-wt feat\/y .*, not feat\/a/);
    const thirdM = sdCheck(x, listing({ [P1]: stampOf(P1, { branch: 'master' }), [P2]: stampOf(P2, { branch: 'feat/y' }) }));
    assert.equal(thirdM.status, 1);
    assert.equal(thirdM.json.head, 'feat/y');
    // HEAD (detached) рядом с веткой — отказ
    assert.equal(sdCheck(x, both({}, { branch: 'HEAD' })).status, 1);
  } finally { x.w.cleanup(); }
});

test('check штампов: --branch master — оба на master норма без ноты; чужая ветка и main при master — отказ', () => {
  const x = env();
  try {
    assert.equal(dep(['claim', '--target', SD, '--branch', 'master'], x.as(A)).status, 0);
    const chk = (out) => dep(['check', '--target', SD, '--branch', 'master'], x.as(A, { FAKE_SSH_OUT: out }));
    const ok = chk(both({ branch: 'master' }, { branch: 'master' }));
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.json.headVerified, true);
    assert.equal(ok.json.head, 'master');
    assert.equal(ok.json.warnings, undefined);
    assert.equal(chk(both({ branch: 'master' }, { branch: 'feat/a' })).status, 1, 'плагин на ветке при возврате на master');
    assert.equal(chk(both({ branch: 'master' }, { branch: 'main' })).status, 1, 'main при --branch master — другая ветка');
  } finally { x.w.cleanup(); }
});

test('check штампов: маркер внутри файла, лишний, повторный или переставленный — ответ не верим целиком', () => {
  const x = sdWorld();
  try {
    const wrongOne = stampOf(P2, { branch: 'feat/other' });
    const cases = {
      'маркер соседа внутри файла': `##stamp ${P1} \r\n{"x":1}\r\n##stamp ${P2} \r\n${stampOf(P2)}\r\n\r\n##stamp ${P2} \r\n${wrongOne}\r\n\r\n##end \r\n`,
      'лишний ##end': both() + '##end \r\n',
      'порядок': `##stamp ${P2} \r\n${stampOf(P2)}\r\n\r\n##stamp ${P1} \r\n${stampOf(P1)}\r\n\r\n##end \r\n`,
      'без ##end': both().replace(/##end.*$/s, ''),
    };
    for (const [what, out] of Object.entries(cases)) {
      const r = sdCheck(x, out);
      assert.equal(r.status, 0, what);
      assert.equal(r.json.headVerified, false, what);
      assert.match(r.json.warnings[0], /unexpected answer/, what);
    }
  } finally { x.w.cleanup(); }
});

test('check штампов: штамп чужого плагина в папке — битый; ssh недоступен или ответ оборван — headVerified false', () => {
  const x = sdWorld();
  try {
    const mixed = sdCheck(x, listing({ [P1]: stampOf(P2), [P2]: stampOf(P2) }));
    assert.equal(mixed.status, 0);
    assert.deepEqual(Object.keys(mixed.json.stamps), [P2]);
    assert.match(mixed.json.warnings[0], /pro\.popstas\.httpbutton is the stamp of "pro\.popstas\.claude-wt"/);
    const down = sdCheck(x, '', { FAKE_SSH_FAIL: '1' });
    assert.equal(down.status, 0, down.stderr);
    assert.equal(down.json.headVerified, false);
    assert.match(down.json.warnings[0], /not reachable/);
    const cut = sdCheck(x, `##stamp ${P1} \r\n${stampOf(P1)}\r\n`);
    assert.equal(cut.status, 0);
    assert.equal(cut.json.headVerified, false);
    assert.match(cut.json.warnings[0], /unexpected answer/);
    const bad = sdCheck(x, 'Microsoft Windows [Version 10.0]\r\n');
    assert.equal(bad.json.headVerified, false);
    const err = sdCheck(x, '', { FAKE_SSH_GIT_FAIL: '1' });
    assert.equal(err.json.headVerified, false);
    assert.match(err.json.warnings[0], /cannot read the deploy stamps/);
  } finally { x.w.cleanup(); }
});

test('check штампов: чужой захват — отказ до ssh', () => {
  const x = sdWorld();
  try {
    const r = dep(['check', '--target', SD, '--branch', 'feat/a'], x.as(B, { FAKE_SSH_OUT: both() }));
    assert.equal(r.status, 1);
    assert.match(r.json.error, /held by alpha/);
    assert.equal(r.json.stamps, undefined);
  } finally { x.w.cleanup(); }
});

test('agy: claim пишет agent=agy и имя из annotations, release снимает без --force', () => {
  const x = env();
  try {
    const agyDir = join(x.w.dir, 'agy');
    mkdirSync(join(agyDir, 'annotations'), { recursive: true });
    writeFileSync(join(agyDir, 'annotations', `${A}.pbtxt`), 'title:"agy-adopt"\n');
    x.proc.agy(401, A, agyDir);
    const agyEnv = { ...x.env, CCFZF_AGY_DIR: agyDir, ANTIGRAVITY_CONVERSATION_ID: A };

    const c = dep(['claim', '--target', T, '--branch', 'feat/agy'], agyEnv);
    assert.equal(c.status, 0, c.stderr);
    assert.equal(c.json.claim.agent, 'agy');
    assert.equal(c.json.claim.sessionId, A);
    assert.equal(c.json.claim.name, 'agy-adopt');

    // Чужой --session из agy — отказ
    const spoof = dep(['claim', '--target', T, '--branch', 'feat/x', '--session', B], agyEnv);
    assert.equal(spoof.status, 1);
    assert.match(spoof.json.error, /agy acts only as itself/);

    // Живой захват agy не отдаётся другой сессии
    const blocked = dep(['claim', '--target', T, '--branch', 'feat/b'], { ...x.as(B), CCFZF_AGY_DIR: agyDir });
    assert.equal(blocked.status, 1);
    assert.equal(blocked.json.holder.agent, 'agy');
    assert.equal(blocked.json.holder.alive, true);

    // Обычный release из той же agy снимает захват без --force
    const rel = dep(['release', '--target', T], agyEnv);
    assert.equal(rel.status, 0, rel.stderr);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});

test('agy: умерший процесс освобождает захват, нечитаемый /proc -> aliveUnknown', () => {
  const x = env();
  try {
    const agyDir = join(x.w.dir, 'agy');
    x.proc.agy(402, A, agyDir);
    x.put({ sessionId: A, agent: 'agy', name: 'agy-one', branch: 'feat/old', pr: null, since: OLD, updated: OLD });

    // Нечитаемый /proc -> консервативно aliveUnknown (чужому отказ)
    const un = dep(['status', '--target', T], { ...x.as(B), CCFZF_AGY_DIR: agyDir, CCFZF_PROC_DIR: join(x.w.dir, 'missing-proc') });
    assert.equal(un.status, 0, un.stderr);
    assert.equal(un.json.targets[0].holder.alive, true);
    assert.equal(un.json.targets[0].holder.aliveUnknown, true);

    // Процесс agy умер -> захват освобождается и забирается сессией B
    x.proc.gone(402);
    const take = dep(['claim', '--target', T, '--branch', 'feat/b'], { ...x.as(B), CCFZF_AGY_DIR: agyDir });
    assert.equal(take.status, 0, take.stderr);
    assert.equal(take.json.claim.sessionId, B);
  } finally { x.w.cleanup(); }
});

test('agy: захват без agent у живого agy (замок presence) чужой сессии не отдаётся', () => {
  const x = env({ live: [B] });
  try {
    const agyDir = join(x.w.dir, 'agy');
    x.proc.agy(410, A, agyDir);
    x.put({ sessionId: A, name: 'agy-old', branch: 'feat/old', pr: null, since: OLD, updated: OLD });
    const r = dep(['claim', '--target', T, '--branch', 'feat/b'], { ...x.as(B), CCFZF_AGY_DIR: agyDir });
    assert.equal(r.status, 1, r.stdout);
    assert.equal(r.json.holder.sessionId, A);
    assert.equal(r.json.holder.alive, true);
    x.proc.gone(410);
    const take = dep(['claim', '--target', T, '--branch', 'feat/b'], { ...x.as(B), CCFZF_AGY_DIR: agyDir });
    assert.equal(take.status, 0, take.stdout);
  } finally { x.w.cleanup(); }
});

test('claude agents не знает сессию, а /proc не прочитать - держатель без agent живой (aliveUnknown)', () => {
  const x = env({ live: [B] });
  try {
    x.put({ sessionId: A, name: 'x', branch: 'feat/old', pr: null, since: OLD, updated: OLD });
    const r = dep(['status', '--target', T], { ...x.as(B), CCFZF_PROC_DIR: join(x.w.dir, 'missing-proc') });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([r.json.targets[0].holder.alive, r.json.targets[0].holder.aliveUnknown], [true, true]);
  } finally { x.w.cleanup(); }
});

test('захват незнакомого агента не отдаётся без --force', () => {
  const x = env({ live: [B] });
  try {
    x.put({ sessionId: A, agent: 'gemini', name: 'gem', branch: 'feat/old', pr: null, since: OLD, updated: OLD });
    const r = dep(['claim', '--target', T, '--branch', 'feat/b'], x.as(B));
    assert.equal(r.status, 1, r.stdout);
    assert.deepEqual([r.json.holder.agent, r.json.holder.alive, r.json.holder.aliveUnknown], ['gemini', true, true]);
    assert.equal(x.record().sessionId, A);
  } finally { x.w.cleanup(); }
});

test('agy с id в верхнем регистре: захват строчными, держатель жив и снимает свой', () => {
  const x = env({ live: [B] });
  try {
    const agyDir = join(x.w.dir, 'agy');
    x.proc.agy(411, A, agyDir);
    const agyEnv = { ...x.env, CCFZF_AGY_DIR: agyDir, ANTIGRAVITY_CONVERSATION_ID: A.toUpperCase() };
    const c = dep(['claim', '--target', T, '--branch', 'feat/agy'], agyEnv);
    assert.equal(c.status, 0, c.stderr);
    assert.deepEqual([c.json.claim.agent, c.json.claim.sessionId], ['agy', A]);
    const blocked = dep(['claim', '--target', T, '--branch', 'feat/b'], { ...x.as(B), CCFZF_AGY_DIR: agyDir });
    assert.equal(blocked.status, 1, blocked.stdout);
    const rel = dep(['release', '--target', T, '--session', A.toUpperCase()], agyEnv);
    assert.equal(rel.status, 0, rel.stderr);
    assert.equal(existsSync(join(x.dir, `${T}.json`)), false);
  } finally { x.w.cleanup(); }
});
