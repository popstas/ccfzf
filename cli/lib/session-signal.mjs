// Остановка процесса сессии - общее у session close (закрыть ребёнка head) и session end (закрыть сессию
// по просьбе человека из пикера): сверка pid с реестром, SIGTERM и ожидание выхода, уборка после выхода.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { jsonFiles, paths, readJson } from './sources.mjs';
import { AGENTS } from './agents.mjs';
import { isCodexRolloutBusy } from './codex-busy.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const SIDE = ['md', 'task.md', 'mcp.json', 'channels', 'fork', 'model', 'effort', 'no-advisor', 'env', 'agent', 'sandbox'];

export const registry = (p) => readdirSync(p.sessionsDir).filter((f) => f.endsWith('.json')).map((f) => readJson(join(p.sessionsDir, f))).filter(Boolean);

// pid должен быть всё тем же claude: иначе сигнал получил бы чужой процесс с тем же pid.
const startOf = (x) => { try { return readFileSync(`/proc/${x}/stat`, 'utf8').split(') ')[1].split(' ')[19]; } catch { return null; } };
export function pidMatches(p, sessionId, pid) {
  const reg = registry(p).find((r) => r.sessionId === sessionId && Number(r.pid) === pid);
  return Boolean(reg) && !(reg.procStart && startOf(pid) !== String(reg.procStart));
}

export const alive = (x) => { try { process.kill(x, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
async function waitExit(pid, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (!alive(pid)) return true; await sleep(300); }
  return !alive(pid);
}
// signal (умолчание SIGTERM), ждать wait секунд; SIGKILL только по kill. {closed, signal, why}.
// ESRCH - процесс вышел между проверкой pid и сигналом: это закрытие, а не сбой (без try/catch ошибка
// пробрасывалась мимо ответа). Прочие ошибки сигнала - как раньше.
const exited = (e) => { if (e?.code !== 'ESRCH') throw e; };
export async function stop(pid, { wait = 15, kill = false, signal: first = 'SIGTERM' } = {}) {
  try { process.kill(pid, first); } catch (e) {
    exited(e);
    return { closed: true, signal: first, why: 'already exited: no process to signal' };
  }
  let closed = await waitExit(pid, Number(wait) * 1000);
  let signal = first;
  if (!closed && kill) {
    try { process.kill(pid, 'SIGKILL'); } catch (e) {
      exited(e); // вышел сам после первого сигнала, до SIGKILL
      return { closed: true, signal, why: `exited on ${first}` };
    }
    // окно остаётся открытым с кодом 137
    signal = 'SIGKILL';
    closed = await waitExit(pid, 5000);
  }
  return { closed, signal, why: signal === 'SIGKILL' ? 'killed: the window stays open with code 137' : `exited on ${first}` };
}

export const dropSide = (p, sessionId) => { for (const ext of SIDE) rmSync(join(p.promptsDir, `${sessionId}.${ext}`), { force: true }); };

// Уборка спутников после выхода agy / codex: свои файлы (sid и targetId после /clear) плюс спутники
// записи ребёнка в childrenDir с этим agent/agentId (включая цепочку movedTo для codex). Сама запись
// children/<spawnId>.json остаётся (она нужна истории пикера). Шина грузится здесь, как в leaveBus:
// её ошибка загрузки не должна мешать уборке прямых совпадений.
export async function dropVendorSide(p, env, tool, sid, targetId) {
  dropSide(p, sid);
  if (targetId !== sid) dropSide(p, targetId);
  let bus = null;
  let members = [];
  let byId = new Map();
  let chainEndIn = null;
  try {
    const [{ openBus }, { chainEndIn: followChain, memberRecords }] = await Promise.all([
      import('./bus/adapters/index.mjs'),
      import('./bus/members.mjs'),
    ]);
    bus = openBus(env);
    members = memberRecords(bus).members;
    byId = new Map(members.map((m) => [m.id.toLowerCase(), m]));
    chainEndIn = followChain;
  } catch { /* при сбое шины всё равно чистим прямое совпадение agentId */ }
  const sidLow = String(sid).toLowerCase();
  const targetLow = String(targetId).toLowerCase();
  for (const file of jsonFiles(p.childrenDir)) {
    const child = readJson(join(p.childrenDir, file));
    if (child?.agent !== tool || typeof child.agentId !== 'string' || typeof child.sessionId !== 'string') continue;
    if (file !== `${child.sessionId}.json`) continue;
    const aid = child.agentId.toLowerCase();
    let match = aid === targetLow || aid === sidLow;
    if (!match && bus && chainEndIn && byId.has(aid)) {
      const end = chainEndIn(bus, members, byId.get(aid));
      match = end?.tool === tool && end.id.toLowerCase() === targetLow;
    }
    if (match) dropSide(p, child.sessionId);
  }
}

// Отметка закрытия рядом с состоянием хуков: ccfzf (closed_marks) перестаёт
// считать последнюю отметку хука доводом о жизни. Без неё закрытая сессия ещё
// до HOOK_LIVE_TTL (2 мин) стояла `live` без процесса, и `waiting` её показывал.
// Сбой записи закрытие не отменяет: процесс уже вышел.
export function markClosed(env, p, sessionId, by) {
  try {
    const stateDir = env.CLAUDE_WT_STATE_DIR || join(p.home, '.claude', 'claude-wt');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, `${sessionId}.closed.json`),
      `${JSON.stringify({ sessionId, closedAt: Math.floor(Date.now() / 1000), by })}\n`);
  } catch {}
}

// Закрытая сессия уходит из шины, как по msg leave: запись участника, ящик, запись приёмника, свои сроки ответа
// и записи handed, где она получатель или отправитель. Чужие ожидания ответа от неё остаются: их владелец сам
// увидит срок. Каталога шины нет - ничего не создаём. Сбой шины закрытие не отменяет и вывод не меняет: процесс
// уже вышел. О сбое - строка close-failed в журнале шины (forgetSession в bus/forget.mjs).
// Шина подгружается здесь, а не импортом сверху: её ошибка загрузки тоже не должна мешать закрытию.
export async function leaveBus(env, sessionId) {
  try {
    const { forgetSession } = await import('./bus/forget.mjs');
    await forgetSession(env, sessionId);
  } catch {}
}

// Занят ли участник шины (session close и end): state.json в ходу, у codex - ещё и хвост rollout (хуки codex
// пишут не всегда).
export function memberBusy(kind, env, id) {
  const st = readJson(join(paths(env).stateDir, `${id}.state.json`));
  if (st?.state === 'active') return 'busy';
  if (AGENTS[kind].busyFrom === 'state+rollout' && isCodexRolloutBusy(env, id)) return 'busy';
  return st?.state ? 'idle' : 'unknown';
}
