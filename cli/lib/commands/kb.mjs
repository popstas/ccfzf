// claude-wt kb search|get|toc|add|index: база знаний агентов - SQLite-индекс над markdown проектов
// (ADR 0008). Источник правды - md; перед выдачей индекс догоняет изменённые файлы своей области поиска.
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { EXIT } from '../out.mjs';
import { callerSessionId } from '../own.mjs';
import { chunkMarkdown, parseFront } from '../kb/chunk.mjs';
import { kbDir } from '../kb/paths.mjs';
import { groupOf, loadProjects, relOf, reportDir, resolveProject, under, worktreeOf } from '../kb/projects.mjs';

const OFF = 'kb выключена, читай доки';
const ADD_KINDS = ['fact', 'decision', 'report'];

// node:sqlite - только здесь и только после проверки CLAUDE_WT_KB_OFF: остальной claude-wt его не грузит.
const engine = async () => ({ ...(await import('../kb/store.mjs')), ...(await import('../kb/indexer.mjs')) });

function context(opts, env, { refresh = false } = {}) {
  const home = env.HOME || homedir();
  const { projects, warnings } = loadProjects({ env, refresh });
  const cwd = process.cwd();
  const here = resolveProject(projects, cwd);
  const names = () => projects.map((p) => p.name).join(', ');
  let target = here;
  let set = null;
  if (typeof opts.project === 'string') {
    target = projects.find((p) => p.name === opts.project);
    if (!target) throw new Error(`unknown project ${opts.project}; projects: ${names()}`);
  }
  if (typeof opts.group === 'string') {
    set = groupOf(projects, opts.group);
    if (!set.length) throw new Error(`unknown group ${opts.group}; projects: ${names()}`);
  }
  if (!target && !set) throw new Error(`${cwd} is not in a known project: pass -p <project> (claude-wt kb search -p <project> <query>); projects: ${names()}`);
  const scope = (target ?? set[0]).scope;
  if (opts.scope) set = projects.filter((p) => p.scope === scope);
  else if (!set) set = typeof opts.project === 'string' ? [target] : groupOf(projects, target.grp);
  // Отчёты и решения проекта лежат в вольте: их папка - тоже источник проекта.
  const withReports = (p) => {
    const d = reportDir(p, projects, { home });
    return d ? { ...p, paths: [...(p.paths ?? []), join(d, '*.md')] } : p;
  };
  return { projects, warnings, here, target, set: set.map(withReports), withReports, scope, home, cwd };
}

function logCall(env, row) {
  try {
    const f = join(env.HOME || homedir(), '.ccfzf', 'stats', 'kb.jsonl');
    mkdirSync(dirname(f), { recursive: true });
    appendFileSync(f, `${JSON.stringify({ t: new Date().toISOString(), ...row })}\n`);
  } catch {}
}

// Общая обвязка: выключатель, контекст, база области, догон индекса, строка статистики.
async function run(cmd, opts, env, fn, { refresh = false, rebuild = false, query = null } = {}) {
  if (env.CLAUDE_WT_KB_OFF === '1') return { code: EXIT.REFUSED, error: OFF };
  const ctx = context(opts, env, { refresh });
  const k = await engine();
  const db = k.openKb(ctx.scope, kbDir(env));
  try {
    const sync = k.syncProjects(db, ctx.set, { rebuild, home: ctx.home });
    const r = await fn({ ...ctx, k, db, sync });
    const text = r.text ?? '';
    logCall(env, { cmd, project: ctx.target?.name ?? null, scope: ctx.scope, query, n: r.n ?? 0, bytes: Buffer.byteLength(text) });
    return { code: EXIT.OK, ...r, warnings: [...ctx.warnings, ...(r.warnings ?? [])] };
  } finally {
    db.close();
  }
}

const oneLine = (s) => s.replace(/\s+/g, ' ').trim();
function fragment(body, terms, size = 100) {
  const low = body.toLowerCase();
  const at = Math.min(...terms.map((t) => low.indexOf(t.toLowerCase())).filter((i) => i >= 0), Infinity);
  const start = Number.isFinite(at) ? Math.max(0, at - 30) : 0;
  const s = oneLine(body.slice(start, start + size * 2)).slice(0, size);
  return `${start > 0 ? '…' : ''}${s}${start + size < body.length ? '…' : ''}`;
}

const posInt = (v, d) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : d);

export async function search(rest, opts, env) {
  const query = rest.join(' ');
  if (env.CLAUDE_WT_KB_OFF !== '1') {
    const { queryTerms } = await import('../kb/store.mjs');
    if (!queryTerms(query).length) return { code: EXIT.REFUSED, error: `query needs a word of at least 3 characters (trigram index): "${query}"` };
  }
  return run('search', opts, env, ({ k, db, set }) => {
    const terms = k.queryTerms(query);
    const rows = k.search(db, {
      query, projects: set.map((p) => p.name), limit: posInt(opts.limit, 8),
      kinds: typeof opts.kind === 'string' ? opts.kind.split(',') : undefined, allKinds: Boolean(opts['all-kinds']),
    });
    const results = rows.map((r) => ({ id: r.id, project: r.project, path: r.path, heading: r.heading, kind: r.kind, score: r.score, fragment: fragment(r.body, terms) }));
    const text = results.map((r) => `#${r.id} ${r.project} ${r.path}#${r.heading} - ${r.fragment}`).join('\n');
    return { results, text, n: results.length };
  }, { query });
}

