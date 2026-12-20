import { currentHead } from '../current-head.mjs';
import { AGENTS, agentOf, inAgy, inCodex, perAgent } from '../agents.mjs';
import { isCodexRolloutBusy } from '../codex-busy.mjs';
// claude-wt session close: закрыть дочернюю сессию этого head — SIGTERM её claude, дождаться выхода.
//   session close --session-id <uuid> [--wait 15] [--force] [--kill]
//     --force  закрыть и занятого ребёнка
//     --kill   SIGKILL, если SIGTERM не помог (только по явной просьбе пользователя)
// Только из head с живой меткой и только своих детей. Запись children остаётся (она нужна
// истории пикера); копии промпта и боковые файлы (<sid>.md, .task.md, .mcp.json, .channels, .fork, .model, .effort,
// .no-advisor, .agent) удаляются.
// Вывод и коды — как у close.mjs скилла session-close: {ok, sessionId, name, closed, adopted, why}; 0 — закрыт, 1 — нет.
// Отказ «не запущен» несёт sideRemoved: стёрты ли спутники (у Claude - только старой своей записи, см. dropStaleSide).
//   session close --self [--wait-idle 600] [--wait 15] [--force]
//     своя сессия (CLAUDE_CODE_SESSION_ID) закрывается сама: метка head не нужна. Сразу ответ {ok, sessionId,
//     name, pid, scheduled:true, waitIdle, watcherPid, log} и отвязанный наблюдатель (self-close-watch.mjs):
//     конец хода - SIGINT. Живые дети - отказ со списком, --force - всё равно. codex и agy - пока отказ.
// codex/agy-ребёнок (session spawn --agent, в записи agent): Claude Code о нём не знает, процесс - по agentId из
// записи ребёнка через запись участника шины. Вывод {ok, sessionId, name, agent, agentId, closed, busy:
// 'busy'|'idle'|'unknown', pid, signal, why}; занятого без --force не закрываем.
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { jsonFiles, paths, readJson, UUID } from '../sources.mjs';
import { WATCH } from '../self-close-watch.mjs';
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
  if (args.self) await selfClose(args, env, p);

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
  if (kind.liveFrom === 'bus') await closeVendor(kind.key, p, env, args, me, sessionId, record);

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

const SELF_USAGE = 'usage: claude-wt session close --self [--wait-idle 600] [--wait 15] [--force]';
const SELF_WAIT_IDLE = 600;

// Сессия закрывает себя сама: проверки - здесь, сигнал - наблюдателю после конца хода.
async function selfClose(args, env, p) {
  if ('session-id' in args || 'kill' in args || args.self !== true) out(false, { closed: false, why: SELF_USAGE });
  const waitIdle = args['wait-idle'] === undefined ? SELF_WAIT_IDLE : Number(args['wait-idle']);
  const wait = args.wait === undefined ? 15 : Number(args.wait);
  if (!(waitIdle > 0) || !(wait > 0)) out(false, { closed: false, why: SELF_USAGE });
  // Раньше CLAUDE_CODE_SESSION_ID: переменная может протечь в окружение codex или agy.
  const vendor = inAgy(env) ? 'agy' : inCodex(env) ? 'codex' : null;
  if (vendor) out(false, { closed: false, why: `self-close is not supported for ${vendor} yet` });
  const me = env.CLAUDE_CODE_SESSION_ID;
  if (!UUID.test(me ?? '')) out(false, { closed: false, why: 'CLAUDE_CODE_SESSION_ID missing: --self is for a Claude Code session' });
  // Протухшая запись с тем же id не должна дать ложный отказ: берём ту, что сходится с процессом.
  const mine = readRegistry(p).filter((r) => r.sessionId === me);
  if (!mine.length) out(false, { sessionId: me, closed: false, why: 'this session is not in the session registry: not signalling' });
  const reg = mine.find((r) => pidMatches(p, me, Number(r.pid))) ?? mine[0];
  const pid = Number(reg.pid);
  const name = reg.name ?? null;
  if (!pidMatches(p, me, pid)) out(false, { sessionId: me, name, pid, closed: false, why: `pid ${pid} does not match the session registry: not signalling` });
  const children = await liveChildren(p, env, me);
  if (children.length && !args.force) {
    out(false, { sessionId: me, name, pid, closed: false, children, why: 'live children: close them first, or --force' });
  }
  const log = join(p.home, '.ccfzf', 'tmp', `self-close-${me}.log`);
  let watcherPid;
  try {
    mkdirSync(dirname(log), { recursive: true });
    const fd = openSync(log, 'a');
    // Своя сессия и stdio без каналов Bash-вызова: иначе вызов ждал бы наблюдателя до конца.
    const child = spawn(process.execPath, [WATCH, JSON.stringify({ sessionId: me, pid, waitIdle, wait })], {
      detached: true, stdio: ['ignore', fd, fd], env,
    });
    closeSync(fd);
    child.on('error', () => {});
    child.unref();
    watcherPid = child.pid;
  } catch (e) {
    out(false, { sessionId: me, name, pid, closed: false, why: `cannot start the watcher: ${e.code ?? e.message}` });
  }
  if (!watcherPid) out(false, { sessionId: me, name, pid, closed: false, why: 'cannot start the watcher' });
  out(true, { sessionId: me, name, pid, scheduled: true, waitIdle, watcherPid, log, ...(children.length && { children }) });
}

