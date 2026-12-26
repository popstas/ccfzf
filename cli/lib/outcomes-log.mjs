// Журналы исходов задач ~/.ccfzf/stats/prs.jsonl и messages.jsonl: живые строки пишет хук (hooks/outcomes.py),
// историю - cli/scripts/outcomes-backfill.mjs. Здесь - пути и чтение со схлопыванием по ключу на чтении: запись
// O_APPEND не делает «проверил ключ + дописал» атомарным, поэтому дубль возможен и снимается здесь. Ключи: PR -
// url, письмо - sessionId + toolUseId (без toolUseId - fromId + toId + at). Живая строка важнее строки истории.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readJsonl } from './decisions.mjs';

const home = (env) => env.HOME || homedir();
// Пустая переменная - журнал выключен (как у CCFZF_DECISIONS_LOG).
export const prsFile = (env) => env.CCFZF_PRS_LOG ?? join(home(env), '.ccfzf', 'stats', 'prs.jsonl');
export const messagesFile = (env) => env.CCFZF_MESSAGES_LOG ?? join(home(env), '.ccfzf', 'stats', 'messages.jsonl');

export const prKey = (r) => (typeof r.url === 'string' ? r.url.replace(/\/$/, '').toLowerCase() : null);
export const messageKey = (r) => (typeof r.toolUseId === 'string' && r.toolUseId
  ? `${r.sessionId ?? r.fromId}\0${r.toolUseId}`
  : `${r.fromId}\0${r.toId}\0${r.at}`);

export function dedupe(rows, keyOf) {
  const best = new Map(); // перезапись ключа места в Map не меняет: порядок - по первому появлению
  for (const r of rows) {
    const k = keyOf(r);
    if (k == null) continue;
    const prev = best.get(k);
    if (!prev || (prev.backfill && !r.backfill)) best.set(k, r);
  }
  return [...best.values()];
}

const valid = {
  pr: (r) => typeof r.url === 'string' && typeof r.sessionId === 'string',
  msg: (r) => typeof r.fromId === 'string' && typeof r.toId === 'string' && (r.dir === 'up' || r.dir === 'down'),
};

function read(file, kind, keyOf) {
  if (!file) return { rows: [], bad: 0, missing: true, off: true };
  const { rows, bad, missing } = readJsonl(file, 'at');
  const ok = rows.filter(valid[kind]);
  return { rows: dedupe(ok, keyOf), bad: bad + rows.length - ok.length, missing };
}

export const readPrs = (file) => read(file, 'pr', prKey);
export const readMessages = (file) => read(file, 'msg', messageKey);