export async function get(rest, opts, env) {
  if (!rest.length && env.CLAUDE_WT_KB_OFF !== '1') return { code: EXIT.REFUSED, error: 'kb get needs a chunk id' };
  const ids = rest.map((x) => x.replace(/^#/, ''));
  return run('get', opts, env, ({ k, db, scope }) => {
    const chunks = k.getChunks(db, ids, { context: Boolean(opts.context) });
    if (!chunks.length) return { code: EXIT.NOT_FOUND, error: `no chunk ${ids.join(', ')} in the ${scope} index`, n: 0 };
    const missing = ids.filter((id) => !chunks.some((c) => c.id === id));
    const text = chunks.map((c) => `#${c.id} ${c.project} ${c.path}#${c.heading}\n${c.body}`).join('\n\n');
    return { chunks: chunks.map(({ ord, ...c }) => c), text, n: chunks.length, warnings: missing.map((id) => `no chunk ${id}`) };
  }, { query: ids.join(' ') });
}

export async function toc(rest, opts, env) {
  return run('toc', { ...opts, scope: false, group: undefined }, env, ({ k, db, target }) => {
    if (!target) throw new Error('kb toc needs a project: -p <project>');
    const rows = k.toc(db, target.name);
    return { rules: rows, text: rows.map((r) => `#${r.id} ${r.path}#${r.heading}`).join('\n'), n: rows.length };
  });
}

export async function index(rest, opts, env) {
  return run('index', opts, env, ({ sync }) => ({
    ...sync, text: `scanned ${sync.scanned}, changed ${sync.changed}, dropped ${sync.dropped} in ${sync.ms} ms`, n: sync.changed,
  }), { refresh: true, rebuild: Boolean(opts.rebuild) });
}

// Имя автора факта: видимое имя участника шины, иначе id сессии.
async function author(env) {
  const id = callerSessionId(env);
  try {
    const { openBus } = await import('../bus/adapters/index.mjs');
    const { listMembers, visibleName } = await import('../bus/members.mjs');
    const bus = openBus(env);
    const m = id && listMembers(bus).find((x) => x.id === id);
    if (m) return visibleName(bus, m);
  } catch {}
  return id || env.USER || 'agent';
}

const slugOf = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+/, '').slice(0, 40).replace(/-+$/, '') || 'fact';
function freeName(dir, base) {
  for (let i = 1; ; i++) {
    const f = join(dir, `${base}${i > 1 ? `-${i}` : ''}.md`);
    if (!existsSync(f)) return f;
  }
}

export async function add(rest, opts, env) {
  if (env.CLAUDE_WT_KB_OFF === '1') return { code: EXIT.REFUSED, error: OFF };
  const kind = opts.kind;
  if (kind !== undefined && !ADD_KINDS.includes(kind)) return { code: EXIT.REFUSED, error: `--kind must be one of ${ADD_KINDS.join(', ')}` };
  const body = (opts.stdin ? readFileSync(0, 'utf8') : rest.join(' ')).trim();
  if (!body) return { code: EXIT.REFUSED, error: 'kb add needs the fact text (or --stdin)' };
  const by = await author(env);
  return run('add', { ...opts, scope: false, group: undefined }, env, ({ k, db, target, here, projects, cwd, home, withReports }) => {
    if (!target) throw new Error('kb add needs a project: -p <project>');
    if (here && here.scope !== target.scope) throw new Error(`${target.name} is ${target.scope}, this session is ${here.scope}: kb add writes only within the session's own scope`);
    const wt = worktreeOf(cwd);
    const root = wt && wt.main === target.cwd ? wt.root : target.cwd;
    let file;
    let old = {};
    if (typeof opts.replace === 'string') {
      const ref = opts.replace.replace(/^#/, '');
      const [c] = k.getChunks(db, [ref]);
      if (c && c.project !== target.name) throw new Error(`#${ref} belongs to ${c.project}, not ${target.name}`);
      const cand = c ? k.fileState(db, c.project).get(c.path)?.absPath
        : ref.startsWith('~/') ? join(home, ref.slice(2)) : resolve(root, ref);
      if (!cand || !existsSync(cand)) return { code: EXIT.NOT_FOUND, error: `kb add --replace: no fact ${opts.replace}` };
      file = cand;
      old = parseFront(readFileSync(file, 'utf8')).front;
    } else {
      const vault = existsSync(join(target.cwd, '.obsidian'));
      const dir = (kind ?? 'fact') === 'fact' && !vault ? join(root, 'docs', 'kb') : reportDir(target, projects, { home });
      if (!dir) throw new Error(`no notes vault for ${target.scope} projects (a ${target.scope} project with .obsidian, or a kbPaths entry outside ${target.name}): nowhere to put a ${kind}`);
      mkdirSync(dir, { recursive: true });
      file = freeName(dir, `${new Date().toLocaleDateString('sv')}-${slugOf(body)}`);
    }
    const tags = typeof opts.tags === 'string' ? `[${opts.tags.split(',').map((t) => t.trim()).filter(Boolean).join(', ')}]` : old.tags || '[]';
    const source = opts.source ?? old.source;
    const md = ['---', `kind: ${kind ?? (ADD_KINDS.includes(old.kind) ? old.kind : 'fact')}`, `tags: ${tags}`, `by: ${by}`,
      `date: ${new Date().toLocaleDateString('sv')}`, ...(source ? [`source: ${source}`] : []), '---', body, ''].join('\n');
    writeFileSync(file, md);
    const relPath = wt && under(wt.root, file) && root === wt.root ? relative(wt.root, file) : relOf(target, file, home);
    const p = withReports(target);
    const chunks = chunkMarkdown(md, relPath, p.name, { vault: !under(root, file) });
    k.replaceFile(db, { project: p.name, grp: p.grp, relPath, absPath: file, mtime: Math.floor(statSync(file).mtimeMs), hash: createHash('sha1').update(md).digest('hex') }, chunks);
    return { id: chunks[0]?.id ?? null, path: relPath, file, text: `#${chunks[0]?.id} ${relPath}`, n: 1 };
  });
}
