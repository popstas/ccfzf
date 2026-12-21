// Проекты kb: список из конфига windows11-manager (nb, по ssh) с кешем, проект по cwd
// (worktree - к своему репо), группа и область, файлы-источники проекта.
import { execFileSync } from 'node:child_process';
import { existsSync, globSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isReadOnly, kbDir } from './paths.mjs';

export const TTL_MS = 10 * 60e3;
const CONFIG_HOST = 'nb.popstas.pro';
// Конфиг - yaml, у CLI нет парсера: разбирает node на nb библиотекой yaml из windows11-manager.
const REMOTE_SCRIPT = `
const YAML = require('C:/projects/js/windows11-manager/node_modules/yaml');
const fs = require('fs'), os = require('os');
const cfg = YAML.parse(fs.readFileSync(os.homedir() + '/AppData/Roaming/windows-mqtt/windows11-manager.config.yaml', 'utf8'));
const ps = (cfg && cfg.claudeWt && cfg.claudeWt.projects) || [];
process.stdout.write(JSON.stringify(ps.map(p => ({ name: p.name, cwd: p.cwd, type: p.type, kbGroup: p.kbGroup, kbPaths: p.kbPaths }))));
`;

export function fetchFromManager() {
  const out = execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=4', CONFIG_HOST, 'node', '-'],
    { input: REMOTE_SCRIPT, timeout: 10e3, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8' });
  const list = JSON.parse(out);
  if (!Array.isArray(list)) throw new Error('manager config: projects is not a list');
  return list;
}

export function normalizeProjects(list) {
  return list.filter((p) => typeof p?.name === 'string' && p.name && typeof p.cwd === 'string' && p.cwd).map((p) => ({
    name: p.name,
    cwd: p.cwd.replace(/\/+$/, ''),
    type: p.type ?? null,
    scope: p.type === 'work' ? 'work' : 'home',
    grp: typeof p.kbGroup === 'string' && p.kbGroup ? p.kbGroup : p.name,
    paths: Array.isArray(p.kbPaths) ? p.kbPaths.filter((x) => typeof x === 'string') : null,
  }));
}

const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
function writeJson(f, v) {
  mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(v, null, 1), { mode: 0o600 });
  renameSync(tmp, f);
}

// Кеш не записать (песочница) - не беда: список всё равно есть.
function writeCache(f, v) {
  try { writeJson(f, v); } catch (e) { if (!isReadOnly(e)) throw e; }
}

// {projects, warnings}. Кеш живёт TTL с последней попытки: спящий nb не держит каждый вызов на ssh.
export function loadProjects({ env = process.env, now = Date.now(), fetchRemote = fetchFromManager, refresh = false } = {}) {
  if (env.CLAUDE_WT_KB_PROJECTS) {
    const list = readJson(env.CLAUDE_WT_KB_PROJECTS);
    if (!Array.isArray(list)) throw new Error(`CLAUDE_WT_KB_PROJECTS: ${env.CLAUDE_WT_KB_PROJECTS} is not a JSON array of projects`);
    return { projects: normalizeProjects(list), warnings: [] };
  }
  const file = join(kbDir(env), 'projects.json');
  const cache = readJson(file);
  const cached = Array.isArray(cache?.projects) ? cache : null;
  if (cached && !refresh && now - (cached.triedAt ?? 0) < TTL_MS) return { projects: normalizeProjects(cached.projects), warnings: [] };
  try {
    const projects = fetchRemote();
    writeCache(file, { triedAt: now, fetchedAt: now, projects });
    return { projects: normalizeProjects(projects), warnings: [] };
  } catch (e) {
    const why = String(e.stderr || e.message || e).trim().split('\n')[0];
    if (!cached) throw new Error(`no project list: windows11-manager config on ${CONFIG_HOST} unreachable (${why}) and no cache ${file}`);
    writeCache(file, { ...cached, triedAt: now });
    return { projects: normalizeProjects(cached.projects), warnings: [`cached project list from ${new Date(cached.fetchedAt).toISOString()}: ${why}`] };
  }
}

export const under = (dir, p) => p === dir || p.startsWith(dir.endsWith(sep) ? dir : dir + sep);

// Worktree, в котором лежит p: .git-файл `gitdir: <main>/.git/worktrees/<x>` у ближайшего предка.
export function worktreeOf(p) {
  for (let d = resolve(p); ; d = dirname(d)) {
    const g = join(d, '.git');
    let st = null;
    try { st = statSync(g); } catch {}
    if (st?.isDirectory()) return null;
    if (st?.isFile()) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(g, 'utf8'));
      const i = m ? m[1].lastIndexOf(`${sep}.git${sep}worktrees${sep}`) : -1;
      return i < 0 ? null : { root: d, main: m[1].slice(0, i) };
    }
    if (d === dirname(d)) return null;
  }
}