// Живые дети сессии me: Claude - по реестру (тот же pid и время запуска), codex/agy - по участнику шины.
async function liveChildren(p, env, me) {
  const reg = readRegistry(p);
  const kids = [];
  let bus;
  for (const file of jsonFiles(p.childrenDir)) {
    const rec = readJson(join(p.childrenDir, file));
    if (rec?.headId !== me || file !== `${rec.sessionId}.json`) continue;
    const kind = agentOf(rec.agent);
    let live = false;
    if (kind.liveFrom === 'bus') {
      if (typeof rec.agentId !== 'string' || rec.agentId === '') continue;
      try {
        const { openBus } = await import('../bus/adapters/index.mjs');
        const { currentMember } = await import('../bus/members.mjs');
        const { processState } = await import('../bus/proc.mjs');
        bus ??= openBus(env);
        const member = currentMember(bus, rec.agentId);
        // Не прочесть процесс - считаем живым: лучше лишний отказ, чем брошенный ребёнок.
        live = member?.tool === kind.key && processState(member, bus.procOf) !== 'gone';
      } catch { live = true; }
    } else {
      live = reg.some((r) => r.sessionId === rec.sessionId && pidMatches(p, rec.sessionId, Number(r.pid)) && isAlive(Number(r.pid)));
    }
    if (live) kids.push({ name: rec.name ?? null, sessionId: rec.sessionId, ...(rec.agent && { agent: rec.agent }) });
  }
  return kids;
}
const isAlive = (x) => { try { process.kill(x, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// Что в отказе различается по агенту (остальное - по ключу агента).
const CLOSE_TEXTS = perAgent({
  codex: { resumed: ' (it resumed another thread)' },
  agy: { resumed: '' },
}, (r) => r.liveFrom === 'bus');

// Занят ли участник: state.json в ходу, у codex - ещё и хвост rollout (хуки codex пишут не всегда).
function memberBusy(kind, env, id) {
  const st = readJson(join(paths(env).stateDir, `${id}.state.json`));
  if (st?.state === 'active') return 'busy';
  if (AGENTS[kind].busyFrom === 'state+rollout' && isCodexRolloutBusy(env, id)) return 'busy';
  return st?.state ? 'idle' : 'unknown';
}

// codex/agy-ребёнок: своя запись (headId) - до всего остального; затем участник шины по agentId (конец цепочки
// movedTo: после clear у окна другой id) и его процесс. Сигнал - только доказанно живому процессу участника (тот
// же pid, время запуска и загрузка); не вступил, закрылся или процесс не прочитать - отказ, никого не трогаем.
async function closeVendor(kind, p, env, args, me, sessionId, record) {
  const base = { sessionId, name: record.name, agent: kind, ...(typeof record.agentId === 'string' && { agentId: record.agentId }) };
  const no = (why, extra = {}) => out(false, { ...base, closed: false, busy: 'unknown', ...extra, why });
  if (record.headId !== me) no(`not your child (head: ${record.head ?? record.headId})`);
  if (typeof record.agentId !== 'string' || record.agentId === '') {
    no(`${kind} has not joined the bus yet: no agentId in its record, nothing to signal`);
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
    state = member?.tool === kind ? processState(member, bus.procOf) : 'gone';
  } catch (e) {
    no(`cannot read the bus member ${record.agentId}: ${e.code ?? e.message}; not signalling`);
  }
  if (member?.id === me) no('a head does not close itself');
  // Запись есть, но процесс её отдал (resume другого треда, startup в том же окне): agentId в записи ребёнка не
  // переписывается (переменная могла протечь), и окна по нему уже не найти.
  if (state === 'gone' && member?.tool === kind && member.pid === null && member.movedTo == null) {
    no(`${kind} member ${member.id} is no longer served by a process: the window may still be open${CLOSE_TEXTS[kind].resumed} - the user closes it`);
  }
  // agentId есть - агент вступал в шину, значит, свои спутники уже прочёл: процесса нет - их больше никто не прочтёт.
  if (state === 'gone') {
    dropSide(p, sessionId);
    no(NOT_RUNNING, { sideRemoved: true });
  }
  if (state !== 'alive') no(`cannot tell whether ${kind} process ${member.pid} is still the same: not signalling`);
  const busy = memberBusy(kind, env, member.id);
  if (busy === 'busy' && !args.force) no('child is busy (working): ask the user, then --force', { busy });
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
