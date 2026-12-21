// claude-wt stats advisor: сколько раз сессии вызывали advisor и сколько токенов он съел. Источник - транскрипты
// ~/.claude/projects: <проект>/<id>.jsonl и <проект>/<id>/subagents/**.jsonl (роль subagent), своего журнала нет.
//   вызов - итерация type "advisor_message" в message.usage.iterations; server_tool_use без неё - неоплаченная попытка;
//   ответ - message.id. Строк на сообщение несколько и advisor бывает только в поздних - берётся самый длинный список.
//           Один раз на все файлы: форк копирует историю, ответ принадлежит файлу, созданному раньше;
//   раунд - isRound(): промпт или письмо в сессию (в том числе из очереди посреди хода), без служебных записей и без
//           заданий субагентам.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { dayStartMs } from './loki.mjs';
import { EXIT } from './out.mjs';
import { alignTable, groupBy, human } from './report-table.mjs';
import { paths, readChildren, readHeads, readHidden, readJson } from './sources.mjs';
import { projectsOf, rolesOf } from './spend.mjs';
import { inPeriod, localDate, parsePeriod, periodLabel, projectOf, readStats, statsFile } from './stats.mjs';
import { modelShort } from './tree-cost.mjs';

// Служебные записи, по началу текста. Список явный: незнакомое - раунд (вставленный пользователем текст и письма
// шины начинаются с «[» и «<», а письма других сессий помечены isMeta - по ним резать нельзя). agent-message -
// отчёт своего субагента, а не письмо: из очереди он приходит голым, user-записью - в обёртке.
export const SERVICE_PREFIXES = [
  '[Cross-session idle notice]', '[Cross-session delivery notice]', '[Image: original ', '[Usage limit reached;',
  '[Earlier usage-limit notes no longer apply.', '[Your previous response had no visible output',
  '<task-notification>', '<system-reminder', '<local-command-caveat>', '<local-command-stdout>', '<command-name>',
  '<bash-input>', '<bash-stdout>', '(Re-invocation of ', 'Your claude.ai usage limit has reset.', '## Context Usage',
  '<agent-message', 'Another Claude session sent a message:\n<agent-message',
];

const isUserText = (d) => d?.type === 'user' && typeof d.message?.content === 'string';
const blocksText = (blocks) => blocks.find((b) => b?.type === 'text')?.text ?? '';

// Текст записи, которая может быть раундом, иначе null: строковая user-запись; user-запись списком - только промпт с
// картинкой (результат инструмента бывает с картинкой, тело скилла идёт списком без неё); письмо или промпт из очереди.
function messageText(d) {
  if (d?.type === 'user') {
    const content = d.message?.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content) || content.some((b) => b?.type === 'tool_result') || !content.some((b) => b?.type === 'image')) return null;
    return blocksText(content);
  }
  if (d?.type !== 'attachment' || d.attachment?.type !== 'queued_command') return null;
  const { prompt } = d.attachment;
  return typeof prompt === 'string' ? prompt : Array.isArray(prompt) ? blocksText(prompt) : null;
}

export function isRound(d) {
  const text = messageText(d);
  return text != null && !d.isCompactSummary && !SERVICE_PREFIXES.some((p) => text.startsWith(p));
}

// Ключи ролей отчёта. Вызывающие здесь - транскрипты Claude, поэтому роли agy из SPEND_ROLES тут нет.
const ROLE_ORDER = ['head', 'coord', 'executor', 'codex', 'subagent', 'other'];
const TOP_SESSIONS = 20;
const BY = ['day', 'model', 'role', 'session', 'project'];

const gone = (e) => e.code === 'ENOENT' || e.code === 'ENOTDIR';

// Транскрипты с mtime не раньше sinceMs, в порядке создания файлов (нужен дедупу копий истории).
function transcriptFiles(root, sinceMs, fail) {
  const out = [];
  const entries = (dir) => {
    try { return readdirSync(dir); } catch (e) { if (!gone(e)) fail(); return []; }
  };
  const add = (file, sid, sub) => {
    let s;
    try { s = statSync(file); } catch (e) { if (!gone(e)) fail(); return; }
    if (s.mtimeMs >= sinceMs) out.push({ file, sid, sub, born: s.birthtimeMs || s.mtimeMs, mtime: s.mtimeMs });
  };
  const walk = (dir, sid) => {
    for (const name of entries(dir)) {
      if (name.endsWith('.jsonl')) add(join(dir, name), sid, true);
      else walk(join(dir, name), sid); // файл вместо каталога - ENOTDIR, пусто
    }
  };
  for (const proj of entries(root)) {
    for (const name of entries(join(root, proj))) {
      if (name.endsWith('.jsonl')) add(join(root, proj, name), name.slice(0, -'.jsonl'.length), false);
      else walk(join(root, proj, name, 'subagents'), name);
    }
  }
  return out.sort((a, b) => a.born - b.born || a.mtime - b.mtime || a.file.localeCompare(b.file));
}

