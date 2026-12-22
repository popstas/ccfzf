// deploy check: команды починки (detached HEAD, ветка занята worktree) и deploy merge: мерж только после check.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { A, B, T, env, dep } from './deploy-world.mjs';

const CCFZF = 'pc-virt:ccfzf';
const OID = 'a'.repeat(40);

const git = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function repoOf(x) {
  const repo = join(x.w.dir, 'projects', 'shell', 'ccfzf');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'x');
  git(repo, 'branch', 'feat/x');
  return repo;
}

test('check: detached HEAD — команда в fix и в error, после неё check проходит', () => {
  const x = env();
  try {
    const repo = repoOf(x);
    git(repo, 'checkout', '-q', '--detach', 'feat/x');
    dep(['claim', '--target', CCFZF, '--branch', 'feat/x'], x.as(A));
    const r = dep(['check', '--target', CCFZF, '--branch', 'feat/x'], x.as(A));
    assert.equal(r.status, 1, r.stdout);
    assert.deepEqual(r.json.fix, [`git -C ${repo} checkout feat/x`]);
    assert.match(r.stderr, /fix: git -C \S+ checkout feat\/x/);
    execFileSync('sh', ['-c', r.json.fix.join(' && ')], { stdio: 'ignore' });
    assert.equal(dep(['check', '--target', CCFZF, '--branch', 'feat/x'], x.as(A)).status, 0);
  } finally { x.w.cleanup(); }
});

test('check: ветка занята worktree — сначала отсоединить его; незакоммиченное названо', () => {
  const x = env();
  try {
    const repo = repoOf(x);
    const wt = join(x.w.dir, 'work tree');
    git(repo, 'worktree', 'add', '-q', wt, 'feat/x');
    writeFileSync(join(wt, 'new'), 'x');
    dep(['claim', '--target', CCFZF, '--branch', 'feat/x'], x.as(A));
    const r = dep(['check', '--target', CCFZF, '--branch', 'feat/x'], x.as(A));
    assert.equal(r.status, 1, r.stdout);
    assert.deepEqual(r.json.fix, [`git -C '${realpathSync(wt)}' checkout --detach`, `git -C ${repo} checkout feat/x`]);
    assert.match(r.json.warnings[0], /uncommitted changes/);
    execFileSync('sh', ['-c', r.json.fix.join(' && ')], { stdio: 'ignore' });
    assert.equal(dep(['check', '--target', CCFZF, '--branch', 'feat/x'], x.as(A)).status, 0);
  } finally { x.w.cleanup(); }
});

test('check: копия на чужой ветке и ветка свободна — без fix; удалённый detached — команда по ssh', () => {
  const x = env();
  try {
    repoOf(x);
    dep(['claim', '--target', CCFZF, '--branch', 'feat/x'], x.as(A));
    const local = dep(['check', '--target', CCFZF, '--branch', 'feat/x'], x.as(A));
    assert.equal(local.status, 1);
    assert.equal(local.json.fix, undefined);
    dep(['claim', '--target', T, '--branch', 'feat/x'], x.as(A));
    const mac = dep(['check', '--target', T, '--branch', 'feat/x'], x.as(A, { FAKE_BRANCH: 'HEAD' }));
    assert.deepEqual(mac.json.fix, ['ssh mac.popstas.pro "git -C ~/projects/ccfzf-picker checkout feat/x"']);
    // Ветка с метасимволом оболочки: команды нет, её выполнили бы не глядя.
    dep(['claim', '--target', T, '--branch', 'a;id'], x.as(A));
    assert.equal(dep(['check', '--target', T, '--branch', 'a;id'], x.as(A, { FAKE_BRANCH: 'HEAD' })).json.fix, undefined);
  } finally { x.w.cleanup(); }
});

