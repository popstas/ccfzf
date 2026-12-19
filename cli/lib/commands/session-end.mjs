// claude-wt session end --session-id <uuid>: закрыть сессию по просьбе человека - клавиша w/ц пикера в кадре
// ответов, по ssh, как session compact (решение Стаса 09.12, «1a»; agy и codex - 16.12, «1a»). Без метки head и
// проверки родства: просит сам Стас, не агент. От session close - сверка pid с реестром/шиной, отказ на
// работающую, SIGINT (Claude) или SIGTERM (agy, codex) с ожиданием и уборка после выхода; SIGKILL нет.
// Ответ - одна строка JSON. {ok:true, sessionId, pid, ended:true, waitedMs} - 0; {ok:false, error, why, ...} - 1,
// error: usage, not-running, unknown-session, busy, pid-mismatch, unavailable; timeout - 3. Контракт согласован
// с пикером (.review-keys): not-running для него «уже закрыта».
import {
  closeSync, existsSync, fstatSync, openSync, readdirSync, readlinkSync, readSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { jsonFiles, paths, readJson, UUID } from '../sources.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { AGENTS, agentOf } from '../agents.mjs';
import { exit, legacyPaths, liveAgents } from '../legacy.mjs';
import { dropSide, leaveBus, markClosed, pidMatches, stop } from '../session-signal.mjs';
import { listRollouts, rolloutsDir } from '../codex-rollouts.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { agy, agyDirOf } from '../bus/adapters/agy.mjs';
import { codex } from '../bus/adapters/codex.mjs';
import { readCodexSessions } from '../bus/adapters/codex-sessions.mjs';
import { chainEnd, chainEndIn, getMember, memberRecords } from '../bus/members.mjs';
import { processState, procOf } from '../bus/proc.mjs';

const WAIT_MS = 15000;
const DAY_MS = 86400000;
const CODEX_TAIL = 512 * 1024;
const pad2 = (n) => String(n).padStart(2, '0');
const no = (code, error, why, o = {}) => exit(code, { ok: false, error, ...o, why });

// Транскрипт есть - сессия Claude была, просто закрыта; нет - id чужой или опечатка.
function hasTranscript(p, sessionId) {
  const dir = join(p.home, '.claude', 'projects');
  try { return readdirSync(dir).some((d) => existsSync(join(dir, d, `${sessionId}.jsonl`))); } catch { return false; }
}

// Живой интерактивный процесс agy вне шины: обход /proc по открытому fd .../presence/<sid>.lock.
// Неинтерактивные вызовы (agy -p, подкоманды) отсекает agy.matchProcess; перед возвратом
// повторно сверяем (started, boot), чтобы не вернуть переиспользованный pid.
function findAgyPidInProc(env, sid) {
  const procDir = env.CCFZF_PROC_DIR || '/proc';
  let entries;
  try { entries = readdirSync(procDir); } catch { return null; }
  const suffix = `/presence/${sid}.lock`;
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const proc = procOf(pid, procDir);
    if (!proc) continue;
    const isAgy = proc.comm === 'agy' || basename(proc.argv[0] ?? '') === 'agy';
    if (!isAgy) continue;
    if (agy.matchProcess({ comm: 'agy', argv: proc.argv }) !== 'interactive') continue;
    let fds;
    try { fds = readdirSync(join(procDir, name, 'fd')); } catch { continue; }
    let matched = false;
    for (const fd of fds) {
      let target;
      try { target = readlinkSync(join(procDir, name, 'fd', fd)); } catch { continue; }
      if (target.toLowerCase().endsWith(suffix)) { matched = true; break; }
    }
    if (!matched) continue;
    const again = procOf(pid, procDir);
    if (!again || again.started !== proc.started || again.boot !== proc.boot) continue;
    return pid;
  }
  return null;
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

function findRolloutInDir(dir, suffix) {
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  for (const n of names.sort().reverse()) {
    if (n.startsWith('rollout-') && n.toLowerCase().endsWith(suffix)) return join(dir, n);
  }
  return null;
}

// Поиск rollout-файла codex по id: сначала дата из UUIDv7 со сдвигами 0, -1, +1 день,
// затем при fullScan - обход sessions/YYYY/MM/DD.
function findCodexRollout(env, id, { fullScan = true } = {}) {
  const root = rolloutsDir(env);
  const suffix = `-${id.toLowerCase()}.jsonl`;
  const ts = codex.switchedAt(id);
  if (ts !== null) {
    for (const delta of [0, -1, 1]) {
      const dt = new Date(ts + delta * DAY_MS);
      const dir = join(root, String(dt.getFullYear()), pad2(dt.getMonth() + 1), pad2(dt.getDate()));
      const hit = findRolloutInDir(dir, suffix);
      if (hit) return hit;
    }
  }
  if (!fullScan) return null;
  const all = listRollouts(root);
  for (let i = all.length - 1; i >= 0; i -= 1) {
    if (basename(all[i]).toLowerCase().endsWith(suffix)) return all[i];
  }
  return null;
}

// Хвост rollout-файла codex (до 512 КБ, как codex_tail_facts в ccfzf): последнее событие хода
// task_started без task_complete / turn_aborted означает, что codex сейчас работает.
function isCodexRolloutBusy(env, id) {
  const file = findCodexRollout(env, id);
  if (!file) return false;
  let fd;
  let buf;
  let start = 0;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    if (size <= 0) return false;
    start = Math.max(0, size - CODEX_TAIL);
    const len = size - start;
    buf = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const n = readSync(fd, buf, offset, len - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    buf = buf.subarray(0, offset);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
  let lines = buf.toString('utf8').split('\n');
  if (start > 0) lines = lines.slice(1); // первая строка хвоста могла быть обрезана
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let o;
    try { o = JSON.parse(raw); } catch { continue; }
    if (!o || typeof o !== 'object' || o.type !== 'event_msg') continue;
    const kind = o.payload?.type;
    if (kind === 'task_started') return true;
    if (kind === 'task_complete' || kind === 'turn_aborted') return false;
  }
  return false;
}

// Уборка спутников после выхода agy / codex: свои файлы (sid и targetId после /clear) плюс спутники
// записи ребёнка в childrenDir с этим agent/agentId (включая цепочку movedTo для codex). Сама запись
// children/<spawnId>.json остаётся (она нужна истории пикера).
function dropVendorSide(p, env, tool, sid, targetId) {
  dropSide(p, sid);
  if (targetId !== sid) dropSide(p, targetId);
  let bus = null;
  let members = [];
  let byId = new Map();
  try {
    bus = openBus(env);
    members = memberRecords(bus).members;
    byId = new Map(members.map((m) => [m.id.toLowerCase(), m]));
  } catch { /* при сбое шины всё равно чистим прямое совпадение agentId */ }
  const targetLow = targetId.toLowerCase();
  for (const file of jsonFiles(p.childrenDir)) {
    const child = readJson(join(p.childrenDir, file));
    if (child?.agent !== tool || typeof child.agentId !== 'string' || typeof child.sessionId !== 'string') continue;
    if (file !== `${child.sessionId}.json`) continue;
    const aid = child.agentId.toLowerCase();
    let match = aid === targetLow || aid === sid;
    if (!match && bus && byId.has(aid)) {
      const end = chainEndIn(bus, members, byId.get(aid));
      match = end?.tool === tool && end.id.toLowerCase() === targetLow;
    }
    if (match) dropSide(p, child.sessionId);
  }
}

function hasAgyHistory(env, sid) {
  const dir = agyDirOf(env);
  if (existsSync(join(dir, 'annotations', `${sid}.pbtxt`))) return true;
  if (existsSync(join(dir, 'brain', sid))) return true;
  if (existsSync(join(dir, 'conversations', `${sid}.pb`))) return true;
  const st = readJson(join(paths(env).stateDir, `${sid}.state.json`));
  return st?.source === 'agy';
}

function hasCodexHistory(env, sid, { fullScan = true } = {}) {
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

async function endVendorSession(env, p, sessionId, sid, target) {
  const st = readJson(join(paths(env).stateDir, `${target.id}.state.json`));
  if (st?.state === 'active') no(1, 'busy', 'session is working: not ending it', { sessionId, pid: target.pid });
  if (AGENTS[target.tool].busyFrom === 'state+rollout' && isCodexRolloutBusy(env, target.id)) {
    no(1, 'busy', 'session is working: not ending it', { sessionId, pid: target.pid });
  }

  const waitMs = Number(env.SESSION_END_WAIT_MS) || WAIT_MS; // shortcut: подмена только для тестов
  const t0 = Date.now();
  // SIGTERM: agy и codex штатно закрываются по нему, а обёртки (--kiosk, claude-wt-new) сводят 143 к 0.
  const signal = AGENTS[target.tool].endSignal;
  const { closed } = await stop(target.pid, { wait: waitMs / 1000, signal });
  const waitedMs = Date.now() - t0;
  if (!closed) no(3, 'timeout', `did not exit ${waitMs / 1000} s after ${signal}`, { sessionId, pid: target.pid, waitedMs });
  dropVendorSide(p, env, target.tool, sid, target.id);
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
    if (hasTranscript(p, sessionId) || hasAgyHistory(env, sid) || hasCodexHistory(env, sid)) {
      no(1, 'not-running', 'session is not running: nothing to end', { sessionId });
    }
    no(1, 'unknown-session', 'no such session: no process and no transcript', { sessionId });
  }
  const pid = Number(target.pid);
  if (target.status === 'busy') no(1, 'busy', 'session is working: not ending it', { sessionId, pid });
  if (!pidMatches(p, sessionId, pid)) no(1, 'pid-mismatch', `pid ${pid} does not match the session registry: not signalling`, { sessionId, pid });

  const waitMs = Number(env.SESSION_END_WAIT_MS) || WAIT_MS; // shortcut: подмена только для тестов
  const t0 = Date.now();
  // SIGINT, а не SIGTERM: на него claude выходит с кодом 0, на SIGTERM - со 143, и окно, запущенное
  // без обёртки claude-wt-new (хоткей проекта, resume), висело с «didn't exit cleanly». Работающую
  // SIGINT только прервал бы, но busy отказан выше.
  const signal = AGENTS.claude.endSignal;
  const { closed } = await stop(pid, { wait: waitMs / 1000, signal });
  const waitedMs = Date.now() - t0;
  if (!closed) no(3, 'timeout', `did not exit ${waitMs / 1000} s after ${signal}`, { sessionId, pid, waitedMs });
  dropSide(p, sessionId);
  markClosed(env, p, sessionId, 'human');
  await leaveBus(env, sessionId);
  exit(0, { ok: true, sessionId, pid, ended: true, waitedMs });
}
