import { AGENTS, inAgy, inCodex } from '../agents.mjs';
import { vendorSessions } from '../bus-sessions.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { listMembers, visibleName } from '../bus/members.mjs';
import { processState, procOf } from '../bus/proc.mjs';
// claude-wt session find: живая сессия по sessionId (или имени) и её текущее имя.
//   session find --session-id <uuid> [--timeout 45] [--interval 2]
//   session find --name <name>
//   session find --list [--cwd <path>]
// Место окна (windowHost, monitor, zone, slot) — из ~/.ccfzf/windows/*.json, null, если нет.
// Вывод и коды — как у find.mjs скилла session-find: 0 найдено, 2 нет (после таймаута), 1 ошибка.
import { join } from 'node:path';
import { jsonFiles, readJson } from '../sources.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { legacyPaths, liveAgents } from '../legacy.mjs';

const USAGE = 'usage: claude-wt session find --session-id <uuid> [--timeout 45] | --name <name> | --list [--cwd <path>]';

// Поля, которые есть только в файле реестра процесса (nameSource, formerNames).
function registry(p, pid) {
  const r = readJson(join(p.sessionsDir, `${pid}.json`));
  if (!r) return {};
  return { nameSource: r.nameSource, formerNames: (r.formerNames || []).map((f) => f.name) };
}

// Где стоит окно: демон окон пишет ~/.ccfzf/windows/<host>.json, окна — по sessionId.
// monitor/zone/slot появились с зонами head; в старых файлах их нет — null.
function placement(p, sessionId, agentId) {
  const files = jsonFiles(p.windowsDir);
  let best = null;
  for (const f of files) {
    const o = readJson(join(p.windowsDir, f));
    const w = (agentId && o?.windows?.[agentId]) || o?.windows?.[sessionId];
    if (!w || typeof w !== 'object') continue;
    if (best && (best.generated ?? 0) >= (o.generated ?? 0)) continue;
    best = { generated: o.generated, host: o.host ?? f.replace(/\.json$/, ''), w };
  }
  const v = (k) => (best && Number.isInteger(best.w[k]) ? best.w[k] : null);
  return { windowHost: best?.host ?? null, monitor: v('monitor'), zone: v('zone'), slot: v('slot') };
}

function describe(p, s, all) {
  const dupes = all.filter((x) => x.name === s.name && x.sessionId !== s.sessionId).length;
  return {
    found: true,
    sessionId: s.sessionId,
    name: s.name,
    status: s.status,
    kind: s.kind,
    cwd: s.cwd,
    pid: s.pid,
    ...(s.agentId ? { agentId: s.agentId } : registry(p, s.pid)),
    ...placement(p, s.sessionId, s.agentId),
    duplicateName: dupes > 0,
  };
}


// Запасной список живых Claude-сессий, когда claude agents недоступен (например, из песочницы):
// участники шины с tool=claude + записи реестра ~/.claude/sessions/*.json, проверенные по /proc.
function fallbackClaudeSessions(p, env) {
  const out = [];
  const seen = new Set();
  try {
    const bus = openBus(env);
    for (const m of listMembers(bus)) {
      if (m.tool !== AGENTS.claude.key || m.movedTo || processState(m, bus.procOf) !== 'alive') continue;
      seen.add(m.id);
      out.push({ sessionId: m.id, name: visibleName(bus, m), status: 'alive', kind: 'interactive', cwd: m.cwd, pid: m.pid });
    }
  } catch { /* шина нечитаема */ }
  const procDir = env.CCFZF_PROC_DIR || '/proc';
  for (const f of jsonFiles(p.sessionsDir)) {
    const rec = readJson(join(p.sessionsDir, f));
    if (!rec || typeof rec.sessionId !== 'string' || seen.has(rec.sessionId)) continue;
    if (rec.kind !== undefined && rec.kind !== 'interactive') continue;
    if (!Number.isInteger(rec.pid) || rec.pid <= 0) continue;
    const started = rec.procStart;
    if ((typeof started !== 'string' || started === '') && !(typeof started === 'number' && Number.isFinite(started))) continue;
    let proc;
    try { proc = procOf(rec.pid, procDir); } catch { continue; }
    if (!proc || String(proc.started) !== String(started)) continue;
    seen.add(rec.sessionId);
    out.push({
      sessionId: rec.sessionId,
      name: rec.name ?? null,
      status: rec.status ?? 'alive',
      kind: rec.kind ?? 'interactive',
      cwd: rec.cwd ?? null,
      pid: rec.pid,
    });
  }
  return out;
}

