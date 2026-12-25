// Ленивый индексатор kb: изменённые по mtime/hash, удалённые - прочь, факты worktree до мержа, битые файлы - мимо.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync, utimesSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openKb, search } from '../../cli/lib/kb/store.mjs';
import { syncProjects } from '../../cli/lib/kb/indexer.mjs';

const write = (f, s) => { mkdirSync(join(f, '..'), { recursive: true }); writeFileSync(f, s); };
function fixture() {
  const d = mkdtempSync(join(tmpdir(), 'kb-idx-'));
  const repo = join(d, 'repo');
  write(join(repo, 'README.md'), '# Репо\n## Деплой\nскриптом deploy.sh\n');
  write(join(repo, 'docs', 'a.md'), '## Тесты\nnode --test\n');
  mkdirSync(join(repo, '.git'));
  const project = { name: 'repo', cwd: repo, type: 'home', scope: 'home', grp: 'repo', paths: null };
  const warns = [];
  const db = openKb('home', join(d, 'kb'));
  const sync = (o = {}) => syncProjects(db, [project], { home: d, warn: (w) => warns.push(w), ...o });
  return { d, repo, project, db, sync, warns };
}

function addWorktree(repo, wt, name) {
  mkdirSync(join(repo, '.git', 'worktrees', name), { recursive: true });
  writeFileSync(join(repo, '.git', 'worktrees', name, 'gitdir'), `${wt}/.git\n`);
  write(join(wt, '.git'), `gitdir: ${repo}/.git/worktrees/${name}\n`);
}

test('первый sync индексирует, повторный без изменений - changed 0', () => {
  const { db, sync } = fixture();
  const a = sync();
  assert.equal(a.scanned, 2);
  assert.equal(a.changed, 2);
  assert.ok(Number.isFinite(a.ms));
  assert.equal(search(db, { query: 'деплой' }).length, 1);
  const b = sync();
  assert.deepEqual([b.changed, b.dropped], [0, 0]);
});

test('mtime сменился, содержимое то же - не переиндексация', () => {
  const { repo, sync } = fixture();
  sync();
  utimesSync(join(repo, 'README.md'), new Date(), new Date(Date.now() + 5000));
  assert.equal(sync().changed, 0);
});

test('файл изменён, удалён, переименован - выдача следует без --rebuild', () => {
  const { repo, db, sync } = fixture();
  sync();
  write(join(repo, 'docs', 'a.md'), '## Тесты\npytest деплой\n');
  utimesSync(join(repo, 'docs', 'a.md'), new Date(), new Date(Date.now() + 5000));
  assert.equal(sync().changed, 1);
  assert.equal(search(db, { query: 'pytest' }).length, 1);
  renameSync(join(repo, 'docs', 'a.md'), join(repo, 'docs', 'b.md'));
  const r = sync();
  assert.deepEqual([r.changed, r.dropped], [1, 1]);
  assert.deepEqual(search(db, { query: 'pytest' }).map((x) => x.path), ['docs/b.md']);
  rmSync(join(repo, 'docs', 'b.md'));
  assert.equal(sync().dropped, 1);
  assert.equal(search(db, { query: 'pytest' }).length, 0);
});

test('факт в worktree виден до мержа; worktree удалён без мержа - факт пропал', () => {
  const { d, repo, db, sync } = fixture();
  const wt = join(d, 'repo-feat');
  addWorktree(repo, wt, 'feat');
  write(join(wt, 'docs', 'kb', '2026-12-21-x.md'), '---\nkind: fact\n---\nдеплой через ssh\n');
  write(join(wt, 'docs', 'other.md'), '## Чужое\nдеплой не факт\n');
  sync();
  const [hit] = search(db, { query: 'через ssh' });
  assert.equal(hit.path, 'docs/kb/2026-12-21-x.md');
  assert.equal(hit.kind, 'fact');
  assert.equal(search(db, { query: 'не факт' }).length, 0, 'из worktree - только docs/kb');
  rmSync(wt, { recursive: true });
  assert.equal(sync().dropped, 1);
  assert.equal(search(db, { query: 'через ssh' }).length, 0);
});

test('после мержа тот же relPath в основной копии - тот же id, без дубля', () => {
  const { d, repo, db, sync } = fixture();
  const wt = join(d, 'repo-feat');
  addWorktree(repo, wt, 'feat');
  const fact = '---\nkind: fact\n---\nдеплой через ssh\n';
  write(join(wt, 'docs', 'kb', 'f.md'), fact);
  sync();
  const before = search(db, { query: 'через ssh' });
  write(join(repo, 'docs', 'kb', 'f.md'), fact);
  sync();
  const after = search(db, { query: 'через ssh' });
  assert.equal(after.length, 1);
  assert.equal(after[0].id, before[0].id);
  rmSync(wt, { recursive: true });
  sync();
  assert.equal(search(db, { query: 'через ssh' }).length, 1, 'основная копия главнее, worktree ушёл - факт остался');
});

