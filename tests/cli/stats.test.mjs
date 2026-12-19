import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  assert.deepEqual(Object.keys(l), ['at', 'ok', 'sessionId', 'name', 'headId', 'project', 'cwd', 'role', 'model', 'noAdvisor', 'effort', 'fork', 'env']);
  assert.deepEqual(l, { at: 'A', ok: true, sessionId: 's', name: '.t', headId: 'h', project: 'demo', cwd: '/nowhere/demo',
    role: 'executor', model: null, noAdvisor: false, effort: null, fork: false, env: null });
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

// --- claude-wt stats models ---

const { runCli } = await import('./helpers.mjs');

const row = (at, fields) => ({ at, ok: true, sessionId: `s-${at}`, name: '.t', headId: 'h', project: 'demo', cwd: '/p/demo',
  role: 'executor', model: null, noAdvisor: false, effort: null, fork: false, ...fields });
const FIXTURE = [
  row('2026-12-01T12:00:00.000Z', { model: 'sonnet', noAdvisor: true }),
  row('2026-12-01T12:05:00.000Z', {}),
  row('2026-12-02T12:00:00.000Z', { model: 'opus?', effort: 'high?', backfill: true, project: 'other' }),
  row('2026-12-03T12:00:00.000Z', { model: 'haiku', effort: 'low', ok: 'unknown' }),
  row('2026-12-03T12:10:00.000Z', { name: 'co-x', role: 'coord', model: 'sonnet' }),
  row('2026-12-03T12:20:00.000Z', { name: 'r-codex', role: 'codex' }),
];

