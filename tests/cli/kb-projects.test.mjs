// Проекты kb: список (env-файл, кеш, ssh), проект по cwd с worktree, группа, источники.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProjects, resolveProject, groupOf, sourcesOf, worktreeOf, liveWorktrees, normalizeProjects } from '../../cli/lib/kb/projects.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'kb-proj-'));
const P = (name, cwd, type = 'home', extra = {}) => ({ name, cwd, type, scope: type === 'work' ? 'work' : 'home', grp: extra.kbGroup ?? name, paths: extra.kbPaths ?? null });
const write = (f, s = '') => { mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, s); };

test('normalizeProjects: область по type, группа по умолчанию = имя, без cwd - мимо', () => {
  const ps = normalizeProjects([{ name: 'a', cwd: '/a', type: 'work', kbGroup: 'g', kbPaths: ['x/**'] }, { name: 'b', cwd: '/b' }, { name: 'c' }]);
  assert.deepEqual(ps, [
    { name: 'a', cwd: '/a', type: 'work', scope: 'work', grp: 'g', paths: ['x/**'] },
    { name: 'b', cwd: '/b', type: null, scope: 'home', grp: 'b', paths: null },
  ]);
});

test('CLAUDE_WT_KB_PROJECTS - файл вместо менеджера и кеша, ssh не зовётся', () => {
  const d = tmp();
  const f = join(d, 'p.json');
  writeFileSync(f, JSON.stringify([{ name: 'x', cwd: '/w/x', type: 'home' }]));
  const r = loadProjects({ env: { CLAUDE_WT_KB_PROJECTS: f, CLAUDE_WT_KB_DIR: d }, fetchRemote: () => assert.fail('ssh') });
  assert.equal(r.projects[0].cwd, '/w/x');
  assert.ok(!existsSync(join(d, 'projects.json')));
});

test('кеш: свежий - без ssh; старый - ssh и запись; ssh упал - кеш с предупреждением и без ssh до TTL', () => {
  const d = tmp();
  const env = { CLAUDE_WT_KB_DIR: d };
  let calls = 0;
  const ok = () => { calls++; return [{ name: 'n', cwd: '/n', type: 'work' }]; };
  const bad = () => { calls++; throw new Error('ssh: connect timed out'); };
  assert.throws(() => loadProjects({ env, now: 0, fetchRemote: bad }), /no project list/);
  assert.equal(loadProjects({ env, now: 1000, fetchRemote: ok }).projects[0].scope, 'work');
  assert.equal(calls, 2);
  loadProjects({ env, now: 2000, fetchRemote: ok });
  assert.equal(calls, 2, 'свежий кеш');
  const r = loadProjects({ env, now: 1000 + 11 * 60e3, fetchRemote: bad });
  assert.equal(calls, 3);
  assert.equal(r.projects[0].name, 'n');
  assert.match(r.warnings[0], /cached project list/);
  loadProjects({ env, now: 1000 + 12 * 60e3, fetchRemote: bad });
  assert.equal(calls, 3, 'после неудачи ssh не дёргается до TTL');
  assert.equal(JSON.parse(readFileSync(join(d, 'projects.json'), 'utf8')).projects[0].name, 'n');
  loadProjects({ env, now: 1000 + 12 * 60e3, fetchRemote: ok, refresh: true });
  assert.equal(calls, 4, 'refresh - всегда ssh');
});

test('длинный префикс побеждает, граница пути, вне проектов - null', () => {
  const ps = [P('vault', '/h/vault'), P('notes', '/h/vault/Notes/sub'), P('repo', '/h/repo')];
  assert.equal(resolveProject(ps, '/h/vault/Notes/sub/x').name, 'notes');
  assert.equal(resolveProject(ps, '/h/vault/Notes').name, 'vault');
  assert.equal(resolveProject(ps, '/h/repo').name, 'repo');
  assert.equal(resolveProject(ps, '/h/repo-wt'), null, 'соседний каталог с тем же префиксом - не проект');
  assert.equal(resolveProject(ps, '/elsewhere'), null);
});