// Живые worktree репо - из его .git/worktrees/*/gitdir, без git.
export function liveWorktrees(main) {
  const base = join(main, '.git', 'worktrees');
  let names = [];
  try { names = readdirSync(base); } catch { return []; }
  return names.map((n) => { try { return dirname(readFileSync(join(base, n, 'gitdir'), 'utf8').trim()); } catch { return null; } })
    .filter((w) => w && existsSync(w));
}

function longest(projects, p) {
  let best = null;
  for (const x of projects) if (under(x.cwd, p) && (!best || x.cwd.length > best.cwd.length)) best = x;
  return best;
}

// Сам путь (проект может быть и worktree - стенд), иначе тот же путь в основном репо worktree.
export function resolveProject(projects, cwd) {
  const own = longest(projects, resolve(cwd));
  if (own) return own;
  const wt = worktreeOf(cwd);
  return wt ? longest(projects, join(wt.main, relative(wt.root, resolve(cwd)))) : null;
}

// Члены группы: name - имя группы или проекта (тогда его группа). Группа - в одной области.
export function groupOf(projects, name) {
  const grp = projects.some((p) => p.grp === name) ? name : projects.find((p) => p.name === name)?.grp;
  const members = projects.filter((p) => p.grp === grp);
  const scopes = [...new Set(members.map((p) => p.scope))];
  if (scopes.length > 1) {
    const list = scopes.sort().map((s) => `${members.filter((p) => p.scope === s).map((p) => p.name).join(', ')} (${s})`).join('; ');
    throw new Error(`group ${grp} mixes home and work: ${list}`);
  }
  return members;
}

const DEFAULT_PATHS = ['CLAUDE.md', 'AGENTS.md', 'README.md', 'docs/**/*.md'];
const EXCLUDE = new Set(['node_modules', '.git', 'vendor', 'files', '.obsidian', '.worktrees']);
const excluded = (p) => EXCLUDE.has(basename(p));

// Путь куска: от корня проекта; вне проекта - от HOME (`~/...`), иначе абсолютный.
export function relOf(project, abs, home) {
  if (under(project.cwd, abs)) return relative(project.cwd, abs);
  if (home && under(home, abs)) return `~/${relative(home, abs)}`;
  return abs;
}

// [{absPath, relPath, vault}]: умолчание репо + kbPaths (глобы от cwd, `~/`, абсолютные).
export function sourcesOf(project, { home = process.env.HOME || homedir() } = {}) {
  const isVault = existsSync(join(project.cwd, '.obsidian'));
  const out = new Map();
  for (let pat of [...DEFAULT_PATHS, ...(project.paths ?? [])]) {
    if (pat.startsWith('~/')) pat = join(home, pat.slice(2));
    const abs = isAbsolute(pat);
    let hits = [];
    try { hits = globSync(pat, { cwd: abs ? '/' : project.cwd, exclude: excluded }); } catch {}
    for (const h of hits) {
      if (!h.endsWith('.md')) continue;
      const absPath = abs ? (isAbsolute(h) ? h : join('/', h)) : join(project.cwd, h);
      const relPath = relOf(project, absPath, home);
      if (!out.has(relPath)) out.set(relPath, { absPath, relPath, vault: isVault || !under(project.cwd, absPath) });
    }
  }
  return [...out.values()];
}

const globBase = (p) => { const i = p.search(/[*?[{]/); return i < 0 ? p : dirname(p.slice(0, i + 1)); };

// Путь kbPaths вне проекта (папка нот) или undefined.
const externalOf = (project, home) => (project.paths ?? []).map((x) => (x.startsWith('~/') ? join(home, x.slice(2)) : x))
  .find((x) => isAbsolute(x) && !under(project.cwd, x));

// Под каким проектом лежат отчёты и решения: свой внешний kbPaths, иначе участник группы с ним.
export function reportOwner(project, projects, { home = process.env.HOME || homedir() } = {}) {
  const group = projects.filter((x) => x.grp === project.grp && x.scope === project.scope);
  return [project, ...group].find((p) => externalOf(p, home)) ?? project;
}

// Куда kb add пишет отчёты и решения (и факты вольта): внешний путь владельца + kb/,
// иначе Notes/kb/<проект>/ вольта своей области (проект области с .obsidian в cwd). null - вольта нет.
export function reportDir(project, projects, { home = process.env.HOME || homedir() } = {}) {
  const ext = externalOf(reportOwner(project, projects, { home }), home);
  if (ext) return join(globBase(ext), 'kb');
  const vault = [project, ...projects].find((v) => v.scope === project.scope && existsSync(join(v.cwd, '.obsidian')));
  return vault ? join(vault.cwd, 'Notes', 'kb', project.name) : null;
}
