import { currentHead } from '../current-head.mjs';
import { AGENTS, agentOf, agentOfEnv, inAgy, inCodex, perAgent } from '../agents.mjs';
// claude-wt session close: закрыть дочернюю сессию этого head — SIGTERM её claude, дождаться выхода.
//   session close --session-id <uuid> [--wait 15] [--force] [--kill]
//     --force  закрыть и занятого ребёнка
//     --kill   SIGKILL, если SIGTERM не помог (только по явной просьбе пользователя)
// Только из head с живой меткой и только своих детей. Запись children остаётся (она нужна
// истории пикера); копии промпта и боковые файлы (<sid>.md, .task.md, .mcp.json, .channels, .fork, .model, .effort,
// .no-advisor, .agent) удаляются.
// Вывод и коды — как у close.mjs скилла session-close: {ok, sessionId, name, closed, adopted, why}; 0 — закрыт, 1 — нет.
// Отказ «не запущен» несёт sideRemoved: стёрты ли спутники (у Claude - только старой своей записи, см. dropStaleSide).
//   session close --self [--wait-idle 600] [--wait 15] [--force] [--silent]
//     своя сессия (Claude Code, agy или codex) закрывается сама: метка head не нужна. Сразу ответ {ok, [agent,]
//     sessionId, name, pid, scheduled:true, waitIdle, watcherPid, log} и отвязанный наблюдатель (self-close-watch.mjs):
//     конец хода - SIGINT (Claude) или SIGTERM (agy, codex). Живые дети - отказ со списком, --force - всё равно.
//     --silent  пользователь итог уже прочёл: пометка хода снята, конец хода тихий, сессия отмечена просмотренной,
//               в self-closed.json не пишется. Отказ этих шагов закрытие не отменяет - причина в warnings.
// codex/agy-ребёнок (session spawn --agent, в записи agent): Claude Code о нём не знает, процесс - по agentId из
// записи ребёнка через запись участника шины. Вывод {ok, sessionId, name, agent, agentId, closed, busy:
// 'busy'|'idle'|'unknown', pid, signal, why}; занятого без --force не закрываем.
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { jsonFiles, paths, readJson, UUID } from '../sources.mjs';
import { WATCH } from '../self-close-watch.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { agyPresencePid } from '../agy-presence.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { agyDirOf, readAnnotationTitle } from '../bus/adapters/agy.mjs';
import { currentMember, getMember, visibleName } from '../bus/members.mjs';
import { isFullProc, processState, procOf } from '../bus/proc.mjs';
import { exit, legacyPaths, liveAgents } from '../legacy.mjs';
import { createdAtMs, ISSUED_NAME_TTL_MS } from './session-spawn.mjs';
import { alive, dropSide, leaveBus, markClosed, memberBusy, pidMatches, registry as readRegistry, stop } from '../session-signal.mjs';
import { EXIT } from '../out.mjs';
import { set as waitSet } from './wait.mjs';
import { seen } from './session-mark.mjs';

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
  if (args.silent !== undefined) out(false, { closed: false, why: SELF_USAGE });

  const sessionId = args['session-id'];
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) {
    out(false, { closed: false, why: 'usage: claude-wt session close --session-id <uuid> [--wait 15] [--force] [--kill]' });
  }

  // --- только head с живой меткой, то же правило, что у session spawn; head может быть и ребёнком ---
  const codex = inCodex(env);
  const agy = inAgy(env);
  const busVendor = agy ? 'agy' : codex ? 'codex' : null;
  const me = busVendor ? (await currentHead(env)).headId : env.CLAUDE_CODE_SESSION_ID;
  if (!me) out(false, { sessionId, closed: false, why: NOT_HEAD, detail: 'CLAUDE_CODE_SESSION_ID missing' });
  const mark = readJson(join(p.headsDir, `${me}.json`));
  if (mark?.sessionId !== me || (busVendor && mark.tool !== busVendor)) out(false, { sessionId, closed: false, why: NOT_HEAD, detail: 'no head mark' });
  if (!busVendor && !readRegistry(p).some((r) => r.sessionId === me)) out(false, { sessionId, closed: false, why: NOT_HEAD, detail: 'head mark of a session that is not alive' });
  if (sessionId === me) out(false, { sessionId, closed: false, why: 'a head does not close itself' });

  // codex/agy-ребёнок - до liveAgents: среди сессий Claude Code его нет.
  const record = readJson(join(p.childrenDir, `${sessionId}.json`));
  const kind = agentOf(record?.agent);
  if (kind.key === 'unknown') out(false, { sessionId, closed: false, why: `unknown agent: ${kind.word}` });
  if (kind.liveFrom === 'bus') await closeVendor(kind.key, p, env, args, me, sessionId, record);

  // --- цель: живая, своя, свободная (для Claude-ребёнка любого head) ---
  let live;
  try {
    live = liveAgents(p, env);
  } catch (e) {
    out(false, { sessionId, closed: false, why: `cannot query live Claude sessions: ${String(e.stderr || e.message).trim().slice(0, 200)}` });
  }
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

