// Журнал codex-сессий: каждая регистрация окна codex (SessionStart-хук) дописывает строку
// {id, name, cwd, flags?, spawnId, at, movedFrom?} в ~/.ccfzf/codex-sessions.jsonl (CCFZF_CODEX_SESSIONS_FILE).
// Записи участников удаляются на выходе, а журнал остаётся: по нему ccfzf показывает закрытые codex и продолжает их
// с теми же флагами запуска (--sandbox, --add-dir, -a). Флаги приходят от claude-wt agent codex в
// CLAUDE_WT_AGENT_FLAGS (JSON-массив флагов после --). Переменной нет или она битая - запись без поля flags: такой
// codex продолжать нельзя (права из конфига codex шире).
// Журнал - НЕ в каталоге шины: песочный codex-ребёнок пишет туда (--add-dir <bus>) и выбрал бы флаги своего
// следующего запуска сам. Хук SessionStart работает вне песочницы (проба 03.12: хук песочного ребёнка записал
// agentId в ~/.ccfzf/children, вне корней записи песочницы). Блокировка - там же, рядом с журналом.
// Последняя строка по id главная, movedFrom - объединение по всем строкам id. Дописывание и чистка - под
// блокировкой codex-sessions; чистка оставляет последнюю строку каждого id не старше KEEP_MS и пишет файл атомарно.
import {
  closeSync, fchmodSync, openSync, readFileSync, statSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  checkId, ensureDir, isObject, withLock, writeLines,
} from '../store.mjs';
import { text } from './common.mjs';

export const FLAGS_ENV = 'CLAUDE_WT_AGENT_FLAGS';
const FILE = 'codex-sessions.jsonl';
const LOCK = 'codex-sessions';
// Чистка, когда файл больше этого.
const COMPACT_BYTES = 512 * 1024;
const KEEP_MS = 180 * 24 * 3600 * 1000;

export const sessionsFile = (bus) => text(bus.env?.CCFZF_CODEX_SESSIONS_FILE)
  ?? join(text(bus.env?.HOME) ?? homedir(), '.ccfzf', FILE);

// Флаги из переменной: JSON-массив строк, иначе null (флагов не знаем).
export function parseFlags(raw) {
  if (typeof raw !== 'string') return null;
  let v;
  try { v = JSON.parse(raw); } catch { return null; }
  return validFlags(v) ? v : null;
}

export const validFlags = (v) => Array.isArray(v) && v.every((f) => typeof f === 'string');

// Запись журнала или null. id - как у участника шины.
function parseRecord(line) {
  let v;
  try { v = JSON.parse(line); } catch { return null; }
  if (!isObject(v)) return null;
  try { checkId(v.id); } catch { return null; }
  if ('flags' in v && !validFlags(v.flags)) return null;
  return v;
}

function readLines(bus) {
  let raw;
  try { raw = readFileSync(sessionsFile(bus), 'utf8'); } catch { return []; }
  return raw.split('\n');
}

// id -> последняя запись, movedFrom - объединение по всем строкам id (продолжение конца цепочки /clear пишет строку
// без него). Нет файла или его не прочитать - пустая карта; битые строки пропускаются.
export function readCodexSessions(bus, lines = readLines(bus)) {
  const out = new Map();
  const moved = new Map();
  for (const line of lines) {
    if (line === '') continue;
    const rec = parseRecord(line);
    if (rec === null) continue;
    const all = moved.get(rec.id) ?? [];
    for (const old of Array.isArray(rec.movedFrom) ? rec.movedFrom : []) {
      try { checkId(old); } catch { continue; }
      if (!all.includes(old)) all.push(old);
    }
    moved.set(rec.id, all);
    const { movedFrom, ...rest } = rec;
    out.delete(rec.id);
    out.set(rec.id, { ...rest, ...(all.length > 0 ? { movedFrom: [...all] } : {}) });
  }
  return out;
}

function append(bus, line) {
  ensureDir(dirname(sessionsFile(bus)));
  const fd = openSync(sessionsFile(bus), 'a', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, line);
  } finally {
    closeSync(fd);
  }
}

// Под блокировкой: последняя строка каждого id не старше KEEP_MS, в порядке последних записей.
function compact(bus, now) {
  let size;
  try { size = statSync(sessionsFile(bus)).size; } catch { return; }
  if (size <= COMPACT_BYTES) return;
  const keep = [...readCodexSessions(bus).values()].filter((r) => !(Number.isFinite(r.at) && now - r.at > KEEP_MS));
  writeLines(sessionsFile(bus), keep.map((r) => JSON.stringify(r)));
}

// Дописать запись регистрации. flags: массив строк или null (поля не будет). movedFrom: id, которые этот сменил
// (/clear), пустой - поля нет. Бросает при сбое записи.
export async function recordCodexSession(bus, {
  id, name, cwd, flags, spawnId, at, movedFrom = [],
}, { waitMs } = {}) {
  const rec = {
    id,
    name: name ?? null,
    cwd: cwd ?? null,
    ...(flags == null ? {} : { flags }),
    spawnId: spawnId ?? null,
    at,
    ...(movedFrom.length > 0 ? { movedFrom } : {}),
  };
  const line = `${JSON.stringify(rec)}\n`;
  // Блокировка рядом с журналом (<его каталог>/locks/), не в каталоге шины: там её мог бы держать ребёнок.
  await withLock({ ...bus, dir: dirname(sessionsFile(bus)) }, LOCK, () => {
    append(bus, line);
    compact(bus, bus.now());
  }, { waitMs });
}

// Меняем только имя в последней записи. Права запуска из каталога шины брать нельзя.
export async function renameCodexSession(bus, id, name) {
  await withLock({ ...bus, dir: dirname(sessionsFile(bus)) }, LOCK, () => {
    const lines = readLines(bus);
    const record = readCodexSessions(bus, lines).get(id);
    if (!record) throw new Error('Codex launch record missing or unreadable');
    if (record.name === name) return;
    const separator = lines.at(-1) ? '\n' : '';
    append(bus, separator + JSON.stringify({ ...record, name }) + '\n');
  });
}