function journal(tmp, rows = FIXTURE, extra = '') {
  const f = join(tmp, 'j.jsonl');
  writeFileSync(f, rows.map((r) => `${JSON.stringify(r)}\n`).join('') + extra);
  return f;
}
const models = (args) => {
  const r = runCli(['stats', 'models', ...args], { TZ: 'UTC' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch {}
  return { ...r, json };
};

test('stats models --json: доли от исполнителей, coord и codex отдельно, битая строка - предупреждение', () => withTmp((tmp) => {
  const r = models(['--file', journal(tmp, FIXTURE, '{"at": broken\n'), '--json']);
  assert.equal(r.status, 0, r.stderr);
  const t = r.json.total;
  assert.equal(t.launches, 6);
  assert.equal(t.executors, 4);
  assert.equal(t.withModel, 2);
  assert.equal(t.withModelShare, 0.5);
  assert.deepEqual(t.models, { sonnet: 1, default: 1, 'opus?': 1, haiku: 1 });
  assert.equal(t.noAdvisor, 1);
  assert.equal(t.noAdvisorShare, 0.25);
  assert.equal(t.withEffort, 1);
  assert.deepEqual(t.effort, { 'high?': 1, low: 1 });
  assert.equal(t.coord, 1);
  assert.deepEqual(t.coordModels, { sonnet: 1 });
  assert.equal(t.codex, 1);
  assert.equal(t.unknown, 1);
  assert.equal(t.backfill, 1);
  assert.deepEqual(r.json.groups, []);
  assert.match(r.stderr, /1 unreadable line/);
}));

test('stats models: --since по местной дате, неверная дата - отказ', () => withTmp((tmp) => {
  const f = journal(tmp);
  const r = models(['--file', f, '--since', '2026-12-02', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.total.launches, 4);
  assert.equal(r.json.total.executors, 2);
  assert.equal(r.json.since, '2026-12-02');
  for (const bad of ['2026-13-01', '1.12.2026', 'x']) assert.equal(models(['--file', f, '--since', bad]).status, 1, bad);
}));

test('stats models: --by day и --by project, другое - отказ', () => withTmp((tmp) => {
  const f = journal(tmp);
  const day = models(['--file', f, '--by', 'day', '--json']);
  assert.equal(day.status, 0, day.stderr);
  assert.deepEqual(day.json.groups.map((g) => [g.key, g.launches, g.executors]),
    [['2026-12-01', 2, 2], ['2026-12-02', 1, 1], ['2026-12-03', 3, 1]]);
  const proj = models(['--file', f, '--by', 'project', '--json']);
  assert.deepEqual(proj.json.groups.map((g) => [g.key, g.executors]), [['demo', 3], ['other', 1]]);
  assert.equal(models(['--file', f, '--by', 'week']).status, 1);
  const text = models(['--file', f, '--by', 'project']);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /demo/);
  assert.match(text.stdout, /total/);
}));

test('stats models: текст для человека', () => withTmp((tmp) => {
  const r = models(['--file', journal(tmp)]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /executors\s+4/);
  assert.match(r.stdout, /with --model\s+2\s+50%/);
  assert.match(r.stdout, /opus\?/);
  assert.match(r.stdout, /coord\s+1/);
  assert.match(r.stdout, /codex\s+1/);
}));

test('stats models: нет журнала - пустой отчёт и предупреждение, код 0', () => withTmp((tmp) => {
  const r = models(['--file', join(tmp, 'none.jsonl'), '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.total.executors, 0);
  assert.equal(r.json.total.withModelShare, null);
  assert.match(r.stderr, /no journal/);
}));

test('stats models: журнал по умолчанию - под HOME', () => withTmp((tmp) => {
  mkdirSync(join(tmp, '.ccfzf', 'stats'), { recursive: true });
  writeFileSync(statsFile(tmp), `${JSON.stringify(row('2026-12-01T12:00:00.000Z', {}))}\n`);
  const r = runCli(['stats', 'models', '--json'], { HOME: tmp, TZ: 'UTC' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).total.executors, 1);
}));

test('stats models: agy - не исполнитель, свой счётчик, строка и колонка', () => withTmp((tmp) => {
  const f = journal(tmp, [...FIXTURE, row('2026-12-03T12:30:00.000Z', { name: 'r-agy', role: 'agy' })]);
  const t = models(['--file', f, '--json']).json.total;
  assert.deepEqual([t.launches, t.executors, t.codex, t.agy, t.unknownAgent], [7, 4, 1, 1, 0]);
  const text = runCli(['stats', 'models', '--file', f], { TZ: 'UTC' }).stdout;
  assert.match(text, /^agy\s+1$/m);
  assert.doesNotMatch(runCli(['stats', 'models', '--file', journal(tmp)], { TZ: 'UTC' }).stdout, /^agy/m);
  const table = runCli(['stats', 'models', '--file', f, '--by', 'project'], { TZ: 'UTC' }).stdout;
  assert.match(table, /coord\s+codex\s+agy\s+models/);
}));

test('stats models: порядок ключей JSON прежний', () => withTmp((tmp) => {
  assert.deepEqual(Object.keys(models(['--file', journal(tmp), '--json']).json.total), [
    'launches', 'executors', 'withModel', 'withModelShare', 'models', 'noAdvisor', 'noAdvisorShare', 'withEffort',
    'effort', 'coord', 'coordModels', 'codex', 'agy', 'unknownAgent', 'unknown', 'backfill']);
}));

// Четвёртый агент - только запись в таблице: копия cli/ с ней.
test('stats models: счётчики берутся из таблицы агентов, новый агент не даёт NaN', () => withTmp((tmp) => {
  const cli = join(tmp, 'cli');
  cpSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli'), cli, { recursive: true });
  const table = join(cli, 'lib', 'agents.mjs');
  const mark = '  // Незнакомое непустое слово';
  const src = readFileSync(table, 'utf8');
  assert.ok(src.includes(mark));
  writeFileSync(table, src.replace(mark, `  gemini: record({ key: 'gemini', spawnable: true }),\n${mark}`));
  const f = journal(tmp, [...FIXTURE, row('2026-12-03T12:30:00.000Z', { name: 'r-gemini', role: 'gemini' })]);
  const run = (...args) => spawnSync(process.execPath, [join(cli, 'claude-wt.mjs'), 'stats', 'models', '--file', f, ...args],
    { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, HOME: tmp, TZ: 'UTC' } });
  const r = run('--json');
  assert.equal(r.status, 0, r.stderr);
  const t = JSON.parse(r.stdout).total;
  assert.deepEqual([t.executors, t.codex, t.agy, t.gemini, t.unknownAgent], [4, 1, 0, 1, 0]);
  assert.match(run().stdout, /^gemini\s+1$/m);
  assert.match(run('--by', 'project').stdout, /coord\s+codex\s+agy\s+gemini\s+models/);
}));
