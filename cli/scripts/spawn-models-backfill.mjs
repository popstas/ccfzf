#!/usr/bin/env node
// Разовый бэкфилл журнала spawn-models по записям детей (~/.ccfzf/children/*.json) и их транскриптам
// (~/.claude/projects/*/<sessionId>.jsonl). Пишет только в --out, заново; живой журнал не трогает.
//   node cli/scripts/spawn-models-backfill.mjs --out <path> [--since 2026-12-01]
// Правила - спека docs/superpowers/specs/2026-12-04-model-stats-design.md, раздел «Бэкфилл». Коротко:
// привязанные (head adopt) - только с вступлением spawn в транскрипте (ребёнок, переданный другому head);
// записи транскрипта - с вступления spawn (у форка - с последнего вступления форка, выше - копия head);
// модель и effort - первой записи assistant, advisor - первой api-request-shape. Совпадение с умолчанием
// из ~/.claude/settings.json пишется с вопросом (opus?, high?): выбор от умолчания не отличить. Чего не
// узнать - строка не пишется, причина в сводке (skipped).
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createdAtMs } from '../lib/commands/session-spawn.mjs';
import { projectOf, statLine, statsFile } from '../lib/stats.mjs';

const INTRO = 'Ты дочерняя сессия head-сессии';
const FORK_INTRO = 'Ты НЕ head. Ты дочерняя сессия-форк';
const FAMILY = /(opus|sonnet|haiku|fable)/;

function die(msg) {
  process.stderr.write(`spawn-models-backfill: ${msg}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const opts = { since: '2026-12-01' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' || a === '--since') {
      if (argv[i + 1] === undefined) die(`${a} needs a value`);
      opts[a.slice(2)] = argv[++i];
    } else die(`unknown argument: ${a}`);
  }
  if (!opts.out) die('--out <path> is required: the backfill never writes the live journal by itself');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.since) || Number.isNaN(Date.parse(`${opts.since}T00:00:00`))) die(`--since must be YYYY-MM-DD, got: ${opts.since}`);
  return opts;
}

const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return undefined; } };
const family = (m) => FAMILY.exec(String(m ?? ''))?.[1];

function text(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.find((c) => c?.type === 'text')?.text ?? '';
  return '';
}

function transcriptOf(projectsDir, sid) {
  let dirs = [];
  try { dirs = readdirSync(projectsDir); } catch { return undefined; }
  for (const d of dirs) {
    try { return readFileSync(join(projectsDir, d, `${sid}.jsonl`), 'utf8'); } catch {}
  }
  return undefined;
}

// Что транскрипт говорит о запуске: модель, effort, advisor, форк - или причина, почему не сказать.
export function readTranscript(raw) {
  const recs = [];
  for (const line of raw.split('\n')) {
    // Разбирать только нужные записи: транскрипты - мегабайты.
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"') && !line.includes('"type":"api-request-shape"')) continue;
    try { recs.push(JSON.parse(line)); } catch {}
  }
  let anchor = -1;
  let fork = false;
  recs.forEach((r, i) => {
    if (r.type !== 'user') return;
    const t = text(r.message?.content);
    if (t.startsWith(FORK_INTRO)) { anchor = i; fork = true; } else if (t.startsWith(INTRO) && anchor < 0) anchor = i;
  });
  const spawned = anchor >= 0;
  const rest = recs.slice(anchor + 1);
  const asst = rest.find((r) => r.type === 'assistant' && r.message?.model && r.message.model !== '<synthetic>');
  if (!asst) return { spawned, skip: 'no-model' };
  const shape = rest.find((r) => r.type === 'api-request-shape' && Array.isArray(r.shape?.tools));
  if (!shape) return { spawned, skip: 'no-request-shape' };
  return {
    spawned,
    model: asst.message.model,
    effort: typeof asst.effort === 'string' ? asst.effort : null,
    noAdvisor: !shape.shape.tools.some((t) => t?.name === 'advisor'),
    fork,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const home = process.env.HOME;
  if (!home) die('HOME is not set');
  const out = resolve(opts.out);
  if (out === resolve(statsFile(home))) die(`--out is the live journal ${out}: write a test file, check it, then move it by hand`);
  const childrenDir = process.env.CCFZF_CHILDREN_DIR || join(home, '.ccfzf', 'children');
  const projectsDir = join(home, '.claude', 'projects');
  const settings = readJson(join(home, '.claude', 'settings.json')) ?? {};
  const defaultFamily = family(settings.model ?? 'opus');
  const defaultEffort = typeof settings.effortLevel === 'string' ? settings.effortLevel : undefined;
  const recall = readJson(process.env.CCFZF_WORKTREES_FILE || join(home, '.ccfzf', 'worktrees.json')) ?? {};
  const sinceMs = new Date(`${opts.since}T00:00:00`).getTime();

  const skipped = {};
  const skip = (why) => { skipped[why] = (skipped[why] ?? 0) + 1; };
  const rows = [];
  let records = 0;
  let files = [];
  try { files = readdirSync(childrenDir).filter((f) => f.endsWith('.json')); } catch {}
  for (const f of files) {
    records++;
    const rec = readJson(join(childrenDir, f));
    if (!rec || typeof rec.sessionId !== 'string' || typeof rec.cwd !== 'string') { skip('bad-record'); continue; }
    const at = createdAtMs(rec);
    if (!at || at < sinceMs) { skip('before-since'); continue; }
    // Привязанную (head adopt) сессию spawn не открывал - кроме ребёнка, которого передали другому head:
    // у него вступление spawn в транскрипте, а открыл его прежний head (prevHeadId).
    const adopted = Boolean(rec.adopted);
    if (adopted && rec.agent) { skip('adopted'); continue; }
    const base = { at: new Date(at).toISOString(), ok: true, sessionId: rec.sessionId, name: rec.name,
      headId: adopted ? (rec.prevHeadId ?? rec.headId) : rec.headId,
      cwd: rec.cwd, project: projectOf(rec.cwd, { recall }), agent: rec.agent };
    if (rec.agent) { rows.push({ ...statLine(base), backfill: true }); continue; }
    const raw = transcriptOf(projectsDir, rec.sessionId);
    if (raw === undefined) { skip('no-transcript'); continue; }
    const t = readTranscript(raw);
    if (adopted && !t.spawned) { skip('adopted'); continue; }
    if (t.skip) { skip(t.skip); continue; }
    const fam = family(t.model);
    const model = fam ? (fam === defaultFamily ? `${fam}?` : fam) : t.model;
    const effort = t.effort && t.effort === defaultEffort ? `${t.effort}?` : t.effort;
    rows.push({ ...statLine({ ...base, model, effort, noAdvisor: t.noAdvisor, fork: t.fork }), backfill: true });
  }
  rows.sort((a, b) => a.at.localeCompare(b.at));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  process.stdout.write(`${JSON.stringify({ out, since: opts.since, records, written: rows.length, skipped })}\n`);
}

main();
