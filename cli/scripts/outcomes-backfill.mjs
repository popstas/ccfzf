#!/usr/bin/env node
// История журналов исходов задач ~/.ccfzf/stats/prs.jsonl и messages.jsonl с 01.12 по транскриптам Claude Code
// (~/.claude/projects/*/<id>.jsonl): созданные `gh pr create` PR и письма head ↔ ребёнок. Строки - в формате хука
// (hooks/outcomes.py) с `backfill: true`; уже записанные ключи (PR - url, письмо - sessionId + toolUseId) не
// дописываются, поэтому повторный прогон добавляет 0. Разбор - cli/lib/outcomes-history.mjs.
//   node cli/scripts/outcomes-backfill.mjs [--since 2026-12-01] [--dry-run] [--projects <dir>] [--children <dir>]
//     [--heads <dir>] [--prs-file <path>] [--messages-file <path>] [--worktrees <path>]
// Печатает `prs added N, messages added M, unresolved K` и строку JSON со сводкой.
import { join } from 'node:path';
import { appendJsonl } from '../lib/journal.mjs';
import { dayStartMs } from '../lib/loki.mjs';
import { buildHistory, listTranscripts } from '../lib/outcomes-history.mjs';
import { dedupe, messageKey, messagesFile, prKey, prsFile, readMessages, readPrs } from '../lib/outcomes-log.mjs';
import { jsonFiles, readJson } from '../lib/sources.mjs';
import { validDate } from '../lib/stats.mjs';

const VALUE = ['--since', '--projects', '--children', '--heads', '--prs-file', '--messages-file', '--worktrees'];

function die(msg) {
  process.stderr.write(`outcomes-backfill: ${msg}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = { since: '2026-12-01', dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (VALUE.includes(a)) {
      if (argv[i + 1] === undefined) die(`${a} needs a value`);
      opts[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[++i];
    } else die(`unknown argument: ${a}`);
  }
  if (!validDate(opts.since)) die(`--since must be YYYY-MM-DD, got: ${opts.since}`);
  return opts;
}

const records = (dir) => jsonFiles(dir).map((f) => readJson(join(dir, f))).filter((r) => r && typeof r.sessionId === 'string');

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = process.env;
  const home = env.HOME;
  if (!home) die('HOME is not set');
  const projects = opts.projects ?? join(home, '.claude', 'projects');
  const children = records(opts.children ?? env.CCFZF_CHILDREN_DIR ?? join(home, '.ccfzf', 'children'));
  const heads = records(opts.heads ?? env.CCFZF_HEADS_DIR ?? join(home, '.ccfzf', 'heads'));
  const recall = readJson(opts.worktrees ?? env.CCFZF_WORKTREES_FILE ?? join(home, '.ccfzf', 'worktrees.json')) ?? {};
  const prsPath = opts.prsFile ?? prsFile(env);
  const msgPath = opts.messagesFile ?? messagesFile(env);
  if (!prsPath || !msgPath) die('a journal path is empty (CCFZF_PRS_LOG / CCFZF_MESSAGES_LOG): nothing to write to');
  // Дни - по Europe/Belgrade, как в отчётах; транскрипт, не менявшийся с начала периода, событий в нём не держит.
  const sinceMs = dayStartMs(opts.since);
  const transcripts = listTranscripts(projects, { sinceMs });
  const h = buildHistory({ transcripts, children, heads, recall, sinceMs });

  const havePrs = new Set(readPrs(prsPath).rows.map(prKey));
  const haveMsgs = new Set(readMessages(msgPath).rows.map(messageKey));
  const newPrs = dedupe(h.prs, prKey).filter((r) => !havePrs.has(prKey(r)));
  const newMsgs = dedupe(h.messages, messageKey).filter((r) => !haveMsgs.has(messageKey(r)));
  const warnings = [...h.warnings];
  if (!opts.dryRun) {
    for (const [file, rows] of [[prsPath, newPrs], [msgPath, newMsgs]]) {
      if (!rows.length) continue;
      const res = await appendJsonl(file, rows);
      if (!res.ok) warnings.push(res.warning);
    }
  }
  const c = h.counts;
  process.stdout.write(`prs added ${newPrs.length}, messages added ${newMsgs.length}, unresolved ${c.unresolved}${opts.dryRun ? ' (dry run)' : ''}\n`);
  process.stdout.write(`${JSON.stringify({
    since: opts.since, dryRun: opts.dryRun, transcripts: transcripts.length, prsFile: prsPath, messagesFile: msgPath,
    found: { prs: c.prs, messages: c.messages }, added: { prs: newPrs.length, messages: newMsgs.length },
    unresolved: c.unresolved, unresolvedBy: c.unresolvedBy, notPair: c.notPair, warnings,
  })}\n`);
  for (const w of warnings) process.stderr.write(`outcomes-backfill: warning: ${w}\n`);
  if (warnings.some((w) => w.startsWith('journal not written'))) process.exitCode = 1;
}

main();
