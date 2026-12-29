// Журнал очереди и захватов deploy: ~/.ccfzf/stats/deploy-queue.jsonl (CCFZF_DEPLOY_LOG; пустой - выключен).
// Пишет claude-wt deploy, читают stats deploy и stats durations (cli/lib/deploy-queue.mjs). Строка -
// {at, event, target, sessionId, name, ...}: queued {branch, pr, holder}, left {queuedAt, outcome: claimed |
// timeout | interrupted | gone | dead}, refused {holder}, claimed {branch, pr}, released {since, how: released |
// taken | replaced | forced}. История до журнала - backfill: true (cli/scripts/deploy-queue-backfill.mjs).
import { homedir } from 'node:os';
import { join } from 'node:path';
import { appendJsonl } from './journal.mjs';

export const deployLogFile = (env) => env.CCFZF_DEPLOY_LOG ?? join(env.HOME || homedir(), '.ccfzf', 'stats', 'deploy-queue.jsonl');

export const logEvent = (event, target, sessionId, name, at, fields) => ({ at, event, target, sessionId, name: name ?? null, ...fields });

// Держатель в queued и refused: кто это и что выкатывает.
export const logHolder = (h) => (h ? { sessionId: h.sessionId, name: h.name ?? null, branch: h.branch ?? null, pr: h.pr ?? null } : null);

// Предупреждение или undefined. Не бросает: сбой журнала выкатку не ломает.
export async function writeDeployLog(env, rows) {
  const file = deployLogFile(env);
  if (!file || !rows.length) return undefined;
  const r = await appendJsonl(file, rows, { waitMs: 2000 });
  return r.ok ? undefined : r.warning;
}
