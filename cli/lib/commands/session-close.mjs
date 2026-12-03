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
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJson } from '../sources.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { exit, legacyPaths, liveAgents } from '../legacy.mjs';
import { createdAtMs, ISSUED_NAME_TTL_MS } from './session-spawn.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_HEAD = 'session-close только из head-сессии: вызови /head-session';
const out = (ok, o) => exit(ok ? 0 : 1, { ok, ...o });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SIDE = ['md', 'task.md', 'mcp.json', 'channels', 'fork', 'model', 'effort', 'no-advisor', 'agent'];
const NOT_RUNNING = 'session is not running: nothing to close';

const alive = (x) => { try { process.kill(x, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
async function waitExit(pid, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (!alive(pid)) return true; await sleep(300); }
  return !alive(pid);
}
// SIGTERM, ждать --wait; SIGKILL только по --kill. {closed, signal, why}.
// ESRCH - процесс вышел между проверкой pid и сигналом: это закрытие, а не сбой (без try/catch ошибка
// пробрасывалась мимо ответа). Прочие ошибки сигнала - как раньше.
const exited = (e) => { if (e?.code !== 'ESRCH') throw e; };
async function stop(pid, args) {
  try { process.kill(pid, 'SIGTERM'); } catch (e) {
    exited(e);
    return { closed: true, signal: 'SIGTERM', why: 'already exited: no process to signal' };
  }
  let closed = await waitExit(pid, Number(args.wait ?? 15) * 1000);
  let signal = 'SIGTERM';
  if (!closed && args.kill) {
    try { process.kill(pid, 'SIGKILL'); } catch (e) {
      exited(e); // вышел сам после SIGTERM, до SIGKILL
      return { closed: true, signal, why: 'exited on SIGTERM' };
    }
    // окно остаётся открытым с кодом 137
    signal = 'SIGKILL';
    closed = await waitExit(pid, 5000);
  }
  return { closed, signal, why: signal === 'SIGKILL' ? 'killed: the window stays open with code 137' : 'exited on SIGTERM' };
}
const dropSide = (p, sessionId) => { for (const ext of SIDE) rmSync(join(p.promptsDir, `${sessionId}.${ext}`), { force: true }); };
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
  const me = env.CLAUDE_CODE_SESSION_ID;
  const registry = () => readdirSync(p.sessionsDir).filter((f) => f.endsWith('.json')).map((f) => readJson(join(p.sessionsDir, f))).filter(Boolean);
  if (!me) out(false, { sessionId, closed: false, why: NOT_HEAD, detail: 'CLAUDE_CODE_SESSION_ID missing' });
  if (readJson(join(p.headsDir, `${me}.json`))?.sessionId !== me) out(false, { sessionId, closed: false, why: NOT_HEAD, detail: 'no head mark' });
  if (!registry().some((r) => r.sessionId === me)) out(false, { sessionId, closed: false, why: NOT_HEAD, detail: 'head mark of a session that is not alive' });
  if (sessionId === me) out(false, { sessionId, closed: false, why: 'a head does not close itself' });

  // codex-ребёнок - до liveAgents: среди сессий Claude Code его нет.
  const record = readJson(join(p.childrenDir, `${sessionId}.json`));
  if (record?.agent === 'codex') await closeCodex(p, env, args, me, sessionId, record);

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

  // pid должен быть всё тем же claude: иначе сигнал получил бы чужой процесс с тем же pid.
  const pid = Number(target.pid);
  const reg = registry().find((r) => r.sessionId === sessionId && Number(r.pid) === pid);
  const startOf = (x) => { try { return readFileSync(`/proc/${x}/stat`, 'utf8').split(') ')[1].split(' ')[19]; } catch { return null; } };
  if (!reg || (reg.procStart && startOf(pid) !== String(reg.procStart))) {
    outC(false, { sessionId, name, closed: false, why: `pid ${pid} does not match the session registry: not signalling` });
  }

  const { closed, signal, why } = await stop(pid, args);
  if (!closed) {
    outC(false, { sessionId, name, pid, closed: false, why: `did not exit after ${signal}; SIGKILL only on an explicit request of the user (--kill)` });
  }
  dropSide(p, sessionId);
  // Отметка закрытия рядом с состоянием хуков: ccfzf (closed_marks) перестаёт
  // считать последнюю отметку хука доводом о жизни. Без неё закрытый ребёнок ещё
  // до HOOK_LIVE_TTL (2 мин) стоял `live` без процесса, и `waiting` его показывал.
  // Сбой записи закрытие не отменяет: процесс уже вышел.
  try {
    const stateDir = env.CLAUDE_WT_STATE_DIR || join(p.home, '.claude', 'claude-wt');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, `${sessionId}.closed.json`),
      `${JSON.stringify({ sessionId, closedAt: Math.floor(Date.now() / 1000), by: me })}\n`);
  } catch {}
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

// Закрытая сессия уходит из шины, как по msg leave: запись участника, ящик, запись приёмника, свои сроки ответа
// и записи handed, где она получатель или отправитель. Чужие ожидания ответа от неё остаются: их владелец сам
// увидит срок. Каталога шины нет - ничего не создаём. Сбой шины закрытие не отменяет и вывод не меняет: процесс
// уже вышел. О сбое - строка close-failed в журнале шины (forgetSession в bus/forget.mjs).
// Шина подгружается здесь, а не импортом сверху: её ошибка загрузки тоже не должна мешать закрытию.
async function leaveBus(env, sessionId) {
  try {
    const { forgetSession } = await import('../bus/forget.mjs');
    await forgetSession(env, sessionId);
  } catch {}
}