const SELF_USAGE = 'usage: claude-wt session close --self [--wait-idle 600] [--wait 15] [--force] [--silent]';
const SELF_WAIT_IDLE = 600;
// Только Claude Code: текст между вызовами инструментов он часто не пишет в транскрипт, а последний ответ - всегда.
const SELF_NEXT = 'now write the full result for the user as the last message of this turn: if the turn is marked with '
  + '`claude-wt mark important`, it stays in the Answer window after the session closes. Text written before this call '
  + 'may not have been saved. Do not write that the window will close by itself';
const SELF_NEXT_SILENT = 'end the turn now with one short line and nothing else: no result, no recap, no '
  + '`claude-wt mark important`, no notify. The user has already read the result and does not want this session '
  + 'in the Answer window again';

function callerSelfAgent(env) {
  if (!env.CLAUDE_WT_AGENT && inAgy(env) && inCodex(env)) out(false, { closed: false, why: 'conflicting Codex and Antigravity session identities' });
  return agentOfEnv(env) ?? AGENTS.claude;
}

const SELF_RESOLVERS = perAgent({
  claude: async (env, p) => {
    const me = env[AGENTS.claude.envId];
    if (!UUID.test(me ?? '')) out(false, { closed: false, why: 'CLAUDE_CODE_SESSION_ID missing: --self is for a Claude Code session' });
    // Протухшая запись с тем же id не должна дать ложный отказ: берём ту, что сходится с процессом.
    const mine = readRegistry(p).filter((r) => r.sessionId === me);
    if (!mine.length) out(false, { sessionId: me, closed: false, why: 'this session is not in the session registry: not signalling' });
    const reg = mine.find((r) => pidMatches(p, me, Number(r.pid))) ?? mine[0];
    const pid = Number(reg.pid);
    const name = reg.name ?? null;
    if (!pidMatches(p, me, pid)) out(false, { sessionId: me, name, pid, closed: false, why: `pid ${pid} does not match the session registry: not signalling` });
    return { sessionId: me, targetId: me, name, pid };
  },
  agy: async (env) => {
    const raw = env[AGENTS.agy.envId] ?? '';
    if (!UUID.test(raw)) out(false, { closed: false, why: `${AGENTS.agy.envId} missing: --self needs a valid conversation id` });
    const me = raw.toLowerCase();
    const rootId = env.ANTIGRAVITY_ROOT_CONVERSATION_ID?.trim();
    if (rootId && rootId.toLowerCase() !== me) out(false, { sessionId: me, closed: false, why: 'subagent cannot self-close' });
    let bus;
    let member = null;
    try {
      bus = openBus(env);
      member = getMember(bus, me);
    } catch (e) {
      out(false, { sessionId: me, closed: false, why: `cannot read the bus member ${me}: ${e.code ?? e.message}; not signalling` });
    }
    if (member?.tool === AGENTS.agy.key) {
      const state = processState(member, bus.procOf);
      if (state === 'alive') {
        return {
          sessionId: me, targetId: me, name: visibleName(bus, member),
          pid: member.pid, pidStarted: member.pidStarted, boot: member.boot,
        };
      }
      if (state === 'unknown') {
        out(false, { sessionId: me, pid: member.pid, closed: false, why: `cannot tell whether ${AGENTS.agy.key} process ${member.pid} is still the same: not signalling` });
      }
    }
    const procDir = env.CCFZF_PROC_DIR || '/proc';
    const pid = agyPresencePid(me, { procDir });
    if (pid === 'unreadable') out(false, { sessionId: me, closed: false, why: 'cannot read /proc to verify agy process: not signalling' });
    if (typeof pid === 'number') {
      const proc = procOf(pid, procDir);
      if (!isFullProc(proc)) out(false, { sessionId: me, pid, closed: false, why: `cannot read /proc to verify agy process ${pid}: not signalling` });
      const name = readAnnotationTitle(agyDirOf(env), me) ?? null;
      return { sessionId: me, targetId: me, name, pid, pidStarted: proc.started, boot: proc.boot };
    }
    out(false, { sessionId: me, closed: false, why: 'current agy session is not running: not signalling' });
  },
  codex: async (env) => {
    const me = env[AGENTS.codex.envId] ?? '';
    if (!UUID.test(me)) out(false, { closed: false, why: `${AGENTS.codex.envId} missing: --self needs a valid thread id` });
    let bus;
    let member = null;
    try {
      bus = openBus(env);
      member = currentMember(bus, me);
    } catch (e) {
      out(false, { sessionId: me, closed: false, why: `cannot read the bus member ${me}: ${e.code ?? e.message}; not signalling` });
    }
    if (member?.tool !== AGENTS.codex.key) {
      out(false, { sessionId: me, closed: false, why: 'current codex thread is not a live bus member: not signalling' });
    }
    const state = processState(member, bus.procOf);
    if (state === 'gone') {
      out(false, { sessionId: me, pid: member.pid, closed: false, why: 'current codex thread is not running (or inside sandbox): not signalling' });
    }
    if (state !== 'alive') {
      out(false, { sessionId: me, pid: member.pid, closed: false, why: `cannot tell whether ${AGENTS.codex.key} process ${member.pid} is still the same: not signalling` });
    }
    return {
      sessionId: me, targetId: member.id, name: visibleName(bus, member),
      pid: member.pid, pidStarted: member.pidStarted, boot: member.boot,
    };
  },
});

