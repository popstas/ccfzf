// claude-wt stats models: отчёт по журналу запусков детей ~/.ccfzf/stats/spawn-models.jsonl - доля запусков
// исполнителей с --model и --no-advisor, модели, --effort; coord и codex отдельно. Спека:
// docs/superpowers/specs/2026-12-04-model-stats-design.md.
import { homedir } from 'node:os';
import { EXIT } from '../out.mjs';
import { localDate, readStats, statsFile, summarize } from '../stats.mjs';

const BY = { day: (r) => localDate(r.at), project: (r) => r.project ?? '?' };
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function validDate(s) {
  const m = DATE.exec(s ?? '');
  if (!m) return false;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]);
}

const pct = (x) => (x == null ? '' : `${Math.round(x * 100)}%`);
const list = (o) => Object.entries(o).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${k} ${n}`).join(', ');

function overview(s, head) {
  const chosenModels = Object.fromEntries(Object.entries(s.models).filter(([k]) => k !== 'default' && !k.endsWith('?')));
  const unsure = Object.fromEntries(Object.entries(s.models).filter(([k]) => k.endsWith('?')));
  const effortChosen = Object.fromEntries(Object.entries(s.effort).filter(([k]) => !k.endsWith('?')));
  const effortUnsure = Object.fromEntries(Object.entries(s.effort).filter(([k]) => k.endsWith('?')));
  const line = (label, n, rest = '') => `${label.padEnd(16)}${String(n).padStart(4)}${rest ? `  ${rest}` : ''}`.trimEnd();
  const out = [head, line('executors', s.executors)];
  out.push(line('  with --model', s.withModel, `${pct(s.withModelShare).padStart(4)}  ${list(chosenModels)}`));
  out.push(line('  default', s.models.default ?? 0));
  for (const [k, n] of Object.entries(unsure)) out.push(line(`  ${k}`, n, '      backfill: chosen or default, cannot tell'));
  out.push(line('  --no-advisor', s.noAdvisor, pct(s.noAdvisorShare).padStart(4)));
  out.push(line('  --effort', s.withEffort, `${pct(s.executors ? s.withEffort / s.executors : null).padStart(4)}  ${list(effortChosen)}`));
  for (const [k, n] of Object.entries(effortUnsure)) out.push(line(`  effort ${k}`, n, '      backfill: chosen or default, cannot tell'));
  out.push(line('coord', s.coord, list(s.coordModels)));
  out.push(line('codex', s.codex));
  if (s.unknown) out.push(line('unknown outcome', s.unknown));
  if (s.backfill) out.push(line('backfill', s.backfill));
  return out.join('\n');
}

function table(groups, total, by) {
  const head = [by, 'exec', '--model', '%', 'no-adv', '%', 'effort', 'coord', 'codex', 'models'];
  const cells = (key, s) => [key, s.executors, s.withModel, pct(s.withModelShare), s.noAdvisor, pct(s.noAdvisorShare),
    s.withEffort, s.coord, s.codex, list(s.models)].map(String);
  const rows = [head, ...groups.map((g) => cells(g.key, g)), cells('total', total)];
  const width = head.map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((c, i) => {
    if (i === r.length - 1) return c;
    return i === 0 ? c.padEnd(width[i]) : c.padStart(width[i]);
  }).join('  ').trimEnd()).join('\n');
}

export async function models(args, opts, env) {
  if (args.length) return { code: EXIT.REFUSED, error: `stats models takes no arguments, got: ${args.join(' ')}` };
  const since = opts.since;
  if (since !== undefined && !validDate(since)) return { code: EXIT.REFUSED, error: `--since must be a date YYYY-MM-DD, got: ${since}` };
  const by = opts.by;
  if (by !== undefined && !Object.hasOwn(BY, by)) return { code: EXIT.REFUSED, error: `--by must be day or project, got: ${by}` };
  const file = opts.file ?? statsFile(env.HOME || homedir());
  const { rows: all, bad, missing } = readStats(file);
  const rows = since ? all.filter((r) => localDate(r.at) >= since) : all;
  const warnings = [];
  if (missing) warnings.push(`no journal yet: ${file}`);
  if (bad) warnings.push(`${bad} unreadable line${bad === 1 ? '' : 's'} skipped in ${file}`);
  const total = summarize(rows);
  const groups = [];
  if (by) {
    const keyOf = BY[by];
    const buckets = new Map();
    for (const r of rows) {
      const k = keyOf(r);
      if (!buckets.has(k)) buckets.set(k, []);
      buckets.get(k).push(r);
    }
    for (const k of [...buckets.keys()].sort()) groups.push({ key: k, ...summarize(buckets.get(k)) });
  }
  const head = `${file}: ${total.launches} launches${since ? ` since ${since}` : ''}`;
  const text = by ? `${head}\n${table(groups, total, by)}` : overview(total, head);
  return { code: EXIT.OK, warnings, text, file, since: since ?? null, by: by ?? null, total, groups };
}
