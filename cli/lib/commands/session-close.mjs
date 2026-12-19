import { currentHead } from '../current-head.mjs';
import { inCodex } from '../codex-sessions.mjs';
import { inAgy } from '../agy-sessions.mjs';
import { agentOf } from '../agents.mjs';
// claude-wt session close: закрыть дочернюю сессию этого head — SIGTERM её claude, дождаться выхода.
//   session close --session-id <uuid> [--wait 15] [--force] [--kill]
//     --force  закрыть и занятого ребёнка
//     --kill   SIGKILL, если SIGTERM не помог (только по явной просьбе пользователя)
// Только из head с живой меткой и только своих детей. Запись children остаётся (она нужна
// истории пикера); копии промпта и боковые файлы (<sid>.md, .task.md, .mcp.json, .channels, .fork, .model, .effort,
// .no-advisor, .agent) удаляются.
// Вывод и коды — как у close.mjs скилла session-close: {ok, sessionId, name, closed, adopted, why}; 0 — закрыт, 1 — нет.
// Отказ «не запущен» несёт sideRemoved: стёрты ли спутники (у Claude - только старой своей записи, см. dropStaleSide).
// codex-ребёнок (session spawn --agent codex, в записи agent: codex): Claude Code о нём не знает, процесс - по
// agentId из записи ребёнка через запись участника шины. Вывод {ok, sessionId, name, agent, agentId, closed, busy:
// 'unknown', pid, signal, why}: признака «занят» у codex нет, --force ему не нужен.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { paths, readJson, UUID } from '../sources.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { exit, legacyPaths, liveAgents } from '../legacy.mjs';
import { createdAtMs, ISSUED_NAME_TTL_MS } from './session-spawn.mjs';
import { dropSide, leaveBus, markClosed, pidMatches, registry as readRegistry, stop } from '../session-signal.mjs';

const NOT_HEAD = 'session-close только из head-сессии: вызови /head-session';
const out = (ok, o) => exit(ok ? 0 : 1, { ok, ...o });
const NOT_RUNNING = 'session is not running: nothing to close';

// Claude-ребёнок не запущен: его нет в claude agents и пока он стартует. claude-wt-new читает <sid>.md и прочие
// спутники до записи children/<sid>.json, но <sid>.mcp.json claude читает уже после неё. Поэтому стираем, только
// если запись есть, она этого head (отказ «не запущен» - до проверки «свой ли») и ей больше ISSUED_NAME_TTL_MS:
// время - createdAt записи, без него - mtime. Иначе ничего не трогаем. true - стёрли.
function dropStaleSide(p, sessionId, me) {
  const file = join(p.childrenDir, `${sessionId}.json`);
  const rec = readJson(file);
  if (rec?.headId !== me) return false;
  let at = createdAtMs(rec);
  if (!at) { try { at = statSync(file).mtimeMs; } catch { return false; } }
  if (Date.now() - at <= ISSUED_NAME_TTL_MS) return false;
  dropSide(p, sessionId);
  return true;
}

