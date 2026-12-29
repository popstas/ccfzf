#!/usr/bin/env node
// Разовый бэкфилл журнала очередей выкатки для `claude-wt stats deploy` и `stats durations`:
//   ~/.ccfzf/stats/deploy-queue.jsonl (CCFZF_DEPLOY_LOG), пары queued/left с backfill: true.
// Источник - вызовы `deploy claim --wait` в транскриптах Claude Code (~/.claude/projects) и их вывод: файл
// фоновой задачи или ответ инструмента; файла уже нет - по уведомлению о задаче. Ожидание берётся, только
// если команда вставала в очередь (waited, timedOut, interrupted, sessionGone). Захваты не восстанавливаются.
// Только ожидания, начавшиеся раньше первой живой (без backfill) строки журнала; повтор ничего не добавляет
// (по toolUseId). --dry-run печатает строки и ничего не пишет.
//
//   node cli/scripts/deploy-queue-backfill.mjs [--dry-run] [--file <deploy-queue.jsonl>] [--projects <dir>]
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { readJsonl } from '../lib/decisions.mjs';
import { deployLogFile, logEvent } from '../lib/deploy-log.mjs';
import { deployWaitCall, listTranscripts } from '../lib/durations-parse.mjs';
import { appendJsonl } from '../lib/journal.mjs';

const home = process.env.HOME || homedir();
const { values: opt } = parseArgs({ options: {
  'dry-run': { type: 'boolean' },
  file: { type: 'string', default: deployLogFile(process.env) },
  projects: { type: 'string', default: join(home, '.claude', 'projects') },
} });

const ms = (at) => Date.parse(at ?? '');
const iso = (t) => new Date(t).toISOString();
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => b?.text ?? '').join('\n') : '');

// Транскрипт -> вызовы claim --wait: { id, sid, name, at, result, notice }.
function callsOf(file, sid, calls) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return; }
  if (!text.includes('--wait')) return;
  let name = null;
  const own = new Map();
  for (const line of text.split('\n')) {
    if (!line.includes('--wait') && !line.includes('tool_result') && !line.includes('task-notification') && !line.includes('custom-title')) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (d?.type === 'custom-title') { name = d.customTitle ?? name; continue; }
    const content = d?.message?.content;
    if (d?.type === 'assistant' && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type !== 'tool_use' || b.name !== 'Bash' || !deployWaitCall(b.input?.command) || !Number.isFinite(ms(d.timestamp))) continue;
        const target = /--target[ =]+["']?([\w.-]+:[\w.-]+)/.exec(b.input.command)?.[1] ?? null;
        const c = { id: b.id, sid, name, at: ms(d.timestamp), target, command: b.input.command, result: null, notice: null };
        own.set(b.id, c);
      }
      continue;
    }
    if (d?.type === 'user' && Array.isArray(content)) {
      for (const b of content) {
        const c = b?.type === 'tool_result' ? own.get(b.tool_use_id) : undefined;
        if (c) c.result = { at: ms(d.timestamp), text: textOf(b.content) };
      }
    }
    // Уведомление фоновой задачи: запись очереди, вложение или сообщение; берётся первое.
    const note = d?.type === 'queue-operation' ? textOf(d.content) : d?.type === 'attachment' ? textOf(d.attachment?.prompt) : textOf(content);
    if (!note.includes('<task-notification>')) continue;
    const c = own.get(/<tool-use-id>(.*?)<\/tool-use-id>/.exec(note)?.[1]);
    if (c && !c.notice && Number.isFinite(ms(d.timestamp))) c.notice = { at: ms(d.timestamp), code: /exit code (\d+)/.exec(note)?.[1] ?? null };
  }
  // Копии истории (форк, resume): вызов один, берётся та, где известно больше.
  for (const [id, c] of own) {
    const prev = calls.get(id);
    calls.set(id, prev ? { ...prev, result: prev.result ?? c.result, notice: prev.notice ?? c.notice } : c);
  }
}

// Ответы claude-wt в выводе команды, только те, где она стояла в очереди.
function answersOf(text) {
  return text.split('\n').flatMap((line) => {
    const i = line.indexOf('{"code":');
    if (i < 0) return [];
    let o;
    try { o = JSON.parse(line.slice(i)); } catch { return []; }
    return typeof o?.target === 'string' && (o.waited !== undefined || o.timedOut || o.interrupted || o.sessionGone) ? [o] : [];
  });
}

