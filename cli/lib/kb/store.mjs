// Хранилище kb: SQLite (node:sqlite) с FTS5 trigram над кусками markdown. База - индекс,
// пересобирается из md в любой момент. Грузится только командой kb (лениво, см. claude-wt.mjs).
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isReadOnly, kbDir } from './paths.mjs';

const BUSY_MS = 5000;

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

// Переключение в WAL берёт исключительную блокировку и при соседе отвечает BUSY сразу, мимо
// busy_timeout: две первые индексации падали с `database is locked`. Ждём сами те же BUSY_MS.
function walMode(db) {
  const until = Date.now() + BUSY_MS;
  for (;;) {
    try { return db.exec('pragma journal_mode = wal'); } catch (e) {
      if ((e.errcode & 0xff) !== 5 || Date.now() > until) throw e; // не SQLITE_BUSY или ждать хватит
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

// Каталог баз не писаемый: читаем, что есть, без догона индекса (db.kbReadOnly).
export function openReadOnly(file) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec(`pragma busy_timeout = ${BUSY_MS}`);
    db.prepare('select 1 from files limit 1').get();
  } catch {
    db?.close();
    // Базу никто не держит: -wal/-shm нет и создать их нельзя, обычное чтение WAL отказывает.
    // shortcut: checkpoint писателя во время запроса даст ошибку чтения - повторить команду.
    const url = pathToFileURL(file);
    url.search = 'immutable=1';
    db = new DatabaseSync(url, { readOnly: true });
  }
  db.kbReadOnly = true;
  return db;
}

export function openKb(scope, dir = kbDir()) {
  const file = join(dir, `${scope}.db`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    closeSync(openSync(file, 'a', 0o600));
    chmodSync(file, 0o600);
  } catch (e) {
    if (!isReadOnly(e)) throw e;
    if (!existsSync(file)) throw new Error(`no index ${file} and its folder is not writable (${e.code}): read the docs`);
    return openReadOnly(file);
  }
  const db = new DatabaseSync(file);
  db.exec(`pragma busy_timeout = ${BUSY_MS}`);
  walMode(db);
  db.exec('pragma synchronous = normal'); // индекс пересобирается из md: fsync на каждый файл не нужен
  tx(db, () => db.exec(SCHEMA));
  return db;
}

// После --rebuild база распухает вдвое: сжать FTS и файл. Занята другим процессом - предупреждение, не отказ.
export function compact(db) {
  const skipped = 'database is busy, not compacted: run kb index --rebuild again later';
  try {
    db.exec("insert into chunks_fts(chunks_fts) values ('optimize')");
    db.exec('vacuum');
    // В WAL файл базы ужимает только checkpoint; чужой читатель не даёт его без ошибки, busy = 1.
    return db.prepare('pragma wal_checkpoint(truncate)').get().busy ? skipped : null;
  } catch (e) {
    if ((e.errcode & 0xff) !== 5) throw e; // не SQLITE_BUSY
    return skipped;
  }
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

// Служебные слова не считаются, пока в запросе есть другие.
const STOP = new Set(('как что где это или для при без почему когда если сколько не на по из за от до и в с к о у а '
  + 'the and how why for with what when where is are to of in on a an or').split(' '));
const words = (q) => {
  const all = String(q).split(/\s+/).map((w) => w.replace(/["*^():]/g, '')).filter(Boolean);
  const rest = all.filter((w) => !STOP.has(w.toLowerCase()));
  return rest.length ? rest : all;
};
export const queryTerms = (q) => words(q).filter((w) => [...w].length >= 3);
// Короче 3 символов (nb, ha, ui) trigram не ищет: они проверяются по кускам, по границе слова.
export const shortTerms = (q) => words(q).filter((w) => [...w].length < 3 && /[\p{L}\p{N}]/u.test(w));
export const wordRe = (w) => new RegExp(`(?<![\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu');

const marks = (a) => a.map(() => '?').join(',');

// Множитель счёта: правило или решение идёт выше заметки, пока проигрывает ей меньше чем в 1.3 раза.
// Так же и при отборе кандидатов: bm25 отрицательный, множитель делает его лучше.
const KIND_BOOST = 1.3;
const BOOSTED = ['rule', 'adr', 'fact', 'decision'];

const POOL = 600; // кандидатов по bm25 на переранжирование
const HEAD = 3; // слово в заголовке или тегах
const BODY = 1.6; // слово в тексте
const STEM = 0.95; // нашлась основа, а не сама форма

// Основа: у русских слов от 5 букв без окончания, у английских без s. Она - начало слова, FTS ищет по ней одной.
export const stem = (w) => {
  if (/^[а-яё]{5,}$/.test(w)) return w.slice(0, Math.max(4, w.length - (w.length >= 7 ? 3 : 2)));
  return /^[a-z]{3,}s$/.test(w) ? w.slice(0, -1) : w;
};
const ALNUM = /[\p{L}\p{N}]/u;
const startsWord = (text, w) => {
  for (let i = text.indexOf(w); i >= 0; i = text.indexOf(w, i + 1)) {
    if (!ALNUM.test(w[0]) || !ALNUM.test(text[i - 1] ?? '')) return true;
  }
  return false;
};

// Порядок кандидатов - по сумме найденных слов: редкое (idf по кандидатам) весит больше, заголовок больше
// текста, повторы не считаются; при равенстве - порядок bm25. onlyAll: есть куски со всеми словами - только они.
// Идея - ранжирование lorebook (MIT), код свой.
function byCoverage(rows, terms, onlyAll) {
  const forms = terms.map((t) => t.toLowerCase()).map((w) => [w, stem(w)]);
  const found = rows.map((r) => {
    const head = `${r.heading} ${r.tags}`.toLowerCase();
    const body = r.body.toLowerCase();
    const at = (w) => (startsWord(head, w) ? HEAD : startsWord(body, w) ? BODY : 0);
    return forms.map(([w, s]) => Math.max(at(w), STEM * at(s)));
  });
  const idf = forms.map((_, i) => Math.log(1 + rows.length / (1 + found.filter((v) => v[i]).length)));
  const out = rows.map((r, k) => {
    const sum = found[k].reduce((a, v, i) => a + idf[i] * v / (v + 2), 0);
    return { r: { ...r, score: sum * (BOOSTED.includes(r.kind) ? KIND_BOOST : 1) }, all: found[k].every(Boolean) };
  }).sort((a, b) => b.all - a.all || b.r.score - a.r.score);
  return (onlyAll && out[0]?.all ? out.filter((x) => x.all) : out).map((x) => x.r);
}

// Без --kind первые места (до FACT_SLOTS) - факты и решения по тому же запросу: иначе они тонут под
// доками и нотами, а --kind агенты не указывают.
const FACT_KINDS = ['fact', 'decision', 'adr'];
const FACT_SLOTS = 3;

export function search(db, opts) {
  const { kinds, limit = 8 } = opts;
  const rows = ranked(db, opts);
  const slots = kinds?.length ? 0 : Math.min(FACT_SLOTS, Math.floor(limit / 2));
  if (!slots) return rows;
  const top = ranked(db, { ...opts, kinds: FACT_KINDS, limit: slots });
  const ids = new Set(top.map((r) => r.id));
  return [...top, ...rows.filter((r) => !ids.has(r.id))].slice(0, limit);
}

function ranked(db, { query, projects, kinds, allKinds = false, limit = 8 }) {
  const terms = queryTerms(query);
  const short = shortTerms(query).map(wordRe);
  if (!terms.length && !short.length) return [];
  const where = [];
  const args = [];
  if (projects) { where.push(`c.project in (${marks(projects)})`); args.push(...projects); }
  if (kinds?.length) { where.push(`c.kind in (${marks(kinds)})`); args.push(...kinds); }
  else if (!allKinds) where.push("c.kind <> 'history'");
  const cols = 'c.id, c.project, c.path, c.heading, c.kind, c.tags, c.body';
  const hits = (text) => short.filter((re) => re.test(text)).length;
  // Стабильная сортировка: при равном числе коротких слов порядок входа сохраняется.
  const byShort = (rows) => rows.map((r) => ({ r, n: hits(`${r.heading}\n${r.tags}\n${r.body}`), h: hits(r.heading) }))
    .sort((a, b) => b.n - a.n || (terms.length ? 0 : b.h - a.h));
  if (!terms.length) {
    const all = db.prepare(`select ${cols}, 0 as score from chunks c${where.length ? ` where ${where.join(' and ')}` : ''}`).all(...args);
    return byShort(all).filter((x) => x.n).slice(0, limit).map((x) => ({ ...x.r }));
  }
  const q = db.prepare(`select ${cols},
      bm25(chunks_fts, 5, 3, 1) * iif(c.kind in ('${BOOSTED.join("', '")}'), ${KIND_BOOST}, 1) as score
    from chunks_fts join chunks c on c.rowid_ = chunks_fts.rowid
    where chunks_fts match ?${where.map((w) => ` and ${w}`).join('')} order by score limit ?`);
  const any = [...new Set(terms.map((t) => `"${stem(t.toLowerCase())}"`))].join(' OR ');
  const pool = short.length ? -1 : Math.max(POOL, limit); // -1 - все совпадения: короткое слово может быть у далёкого по bm25
  // С коротким словом кандидаты - и со всеми словами, и без.
  let rows = byCoverage(q.all(any, ...args, pool), terms, !short.length);
  if (short.length) rows = byShort(rows).map((x) => x.r);
  return rows.slice(0, limit);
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
