// Откуда CLI берёт картину: `ccfzf --state`, файлы трекеров окон,
// записи детей и отметки head, `claude agents --json`.
// Всё подменяется окружением — так тесты не трогают живые каталоги.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Файл трекера старше этого — протух (тот же порог, что у session-spawn).
export const TRACKER_MAX_AGE_SEC = 15 * 60;

export function paths(env = process.env) {
  const home = env.HOME || homedir();
  return {
    ccfzfBin: env.CCFZF_BIN || 'ccfzf',
    claudeBin: env.CLAUDE_BIN || 'claude',
    windowsDir: env.CCFZF_WINDOWS_DIR || join(home, '.ccfzf', 'windows'),
    childrenDir: env.CCFZF_CHILDREN_DIR || join(home, '.ccfzf', 'children'),
    headsDir: env.CCFZF_HEADS_DIR || join(home, '.ccfzf', 'heads'),
    stateDir: env.CLAUDE_WT_STATE_DIR || join(home, '.claude', 'claude-wt'),
    // Реестр процессов Claude Code (<pid>.json); подмена - то же правило, что у session type.
    sessionsDir: env.CLAUDE_WT_SESSIONS_DIR || join(home, '.claude', 'sessions'),
    busDir: env.CCFZF_BUS_DIR || join(home, '.ccfzf', 'bus'),
    // Обмен файлами с telegram-resender (claude-wt telegram, ADR 0009).
    telegramDir: env.CLAUDE_WT_TELEGRAM_DIR || join(home, 'projects', 'python', 'telegram-resender', 'data', 'connect'),
  };
}

// id сессии Claude Code (UUID, регистр любой).
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };

export function jsonFiles(dir) {
  try { return readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; }
}

function run(bin, args, what, env) {
  try {
    return execFileSync(bin, args, { env, encoding: 'utf8', timeout: 60000, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    const why = (e.stderr && String(e.stderr).trim()) || e.message;
    throw new Error(`${what} failed: ${why}`);
  }
}

// Со скрытыми по имени (у них `hidden: true`): отсюда берутся адреса, а не списки.
export function readState({ bin }) {
  const out = run(bin, ['--state'], 'ccfzf --state', { ...process.env, CCFZF_SHOW_HIDDEN: '1' });
  try {
    return JSON.parse(out);
  } catch (e) {
    throw new Error(`ccfzf --state failed: bad JSON (${e.message})`);
  }
}

// Свой ccfzf, из того же checkout: тот, что в PATH, может не знать `--hidden`.
export const OWN_CCFZF = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'ccfzf');

// Какие из сессий скрыты по имени (`ccfzf --hidden`, шаблоны живут там).
export function readHidden(env, ids) {
  const wanted = ids.filter((id) => UUID.test(id ?? ''));
  if (!wanted.length) return new Set();
  const out = run(env.CCFZF_BIN || OWN_CCFZF, ['--hidden', ...wanted], 'ccfzf --hidden', { PATH: process.env.PATH, ...env });
  const list = JSON.parse(out);
  if (!Array.isArray(list)) throw new Error('ccfzf --hidden failed: not a list');
  return new Set(list);
}

// Живые сессии, как их видит сам Claude Code: [{sessionId, name, status, ...}].
export function readAgents({ bin }) {
  const out = run(bin, ['agents', '--json'], 'claude agents --json');
  const list = JSON.parse(out);
  return Array.isArray(list) ? list : [];
}

// Файлы трекеров окон: где у машины менеджер и свеж ли файл.
// Битый файл пропускается; файл без http (мак) остаётся, но с http: null.
// projects — cwd проектов машины (профиль терминала ребёнка), openSession — принимает ли
// трекер просьбы открыть сессию: нет поля или мусор — да (windows11-manager его не пишет), у мака false — как в ccfzf.
export function readTrackers(dir, now = Date.now() / 1000) {
  const out = [];
  for (const file of jsonFiles(dir)) {
    const o = readJson(join(dir, file));
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
    const port = o.http?.port;
    const host = o.host ?? file.replace(/\.json$/, '');
    const http = Number.isInteger(port) && port > 0 ? { host: o.http.host || host, port } : null;
    const generated = Number(o.generated) || 0;
    const projects = Array.isArray(o.projects) ? o.projects.map((x) => x?.cwd).filter(Boolean) : [];
    out.push({ file, host, http, generated, fresh: now - generated < TRACKER_MAX_AGE_SEC, projects, openSession: typeof o.openSession === 'boolean' ? o.openSession : true });
  }
  return out;
}

// Записи детей: [{sessionId, headId, createdAt, ...}], id — из имени файла, если в записи нет.
export function readChildren(dir) {
  return jsonFiles(dir)
    .map((f) => {
      const o = readJson(join(dir, f));
      return o && typeof o === 'object' ? { ...o, sessionId: o.sessionId || f.replace(/\.json$/, '') } : null;
    })
    .filter(Boolean);
}

// Отметки head: множество sessionId.
export function readHeads(dir) {
  return new Set(jsonFiles(dir).map((f) => readJson(join(dir, f))?.sessionId || f.replace(/\.json$/, '')));
}