// Сессия закрывает себя сама: проверки - здесь, сигнал - наблюдателю после конца хода.
async function selfClose(args, env, p) {
  if ('session-id' in args || 'kill' in args || args.self !== true) out(false, { closed: false, why: SELF_USAGE });
  if (args.silent !== undefined && args.silent !== true) out(false, { closed: false, why: SELF_USAGE });
  const silent = args.silent === true;
  const waitIdle = args['wait-idle'] === undefined ? SELF_WAIT_IDLE : Number(args['wait-idle']);
  const wait = args.wait === undefined ? 15 : Number(args.wait);
  if (!(waitIdle > 0) || !(wait > 0)) out(false, { closed: false, why: SELF_USAGE });
  const kind = callerSelfAgent(env);
  if (kind.key === 'unknown') out(false, { closed: false, why: `unknown agent: ${kind.word}` });
  const self = await SELF_RESOLVERS[kind.key](env, p);
  const isVendor = kind.key !== AGENTS.claude.key;
  const agentField = isVendor ? { agent: kind.key } : {};
  const who = { ...agentField, sessionId: self.sessionId, name: self.name, pid: self.pid };
  const children = await liveChildren(p, env, new Set([self.sessionId, self.targetId]));
  if (children.length && !args.force) {
    out(false, { ...who, closed: false, children, why: 'live children: close them first, or --force' });
  }
  const log = join(p.home, '.ccfzf', 'tmp', `self-close-${self.targetId}.log`);
  const payload = {
    agent: kind.key,
    sessionId: self.sessionId,
    targetId: self.targetId,
    name: self.name ?? '',
    pid: self.pid,
    ...(isVendor && { pidStarted: self.pidStarted, boot: self.boot }),
    waitIdle,
    wait,
    ...(silent && { silent, scheduledAt: Math.floor(Date.now() / 1000) }),
  };
  let watcherPid;
  try {
    mkdirSync(dirname(log), { recursive: true });
    const fd = openSync(log, 'a');
    // Своя сессия и stdio без каналов Bash-вызова: иначе вызов ждал бы наблюдателя до конца.
    const child = spawn(process.execPath, [WATCH, JSON.stringify(payload)], {
      detached: true, stdio: ['ignore', fd, fd], env,
    });
    closeSync(fd);
    child.on('error', () => {});
    child.unref();
    watcherPid = child.pid;
  } catch (e) {
    out(false, { ...who, closed: false, why: `cannot start the watcher: ${e.code ?? e.message}` });
  }
  if (!watcherPid) out(false, { ...who, closed: false, why: 'cannot start the watcher' });
  // Только после запуска наблюдателя: отказ выше не должен ничего менять.
  const warnings = silent ? await hush(env, kind, self) : [];
  out(true, {
    ...who,
    scheduled: true, waitIdle, watcherPid, log, ...(children.length && { children }),
    ...(silent && { silent }), ...(warnings.length && { warnings }),
    next: silent ? SELF_NEXT_SILENT : SELF_NEXT,
  });
}

