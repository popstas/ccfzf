// Rollout codex по id треда и занят ли codex по его хвосту: session end и session close.
import { closeSync, fstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { basename, join } from 'node:path';
import { listRollouts, rolloutsDir } from './codex-rollouts.mjs';
import { codex } from './bus/adapters/codex.mjs';

const DAY_MS = 86400000;
const CODEX_TAIL = 512 * 1024;
const pad2 = (n) => String(n).padStart(2, '0');

function findRolloutInDir(dir, suffix) {
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  for (const n of names.sort().reverse()) {
    if (n.startsWith('rollout-') && n.toLowerCase().endsWith(suffix)) return join(dir, n);
  }
  return null;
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
  const all = listRollouts(root);
  for (let i = all.length - 1; i >= 0; i -= 1) {
    if (basename(all[i]).toLowerCase().endsWith(suffix)) return all[i];
  }
  return null;
}

// Хвост rollout-файла codex (до 512 КБ, как codex_tail_facts в ccfzf): последнее событие хода
// даёт 'active' (task_started), 'review' (task_complete), 'idle' (turn_aborted) или null.
export function codexRolloutState(env, id) {
  const file = findCodexRollout(env, id);
  if (!file) return null;
  let fd;
  let buf;
  let start = 0;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    if (size <= 0) return null;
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
    return null;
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
    const kind = o.payload?.type;
    if (kind === 'task_started') return 'active';
    if (kind === 'task_complete') return 'review';
    if (kind === 'turn_aborted') return 'idle';
  }
  return null;
}

export function isCodexRolloutBusy(env, id) {
  return codexRolloutState(env, id) === 'active';
}