export default async function sessionClose(argv, env) {
  const args = parseLegacyArgs(argv).flags;
  const p = legacyPaths(env);

  const sessionId = args['session-id'];
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) {
    out(false, { closed: false, why: 'usage: claude-wt session close --session-id <uuid> [--wait 15] [--force] [--kill]' });
  }

  // --- только head с живой меткой, то же правило, что у session spawn; head может быть и ребёнком ---
  const codex = inCodex(env);
  const agy = inAgy(env);
  const busVendor = agy ? 'agy' : codex ? 'codex' : null;
  const me = busVendor ? (await currentHead(env)).headId : env.CLAUDE_CODE_SESSION_ID;
  const registry = () => readRegistry(p);
  if (!me) out(false, { sessionId, closed: false, why: NOT_HEAD, detail: 'CLAUDE_CODE_SESSION_ID missing' });
  const mark = readJson(join(p.headsDir, `${me}.json`));
  if (mark?.sessionId !== me || (busVendor && mark.tool !== busVendor)) out(false, { sessionId, closed: false, why: NOT_HEAD, detail: 'no head mark' });
  if (!busVendor && !registry().some((r) => r.sessionId === me)) out(false, { sessionId, closed: false, why: NOT_HEAD, detail: 'head mark of a session that is not alive' });
  if (sessionId === me) out(false, { sessionId, closed: false, why: 'a head does not close itself' });

  // codex/agy-ребёнок - до liveAgents: среди сессий Claude Code его нет.
  const record = readJson(join(p.childrenDir, `${sessionId}.json`));
  const kind = agentOf(record?.agent);
  if (kind.key === 'unknown') out(false, { sessionId, closed: false, why: `unknown agent: ${kind.word}` });
  if (record?.agent === 'codex') await closeCodex(p, env, args, me, sessionId, record);
  if (record?.agent === 'agy') await closeAgy(p, env, args, me, sessionId, record);

  if (codex) out(false, { sessionId, closed: false, why: 'expected a Codex child launch ID' });
  if (agy) out(false, { sessionId, closed: false, why: 'expected an agy child launch ID' });

  // --- цель: живая, своя, свободная ---
  const live = liveAgents(p, env);
  const target = live.find((s) => s.sessionId === sessionId);
  if (!target) out(false, { sessionId, closed: false, why: NOT_RUNNING, sideRemoved: dropStaleSide(p, sessionId, me) });
  const name = target.name;
  const child = readJson(join(p.childrenDir, `${sessionId}.json`));
  // adopted: сессию взял head adopt, head её не открывал. Его несут все ответы отсюда;
  // отказы выше (не head, не запущена) — до чтения записи, без adopted.
  const adopted = Boolean(child?.adopted);
  const outC = (ok, o) => out(ok, { ...o, adopted });
  if (child?.headId !== me) {
    outC(false, {
      sessionId, name, closed: false,
      why: child ? `not your child (head: ${child.head ?? child.headId})` : 'not a child of any head: the user closes it',
    });
  }
  if (target.status === 'busy' && !args.force) {
    outC(false, { sessionId, name, closed: false, why: 'child is busy (working): ask the user, then --force' });
  }

  const pid = Number(target.pid);
  if (!pidMatches(p, sessionId, pid)) {
    outC(false, { sessionId, name, closed: false, why: `pid ${pid} does not match the session registry: not signalling` });
  }

  const { closed, signal, why } = await stop(pid, args);
  if (!closed) {
    outC(false, { sessionId, name, pid, closed: false, why: `did not exit after ${signal}; SIGKILL only on an explicit request of the user (--kill)` });
  }
  dropSide(p, sessionId);
  markClosed(env, p, sessionId, me);
  await leaveBus(env, sessionId);
  outC(true, { sessionId, name, pid, closed: true, signal, why });
}