// --silent: пометка этого хода сделала бы его громким; конец хода объявляем тихим; сессию отмечаем просмотренной -
// прежний громкий ход, чьё окно не выходило вперёд, держит живую сессию в очереди Answer (agentLoudUnseen,
// windows11-manager). Возвращает, что не удалось.
async function hush(env, kind, self) {
  // Только свой id: протёкшие чужие увели бы wait на другую сессию (agy) или дали бы отказ (codex).
  const own = { ...env, CLAUDE_WT_AGENT: kind.key };
  for (const a of Object.values(AGENTS)) if (a.key !== kind.key) delete own[a.envId];
  if (kind.key !== AGENTS.claude.key) delete own.CLAUDE_PID;
  const warnings = [];
  const step = async (what, run) => {
    try {
      const r = await run();
      if (r.code !== EXIT.OK) warnings.push(`${what}: ${r.error}`);
      warnings.push(...(r.warnings ?? []).map((w) => `${what}: ${w}`));
    } catch (e) {
      warnings.push(`${what}: ${e.message}`);
    }
  };
  await step('mark.json', () => {
    const { stateDir } = paths(env);
    for (const id of new Set([self.sessionId, self.targetId])) {
      rmSync(join(stateDir, `${id}.mark.json`), { force: true });
    }
    return { code: EXIT.OK };
  });
  await step('wait set', () => waitSet([], { kind: 'external', ask: '-' }, own));
  // `session seen` узнаёт вызывающего только по id Claude и agy - codex отдаём свой проверенный.
  await step('session seen', () => seen([self.targetId], {}, { ...own, [AGENTS.claude.envId]: self.targetId }));
  return warnings;
}

// Живые дети сессии me (один id или пара после /clear codex): Claude - по реестру, codex/agy - по участнику шины.
async function liveChildren(p, env, headIds) {
  const reg = readRegistry(p);
  const kids = [];
  let bus;
  for (const file of jsonFiles(p.childrenDir)) {
    const rec = readJson(join(p.childrenDir, file));
    if (!headIds.has(rec?.headId) || file !== `${rec.sessionId}.json`) continue;
    const kind = agentOf(rec.agent);
    let live = false;
    if (kind.liveFrom === 'bus') {
      if (typeof rec.agentId !== 'string' || rec.agentId === '') continue;
      try {
        bus ??= openBus(env);
        const member = currentMember(bus, rec.agentId);
        // Не прочесть процесс - считаем живым: лучше лишний отказ, чем брошенный ребёнок.
        live = member?.tool === kind.key && processState(member, bus.procOf) !== 'gone';
      } catch { live = true; }
    } else {
      live = reg.some((r) => r.sessionId === rec.sessionId && pidMatches(p, rec.sessionId, Number(r.pid)) && alive(Number(r.pid)));
    }
    if (live) kids.push({ name: rec.name ?? null, sessionId: rec.sessionId, ...(rec.agent && { agent: rec.agent }) });
  }
  return kids;
}

// Что в отказе различается по агенту (остальное - по ключу агента).
const CLOSE_TEXTS = perAgent({
  codex: { resumed: ' (it resumed another thread)' },
  agy: { resumed: '' },
}, (r) => r.liveFrom === 'bus');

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