// Подставной gh: пишет вызовы в gh-log; view отдаёт FAKE_PR (после merge — FAKE_PR_AFTER), merge падает по FAKE_MERGE_FAIL.
function ghOf(x) {
  const bin = join(x.w.dir, 'gh-bin');
  mkdirSync(bin);
  const log = join(x.w.dir, 'gh-log');
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
if [ "$2" = merge ]; then
  : > '${join(x.w.dir, 'merged')}'
  if [ -n "$FAKE_MERGE_FAIL" ]; then echo "GraphQL: Head branch was modified" >&2; exit 1; fi
  exit 0
fi
if [ -f '${join(x.w.dir, 'merged')}' ]; then
  [ -n "$FAKE_PR_AFTER" ] || { echo "HTTP 502" >&2; exit 1; }
  printf '%s' "$FAKE_PR_AFTER"
else printf '%s' "$FAKE_PR"; fi
`);
  chmodSync(join(bin, 'gh'), 0o755);
  return {
    as: (extra = {}) => x.as(A, { PATH: `${bin}:${process.env.PATH}`, FAKE_BRANCH: 'feat/x', FAKE_PR: pr(), ...extra }),
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []),
  };
}
const pr = (over = {}) => JSON.stringify({ state: 'OPEN', headRefName: 'feat/x', headRefOid: OID, isCrossRepository: false, ...over });
const MERGE = ['merge', '--target', T, '--branch', 'feat/x', '--pr', '7'];

test('merge: check 0 и PR из той же ветки — gh pr merge репо цели с --match-head-commit', () => {
  const x = env();
  try {
    const gh = ghOf(x);
    dep(['claim', '--target', T, '--branch', 'feat/x'], x.as(A));
    const r = dep(MERGE, gh.as());
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.merged, true);
    assert.equal(r.json.headVerified, true);
    assert.deepEqual(gh.calls(), [
      'pr view 7 --repo popstas/ccfzf-picker --json state,headRefName,headRefOid,isCrossRepository',
      `pr merge 7 --repo popstas/ccfzf-picker --merge --match-head-commit ${OID}`,
    ]);
    assert.equal(x.record().branch, 'feat/x', 'захват остаётся до release');
  } finally { x.w.cleanup(); }
});

test('merge: check не 0 — его код и ответ, gh не зовётся', () => {
  const x = env();
  try {
    const gh = ghOf(x);
    const free = dep(MERGE, gh.as());
    assert.equal(free.status, 1);
    assert.match(free.json.error, /is not claimed/);
    assert.equal(free.json.merged, false);
    dep(['claim', '--target', T, '--branch', 'feat/x'], x.as(B));
    assert.match(dep(MERGE, gh.as()).json.error, /held by beta/);
    dep(['release', '--target', T], x.as(B));
    dep(['claim', '--target', T, '--branch', 'feat/x'], x.as(A));
    const off = dep(MERGE, gh.as({ FAKE_BRANCH: 'HEAD' }));
    assert.equal(off.status, 1);
    assert.equal(off.json.fix.length, 1);
    const unknown = dep(['merge', '--target', 'nb:nope', '--branch', 'feat/x', '--pr', '7'], gh.as());
    assert.equal(unknown.status, 2);
    for (const bad of [['merge', '--target', T, '--branch', 'feat/x'], [...MERGE.slice(0, -1), 'x'], [...MERGE, '--no-remote']]) {
      assert.equal(dep(bad, gh.as()).status, 1, bad.join(' '));
    }
    assert.deepEqual(gh.calls(), []);
  } finally { x.w.cleanup(); }
});

test('merge: PR чужой ветки, из форка или не открытый — отказ без gh pr merge', () => {
  const x = env();
  try {
    const gh = ghOf(x);
    dep(['claim', '--target', T, '--branch', 'feat/x'], x.as(A));
    for (const [over, re] of [
      [{ headRefName: 'feat/other' }, /is from branch feat\/other, not feat\/x/],
      [{ isCrossRepository: true }, /is from a fork/],
      [{ state: 'MERGED' }, /is MERGED, not OPEN/],
    ]) {
      const r = dep(MERGE, gh.as({ FAKE_PR: pr(over) }));
      assert.equal(r.status, 1);
      assert.match(r.json.error, re);
    }
    assert.ok(gh.calls().every((c) => c.startsWith('pr view')), gh.calls().join('\n'));
  } finally { x.w.cleanup(); }
});

test('merge: gh pr merge упал — исход по самому PR: смержен, нет, неизвестен', () => {
  for (const [after, status, merged] of [[pr({ state: 'MERGED' }), 0, true], [pr(), 1, false], ['', 3, null]]) {
    const x = env();
    try {
      const gh = ghOf(x);
      dep(['claim', '--target', T, '--branch', 'feat/x'], x.as(A));
      const r = dep(MERGE, gh.as({ FAKE_MERGE_FAIL: '1', FAKE_PR_AFTER: after }));
      assert.equal(r.status, status, r.stdout);
      assert.equal(r.json.merged, merged);
    } finally { x.w.cleanup(); }
  }
});
