// Хранилище kb: SQLite (node:sqlite) с FTS5 trigram над кусками markdown. База - индекс,
// пересобирается из md в любой момент. Грузится только командой kb (лениво, см. claude-wt.mjs).
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { kbDir } from './paths.mjs';

export { kbDir };

const SCHEMA = `
create table if not exists chunks(
  rowid_ integer primary key, id text unique not null, project text, grp text, path text, heading text,
  kind text, tags text, body text, ord integer, mtime integer, hash text);
create index if not exists chunks_file on chunks(project, path);
create virtual table if not exists chunks_fts using fts5(heading, tags, body,
  content='chunks', content_rowid='rowid_', tokenize='trigram');
create trigger if not exists chunks_ai after insert on chunks begin
  insert into chunks_fts(rowid, heading, tags, body) values (new.rowid_, new.heading, new.tags, new.body);
end;
create trigger if not exists chunks_ad after delete on chunks begin
  insert into chunks_fts(chunks_fts, rowid, heading, tags, body) values ('delete', old.rowid_, old.heading, old.tags, old.body);
end;
create table if not exists files(project text, path text, abs text, mtime integer, hash text, primary key(project, path));
`;

// Запись - под BEGIN IMMEDIATE: в WAL отложенная транзакция, ставшая пишущей, получает BUSY мимо busy_timeout.
export function tx(db, fn) {
  db.exec('begin immediate');
  try {
    const r = fn();
    db.exec('commit');
    return r;
  } catch (e) {
    db.exec('rollback');
    throw e;
  }
}

export function openKb(scope, dir = kbDir()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = join(dir, `${scope}.db`);
  closeSync(openSync(file, 'a', 0o600));
  chmodSync(file, 0o600);
  const db = new DatabaseSync(file);
  db.exec('pragma busy_timeout = 5000');
  db.exec('pragma journal_mode = wal');
  db.exec('pragma synchronous = normal'); // индекс пересобирается из md: fsync на каждый файл не нужен
  tx(db, () => db.exec(SCHEMA));
  return db;
}

export function replaceFile(db, { project, grp, relPath, absPath, mtime, hash }, chunks) {
  tx(db, () => {
    db.prepare('delete from chunks where project = ? and path = ?').run(project, relPath);
    const ins = db.prepare('insert into chunks(id, project, grp, path, heading, kind, tags, body, ord, mtime, hash) values (?,?,?,?,?,?,?,?,?,?,?)');
    chunks.forEach((c, i) => ins.run(c.id, project, grp, relPath, c.heading, c.kind, c.tags.join(' '), c.body, i, mtime, hash));
    db.prepare('insert or replace into files(project, path, abs, mtime, hash) values (?,?,?,?,?)').run(project, relPath, absPath, mtime, hash);
  });
}

export function dropFile(db, project, relPath) {
  tx(db, () => {
    db.prepare('delete from chunks where project = ? and path = ?').run(project, relPath);
    db.prepare('delete from files where project = ? and path = ?').run(project, relPath);
  });
}

export function touchFile(db, project, relPath, mtime) {
  db.prepare('update files set mtime = ? where project = ? and path = ?').run(mtime, project, relPath);
}

export function fileState(db, project) {
  const rows = db.prepare('select path, abs, mtime, hash from files where project = ?').all(project);
  return new Map(rows.map((r) => [r.path, { mtime: r.mtime, hash: r.hash, absPath: r.abs }]));
}

// Trigram не ищет короче 3 символов: такие слова отбрасываются.
export const queryTerms = (q) => String(q).split(/\s+/).map((w) => w.replace(/["*^():]/g, '')).filter((w) => [...w].length >= 3);

const marks = (a) => a.map(() => '?').join(',');

export function search(db, { query, projects, kinds, allKinds = false, limit = 8 }) {
  const terms = queryTerms(query);
  if (!terms.length) return [];
  const where = [];
  const args = [];
  if (projects) { where.push(`c.project in (${marks(projects)})`); args.push(...projects); }
  if (kinds?.length) { where.push(`c.kind in (${marks(kinds)})`); args.push(...kinds); }
  else if (!allKinds) where.push("c.kind <> 'history'");
  const sql = `select c.id, c.project, c.path, c.heading, c.kind, c.body, bm25(chunks_fts, 5, 3, 1) as score
    from chunks_fts join chunks c on c.rowid_ = chunks_fts.rowid
    where chunks_fts match ?${where.map((w) => ` and ${w}`).join('')} order by score limit ?`;
  const q = db.prepare(sql);
  const phrase = (op) => terms.map((t) => `"${t}"`).join(` ${op} `);
  let rows = q.all(phrase('AND'), ...args, limit);
  if (!rows.length && terms.length > 1) rows = q.all(phrase('OR'), ...args, limit);
  return rows.map((r) => ({ ...r }));
}

export function getChunks(db, ids, { context = false } = {}) {
  const one = db.prepare('select id, project, grp, path, heading, kind, tags, body, ord from chunks where id = ?');
  const near = db.prepare('select id, project, grp, path, heading, kind, tags, body, ord from chunks where project = ? and path = ? and ord between ? and ? order by ord');
  const out = new Map();
  for (const id of ids) {
    const r = one.get(id);
    if (!r) continue;
    for (const x of context ? near.all(r.project, r.path, r.ord - 1, r.ord + 1) : [r]) out.set(x.id, { ...x });
  }
  return [...out.values()];
}

export function toc(db, project) {
  return db.prepare("select id, path, heading from chunks where project = ? and kind = 'rule' order by path, ord").all(project).map((r) => ({ ...r }));
}
