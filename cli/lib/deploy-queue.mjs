// Чтение журнала deploy (cli/lib/deploy-log.mjs): ожидания в очередях целей. Общее для stats durations,
// task summary и stats deploy. Ожидание - пара queued/left (по target, sessionId и queuedAt). queued без left:
// ждущий ещё в очереди (до сейчас), убит без уборки (запись есть, процесса нет - до renewed) или строка left
// потерялась (записи в очереди нет - конец неизвестен, ожидание не считается).
import { queuedEntries } from './commands/deploy.mjs';
import { readJsonl } from './decisions.mjs';
import { deployLogFile } from './deploy-log.mjs';

// Очередь cargo, не выкатка: в потерянное время, итог и график не входит.
export const RUST = 'pc-virt:rust';

const ms = (at) => Date.parse(at ?? '');

// { rows, waits: [{ target, sessionId, name, a, b }], warnings }. Не бросает.
export function readDeployQueue(env, { now = Date.now() } = {}) {
  const file = deployLogFile(env);
  const warnings = [];
  let rows = [];
  if (file) {
    try {
      const r = readJsonl(file, 'at');
      rows = r.rows.filter((x) => Number.isFinite(ms(x.at)) && typeof x.target === 'string' && typeof x.sessionId === 'string');
      if (r.bad) warnings.push(`${r.bad} unreadable line${r.bad === 1 ? '' : 's'} skipped in ${file}`);
    } catch (e) {
      warnings.push(`deploy journal unreadable (${file}): ${e.code ?? e.message}`);
    }
  }
  const key = (target, sessionId, since) => `${target}|${sessionId}|${since}`;
  const open = new Map(rows.filter((r) => r.event === 'queued').map((r) => [key(r.target, r.sessionId, r.at), r]));
  const waits = [];
  const add = (r, a, b) => {
    if (Number.isFinite(a) && b > a) waits.push({ target: r.target, sessionId: r.sessionId, name: r.name ?? null, a, b });
  };
  for (const r of rows) {
    if (r.event !== 'left') continue;
    open.delete(key(r.target, r.sessionId, r.queuedAt));
    add(r, ms(r.queuedAt), ms(r.at));
  }
  if (open.size) {
    const entries = new Map(queuedEntries(env).map((e) => [key(e.target, e.sessionId, e.since), e]));
    let unknown = 0;
    for (const [k, r] of open) {
      const e = entries.get(k);
      if (!e) { unknown++; continue; }
      add(r, ms(r.at), e.alive ? now : ms(e.renewed));
    }
    if (unknown) warnings.push(`${unknown} queue wait${unknown === 1 ? '' : 's'} without an end in the deploy journal, not counted`);
  }
  return { rows, waits: waits.sort((x, y) => x.a - y.a), warnings };
}
