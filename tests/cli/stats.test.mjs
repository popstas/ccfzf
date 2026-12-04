import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_TMP } from './tmp.mjs';
import { projectOf, roleOf, statLine, statsFile, appendStat } from '../../cli/lib/stats.mjs';

// Журнал запусков детей и отчёт по нему (спека docs/superpowers/specs/2026-12-04-model-stats-design.md).
// projectOf - перенос _worktree_at() из ccfzf: случаи - как в tests/test_worktree_owner.py, на настоящих
// репозиториях git, а не на переписанных руками .git.

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'protocol.file.allow=always',
    '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function repo(path) {
  mkdirSync(join(path, 'sub'), { recursive: true });
  git(path, 'init', '-q');
  writeFileSync(join(path, 'f'), 'x\n');
  writeFileSync(join(path, 'sub', 'g'), 'y\n');
  git(path, 'add', '.');
  git(path, 'commit', '-qm', 'init');
  return path;
}

function withTmp(fn) {
  const tmp = mkdtempSync(join(TEST_TMP, 'claude-wt-stats-'));
  try { return fn(tmp); } finally { rmSync(tmp, { recursive: true, force: true }); }
}

test('projectOf: обычный клон - корень репо, и из подкаталога', () => withTmp((tmp) => {
  const r = repo(join(tmp, 'demo'));
  assert.equal(projectOf(r), 'demo');
  assert.equal(projectOf(join(r, 'sub')), 'demo');
}));

test('projectOf: worktree - основной репо, и из подкаталога', () => withTmp((tmp) => {
  const r = repo(join(tmp, 'demo'));
  const wt = join(tmp, 'demo-feat');
  git(r, 'worktree', 'add', '-q', '-b', 'feat', wt);
  assert.equal(projectOf(wt), 'demo');
  assert.equal(projectOf(join(wt, 'sub')), 'demo');
}));

test('projectOf: подмодуль - не worktree, проект - сам подмодуль', () => withTmp((tmp) => {
  const lib = repo(join(tmp, 'lib'));
  const r = repo(join(tmp, 'demo'));
  git(r, 'submodule', '-q', 'add', lib, 'vendor/lib');
  assert.equal(projectOf(join(r, 'vendor', 'lib')), 'lib');
}));

test('projectOf: worktree голого репо - проекта-каталога нет, проект - сам worktree', () => withTmp((tmp) => {
  const src = repo(join(tmp, 'src'));
  const bare = join(tmp, 'demo.git');
  git(tmp, 'clone', '-q', '--bare', src, bare);
  const wt = join(tmp, 'wt');
  git(bare, 'worktree', 'add', '-q', wt);
  assert.equal(projectOf(wt), 'wt');
}));

test('projectOf: gitdir снят - память worktrees.json, без неё сам worktree', () => withTmp((tmp) => {
  const r = repo(join(tmp, 'demo'));
  const wt = join(tmp, 'demo-feat');
  git(r, 'worktree', 'add', '-q', '-b', 'feat', wt);
  rmSync(join(r, '.git', 'worktrees'), { recursive: true });
  assert.equal(projectOf(join(wt, 'sub')), 'demo-feat');
  assert.equal(projectOf(join(wt, 'sub'), { recall: { [wt]: { main: r } } }), 'demo');
}));

test('projectOf: каталога нет - из памяти или basename', () => withTmp((tmp) => {
  const gone = join(tmp, 'demo-gone', 'sub');
  assert.equal(projectOf(gone), 'sub');
  assert.equal(projectOf(gone, { recall: { [join(tmp, 'demo-gone')]: { main: '/x/demo' } } }), 'demo');
}));

test('projectOf: без git - basename cwd', () => withTmp((tmp) => {
  mkdirSync(join(tmp, 'plain'));
  assert.equal(projectOf(join(tmp, 'plain')), 'plain');
}));

test('roleOf: codex важнее coord, иначе executor', () => {
  assert.equal(roleOf({ name: 'co-x' }), 'coord');
  assert.equal(roleOf({ name: 'co-x', agent: 'codex' }), 'codex');
  assert.equal(roleOf({ name: '.t' }), 'executor');
  assert.equal(roleOf({ name: '.co-x' }), 'executor');
});

test('statLine: порядок ключей и умолчания', () => {
  const l = statLine({ at: 'A', ok: true, sessionId: 's', name: '.t', headId: 'h', cwd: '/nowhere/demo', project: 'demo' });
  assert.deepEqual(Object.keys(l), ['at', 'ok', 'sessionId', 'name', 'headId', 'project', 'cwd', 'role', 'model', 'noAdvisor', 'effort', 'fork']);
  assert.deepEqual(l, { at: 'A', ok: true, sessionId: 's', name: '.t', headId: 'h', project: 'demo', cwd: '/nowhere/demo',
    role: 'executor', model: null, noAdvisor: false, effort: null, fork: false });
});

test('appendStat: дописывает, сбой - текст, а не бросок', () => withTmp((tmp) => {
  assert.equal(appendStat(tmp, { a: 1 }), undefined);
  assert.equal(appendStat(tmp, { a: 2 }), undefined);
  assert.equal(execFileSync('cat', [statsFile(tmp)], { encoding: 'utf8' }), '{"a":1}\n{"a":2}\n');
  const broken = join(tmp, 'broken');
  mkdirSync(join(broken, '.ccfzf'), { recursive: true });
  writeFileSync(join(broken, '.ccfzf', 'stats'), 'not a dir');
  assert.match(appendStat(broken, { a: 3 }), /spawn-models/);
}));

test('projectOf: пустой каталог .git выше - не репо', () => withTmp((tmp) => {
  mkdirSync(join(tmp, 'outer', '.git'), { recursive: true });
  mkdirSync(join(tmp, 'outer', 'inner'));
  assert.equal(projectOf(join(tmp, 'outer', 'inner')), 'inner');
}));