// Ответы и сообщения в сессии (раунды и строковые user-записи) периода из всех файлов; sessions - имя и cwd сессии.
function readTranscripts(files, period) {
  const replies = new Map();
  const users = [];
  const seenUsers = new Set();
  const sessions = new Map();
  let bad = 0;
  let unreadable = 0;
  for (const { file, sid, sub } of files) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch (e) { if (!gone(e)) unreadable++; continue; }
    if (!sessions.has(sid)) sessions.set(sid, {});
    const session = sessions.get(sid);
    const mine = [];
    let waiting = []; // записи, чья модель - модель следующего ответа
    let lastModel = null;
    let active = false;
    for (const line of text.split('\n')) {
      // Разбор только нужных строк: транскрипты бывают по сотни мегабайт.
      if (!line.includes('"assistant"') && !line.includes('"user"') && !line.includes('"queued_command"') && !line.includes('"custom-title"')) continue;
      let d;
      try { d = JSON.parse(line); } catch { bad++; continue; }
      if (d?.type === 'custom-title') {
        if (!sub && typeof d.customTitle === 'string' && d.customTitle) session.name = d.customTitle;
      } else if (d?.type === 'assistant') {
        const m = d.message;
        if (!m?.id || m.model === '<synthetic>') continue;
        if (typeof d.cwd === 'string' && d.cwd) session[sub ? 'subCwd' : 'cwd'] ??= d.cwd;
        active ||= inPeriod(d.timestamp, period);
        for (const u of waiting) u.model = m.model;
        waiting = [];
        lastModel = m.model;
        const calls = Array.isArray(m.usage?.iterations) ? m.usage.iterations.filter((i) => i?.type === 'advisor_message') : [];
        const seen = replies.get(m.id);
        if (!seen) replies.set(m.id, { sid, sub, at: d.timestamp, model: m.model, calls });
        else if (calls.length > seen.calls.length) seen.calls = calls;
      } else if (!sub && messageText(d) != null) {
        // Копия истории (форк, resume) сохраняет uuid записи.
        if (d.uuid) {
          if (seenUsers.has(d.uuid)) continue;
          seenUsers.add(d.uuid);
        }
        const u = { sid, at: d.timestamp, model: null, round: isRound(d), userRecord: isUserText(d) };
        waiting.push(u);
        mine.push(u);
      }
    }
    for (const u of waiting) u.model = lastModel;
    // Записи сессии, не ответившей в периоде, раундами не считаются.
    if (active) for (const u of mine) if (inPeriod(u.at, period)) users.push(u);
  }
  return { replies: [...replies.values()].filter((r) => inPeriod(r.at, period)), users, sessions, bad, unreadable };
}

function summarize(replies, users) {
  const perSession = new Map();
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const r of replies) {
    perSession.set(r.sid, (perSession.get(r.sid) ?? 0) + r.calls.length);
    calls += r.calls.length;
    for (const c of r.calls) {
      inputTokens += c.input_tokens || 0;
      outputTokens += c.output_tokens || 0;
    }
  }
  const rounds = users.filter((u) => u.round).length;
  const counts = [...perSession.values()];
  return {
    sessions: perSession.size,
    sessionsWithAdvisor: counts.filter((n) => n > 0).length,
    replies: replies.length,
    calls,
    per1k: replies.length ? (calls * 1000) / replies.length : null,
    rounds,
    userRecords: users.filter((u) => u.userRecord).length,
    perRound: rounds ? calls / rounds : null,
    maxPerSession: counts.reduce((a, b) => Math.max(a, b), 0),
    inputTokens,
    outputTokens,
    avgInput: calls ? inputTokens / calls : null,
  };
}