test('worktree рядом с репо и в .worktrees/ - к своему проекту', () => {
  const d = tmp();
  const main = join(d, 'repo');
  mkdirSync(join(main, '.git', 'worktrees', 'side'), { recursive: true });
  mkdirSync(join(main, '.git', 'worktrees', 'inner'), { recursive: true });
  const side = join(d, 'repo-side');
  const inner = join(main, '.worktrees', 'inner');
  write(join(side, '.git'), `gitdir: ${main}/.git/worktrees/side\n`);
  write(join(inner, '.git'), `gitdir: ${main}/.git/worktrees/inner\n`);
  writeFileSync(join(main, '.git', 'worktrees', 'side', 'gitdir'), `${side}/.git\n`);
  writeFileSync(join(main, '.git', 'worktrees', 'inner', 'gitdir'), `${inner}/.git\n`);
  mkdirSync(join(side, 'src', 'deep'), { recursive: true });
  const ps = [P('repo', main)];
  assert.deepEqual(worktreeOf(join(side, 'src', 'deep')), { root: side, main });
  assert.equal(worktreeOf(main), null);
  assert.equal(resolveProject(ps, join(side, 'src', 'deep')).name, 'repo');
  assert.equal(resolveProject(ps, inner).name, 'repo');
  assert.deepEqual(liveWorktrees(main).sort(), [inner, side].sort());
});

test('группа: члены по grp или по имени проекта; смешанные области - отказ с именами', () => {
  const ps = [P('a', '/a', 'home', { kbGroup: 'g' }), P('b', '/b', 'home', { kbGroup: 'g' }), P('c', '/c')];
  assert.deepEqual(groupOf(ps, 'g').map((p) => p.name), ['a', 'b']);
  assert.deepEqual(groupOf(ps, 'a').map((p) => p.name), ['a', 'b']);
  assert.deepEqual(groupOf(ps, 'nope'), []);
  const mixed = [...ps, P('w', '/w', 'work', { kbGroup: 'g' })];
  assert.throws(() => groupOf(mixed, 'g'), /group g mixes home and work: a, b \(home\); w \(work\)/);
});

test('sourcesOf: умолчание репо + kbPaths, исключения, kbPaths относительные и абсолютные, петля симлинков', () => {
  const d = tmp();
  const repo = join(d, 'repo');
  for (const f of ['CLAUDE.md', 'AGENTS.md', 'README.md', 'docs/a.md', 'docs/kb/f.md', 'docs/adr/x.md', 'other.md',
    'docs/node_modules/m.md', 'docs/files/f.md', 'docs/.obsidian/o.md', 'docs/vendor/v.md', 'docs/.worktrees/w/x.md']) write(join(repo, f), '# x');
  symlinkSync(join(repo, 'docs'), join(repo, 'docs', 'loop'));
  const rels = sourcesOf(P('repo', repo), { home: d }).map((s) => s.relPath).sort();
  assert.deepEqual(rels, ['AGENTS.md', 'CLAUDE.md', 'README.md', 'docs/a.md', 'docs/adr/x.md', 'docs/kb/f.md']);
  const notes = join(d, 'vault', 'Notes', 'g');
  write(join(notes, 'n.md'), '# n');
  write(join(notes, 'kb', 'f.md'), 'f');
  const src = sourcesOf(P('repo', repo, 'home', { kbPaths: ['*.md', '~/vault/Notes/g/**'] }), { home: d });
  assert.deepEqual(src.map((s) => s.relPath).sort(), ['AGENTS.md', 'CLAUDE.md', 'README.md', 'docs/a.md', 'docs/adr/x.md', 'docs/kb/f.md', 'other.md', '~/vault/Notes/g/kb/f.md', '~/vault/Notes/g/n.md']);
  assert.ok(src.every((s) => s.absPath.startsWith(d)));
  assert.ok(src.find((s) => s.relPath === '~/vault/Notes/g/n.md').vault, 'путь вне проекта - нота вольта');
});

test('вольт (.obsidian в cwd) - все файлы ноты', () => {
  const d = tmp();
  write(join(d, 'v', '.obsidian', 'app.json'), '{}');
  write(join(d, 'v', 'Notes', 'a.md'), '# a');
  const [s] = sourcesOf(P('v', join(d, 'v'), 'home', { kbPaths: ['Notes/**'] }), { home: d });
  assert.equal(s.relPath, 'Notes/a.md');
  assert.equal(s.vault, true);
});
