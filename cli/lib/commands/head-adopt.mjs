// claude-wt head adopt: взять живые сессии, которые этот head не открывал, в свои дети
// (Стас 2026-11-12): пикер показывает их под head, раскладка группы их берёт, session close может закрыть.
//   head adopt <name|sessionId>...
//   head adopt --release <name|sessionId>...   (только записи adopted:true)
// Пишет ~/.ccfzf/children/<sid>.json как claude-wt-new, плюс adopted:true; перепривязка от другого head
// сохраняет прежнего в prevHeadId/prevHead. Окна не двигаются.
// Вывод и коды — как у head-adopt.mjs скилла head-session: {ok, results:[...]}; 0 — без отказов, 1 — отказ / не head.
import { writeFileSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { AGENTS } from '../agents.mjs';
import { vendorSessions } from '../bus-sessions.mjs';
import { currentHead } from '../current-head.mjs';
import { jsonFiles, readJson, UUID } from '../sources.mjs';
import { ancestors } from '../lineage.mjs';
import { exit, legacyPaths, LegacyExit, liveAgents } from '../legacy.mjs';

const NOT_HEAD = 'head-adopt только из head-сессии: вызови head-mark';
const fail = (error, extra = {}) => exit(1, { ok: false, error, ...extra });
// "@x", как пользователь пишет в /head-session; sessionId сравниваются в нижнем регистре.
const norm = (t) => { const s = t.replace(/^@/, ''); return UUID.test(s) ? s.toLowerCase() : s; };

// Все живые сессии (Claude + шина): для Claude-head сбой `claude agents` — отказ (старый контракт);
// для bus-head сбой шины — отказ, `claude agents` fail-open (в песочнице claude может не быть).
function allLive(p, env, toolRec) {
  const seen = new Set();
  const out = [];
  const add = (list) => {
    for (const s of list) {
      const k = s.sessionId?.toLowerCase();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(s);
    }
  };
  if (toolRec.liveFrom === 'bus') {
    try {
      add(vendorSessions(p, env));
    } catch (e) {
      fail('bus members read failed: nothing adopted or released', { why: String(e.message).trim().slice(0, 300) });
    }
    try { add(liveAgents(p, env, { pipe: true })); } catch { /* без claude доступны сессии шины */ }
    return out;
  }
  try {
    add(liveAgents(p, env, { pipe: true }));
  } catch (e) {
    fail('claude agents --json failed: nothing adopted or released', { why: String(e.stderr || e.message).trim().slice(0, 300) });
  }
  try { add(vendorSessions(p, env)); } catch { /* шина недоступна — остаются сессии Claude */ }
  return out;
}

export default async function headAdopt(argv, env) {
  const p = legacyPaths(env);
  // Не parseLegacyArgs: у скрипта всё, кроме --release, — цели (и слова с `--` тоже).
  const release = argv.includes('--release');
  const targets = argv.filter((a) => a !== '--release');
  if (!targets.length) fail('usage: claude-wt head adopt [--release] <name|sessionId>...');

  // --- только head с живой меткой (Claude, agy, codex) ---
  let head;
  try {
    head = await currentHead(env);
  } catch (e) {
    if (e instanceof LegacyExit) {
      if (String(e.out?.error ?? '').startsWith('unknown agent:')) throw e;
      fail(NOT_HEAD, { why: e.out?.error ?? 'not inside a head session' });
    }
    throw e;
  }
  const me = head.headId;
  const myName = head.name;
  const toolRec = AGENTS[head.tool];
  const mark = readJson(join(p.headsDir, `${me}.json`));
  if (mark?.sessionId !== me || (toolRec.wire && mark.tool !== toolRec.wire)) fail(NOT_HEAD, { why: 'no head mark' });
  if (toolRec.liveFrom === 'claude-agents') {
    const registry = jsonFiles(p.sessionsDir).map((f) => readJson(join(p.sessionsDir, f))).filter(Boolean);
    if (!registry.some((r) => r.sessionId === me)) fail(NOT_HEAD, { why: 'head mark of a session that is not alive' });
  }

  const live = allLive(p, env, toolRec);

  function findLive(raw) {
    const target = norm(raw);
    const hits = live.filter((s) => (UUID.test(target)
      ? s.sessionId.toLowerCase() === target || s.agentId?.toLowerCase() === target
      : s.name === target));
    if (!hits.length) return { why: `no live session ${target}` };
    if (hits.length > 1) return { why: `ambiguous name ${target}: ${hits.length} live sessions, pass sessionId` };
    return { session: hits[0] };
  }

  function writeAtomic(sid, obj) {
    mkdirSync(p.childrenDir, { recursive: true });
    const tmp = join(p.childrenDir, `.${sid}.${process.pid}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(obj)}\n`);
    renameSync(tmp, join(p.childrenDir, `${sid}.json`));
  }

  function adopt(target) {
    const { session: s, why } = findLive(target);
    if (!s) return { target, refused: true, why };
    const isBus = AGENTS[s.kind]?.liveFrom === 'bus';
    const base = {
      target, sessionId: s.sessionId, ...(isBus && { agent: s.kind, agentId: s.agentId }),
      name: s.name, cwd: s.cwd,
    };
    if (s.sessionId === me || s.agentId === me) return { ...base, refused: true, why: 'cannot adopt self' };
    const myAncestors = ancestors(me, p.childrenDir);
    if (myAncestors.includes(s.sessionId) || (s.agentId && myAncestors.includes(s.agentId))) {
      return { ...base, refused: true, why: `cycle: ${s.name} is an ancestor of this head` };
    }
    const prev = readJson(join(p.childrenDir, `${s.sessionId}.json`));
    if (prev?.headId === me) return { ...base, already: true };
    // Прежний head - и в записи, и в ответе.
    const rebound = prev?.headId ? { prevHeadId: prev.headId, prevHead: prev.head ?? null } : {};
    writeAtomic(s.sessionId, {
      sessionId: s.sessionId,
      name: s.name,
      head: myName,
      headId: me,
      cwd: s.cwd,
      createdAt: Math.floor(Date.now() / 1000),
      ...(isBus && { agent: s.kind, agentId: s.agentId }),
      adopted: true,
      ...rebound,
    });
    return { ...base, adopted: true, ...rebound };
  }

  // Запись для --release ищется по sessionId, по живому имени или по имени/agentId в моих записях (сессии может уже не быть).
  function releaseOne(target) {
    const t = norm(target);
    let sid = findLive(t).session?.sessionId;
    if (!sid && UUID.test(t)) {
      if (readJson(join(p.childrenDir, `${t}.json`))) {
        sid = t;
      } else {
        const byAgent = jsonFiles(p.childrenDir)
          .map((f) => readJson(join(p.childrenDir, f)))
          .find((c) => c?.agentId?.toLowerCase() === t);
        sid = byAgent?.sessionId ?? t;
      }
    }
    if (!sid) {
      const mine = jsonFiles(p.childrenDir)
        .map((f) => readJson(join(p.childrenDir, f)))
        .filter((c) => c?.headId === me && c.name === t);
      if (mine.length === 1) sid = mine[0].sessionId;
      else return { target, refused: true, why: mine.length ? `ambiguous name ${target}: pass sessionId` : `no record for ${target}` };
    }
    const c = readJson(join(p.childrenDir, `${sid}.json`));
    const base = { target, sessionId: sid, name: c?.name ?? null, cwd: c?.cwd ?? null };
    if (!c) return { ...base, refused: true, why: `no record for ${target}` };
    if (c.headId !== me) return { ...base, refused: true, why: `not your child (head: ${c.head ?? c.headId ?? '?'})` };
    if (c.adopted !== true) return { ...base, refused: true, why: 'spawned child: release only adopted (Stas 2026-11-12)' };
    rmSync(join(p.childrenDir, `${sid}.json`), { force: true });
    return { ...base, released: true };
  }

  const results = targets.map(release ? releaseOne : adopt);
  const ok = !results.some((r) => r.refused);
  return { code: ok ? 0 : 1, out: { ok, results } };
}