// Вызовы и ответы по ролям; все роли есть всегда, с нулями: читатель строит из них стопку.
const byRoles = (replies) => Object.fromEntries(ROLE_ORDER.map((role) => {
  const own = replies.filter((x) => x.role === role);
  return [role, { calls: own.reduce((n, x) => n + x.calls.length, 0), replies: own.length }];
}));

function groupsBy(by, replies, users) {
  const keyOf = (r) => r[by];
  const u = new Map(groupBy(users, keyOf));
  const r = new Map(groupBy(replies, keyOf));
  const groups = [...new Set([...r.keys(), ...u.keys()])].map((key) => ({
    key, ...summarize(r.get(key) ?? [], u.get(key) ?? []), ...(by === 'day' && { roles: byRoles(r.get(key) ?? []) }),
  }));
  if (by === 'day') return groups.sort((a, b) => a.key.localeCompare(b.key));
  if (by === 'role') return groups.sort((a, b) => ROLE_ORDER.indexOf(a.key) - ROLE_ORDER.indexOf(b.key));
  return groups.sort((a, b) => b.calls - a.calls || a.key.localeCompare(b.key));
}

const mostCommon = (values) => groupBy(values, (v) => v).sort((a, b) => b[1].length - a[1].length)[0]?.[0];

function topSessions(replies, users, { sessions, roleOf, projectFor }) {
  const u = new Map(groupBy(users, (x) => x.sid));
  return groupBy(replies, (x) => x.sid)
    .map(([sid, rs]) => {
      const own = rs.filter((x) => !x.sub);
      return {
        key: sid,
        name: sessions.get(sid)?.name ?? null,
        model: mostCommon((own.length ? own : rs).map((x) => x.model)),
        role: roleOf(sid),
        project: projectFor(sid),
        subagentCalls: rs.filter((x) => x.sub).reduce((n, x) => n + x.calls.length, 0),
        ...summarize(rs, u.get(sid) ?? []),
      };
    })
    .filter((s) => s.calls > 0)
    .sort((a, b) => b.calls - a.calls || b.inputTokens - a.inputTokens || a.key.localeCompare(b.key));
}

const fixed = (x, digits) => (x == null ? '-' : x.toFixed(digits));
const tokens = (x) => (x == null ? '-' : human(x));

function renderGroups(by, groups, total) {
  const head = [by, 'sessions', 'w/adv', 'replies', 'calls', '/1k', '/round', 'max', 'adv in', 'adv out', 'in/call'];
  const cells = (key, s) => [key, s.sessions, s.sessionsWithAdvisor, s.replies, s.calls, fixed(s.per1k, 1), fixed(s.perRound, 2),
    s.maxPerSession, tokens(s.inputTokens), tokens(s.outputTokens), tokens(s.avgInput)];
  return alignTable([head, ...groups.map((g) => cells(g.key, g)), cells('total', total)]);
}

function renderSessions(groups, total) {
  const head = ['name', 'session', 'model', 'role', 'replies', 'calls', 'sub', '/1k', '/round', 'adv in', 'adv out', 'in/call'];
  const cells = (label, s, sub) => [...label, s.replies, s.calls, sub, fixed(s.per1k, 1), fixed(s.perRound, 2),
    tokens(s.inputTokens), tokens(s.outputTokens), tokens(s.avgInput)];
  const shown = groups.slice(0, TOP_SESSIONS);
  const table = alignTable([head, ...shown.map((g) => cells([g.name ?? '?', g.key.slice(0, 8), g.model, g.role], g, g.subagentCalls)),
    cells(['total', '', '', ''], total, groups.reduce((n, g) => n + g.subagentCalls, 0))]);
  return groups.length > shown.length ? `${table}\ntop ${shown.length} of ${groups.length} sessions with advisor calls (all of them: --json)` : table;
}

const shiftDay = (day, days) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
};

