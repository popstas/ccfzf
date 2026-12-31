// Rollout codex по id треда и занят ли codex по его хвосту: session end и session close.
import { closeSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { listRollouts, rolloutsDir } from './codex-rollouts.mjs';
import { codex } from './bus/adapters/codex.mjs';

const DAY_MS = 86400000;
const CODEX_TAIL = 512 * 1024;
const pad2 = (n) => String(n).padStart(2, '0');

function findRolloutInDir(dir, suffix) {
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  const hit = names.sort().findLast((n) => n.startsWith('rollout-') && n.toLowerCase().endsWith(suffix));
  return hit ? join(dir, hit) : null;
}

// Поиск rollout-файла codex по id: сначала дата из UUIDv7 со сдвигами 0, -1, +1 день,
// затем при fullScan - обход sessions/YYYY/MM/DD.
export function findCodexRollout(env, id, { fullScan = true } = {}) {
  const root = rolloutsDir(env);
  const suffix = `-${id.toLowerCase()}.jsonl`;
  const ts = codex.switchedAt(id);
  if (ts !== null) {
    for (const delta of [0, -1, 1]) {
      const dt = new Date(ts + delta * DAY_MS);
      const dir = join(root, String(dt.getFullYear()), pad2(dt.getMonth() + 1), pad2(dt.getDate()));
      const hit = findRolloutInDir(dir, suffix);
      if (hit) return hit;
    }
  }
  if (!fullScan) return null;
  return listRollouts(root).findLast((f) => f.toLowerCase().endsWith(suffix)) ?? null;
}

// Границы ходов из хвоста rollout-файла codex (до 512 КБ, как codex_tail_facts в ccfzf), от последней к первой.
const BOUNDARIES = new Set(['task_started', 'task_complete', 'turn_aborted']);
function* turnBoundaries(env, id) {
  const file = findCodexRollout(env, id);
  if (!file) return;
  let fd;
  let buf;
  let start = 0;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    if (size <= 0) return;
    start = Math.max(0, size - CODEX_TAIL);
    const len = size - start;
    buf = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const n = readSync(fd, buf, offset, len - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    buf = buf.subarray(0, offset);
  } catch {
    return;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
  let lines = buf.toString('utf8').split('\n');
  if (start > 0) lines = lines.slice(1); // первая строка хвоста могла быть обрезана
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let o;
    try { o = JSON.parse(raw); } catch { continue; }
    if (!o || typeof o !== 'object' || o.type !== 'event_msg') continue;
    if (BOUNDARIES.has(o.payload?.type)) {
      yield { kind: o.payload.type, turn: o.payload.turn_id, at: Date.parse(o.timestamp) };
    }
  }
  // Начало дальше хвоста: идёт длинный ход.
  if (start > 0) yield { kind: 'task_started' };
}

// Последнее событие хода даёт 'active' (task_started), 'review' (task_complete), 'idle' (turn_aborted) или null.
export function codexRolloutState(env, id) {
  const [last] = turnBoundaries(env, id);
  return { task_started: 'active', task_complete: 'review', turn_aborted: 'idle' }[last?.kind] ?? null;
}

// Кончился ли ход turn: последняя граница - конец его или более позднего хода (id - UUIDv7, растут). Конец
// прежнего хода не считается: хук нового бывает раньше записи о его начале.
export function codexTurnEnded(env, id, turn) {
  const [last] = turnBoundaries(env, id);
  return Boolean(last) && last.kind !== 'task_started' && last.turn >= turn;
}

// Ждёт ли своей очереди сообщение, принятое `codex queue` в момент at: после него не кончился ни один ход.
// После Esc codex держит очередь до ввода человека. Rollout не прочитан - не знаем, null.
export function codexQueuePending(env, id, at) {
  const [last] = turnBoundaries(env, id);
  return last ? last.kind === 'task_started' || last.at <= at : null;
}

export function isCodexRolloutBusy(env, id) {
  return codexRolloutState(env, id) === 'active';
}
