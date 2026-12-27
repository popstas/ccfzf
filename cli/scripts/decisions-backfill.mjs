#!/usr/bin/env node
// Разовый бэкфилл журнала решений по меткам уведомлений бота (~/.ccfzf/bot/ops/*.json): ADR автопилота
// (OP_ID autopilot-<sid8>-<repo>-<NNNN>, state sent) - строкой `by: autopilot, kind: adr`, `backfill: true`.
//   node cli/scripts/decisions-backfill.mjs --out <path> [--ops <dir>] [--dry-run]
// Дописывает в --out; OP_ID, которые там уже есть (записал notify или прошлый бэкфилл), пропускает - повтор
// безопасен. Ответы Стаса не переносятся: stats decisions читает divergence.jsonl напрямую. Счётчики из нот
// не переносятся (решение Стаса 06.12: только машинные источники).
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { botDir } from '../lib/bot/store.mjs';
import { jsonFiles, readJson } from '../lib/sources.mjs';
import { adrOfOp, appendDecisions, decisionRow, readJsonl, readTree } from '../lib/decisions.mjs';

function die(msg) {
  process.stderr.write(`decisions-backfill: ${msg}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' || a === '--ops') {
      if (!argv[i + 1]) die(`${a} needs a value`);
      opts[a.slice(2)] = argv[++i];
    } else if (a === '--dry-run') opts.dryRun = true;
    else die(`unknown argument: ${a}`);
  }
  if (!opts.out) die('--out <path> is required');
  return opts;
}

export function backfillRows({ opsDir, env, known = new Set() }) {
  const tree = readTree(env);
  const rows = [];
  const skipped = { notAdr: 0, notSent: 0, known: 0, bad: 0 };
  for (const f of jsonFiles(opsDir).sort()) {
    const op = f.slice(0, -'.json'.length);
    const adr = adrOfOp(op);
    if (!adr) { skipped.notAdr++; continue; }
    if (known.has(op)) { skipped.known++; continue; }
    const rec = readJson(join(opsDir, f));
    if (!rec || typeof rec.sessionId !== 'string' || !Number.isFinite(rec.at)) { skipped.bad++; continue; }
    if (rec.state !== 'sent') { skipped.notSent++; continue; }
    rows.push(decisionRow(tree, {
      sessionId: rec.sessionId, project: adr.repo, kind: 'adr', n: 1, by: 'autopilot', source: 'backfill',
      at: new Date(rec.at).toISOString(), op, adr: adr.adr, backfill: true,
    }));
  }
  rows.sort((a, b) => a.at.localeCompare(b.at));
  return { rows, skipped };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = process.env;
  const opsDir = opts.ops ?? join(botDir(env), 'ops');
  let known = new Set();
  try {
    known = new Set(readJsonl(opts.out).rows.filter((r) => typeof r.op === 'string').map((r) => r.op));
  } catch (e) {
    if (e.code !== 'ENOENT') die(`cannot read ${opts.out}: ${e.code ?? e.message}`);
  }
  const { rows, skipped } = backfillRows({ opsDir, env, known });
  if (!opts.dryRun && rows.length) {
    const error = appendDecisions(opts.out, rows);
    if (error) die(error);
  }
  process.stdout.write(`${JSON.stringify({ out: opts.out, ops: opsDir, dryRun: opts.dryRun, written: opts.dryRun ? 0 : rows.length, rows: rows.length, skipped })}\n`);
}

// realpath: import.meta.url - настоящий путь, а argv[1] может быть симлинком.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