export async function advisorReport(args, opts, env, deps = {}) {
  if (args.length) return { code: EXIT.REFUSED, error: `stats advisor takes no arguments, got: ${args.join(' ')}` };
  if (opts.file !== undefined || opts['spawns-extra'] !== undefined) {
    return { code: EXIT.REFUSED, error: 'stats advisor takes no --file or --spawns-extra: it reads the transcripts in ~/.claude/projects' };
  }
  const by = opts.by ?? 'day';
  if (!BY.includes(by)) return { code: EXIT.REFUSED, error: `--by must be day, model, role, session or project, got: ${by}` };
  const asked = parsePeriod(opts);
  if (asked.error) return { code: EXIT.REFUSED, error: asked.error };
  // Без --since - 7 дней, считая последний день периода (сегодня или день перед --until).
  const since = asked.since ?? shiftDay(asked.until ?? shiftDay(localDate(deps.now ?? Date.now()), 1), -7);
  const period = { since, until: asked.until };

  const home = env.HOME || homedir();
  const projectsDir = join(home, '.claude', 'projects');
  const warnings = [];
  let unreadableDirs = 0;
  const files = transcriptFiles(projectsDir, dayStartMs(since), () => { unreadableDirs++; });
  const read = readTranscripts(files, period);
  if (read.bad) warnings.push(`${read.bad} unreadable line${read.bad === 1 ? '' : 's'} skipped in the transcripts`);
  const unreadable = read.unreadable + unreadableDirs;
  if (unreadable) warnings.push(`${unreadable} transcript file${unreadable === 1 ? '' : 's'} or folder${unreadable === 1 ? '' : 's'} unreadable, the counts are partial`);

  // Роли и проекты - как у stats spend; чего журналы не знают, берётся из самого транскрипта.
  const p = paths(env);
  const { rows: spawns } = readStats(statsFile(home));
  const known = rolesOf({ spawns, children: readChildren(p.childrenDir), heads: readHeads(p.headsDir) });
  const journalProject = projectsOf(spawns);
  const recall = readJson(env.CCFZF_WORKTREES_FILE || join(home, '.ccfzf', 'worktrees.json')) ?? {};
  const memo = (fn) => {
    const cache = new Map();
    return (id) => { if (!cache.has(id)) cache.set(id, fn(id)); return cache.get(id); };
  };
  const roleOf = memo((id) => {
    const role = known(id);
    if (role !== 'other') return role;
    const name = read.sessions.get(id)?.name ?? '';
    return name.startsWith('co-') ? 'coord' : name.startsWith('.') ? 'executor' : 'other';
  });
  const projectFor = memo((id) => {
    const s = read.sessions.get(id);
    const cwd = s?.cwd ?? s?.subCwd;
    return journalProject(id) ?? (cwd ? projectOf(cwd, { recall }) : '?');
  });

  // Скрытые по имени сессии (и их субагенты) не считаются.
  let skip = new Set();
  try { skip = readHidden(env, [...read.sessions.keys()]); } catch (e) { warnings.push(`hidden sessions are counted: ${e.message}`); }
  const shown = (r) => !skip.has(r.sid);
  const hidden = new Set([...read.replies, ...read.users].filter((r) => !shown(r)).map((r) => r.sid)).size;

  const enrich = (r) => ({ ...r, day: localDate(r.at), model: modelShort(r.model) || '?', role: r.sub ? 'subagent' : roleOf(r.sid), project: projectFor(r.sid) });
  const replies = read.replies.filter(shown).map(enrich);
  const users = read.users.filter(shown).map(enrich);
  const total = summarize(replies, users);
  const advisorModels = {};
  for (const r of replies) for (const c of r.calls) advisorModels[c.model ?? '?'] = (advisorModels[c.model ?? '?'] ?? 0) + 1;
  const groups = by === 'session' ? topSessions(replies, users, { sessions: read.sessions, roleOf, projectFor }) : groupsBy(by, replies, users);

  const models = Object.entries(advisorModels).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ');
  const head = `${total.calls} advisor call${total.calls === 1 ? '' : 's'} in ${total.sessionsWithAdvisor} of ${total.sessions} sessions${periodLabel(period)}`
    + `; ${human(total.inputTokens)} tokens in, ${human(total.outputTokens)} out${models ? ` (${models})` : ''}`
    + '\nsubagent transcripts are included (role subagent); /round - calls per prompt or message to a session'
    + (hidden ? `\n${hidden} session${hidden === 1 ? ' hidden by name is' : 's hidden by name are'} not counted` : '');
  const table = by === 'session' ? renderSessions(groups, total) : renderGroups(by, groups, total);
  return {
    code: EXIT.OK, warnings, text: replies.length ? `${head}\n${table}` : head,
    projectsDir, since, until: period.until, by, total, advisorModels, groups, hidden,
  };
}
