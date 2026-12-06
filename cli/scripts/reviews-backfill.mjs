#!/usr/bin/env node
// Разовая история ревью в журнал reviews.jsonl (строки `backfill: true`) по rollout-файлам codex и каталогам
// /tmp/claude-wt-review-*; правила и приоритет источников - cli/lib/review-history.mjs.
//   node cli/scripts/reviews-backfill.mjs [--since 2026-11-25] [--dry-run] [--file <path>] [--sessions <dir>] [--tmp <dir>]
// По умолчанию журнал - ~/.ccfzf/stats/reviews.jsonl (CCFZF_REVIEWS_LOG), rollout - $CODEX_HOME/sessions, /tmp -
// os.tmpdir(). Дубли не пишет: повторный прогон - `added 0`. --dry-run журнал не трогает.
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { rolloutsDir } from '../lib/codex-rollouts.mjs';
import { appendJsonl } from '../lib/journal.mjs';
import { readJsonl } from '../lib/decisions.mjs';
import { buildHistory } from '../lib/review-history.mjs';
import { dedupeReviews, reviewsFile } from '../lib/review-log.mjs';
import { readJson } from '../lib/sources.mjs';

// Вывод в `| head` не должен ронять скрипт после записи журнала.
process.stdout.on('error', (e) => { if (e.code !== 'EPIPE') throw e; });

function die(msg) {
  process.stderr.write(`reviews-backfill: ${msg}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const o = { since: '2026-11-25' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (['--since', '--file', '--sessions', '--tmp'].includes(a)) {
      if (argv[i + 1] === undefined) die(`${a} needs a value`);
      o[a.slice(2)] = argv[++i];
    } else die(`unknown argument: ${a}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.since) || Number.isNaN(Date.parse(`${o.since}T00:00:00`))) die(`--since must be YYYY-MM-DD, got: ${o.since}`);
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const env = process.env;
  const file = o.file ? resolve(o.file) : reviewsFile(env);
  if (!file) die('the reviews journal is off (CCFZF_REVIEWS_LOG is empty): pass --file <path>');
  const home = env.HOME;
  const recall = readJson(env.CCFZF_WORKTREES_FILE || join(home ?? '', '.ccfzf', 'worktrees.json')) ?? {};
  const { rows: raw } = readJsonl(file, 'at');
  const { rows, skipped, sources } = buildHistory({
    existing: dedupeReviews(raw),
    sessionsDir: o.sessions ? resolve(o.sessions) : rolloutsDir(env),
    tmpDir: o.tmp ? resolve(o.tmp) : tmpdir(),
    sinceMs: new Date(`${o.since}T00:00:00`).getTime(),
    recall,
  });
  if (rows.length && !o.dryRun) {
    const w = await appendJsonl(file, rows);
    if (!w.ok) die(w.warning);
  }
  const total = Object.values(skipped).reduce((a, b) => a + b, 0);
  process.stdout.write(`${o.dryRun ? '[dry-run] ' : ''}added ${rows.length}, skipped ${total}\n`);
  process.stdout.write(`${JSON.stringify({ file, since: o.since, dryRun: Boolean(o.dryRun), added: rows.length, skipped, sources, addedByCode: countBy(rows) })}\n`);
}

function countBy(rows) {
  const out = {};
  for (const r of rows) { const k = r.code === null ? 'unconfirmed' : r.reason ? `${r.code}/${r.reason}` : String(r.code); out[k] = (out[k] ?? 0) + 1; }
  return out;
}

main().catch((e) => die(e.stack || e.message));