// Файлы, куда команда перенаправила вывод (`> $L`, `} > $d/x.log`): переменные - из присваиваний в ней же.
function redirects(command) {
  const vars = new Map([...command.matchAll(/(?:^|[\s;])([A-Za-z_]\w*)=([^\s;"'$]+)/g)].map((m) => [m[1], m[2]]));
  return [...new Set([...command.matchAll(/(?<![0-9&>=-])>>?[ \t]*["']?([^\s"';&|<>()]+)/g)]
    .map((m) => m[1].replace(/\$\{?(\w+)\}?/g, (all, v) => vars.get(v) ?? all))
    .filter((f) => f.startsWith('/')))];
}

// Ответ ушёл в такой файл: берётся только захват, случившийся за время этого вызова (файл могли переписать).
function redirected(c, ended) {
  return redirects(c.command).flatMap((f) => {
    try { return statSync(f).isFile() ? answersOf(readFileSync(f, 'utf8')) : []; } catch { return []; }
  }).filter((o) => o.waited !== undefined && ms(o.claim?.since) > c.at && ms(o.claim.since) <= ended + 60000);
}

// Ожидания вызова: [{ target, sessionId, name, branch, pr, a, b, outcome }].
function waitsOf(c) {
  if (!c.result) return [];
  const out = /Output is being written to: (\S+?\.output)/.exec(c.result.text)?.[1];
  let text = c.result.text;
  let mtime = null;
  if (out) {
    try { text = readFileSync(out, 'utf8'); mtime = statSync(out).mtimeMs; } catch { text = null; }
  }
  const base = { sessionId: c.sid, name: c.name, branch: null, pr: null };
  if (text == null) {
    // Файл вывода удалён: цель - из команды, срок - из уведомления. Очередь доказывает только выход по сроку:
    // долгий exit 0 бывает и у `claim --wait && выкатка`, такие вызовы считаются отдельно.
    if (c.notice?.code === '4' && c.target) return [{ ...base, target: c.target, a: c.at, b: c.notice.at, outcome: 'timeout' }];
    if (c.notice?.code === '0' && c.notice.at - c.at >= 60000) unsure.add(c.id);
    return [];
  }
  const ended = c.notice?.at ?? mtime ?? c.result.at;
  const answers = answersOf(text);
  return (answers.length ? answers : redirected(c, ended)).map((o) => {
    if (o.waited !== undefined) {
      const b = ms(o.claim?.since) > c.at ? ms(o.claim.since) : ended;
      return { ...base, sessionId: o.claim?.sessionId ?? c.sid, name: o.claim?.name ?? c.name, branch: o.claim?.branch ?? null, pr: o.claim?.pr ?? null, target: o.target, a: b - o.waited * 1000, b, outcome: 'claimed' };
    }
    const limit = o.timedOut ? Number(/after ([0-9.]+) s/.exec(o.error ?? '')?.[1]) : NaN;
    const b = Number.isFinite(limit) ? c.at + limit * 1000 : ended;
    return { ...base, target: o.target, a: c.at, b, outcome: o.timedOut ? 'timeout' : o.sessionGone ? 'gone' : 'interrupted' };
  });
}

const calls = new Map();
const unsure = new Set();
for (const f of listTranscripts(opt.projects)) callsOf(f.file, f.sid, calls);

const { rows: old } = readJsonl(opt.file, 'at');
const live = old.filter((r) => !r.backfill);
const firstLive = live.reduce((min, r) => Math.min(min, ms(r.at)), Infinity);
const done = new Set(old.filter((r) => r.backfill).map((r) => r.toolUseId));
// Один ответ, прочитанный двумя вызовами (общий файл вывода), - одно ожидание, и в повторном запуске тоже.
const keyOf = (sessionId, target, b) => `${sessionId}|${target}|${b}`;
const written = new Set(old.filter((r) => r.backfill && r.event === 'left').map((r) => keyOf(r.sessionId, r.target, ms(r.at))));
// Та же очередь уже записана живыми строками (ждал уже на новом коде).
const known = (w) => live.some((r) => (r.event === 'queued' || r.event === 'left') && r.sessionId === w.sessionId && r.target === w.target && ms(r.at) >= w.a && ms(r.at) <= w.b);

const waits = [...calls.values()].filter((c) => !done.has(c.id))
  .flatMap((c) => waitsOf(c).map((w) => ({ ...w, toolUseId: c.id })))
  .filter((w) => w.b > w.a && w.a < firstLive && !known(w))
  .sort((x, y) => x.a - y.a)
  .filter((w) => { const k = keyOf(w.sessionId, w.target, w.b); return written.has(k) ? false : written.add(k); });
const rows = waits.flatMap((w) => {
  const extra = { backfill: true, toolUseId: w.toolUseId };
  return [
    logEvent('queued', w.target, w.sessionId, w.name, iso(w.a), { branch: w.branch, pr: w.pr, holder: null, ...extra }),
    logEvent('left', w.target, w.sessionId, w.name, iso(w.b), { queuedAt: iso(w.a), outcome: w.outcome, ...extra }),
  ];
});

if (opt['dry-run']) {
  for (const r of rows) console.log(JSON.stringify(r));
} else if (rows.length) {
  const r = await appendJsonl(opt.file, rows);
  if (!r.ok) { console.error(`deploy-queue-backfill: ${r.warning}`); process.exit(1); }
}
const long = waits.filter((w) => w.b - w.a >= 60000);
const hours = (list) => (list.reduce((n, w) => n + (w.b - w.a), 0) / 3600000).toFixed(1);
console.error(`deploy-queue-backfill: ${calls.size} claim --wait calls, ${waits.length} wait${waits.length === 1 ? '' : 's'} added (${long.length} over a minute), ${hours(waits)} h in queue${opt['dry-run'] ? ' (dry run)' : ''}`);
if (unsure.size) console.error(`  ${unsure.size} call${unsure.size === 1 ? '' : 's'} skipped: output file is gone, a long exit 0 does not show a queue`);
for (const t of [...new Set(waits.map((w) => w.target))].sort()) {
  const own = waits.filter((w) => w.target === t);
  console.error(`  ${t}: ${own.filter((w) => w.b - w.a >= 60000).length} over a minute, ${hours(own)} h`);
}