test('битый UTF-8, бинарь .md, петля симлинков - пропуск со строкой, индекс жив', () => {
  const { repo, db, sync, warns } = fixture();
  write(join(repo, 'docs', 'bad.md'), Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]));
  write(join(repo, 'docs', 'bin.md'), Buffer.from([0x00, 0x01, 0x02, 0x00]));
  symlinkSync(join(repo, 'docs'), join(repo, 'docs', 'loop'));
  symlinkSync(join(repo, 'docs', 'self.md'), join(repo, 'docs', 'self.md'), 'file');
  const r = sync();
  assert.equal(r.changed, 2);
  assert.ok(warns.some((w) => /bad\.md/.test(w) && /UTF-8/.test(w)), warns.join('\n'));
  assert.ok(warns.some((w) => /bin\.md/.test(w) && /binary/.test(w)), warns.join('\n'));
  assert.equal(search(db, { query: 'деплой' }).length, 1);
});

test('rebuild переиндексирует всё, id те же', () => {
  const { db, sync } = fixture();
  sync();
  const ids = search(db, { query: 'деплой' }).map((r) => r.id);
  assert.equal(sync({ rebuild: true }).changed, 2);
  assert.deepEqual(search(db, { query: 'деплой' }).map((r) => r.id), ids);
});

test('две параллельные индексации одной базы - без database is locked', async () => {
  const { d, repo } = fixture();
  for (let i = 0; i < 400; i++) write(join(repo, 'docs', `n${i}.md`), `## Раздел ${i}\n${'текст деплой '.repeat(50)}\n## Ещё\nабзац\n`);
  const { spawn } = await import('node:child_process');
  const mod = new URL('../../cli/lib/kb/', import.meta.url).pathname;
  const script = `
    const { openKb } = await import('${mod}store.mjs');
    const { syncProjects } = await import('${mod}indexer.mjs');
    const db = openKb('home', ${JSON.stringify(join(d, 'kb2'))});
    const p = { name: 'repo', cwd: ${JSON.stringify(repo)}, type: 'home', scope: 'home', grp: 'repo', paths: null };
    console.log(JSON.stringify(syncProjects(db, [p], { rebuild: true })));`;
  const run = () => new Promise((res) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', script]);
    let out = '';
    let err = '';
    c.stdout.on('data', (b) => { out += b; });
    c.stderr.on('data', (b) => { err += b; });
    c.on('close', (code) => res({ code, out, err }));
  });
  const rs = await Promise.all([run(), run(), run()]);
  for (const r of rs) {
    assert.equal(r.code, 0, r.err);
    assert.doesNotMatch(r.err, /locked|busy/i);
  }
  const { openKb: open, search: find } = await import('../../cli/lib/kb/store.mjs');
  const db = open('home', join(d, 'kb2'));
  assert.equal(db.prepare("select count(*) n from chunks where path = 'docs/n7.md'").get().n, 2, 'без дублей');
  assert.equal(find(db, { query: 'Раздел 399' }).length >= 1, true);
});

// 23-24.12 «две параллельные индексации» изредка падали здесь: переключение в WAL отвечает BUSY мимо busy_timeout.
test('openKb ждёт соседа, который держит новую базу на записи', async () => {
  const { d } = fixture();
  const dir = join(d, 'kb3');
  mkdirSync(dir);
  const { DatabaseSync } = await import('node:sqlite');
  const holder = new DatabaseSync(join(dir, 'home.db'));
  holder.exec('create table t(x); begin immediate; insert into t values (1)');
  const { spawn } = await import('node:child_process');
  const mod = new URL('../../cli/lib/kb/store.mjs', import.meta.url).href;
  const c = spawn(process.execPath, ['--input-type=module', '-e',
    `const { openKb } = await import('${mod}'); console.log('go'); openKb('home', ${JSON.stringify(dir)});`]);
  let err = '';
  c.stderr.on('data', (b) => { err += b; });
  c.stdout.once('data', () => setTimeout(() => holder.exec('commit'), 300));
  const code = await new Promise((res) => c.on('close', res));
  holder.close();
  assert.equal(code, 0, err);
});

test('ревью: битый файл ругается один раз на mtime, его старые куски уходят', () => {
  const { repo, db, sync, warns } = fixture();
  sync();
  write(join(repo, 'docs', 'a.md'), Buffer.from([0x23, 0xff, 0x0a]));
  utimesSync(join(repo, 'docs', 'a.md'), new Date(), new Date(Date.now() + 5000));
  sync();
  assert.equal(warns.length, 1);
  assert.equal(search(db, { query: 'node --test' }).length, 0);
  sync();
  assert.equal(warns.length, 1, 'второй вызов молчит');
});

test('ревью: ошибка одного файла не валит sync остальных', () => {
  const { repo, db, sync, warns } = fixture();
  const big = 'абв '.repeat(700);
  write(join(repo, 'docs', 'c.md'), `## Issue\n${big}\n\n${big}\n## Issue#1\nколлизия\n`);
  const r = sync();
  assert.ok(r.changed >= 2);
  assert.equal(search(db, { query: 'деплой' }).length, 1);
  assert.ok(warns.every((w) => !/UNIQUE/.test(w)) || warns.some((w) => /c\.md/.test(w)));
  assert.equal(search(db, { query: 'коллизия' }).length, 1, 'id без коллизии');
});
