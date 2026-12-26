// claude-wt session end --session-id <uuid>: закрыть сессию по просьбе человека - клавиша w/ц пикера в кадре
// ответов, по ssh, как session compact (решение Стаса 09.12, «1a»; agy и codex - 16.12, «1a»). Без метки head и
// проверки родства: просит сам Стас, не агент. От session close - сверка pid с реестром/шиной, отказ на
// работающую, SIGINT (Claude) или SIGTERM (agy, codex) с ожиданием и уборка после выхода; SIGKILL нет.
// Ответ - одна строка JSON. {ok:true, sessionId, pid, ended:true, waitedMs} - 0; {ok:false, error, why, ...} - 1,
// error: usage, not-running, unknown-session, unknown-agent, busy, pid-mismatch, unavailable; timeout - 3. Контракт согласован
// с пикером (.review-keys): not-running для него «уже закрыта».
import {
  existsSync, readdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { paths, readJson, UUID } from '../sources.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { AGENTS, agentOf } from '../agents.mjs';
import { agyPresencePid } from '../agy-presence.mjs';
import { exit, legacyPaths, liveAgents } from '../legacy.mjs';
import { dropSide, dropVendorSide, leaveBus, markClosed, memberBusy, pidMatches, stop } from '../session-signal.mjs';
import { findCodexRollout } from '../codex-busy.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { agyDirOf } from '../bus/adapters/agy.mjs';
import { readCodexSessions } from '../bus/adapters/codex-sessions.mjs';
import { chainEnd, getMember } from '../bus/members.mjs';
import { processState } from '../bus/proc.mjs';

const WAIT_MS = 15000;
const no = (code, error, why, o = {}) => exit(code, { ok: false, error, ...o, why });

// Каталог проекта с транскриптом сессии. Есть - сессия Claude была, просто закрыта; undefined - id чужой или опечатка.
export function transcriptDir(home, sid) {
  const root = join(home, '.claude', 'projects');
  try { return readdirSync(root).find((d) => existsSync(join(root, d, `${sid}.jsonl`))); } catch { return undefined; }
}

// Живой интерактивный процесс agy вне шины или null.
function findAgyPidInProc(env, sid) {
  const r = agyPresencePid(sid, { procDir: env.CCFZF_PROC_DIR || '/proc' });
  return typeof r === 'number' ? r : null;
}

// Поиск живой сессии agy/codex до liveAgents(): сначала шина (с обходом цепочки movedTo),
// затем /proc fallback для agy (окна, открытые напрямую мимо claude-wt agent agy).
// Участник claude возвращается как null и идёт в обычную ветку Claude Code.
function findVendorTarget(env, sid) {
  let knownAgy = false;
  try {
    const bus = openBus(env);
    const raw = getMember(bus, sid);
    const member = raw ? chainEnd(bus, raw) : null;
    const kind = agentOf((member ?? raw)?.tool);
    if (kind.key === 'unknown') return { kind: 'unknown-agent', word: kind.word };
    if (AGENTS[member?.tool]?.liveFrom === 'claude-agents') return null;
    if (AGENTS[member?.tool]?.liveFrom === 'bus') {
      const state = processState(member, bus.procOf);
      if (state === 'alive') return { kind: 'live', tool: member.tool, id: member.id, pid: member.pid };
      if (state === 'unknown') return { kind: 'mismatch', tool: member.tool, id: member.id, pid: member.pid };
      if (!AGENTS[member.tool].presenceLock) return { kind: 'not-running', tool: member.tool, id: member.id };
      knownAgy = true;
    } else if (!member && AGENTS[raw?.tool]?.liveFrom === 'bus') {
      if (!AGENTS[raw.tool].presenceLock) return { kind: 'not-running', tool: raw.tool, id: sid };
      knownAgy = true;
    }
  } catch { /* ошибка чтения шины не должна ронять команду */ }

  const agyPid = findAgyPidInProc(env, sid);
  if (agyPid !== null) return { kind: 'live', tool: 'agy', id: sid, pid: agyPid };
  if (knownAgy) return { kind: 'not-running', tool: 'agy', id: sid };
  return null;
}

export function hasAgyHistory(env, sid) {
  const dir = agyDirOf(env);
  if (existsSync(join(dir, 'annotations', `${sid}.pbtxt`))) return true;
  if (existsSync(join(dir, 'brain', sid))) return true;
  if (existsSync(join(dir, 'conversations', `${sid}.pb`))) return true;
  const st = readJson(join(paths(env).stateDir, `${sid}.state.json`));
  return st?.source === 'agy';
}

export function hasCodexHistory(env, sid, { fullScan = true } = {}) {
  try {
    const sessions = readCodexSessions(openBus(env));
    for (const [id, rec] of sessions) {
      if (id.toLowerCase() === sid) return true;
      if (Array.isArray(rec.movedFrom) && rec.movedFrom.some((old) => old.toLowerCase() === sid)) return true;
    }
  } catch { /* журнал нечитаем - пробуем остальные источники */ }
  const st = readJson(join(paths(env).stateDir, `${sid}.state.json`));
  if (st?.source === 'codex' || st?.source === 'codex-choices') return true;
  return Boolean(findCodexRollout(env, sid, { fullScan }));
}

// Сигнал и ожидание выхода; не вышел в срок - отказ timeout. Отдаёт waitedMs.
async function endProcess(env, sessionId, pid, signal) {
  const waitMs = Number(env.SESSION_END_WAIT_MS) || WAIT_MS; // shortcut: подмена только для тестов
  const t0 = Date.now();
  const { closed } = await stop(pid, { wait: waitMs / 1000, signal });
  const waitedMs = Date.now() - t0;
  if (!closed) no(3, 'timeout', `did not exit ${waitMs / 1000} s after ${signal}`, { sessionId, pid, waitedMs });
  return waitedMs;
}

async function endVendorSession(env, p, sessionId, sid, target) {
  if (memberBusy(target.tool, env, target.id) === 'busy') no(1, 'busy', 'session is working: not ending it', { sessionId, pid: target.pid });

  // SIGTERM: agy и codex штатно закрываются по нему, а обёртки (--kiosk, claude-wt-new) сводят 143 к 0.
  const waitedMs = await endProcess(env, sessionId, target.pid, AGENTS[target.tool].endSignal);
  await dropVendorSide(p, env, target.tool, sid, target.id);
  markClosed(env, p, target.id, 'human');
  if (sid !== target.id) markClosed(env, p, sid, 'human');
  await leaveBus(env, target.id);
  exit(0, { ok: true, sessionId, pid: target.pid, ended: true, waitedMs });
}

export default async function sessionEnd(argv, env) {
  const sessionId = parseLegacyArgs(argv).flags['session-id'];
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) no(1, 'usage', 'usage: claude-wt session end --session-id <uuid>');
  const sid = sessionId.toLowerCase();
  const p = legacyPaths(env);

  const vendor = findVendorTarget(env, sid);
  if (vendor?.kind === 'unknown-agent') no(1, 'unknown-agent', `unknown agent: ${vendor.word}`, { sessionId });
  if (vendor?.kind === 'live') await endVendorSession(env, p, sessionId, sid, vendor);
  if (vendor?.kind === 'mismatch') {
    no(1, 'pid-mismatch', `cannot tell whether ${vendor.tool} process ${vendor.pid} is still the same: not signalling`, { sessionId, pid: vendor.pid });
  }
  if (vendor?.kind === 'not-running') no(1, 'not-running', 'session is not running: nothing to end', { sessionId });

  let live;
  try { live = liveAgents(p, env, { pipe: true }); } catch (e) {
    if (hasAgyHistory(env, sid) || hasCodexHistory(env, sid, { fullScan: false })) {
      no(1, 'not-running', 'session is not running: nothing to end', { sessionId });
    }
    no(1, 'unavailable', `claude agents failed: ${String(e.message).split('\n')[0]}`);
  }
  const target = live.find((s) => s.sessionId === sessionId);
  if (!target) {
    if (transcriptDir(p.home, sessionId) || hasAgyHistory(env, sid) || hasCodexHistory(env, sid)) {
      no(1, 'not-running', 'session is not running: nothing to end', { sessionId });
    }
    no(1, 'unknown-session', 'no such session: no process and no transcript', { sessionId });
  }
  const pid = Number(target.pid);
  if (target.status === 'busy') no(1, 'busy', 'session is working: not ending it', { sessionId, pid });
  if (!pidMatches(p, sessionId, pid)) no(1, 'pid-mismatch', `pid ${pid} does not match the session registry: not signalling`, { sessionId, pid });

  // SIGINT, а не SIGTERM: на него claude выходит с кодом 0, на SIGTERM - со 143, и окно, запущенное
  // без обёртки claude-wt-new (хоткей проекта, resume), висело с «didn't exit cleanly». Работающую
  // SIGINT только прервал бы, но busy отказан выше.
  const waitedMs = await endProcess(env, sessionId, pid, AGENTS.claude.endSignal);
  dropSide(p, sessionId);
  markClosed(env, p, sessionId, 'human');
  await leaveBus(env, sessionId);
  exit(0, { ok: true, sessionId, pid, ended: true, waitedMs });
}