// codex-ребёнок: своя запись (headId) - до всего остального; затем участник шины по agentId (конец цепочки movedTo:
// после clear у окна другой id) и его процесс. Сигнал - только доказанно живому процессу участника (тот же pid,
// время запуска и загрузка); не вступил, закрылся или процесс не прочитать - отказ, никого не трогаем.
async function closeCodex(p, env, args, me, sessionId, record) {
  const name = record.name;
  const base = { sessionId, name, agent: 'codex', ...(typeof record.agentId === 'string' && { agentId: record.agentId }) };
  const no = (why, extra = {}) => out(false, { ...base, closed: false, busy: 'unknown', ...extra, why });
  if (record.headId !== me) no(`not your child (head: ${record.head ?? record.headId})`);
  if (typeof record.agentId !== 'string' || record.agentId === '') {
    no('codex has not joined the bus yet: no agentId in its record, nothing to signal');
  }
  let bus;
  let member;
  let state;
  try {
    const { openBus } = await import('../bus/adapters/index.mjs');
    const { currentMember } = await import('../bus/members.mjs');
    const { processState } = await import('../bus/proc.mjs');
    bus = openBus(env);
    member = currentMember(bus, record.agentId);

    state = member?.tool === 'codex' ? processState(member, bus.procOf) : 'gone';
  } catch (e) {
    no(`cannot read the bus member ${record.agentId}: ${e.code ?? e.message}; not signalling`);
  }
  if (member?.id === me) no('a head does not close itself');
  // Запись есть, но процесс её отдал (resume другого треда, startup в том же окне): agentId в записи ребёнка не
  // переписывается (переменная могла протечь), и окна по нему уже не найти.
  if (state === 'gone' && member?.tool === 'codex' && member.pid === null && member.movedTo == null) {
    no(`codex member ${member.id} is no longer served by a process: the window may still be open (it resumed another thread) - the user closes it`);
  }
  // agentId есть - codex вступал в шину, значит, свои спутники уже прочёл: процесса нет - их больше никто не прочтёт.
  if (state === 'gone') {
    dropSide(p, sessionId);
    no(NOT_RUNNING, { sideRemoved: true });
  }
  if (state !== 'alive') no(`cannot tell whether codex process ${member.pid} is still the same: not signalling`);
  const pid = member.pid;
  const { closed, signal, why } = await stop(pid, args);
  if (!closed) no(`did not exit after ${signal}; SIGKILL only on an explicit request of the user (--kill)`, { pid });
  dropSide(p, sessionId);
  await leaveBus(env, member.id);
  out(true, {
    ...base, closed: true, busy: 'unknown', pid, signal, why,
  });
}

async function closeAgy(p, env, args, me, sessionId, record) {
  const name = record.name;
  const base = { sessionId, name, agent: 'agy', ...(typeof record.agentId === 'string' && { agentId: record.agentId }) };
  const no = (why, extra = {}) => out(false, { ...base, closed: false, busy: 'unknown', ...extra, why });
  if (record.headId !== me) no(`not your child (head: ${record.head ?? record.headId})`);
  if (typeof record.agentId !== 'string' || record.agentId === '') {
    no('agy has not joined the bus yet: no agentId in its record, nothing to signal');
  }
  let bus;
  let member;
  let state;
  try {
    const { openBus } = await import('../bus/adapters/index.mjs');
    const { currentMember, visibleName } = await import('../bus/members.mjs');
    const { processState } = await import('../bus/proc.mjs');
    bus = openBus(env);
    member = currentMember(bus, record.agentId);
    const liveName = member ? visibleName(bus, member) : null;
    if (liveName) base.name = liveName;
    state = member?.tool === 'agy' ? processState(member, bus.procOf) : 'gone';
  } catch (e) {
    no(`cannot read the bus member ${record.agentId}: ${e.code ?? e.message}; not signalling`);
  }
  if (member?.id === me) no('a head does not close itself');
  if (state === 'gone' && member?.tool === 'agy' && member.pid === null && member.movedTo == null) {
    no(`agy member ${member.id} is no longer served by a process: the window may still be open - the user closes it`);
  }
  if (state === 'gone') {
    dropSide(p, sessionId);
    no(NOT_RUNNING, { sideRemoved: true });
  }
  if (state !== 'alive') no(`cannot tell whether agy process ${member.pid} is still the same: not signalling`);
  const st = readJson(join(paths(env).stateDir, `${member.id}.state.json`));
  const busy = st?.state === 'active' ? 'busy' : (st?.state ? 'idle' : 'unknown');
  if (busy === 'busy' && !args.force) {
    no('child is busy (working): ask the user, then --force', { busy: 'busy' });
  }
  const pid = member.pid;
  const { closed, signal, why } = await stop(pid, args);
  if (!closed) no(`did not exit after ${signal}; SIGKILL only on an explicit request of the user (--kill)`, { pid, busy });
  dropSide(p, sessionId);
  markClosed(env, p, member.id, me);
  await leaveBus(env, member.id);
  out(true, {
    ...base, closed: true, busy, pid, signal, why,
  });
}