// Кого видит вызывающий. Из codex/agy - участников шины + живые сессии Claude (с fallback без бинарника claude).
// Claude - свои сессии и участников шины; один sessionId - запись Claude. Шину не прочитать - только Claude.
function visible(p, env) {
  if (inAgy(env) || inCodex(env)) {
    const bus = vendorSessions(p, env);
    let claude = [];
    try { claude = liveAgents(p, env); } catch { claude = fallbackClaudeSessions(p, env); }
    const known = new Set(bus.flatMap((s) => [s.sessionId, s.agentId].filter(Boolean)));
    return [...bus, ...claude.filter((s) => !known.has(s.sessionId))];
  }
  const live = liveAgents(p, env);
  let bus = [];
  try { bus = vendorSessions(p, env); } catch { /* шина не читается - её сессий не видно */ }
  const known = new Set(live.map((s) => s.sessionId));
  return [...live, ...bus.filter((s) => !known.has(s.sessionId))];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Дождаться живой сессии по sessionId (или agentId): ответ `session find`, найдена или нет.
export async function waitForSession(env, id, timeoutMs, intervalMs) {
  const p = legacyPaths(env);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const all = visible(p, env);
    const s = all.find((x) => x.sessionId === id || x.agentId === id);
    if (s) return describe(p, s, all);
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(intervalMs, left));
  }
  // Что записали session spawn / claude-wt-new о ребёнке, если что-то записали.
  const c = readJson(join(p.childrenDir, `${id}.json`));
  return {
    found: false,
    sessionId: id,
    waitedSec: timeoutMs / 1000,
    childRecord: c,
    hint: c
      ? 'claude-wt-new recorded the launch, but the session is not live: window closed, agent crashed, or still starting (trust dialog?)'
      : 'no launch record in ~/.ccfzf/children: the request probably never reached the machine where claude-wt-new runs',
  };
}

async function find(argv, env) {
  const args = parseLegacyArgs(argv).flags;
  const p = legacyPaths(env);
  const agents = () => visible(p, env);

  if (args.list) {
    let list = agents();
    if (typeof args.cwd === 'string') list = list.filter((s) => s.cwd === args.cwd);
    return { code: 0, out: list.map((s) => ({ agentId: s.agentId, name: s.name, sessionId: s.sessionId, status: s.status, kind: s.kind, cwd: s.cwd })) };
  }

  if (typeof args.name === 'string') {
    const all = agents();
    const hits = all.filter((s) => s.name === args.name);
    if (!hits.length) return { code: 2, out: { found: false, name: args.name } };
    return { code: 0, out: hits.length === 1 ? describe(p, hits[0], all) : hits.map((h) => describe(p, h, all)) };
  }

  const id = args['session-id'];
  if (typeof id !== 'string') return { code: 1, stderr: USAGE };
  const timeoutMs = Number(args.timeout ?? 45) * 1000;
  const intervalMs = Number(args.interval ?? 2) * 1000;
  const out = await waitForSession(env, id, timeoutMs, intervalMs);
  return { code: out.found ? 0 : 2, out };
}

// Сбой (claude agents упал) — сообщение в stderr и код 1, как у скрипта.
export default async function sessionFind(argv, env) {
  try { return await find(argv, env); } catch (e) { return { code: 1, stderr: e.message }; }
}
