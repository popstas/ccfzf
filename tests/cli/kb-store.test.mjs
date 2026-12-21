// Хранилище kb: схема, WAL, права, поиск bm25 с весами, фильтры, замена файла без дублей.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openKb, openReadOnly, replaceFile, dropFile, touchFile, fileState, search, getChunks, toc, queryTerms, compact } from '../../cli/lib/kb/store.mjs';
import { chunkMarkdown } from '../../cli/lib/kb/chunk.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'kb-store-'));
const put = (db, project, relPath, md, extra = {}) => replaceFile(db, { project, grp: extra.grp ?? project, relPath, absPath: `/x/${relPath}`, mtime: 1, hash: 'h' }, chunkMarkdown(md, relPath, project));

test('схема, WAL, busy_timeout, файл базы 600', () => {
  const dir = tmp();
  const db = openKb('home', dir);
  const names = db.prepare("select name from sqlite_master where type in ('table')").all().map((r) => r.name);
  for (const n of ['chunks', 'chunks_fts', 'files']) assert.ok(names.includes(n), n);
  const fts = db.prepare("select sql from sqlite_master where name = 'chunks_fts'").get().sql;
  assert.match(fts, /tokenize='trigram'/);
  assert.match(fts, /content='chunks'/);
  assert.equal(db.prepare('pragma journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare('pragma busy_timeout').get().timeout, 5000);
  assert.equal(statSync(join(dir, 'home.db')).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  db.close();
});

test('поиск кириллицы без учёта регистра, заголовок выше тела', () => {
  const db = openKb('home', tmp());
  put(db, 'p', 'a.md', '## Тесты\nпро деплой между делом\n');
  put(db, 'p', 'b.md', '## Деплой windows11-manager\nскриптом\n');
  const rows = search(db, { query: 'деплой', projects: ['p'] });
  assert.deepEqual(rows.map((r) => r.path), ['b.md', 'a.md']);
  assert.ok(rows.every((r) => typeof r.score === 'number' && r.id.length === 10));
  db.close();
});

test('фильтр по проектам и kinds; history без явного kind не выдаётся', () => {
  const db = openKb('home', tmp());
  put(db, 'p', 'docs/adr/0001-x.md', '## Деплой\nрешение\n');
  put(db, 'p', 'docs/superpowers/plans/x.md', '## Деплой\nстарый план\n');
  put(db, 'q', 'README.md', '## Деплой\nчужой\n');
  assert.deepEqual(search(db, { query: 'деплой', projects: ['p'] }).map((r) => r.kind), ['adr']);
  assert.deepEqual(search(db, { query: 'деплой', projects: ['p'], kinds: ['history'] }).map((r) => r.kind), ['history']);
  assert.equal(search(db, { query: 'деплой', projects: ['p'], allKinds: true }).length, 2);
  assert.equal(search(db, { query: 'деплой' }).length, 2, 'без projects - вся база, без history');
  db.close();
});

test('несколько слов: сначала все, нет - любое; limit', () => {
  const db = openKb('home', tmp());
  put(db, 'p', 'a.md', '## A\nдеплой на ноутбук\n');
  put(db, 'p', 'b.md', '## B\nдеплой на сервер\n');
  assert.deepEqual(search(db, { query: 'деплой ноутбук' }).map((r) => r.path), ['a.md']);
  assert.equal(search(db, { query: 'ноутбук сервер' }).length, 2);
  assert.equal(search(db, { query: 'деплой', limit: 1 }).length, 1);
  db.close();
});

test('rule, adr, fact, decision выше заметки при сопоставимой релевантности, буст - до limit', () => {
  const db = openKb('home', tmp());
  // Дока короче и по bm25 чуть выше правила.
  put(db, 'p', 'notes.md', '## Заметка\nдеплой скриптом\n');
  put(db, 'p', 'AGENTS.md', '## Правило\nдеплой скриптом с ноутбука\n');
  for (let i = 0; i < 5; i++) put(db, 'p', `other${i}.md`, '## Другое\nпро совсем иное\n');
  assert.deepEqual(search(db, { query: 'деплой' }).map((r) => r.kind), ['rule', 'doc']);
  assert.deepEqual(search(db, { query: 'деплой', limit: 1 }).map((r) => r.kind), ['rule']);
  db.close();
});

test('queryTerms: слова короче 3 символов отброшены, кавычки не ломают MATCH', () => {
  assert.deepEqual(queryTerms('на nb деплой'), ['деплой']);
  assert.deepEqual(queryTerms('a b'), []);
  const db = openKb('home', tmp());
  put(db, 'p', 'a.md', '## A\nскажи "привет" миру\n');
  assert.equal(search(db, { query: '"привет' }).length, 1);
  db.close();
});

test('replaceFile дважды - без дублей; dropFile убирает из FTS и files', () => {
  const db = openKb('home', tmp());
  put(db, 'p', 'a.md', '## A\nдеплой\n');
  put(db, 'p', 'a.md', '## A\nдеплой снова\n');
  assert.equal(search(db, { query: 'деплой' }).length, 1);
  assert.equal(fileState(db, 'p').size, 1);
  dropFile(db, 'p', 'a.md');
  assert.equal(search(db, { query: 'деплой' }).length, 0);
  assert.equal(db.prepare('select count(*) n from chunks').get().n, 0);
  assert.equal(fileState(db, 'p').size, 0);
  db.close();
});

test('fileState и touchFile', () => {
  const db = openKb('work', tmp());
  put(db, 'p', 'a.md', '## A\nx\n');
  assert.deepEqual(fileState(db, 'p').get('a.md'), { mtime: 1, hash: 'h', absPath: '/x/a.md' });
  touchFile(db, 'p', 'a.md', 7);
  assert.equal(fileState(db, 'p').get('a.md').mtime, 7);
  db.close();
});

test('getChunks по id и с --context; toc - заголовки rule-кусков', () => {
  const db = openKb('home', tmp());
  put(db, 'p', 'AGENTS.md', '## Тесты\nnode\n## Коммиты\nрусские\n## Ревью\nкодекс\n');
  const all = db.prepare("select id from chunks where path = 'AGENTS.md' order by ord").all().map((r) => r.id);
  assert.deepEqual(getChunks(db, [all[1]]).map((r) => r.heading), ['Коммиты']);
  assert.deepEqual(getChunks(db, [all[1]], { context: true }).map((r) => r.heading), ['Тесты', 'Коммиты', 'Ревью']);
  assert.deepEqual(getChunks(db, ['nope']), []);
  assert.deepEqual(toc(db, 'p').map((r) => r.heading), ['Тесты', 'Коммиты', 'Ревью']);
  db.close();
});

test('openReadOnly: закрытая WAL-база в каталоге без записи читается', { skip: process.getuid() === 0 }, () => {
  const dir = tmp();
  const db = openKb('home', dir);
  put(db, 'p', 'README.md', '## Деплой\nскриптом\n');
  db.close();
  chmodSync(dir, 0o500);
  try {
    const ro = openReadOnly(join(dir, 'home.db'));
    assert.equal(search(ro, { query: 'деплой' }).length, 1);
    ro.close();
  } finally { chmodSync(dir, 0o700); }
});

test('compact: свободные страницы и WAL уходят; занятая база - предупреждение', () => {
  const dir = tmp();
  const db = openKb('home', dir);
  for (let i = 0; i < 40; i++) put(db, 'p', `${i}.md`, `## Раздел ${i}\n${'слово '.repeat(150)}\n`);
  for (let i = 0; i < 39; i++) dropFile(db, 'p', `${i}.md`);
  const free = () => db.prepare('pragma freelist_count').get().freelist_count;
  assert.ok(free() > 0);
  assert.equal(compact(db), null);
  assert.equal(free(), 0);
  assert.equal(statSync(join(dir, 'home.db-wal')).size, 0);
  assert.equal(search(db, { query: 'слово' }).length, 1, 'индекс цел');

  const other = openKb('home', dir);
  db.exec('pragma busy_timeout = 0');
  other.exec('begin immediate'); // чужой писатель
  assert.match(compact(db), /not compacted/);
  other.exec('commit');
  other.exec('begin');
  other.prepare('select count(*) from chunks').get(); // чужой читатель держит снимок
  put(db, 'p', 'new.md', '## Новое\nтекст\n');
  assert.match(compact(db), /not compacted/);
  other.close();
  db.close();
});
