#!/usr/bin/env node
// Разовый бэкфилл журнала сна для `claude-wt stats durations`:
//   ~/.local/state/morning-time/sleep.jsonl, строки {"at","event":"on"|"off","backfill":true}.
// Источники:
//   1. пользовательский journal сервиса webhook - настоящие вызовы sleep-on / sleep-off;
//   2. git-история files/morning-time.json вольта (from_utc, in_bed) - ночи раньше journal.
// Берутся только события раньше первой живой (без backfill) строки, поэтому повтор
// запуска не задваивает журнал. --dry-run печатает строки и ничего не пишет.
//
//   node cli/scripts/sleep-backfill.mjs [--dry-run] [--vault <path>] [--file <sleep.jsonl>]
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';

const { values: opt } = parseArgs({ options: {
  'dry-run': { type: 'boolean' },
  vault: { type: 'string', default: join(homedir(), 'projects/text/obsidian/home') },
  file: { type: 'string', default: join(homedir(), '.local/state/morning-time/sleep.jsonl') },
} });

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20 });
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function fromJournal() {
  const out = run('journalctl', ['--user', '-u', 'webhook', '--no-pager', '-q', '-o', 'short-unix']);
  return out.split('\n').flatMap((l) => {
    const m = l.match(/^(\d+)\.\d+ .*\bsleep-(on|off) got matched/);
    return m ? [{ ms: Number(m[1]) * 1000, event: m[2] }] : [];
  });
}

function fromVault(vault) {
  const path = 'files/morning-time.json';
  const hashes = run('git', ['-C', vault, 'log', '--format=%H', '--', path]).split('\n').filter(Boolean);
  return hashes.flatMap((h) => {
    let row;
    try { row = JSON.parse(run('git', ['-C', vault, 'show', `${h}:${path}`])); } catch { return []; }
    const off = Date.parse(row.from_utc);
    const bed = String(row.in_bed ?? '').match(/^(\d+):(\d\d)$/);
    if (!off || !bed) return [];
    const on = off - (Number(bed[1]) * 60 + Number(bed[2])) * 60_000;
    return [{ ms: on, event: 'on' }, { ms: off, event: 'off' }];
  });
}

const old = existsSync(opt.file) ? readFileSync(opt.file, 'utf8').split('\n').filter(Boolean) : [];
const parsed = old.map((l) => { try { return JSON.parse(l); } catch { return null; } });
const live = old.filter((_, i) => parsed[i] && !parsed[i].backfill);
const firstLive = Math.min(Infinity, ...parsed.filter((r) => r && !r.backfill).map((r) => Date.parse(r.at)));

const journal = fromJournal();
const firstJournal = Math.min(Infinity, ...journal.map((e) => e.ms));
const events = [...fromVault(opt.vault).filter((e) => e.ms < firstJournal - 3600_000), ...journal]
  .filter((e) => e.ms < firstLive)
  .sort((a, b) => a.ms - b.ms);

const rows = [...new Set(events.map((e) => JSON.stringify({ at: iso(e.ms), event: e.event, backfill: true })))];

if (opt['dry-run']) {
  console.log(rows.join('\n'));
} else {
  mkdirSync(dirname(opt.file), { recursive: true });
  const tmp = `${opt.file}.tmp`;
  writeFileSync(tmp, [...rows, ...live].map((l) => `${l}\n`).join(''));
  renameSync(tmp, opt.file);
}
console.error(`sleep-backfill: ${rows.length} строк истории, ${live.length} живых${opt['dry-run'] ? ' (dry run)' : ''}`);
