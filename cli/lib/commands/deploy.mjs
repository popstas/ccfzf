// claude-wt deploy claim|release|check|merge|status: захват цели выкатки (ADR 0002).
// Ветку выкатывают на живую рабочую копию и держат там до проверки и мержа; пока
// захват держит одна живая сессия, другая туда не выкатывает и получает отказ с
// именем держателя. Состояние — ~/.ccfzf/deploy/<цель>.json на pc-virt (CCFZF_DEPLOY_DIR).
//
// Захват — {target, sessionId, name, branch, pr, since, updated[, agent]}. Кто вызывает:
// --session, иначе CLAUDE_CODE_SESSION_ID, иначе codex по дереву процессов (whoAmI шины:
// ближайший процесс агента — окно codex, id — его тред, agent: "codex"), иначе `manual`
// (Стас из терминала): живой всегда, снимает его только release --force. codex вне шины
// отказ: его живость не проверить, а `manual` у двух codex — один держатель на двоих.
// Живость Claude — `claude agents --json`, как у session find/close; не ответил — живой
// (лучше отказать, чем затереть). Живость codex — процесс его участника шины (по цепочке
// movedTo после /clear); не узнали — живой. Захват потомка (по записям children) предок
// берёт без --force: ветку выкатывает исполнитель, а мерж и выкатку master делает coord.
//
// Чтение-решение-запись — под flock на цель (withLock шины: снимается и смертью
// процесса), запись — temp + rename, поэтому читатели без блокировки (status) полу-записи
// не видят. Из двух одновременных claim выигрывает один. Нечитаемый или битый файл захвата
// — отказ без изменений: свободна цель только без файла.
//
// Очередь к занятой цели (ADR 0003): claim --wait встаёт в ~/.ccfzf/deploy/<цель>.queue.json
// ({target, queue: [ждущий...]}, FIFO) и опрашивает цель раз в CCFZF_DEPLOY_POLL_MS (5 с), каждый
// раз под тем же flock цели. Захват берёт только первый живой ждущий, когда цель свободна
// (отпущена или держатель мёртв); предок берёт захват потомка мимо очереди. Ждущий привязан к
// своему процессу (pid, время запуска, загрузка — processState шины; не прочесть — аренда renewed):
// умер — запись снимает следующий claim, status её не показывает. Свою сессию ждущий проверяет сам:
// мертва два опроса подряд — уходит без захвата.
// Ждущему держатель мёртв только на втором опросе подряд (один неполный снимок claude agents не в счёт).
// Обычный claim свободной цели при живой очереди — отказ: иначе он обходил бы ждущих в окне между
// release и их опросом.
// Стенды (claim --stand): claim --target стенда minipc или popstas-pc, занятого чужой сессией или очередью,
// при свободном втором из них не встаёт в очередь, а отказывает с подсказкой --stand (--here - ждать).
import { mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { EXIT } from '../out.mjs';
import { paths } from '../sources.mjs';
import { liveAgents } from '../legacy.mjs';
import { descendants } from '../lineage.mjs';
import { agentOf, perAgent } from '../agents.mjs';
import { agyPresencePid } from '../agy-presence.mjs';
import { ghRunner } from '../gh-pr.mjs';
import { agyDirOf, readAnnotationTitle } from '../bus/adapters/agy.mjs';
import { lockWaitMs, withLock } from '../bus/store.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { logEvent, logHolder, writeDeployLog } from '../deploy-log.mjs';
import { asSelf, whoAmI } from '../bus/identity.mjs';
import { currentMember, visibleName } from '../bus/members.mjs';
import { isFullProc, processState } from '../bus/proc.mjs';

// Цели: <машина>:<репо>. Пути — из скриптов выкатки (deploy-pc.sh, deploy-win.sh, deploy-mac.sh).
// stamp (расширение ADR 0002) — у цели, куда едет готовая сборка без git-репо: check сверяет не
// git rev-parse, а deploy-stamp.json в папке каждого плагина (plugins; dir — шаблон с {plugin}, его
// раскрывает cmd на цели; path тогда только для текста). Формат штампа — docs/claude-wt.md.
// queue - цель без рабочей копии и мержа: только очередь к ресурсу машины (claim --wait, release).
export const TARGETS = {
  'pc-virt:ccfzf': { repo: 'popstas/ccfzf', host: null, os: 'local', path: '~/projects/shell/ccfzf' },
  'nb:windows11-manager': { repo: 'popstas/windows11-manager', host: 'nb.popstas.pro', os: 'win', path: 'C:\\projects\\js\\windows11-manager' },
  'nb:ccfzf-picker': { repo: 'popstas/ccfzf-picker', host: 'nb.popstas.pro', os: 'win', path: 'C:\\projects\\js\\ccfzf-picker' },
  'minipc:windows11-manager': { repo: 'popstas/windows11-manager', host: 'minipc.popstas.pro', os: 'win', path: 'C:\\projects\\js\\windows11-manager' },
  'minipc:ccfzf-picker': { repo: 'popstas/ccfzf-picker', host: 'minipc.popstas.pro', os: 'win', path: 'C:\\projects\\js\\ccfzf-picker' },
  // personal — машина, за которой работает Стас: пока человек в сессии, стенд занят (claim --stand).
  'popstas-pc:windows11-manager': { repo: 'popstas/windows11-manager', host: 'popstas-pc', os: 'win', path: 'D:\\stand\\windows11-manager', personal: true },
  'popstas-pc:ccfzf-picker': { repo: 'popstas/ccfzf-picker', host: 'popstas-pc', os: 'win', path: 'D:\\stand\\ccfzf-picker', personal: true },
  'mac:ccfzf-picker': { repo: 'popstas/ccfzf-picker', host: 'mac.popstas.pro', os: 'posix', path: '~/projects/ccfzf-picker' },
  'mac:macos-windows-manager': { repo: 'popstas/macos-windows-manager', host: 'mac.popstas.pro', os: 'posix', path: '~/projects/js/macos-windows-manager' },
  'nb:streamdock-http-button': {
    repo: 'popstas/streamdock-http-button',
    host: 'nb.popstas.pro',
    os: 'win',
    // Сборка репо ~/projects/js/streamdock-http-button (pc-virt); на nb репо нет.
    path: '%APPDATA%\\opendeck\\plugins',
    stamp: { plugins: ['pro.popstas.httpbutton', 'pro.popstas.claude-wt'], dir: '%APPDATA%\\opendeck\\plugins\\{plugin}.sdPlugin', file: 'deploy-stamp.json' },
  },
  'pc-virt:rust': { queue: true },
};
// Стенды для проверки ветки до мержа (claim --stand <репо>): машины в порядке предпочтения, цель —
// <машина>:<репо> из TARGETS. Приложения стенда делят один экран машины.
export const STANDS = ['minipc', 'popstas-pc', 'nb'];
const STAND_REPOS = ['ccfzf-picker', 'windows11-manager'];
// Пара, где один стенд заменяет другой в подсказке claim --target. nb не в ней: туда катят master и то,
// что видно только там.
const SPARE_STANDS = ['minipc', 'popstas-pc'];
export const MANUAL = 'manual';
const CODEX = 'codex';
const AGY = 'agy';
const SSH_TIMEOUT_MS = 15000;
const GH_MERGE_TIMEOUT_MS = 60000;
const GIT_REPO_ENV = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM']);

// Флаги каждого действия: чужой флаг (release --dry-run, claim --force) — отказ до любых изменений.
const FLAGS = {
  claim: ['target', 'stand', 'branch', 'pr', 'session', 'wait', 'timeout', 'here'],
  release: ['target', 'session', 'force'],
  check: ['target', 'branch', 'session', 'no-remote'],
  merge: ['target', 'branch', 'pr', 'session'],
  status: ['target'],
};

const dirOf = (env) => env.CCFZF_DEPLOY_DIR || join(env.HOME || homedir(), '.ccfzf', 'deploy');
const fileOf = (env, target) => join(dirOf(env), `${target}.json`);
const lockName = (target) => `deploy-${target.replace(/:/g, '.')}`;
const queueFileOf = (env, target) => join(dirOf(env), `${target}.queue.json`);

// claim --wait: срок по умолчанию и шаг опроса (CCFZF_DEPLOY_POLL_MS, целое > 0, мс — для тестов).
const WAIT_TIMEOUT_S = 3600;
const LEAVE_LOCK_MS = 2000; // уборка после срока или сигнала: блокировку ждём недолго
const POLL_MS = 5000;
function pollMs(env) {
  const raw = env.CCFZF_DEPLOY_POLL_MS;
  const ms = typeof raw === 'string' && /^[0-9]+$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(ms) && ms > 0 ? ms : POLL_MS;
}

// Захват цели: запись или null (файла нет). Иначе ClaimUnreadable: нечитаемый или битый файл
// — не «свободно», следующий claim затёр бы чужой захват.
class ClaimUnreadable extends Error {}
function readClaim(env, target) {
  const file = fileOf(env, target);
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new ClaimUnreadable(`cannot read the claim of ${target} (${file}: ${e.code ?? e.message}); fix or remove it by hand`);
  }
  let o = null;
  try { o = JSON.parse(raw); } catch { /* битый — ниже */ }
  // Запись другой цели в этом файле — тоже битая: её target выбрал бы файл для следующей записи.
  if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.sessionId !== 'string' || !o.sessionId || o.target !== target) {
    throw new ClaimUnreadable(`the claim of ${target} is broken (${file}); fix or remove it by hand`);
  }
  return o;
}

// Файл выбирает цель вызова (под её блокировкой), а не поле записи.
function writeClaim(env, target, rec) {
  const dir = dirOf(env);
  mkdirSync(dir, { recursive: true });
  const file = fileOf(env, target);
  const tmp = join(dir, `.${target}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify({ ...rec, target })}\n`);
  renameSync(tmp, file);
}

// Запись ждущего целиком: без тождества процесса или аренды её нельзя ни судить, ни снять.
const validWaiter = (e) => Boolean(e) && typeof e === 'object' && !Array.isArray(e)
  && typeof e.sessionId === 'string' && e.sessionId !== ''
  && Number.isInteger(e.pid) && e.pid > 0 && Number.isFinite(e.pidStarted)
  && typeof e.boot === 'string' && e.boot !== '' && (e.pidNs === null || typeof e.pidNs === 'string')
  && Number.isSafeInteger(e.pollMs) && e.pollMs > 0 && typeof e.renewed === 'string' && Number.isFinite(Date.parse(e.renewed));

// Очередь цели: список ждущих ([] без файла). Нечитаемый или битый файл — ClaimUnreadable, как у
// захвата: молча пустая очередь отдала бы цель в обход ждущих.
function readQueue(env, target) {
  const file = queueFileOf(env, target);
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new ClaimUnreadable(`cannot read the queue of ${target} (${file}: ${e.code ?? e.message}); fix or remove it by hand`);
  }
  let o = null;
  try { o = JSON.parse(raw); } catch { /* битый — ниже */ }
  const ok = o && typeof o === 'object' && !Array.isArray(o) && o.target === target && Array.isArray(o.queue)
    && o.queue.every(validWaiter);
  if (!ok) throw new ClaimUnreadable(`the queue of ${target} is broken (${file}); fix or remove it by hand`);
  return o.queue;
}

// Пустая очередь — без файла. Временный файл — со своим суффиксом, не тот, что у writeClaim.
function writeQueue(env, target, queue) {
  const file = queueFileOf(env, target);
  if (!queue.length) {
    rmSync(file, { force: true });
    return;
  }
  const dir = dirOf(env);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${target}.queue.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify({ target, queue })}\n`);
  renameSync(tmp, file);
}

// Пространство pid: из чужого (песочница) чужие pid не видны, и «процесса нет» там ничего не доказывает.
function pidNs(env) {
  try { return readlinkSync(join(env.CCFZF_PROC_DIR || '/proc', 'self', 'ns', 'pid')); } catch { return null; }
}

// Свой процесс для записи ждущего: {pid, pidStarted, boot, pidNs} или null — не прочли (тогда другие
// сочли бы запись мёртвой и сняли).
function selfProc(ctx) {
  let p;
  try { p = busOf(ctx).procOf(process.pid); } catch { return null; }
  return isFullProc(p) ? { pid: p.pid, pidStarted: p.started, boot: p.boot, pidNs: pidNs(ctx.env) } : null;
}

// Жив ли ждущий для других: его процесс (тот же pid, время запуска, загрузка). Процесс не узнать (другое
// пространство pid, /proc не прочесть) — аренда: ждущий продлевает renewed каждым опросом, просроченная
// (3 шага его опроса + 30 с на блокировку и снимок) — мёртв. Живость сессии ждущего другие не судят: один
// неполный снимок claude agents снял бы живого ждущего; свою сессию ждущий проверяет сам (waitLoop).
const leaseMs = (e) => 3 * e.pollMs + 30000;
function waiterAlive(e, ctx) {
  if ((e.pidNs ?? null) === (ctx.ns ??= pidNs(ctx.env))) {
    let st;
    try { st = processState(e, busOf(ctx).procOf); } catch { st = 'unknown'; }
    if (st === 'gone') return false;
    if (st === 'alive') return true;
  }
  return Date.now() - Date.parse(e.renewed) <= leaseMs(e);
}

const waiterOf = (e, ctx) => ({
  name: e.name ?? null,
  sessionId: e.sessionId,
  ...(e.agent ? { agent: e.agent } : {}),
  branch: e.branch ?? null,
  pr: e.pr ?? null,
  since: e.since ?? null,
  pid: e.pid,
  ...(ctx ? { alive: waiterAlive(e, ctx) } : {}),
});

// Нынешние захваты всех целей с живостью держателя - для stats deploy; нечитаемый захват пропускается.
export function claimsNow(env) {
  const ctx = { env, at: Date.now() };
  return Object.keys(TARGETS).flatMap((target) => {
    try {
      const c = readClaim(env, target);
      return c ? [{ target, sessionId: c.sessionId, since: c.since, alive: liveness(c, ctx).alive }] : [];
    } catch (e) {
      if (e instanceof ClaimUnreadable) return [];
      throw e;
    }
  });
}

// Все записи всех очередей, и мёртвые тоже - для отчётов по журналу; нечитаемая очередь - без записей.
export function queuedEntries(env) {
  const ctx = { env, at: Date.now() };
  return Object.keys(TARGETS).flatMap((target) => {
    try {
      return readQueue(env, target).map((e) => ({ target, sessionId: e.sessionId, since: e.since, renewed: e.renewed, alive: waiterAlive(e, ctx) }));
    } catch (e) {
      if (e instanceof ClaimUnreadable) return [];
      throw e;
    }
  });
}

// Под блокировкой цели; каталог блокировок — <dir>/locks, файлы блокировок не удаляются (см. withLock).
// Нечитаемый захват — отказ с причиной, остальные исключения идут дальше.
async function locked(env, target, fn) {
  try {
    return await withLock({ dir: dirOf(env), env }, lockName(target), fn);
  } catch (e) {
    if (e instanceof ClaimUnreadable) return { code: EXIT.REFUSED, error: e.message, target };
    throw e;
  }
}

// События журнала (cli/lib/deploy-log.mjs) пишутся после блокировки цели; сбой - warnings в ответе.
async function journaled(env, res, log) {
  const w = await writeDeployLog(env, log);
  if (w) res.warnings = [...(res.warnings ?? []), w];
  return res;
}
const released = (rec, holder, how, at) => logEvent('released', rec.target, rec.sessionId, holder.name, at, { since: rec.since ?? null, how });
const leftQueue = (target, e, outcome, at) => logEvent('left', target, e.sessionId, e.name, at, { queuedAt: e.since ?? null, outcome });

// Шина один раз на вызов: дерево процессов (кто вызывает) и участники codex (живость).
const busOf = (ctx) => (ctx.bus ??= openBus(ctx.env));

// Участник шины codex с этим id (конец цепочки movedTo) или null. Исключение — запись не прочесть.
function codexMember(ctx, id) {
  const m = currentMember(busOf(ctx), id);
  return m && m.tool === CODEX ? m : null;
}

const hasCodexSigns = (env) => Boolean(env.CODEX_THREAD_ID) || env.CLAUDE_WT_AGENT === CODEX;

// Имя agy-сессии из annotations/<id>.pbtxt, fallback - короткий id.
const agyName = (env, id) => readAnnotationTitle(agyDirOf(env), id) ?? id.slice(0, 8);

const procDirOf = (env) => env.CCFZF_PROC_DIR || '/proc';

// Жив ли держатель-agy: интерактивный процесс agy держит presence-замок сессии. /proc не прочитать - живой.
function agyLiveness(rec, ctx) {
  const r = agyPresencePid(rec.sessionId, { procDir: procDirOf(ctx.env) });
  if (r === 'unreadable') return { alive: true, aliveUnknown: true };
  if (r !== null) return { alive: true, name: agyName(ctx.env, rec.sessionId) };
  if (Date.parse(rec.updated) >= ctx.at) return { alive: true };
  return { alive: false };
}

// codex-вызывающий по дереву процессов: участник шины, которого обслуживает именно это окно (asSelf шины:
// тот же pid, время запуска и загрузка, тред не сменился). {id, agent, name}, {fail} или null — не codex.
async function codexCaller(ctx) {
  const bus = busOf(ctx);
  let who;
  try { who = whoAmI(bus); } catch (e) { who = { error: e.message }; }
  if (who.tool !== CODEX) {
    // Признаки codex есть, а сессию не узнали: не manual — иначе два codex стали бы одним держателем.
    return hasCodexSigns(ctx.env)
      ? { fail: `run from codex, but ${who.error ?? 'the nearest agent process is not a codex session'}; refusing to act as manual (inside the codex sandbox commands run in their own pid namespace, where the codex window is not visible: claim from outside the sandbox)` }
      : null;
  }
  const r = await asSelf(bus, who, (m) => m);
  if (r.error) return { fail: `codex session ${who.id} cannot hold a deploy claim (its liveness is checked on the bus): ${r.error}` };
  return { id: who.id, agent: CODEX, name: visibleName(bus, r.value) };
}

// Кто вызывает: {id, agent?, name?} или {fail}.
async function caller(opts, ctx) {
  const { env } = ctx;
  const explicit = typeof opts.session === 'string' && opts.session.trim() ? opts.session.trim() : null;
  // Из codex — только своим тредом: --session другого id из окна codex — отказ (и чужой /proc
  // песочницы не решает за codex, жив ли другой держатель).
  if (!env.CLAUDE_CODE_SESSION_ID && hasCodexSigns(env)) {
    const c = await codexCaller(ctx);
    if (c && !c.fail && explicit && explicit !== c.id) return { fail: `--session ${explicit} from codex session ${c.id}: codex acts only as itself` };
    if (c) return c;
  }
  if (!env.CLAUDE_CODE_SESSION_ID && env.ANTIGRAVITY_CONVERSATION_ID) {
    // Строчными, как участника шины: presence-замок и захват сверяются без учёта регистра.
    const id = env.ANTIGRAVITY_CONVERSATION_ID.trim().toLowerCase();
    if (explicit && explicit.toLowerCase() !== id) return { fail: `--session ${explicit} from agy session ${id}: agy acts only as itself` };
    return { id, agent: AGY, name: agyName(env, id) };
  }
  if (explicit) {
    let m;
    try {
      m = codexMember(ctx, explicit);
    } catch (e) {
      return { fail: `--session ${explicit}: cannot read its bus member (${e.message}); refusing to guess whether it is codex` };
    }
    return m ? { id: explicit, agent: CODEX, name: visibleName(busOf(ctx), m) } : { id: explicit };
  }
  if (env.CLAUDE_CODE_SESSION_ID) return { id: env.CLAUDE_CODE_SESSION_ID };
  return (await codexCaller(ctx)) ?? { id: MANUAL };
}

// Живые сессии Claude один раз на вызов: список или null (claude agents не ответил — живость не определить).
function snapshot(env) {
  const at = Date.now();
  try {
    const list = liveAgents(paths(env), env, { pipe: true });
    return { at, agents: Array.isArray(list) ? list : null };
  } catch {
    return { at, agents: null };
  }
}
const snapOf = (ctx) => (ctx.snap ??= snapshot(ctx.env));

// Жив ли держатель-codex: процесс его участника шины. Не узнали (запись не прочесть, процесс
// не прочесть) — живой. После /clear тот же процесс держит новый id: currentId.
function codexLiveness(rec, ctx) {
  let m;
  try { m = codexMember(ctx, rec.sessionId); } catch { return { alive: true, aliveUnknown: true }; }
  if (m) {
    let st;
    try { st = processState(m, busOf(ctx).procOf); } catch { st = 'unknown'; }
    const name = visibleName(busOf(ctx), m);
    const cur = m.id !== rec.sessionId ? { currentId: m.id } : {};
    if (st === 'alive') return { alive: true, name, ...cur };
    if (st !== 'gone') return { alive: true, aliveUnknown: true, name, ...cur };
  }
  if (Date.parse(rec.updated) >= ctx.at) return { alive: true };
  return { alive: false };
}

// Захват без agent: Claude или то, что взяли через --session или до этой версии, - участник codex или agy.
// Мёртв, только когда все трое ясно ответили «нет»; не узнали хоть у одного - живой.
function claudeLiveness(rec, ctx) {
  const snap = snapOf(ctx);
  if (!snap.agents) return { alive: true, aliveUnknown: true };
  const a = snap.agents.find((x) => x.sessionId === rec.sessionId);
  if (a) return { alive: true, name: a.name ?? rec.name };
  let m = null;
  try { m = codexMember(ctx, rec.sessionId); } catch { return { alive: true, aliveUnknown: true }; }
  if (m) {
    const c = codexLiveness(rec, ctx);
    if (c.alive) return c;
  }
  return agyLiveness(rec, { env: ctx.env, at: snap.at });
}

const LIVENESS = perAgent({ claude: claudeLiveness, codex: codexLiveness, agy: agyLiveness });

// Жив ли держатель. Захват моложе начала вызова — держатель только что был жив, не судим.
// Незнакомый agent проверить нечем: живой, снимается только --force.
function liveness(rec, ctx) {
  if (rec.sessionId === MANUAL) return { alive: true };
  const kind = agentOf(rec.agent);
  if (kind.key === 'unknown') return { alive: true, aliveUnknown: true };
  return LIVENESS[kind.key](rec, ctx);
}

const holderOf = (rec, live = {}) => ({
  name: live.name ?? rec.name ?? null,
  sessionId: rec.sessionId,
  ...(rec.agent ? { agent: rec.agent } : {}),
  branch: rec.branch ?? null,
  pr: rec.pr ?? null,
  since: rec.since ?? null,
  ...(live.alive !== undefined ? { alive: live.alive } : {}),
  ...(live.aliveUnknown ? { aliveUnknown: true } : {}),
});

// В очереди к ресурсу предок ждёт потомка наравне со всеми: иначе их сборки шли бы вместе.
const claimKids = (target, me, ctx) => (TARGETS[target].queue ? new Set() : descendantsOf(me, ctx));

// Потомки вызывающего по записям children; у manual потомков нет. У codex-ребёнка в записи
// id треда на момент вступления, после /clear тот же процесс держит другой id — его тоже.
function descendantsOf(me, ctx) {
  if (me.id === MANUAL) return new Set();
  const kids = descendants(me.id, paths(ctx.env).childrenDir);
  for (const id of [...kids]) {
    try {
      const m = codexMember(ctx, id);
      if (m && m.id !== id) kids.add(m.id);
    } catch { /* не прочли — не потомок по этому id */ }
  }
  return kids;
}

// Свой ли захват: тот же id или (codex после /clear) id, к которому ведёт цепочка держателя.
const isMine = (cur, me, live) => cur.sessionId === me.id || (live.currentId !== undefined && live.currentId === me.id);
const isKid = (cur, kids, live) => kids.has(cur.sessionId) || (live.currentId !== undefined && kids.has(live.currentId));

// Запись захвата от имени вызывающего: поле agent — только у codex.
function recordOf(me, name, fields) {
  return { ...fields, sessionId: me.id, name, ...(me.agent ? { agent: me.agent } : {}) };
}
function dropAgent(cur) {
  const { agent: _agent, ...rest } = cur;
  return rest;
}

const heldBy = (h) => `${h.name ?? '?'} (${h.sessionId})${h.branch ? `, branch ${h.branch}` : ''}${h.pr ? `, PR #${h.pr}` : ''}${h.since ? `, since ${h.since}` : ''}`;

// Общий разбор: только флаги этого действия, без лишних слов, цель обязательна и известна.
function argsOf(action, args, opts) {
  const allowed = new Set([...FLAGS[action], 'json']);
  const extra = Object.keys(opts).filter((k) => !allowed.has(k));
  if (extra.length) {
    return { fail: { code: EXIT.REFUSED, error: `deploy ${action} does not take ${extra.map((k) => `--${k}`).join(', ')}; nothing changed` } };
  }
  if (args.length) return { fail: { code: EXIT.REFUSED, error: `deploy ${action} takes no arguments: ${args.join(' ')}; nothing changed` } };
  return { ok: true };
}

function targetOf(opts) {
  const list = Object.keys(TARGETS);
  if (typeof opts.target !== 'string' || !opts.target) return { fail: { code: EXIT.REFUSED, error: '--target <target> is required', targets: list } };
  if (!Object.hasOwn(TARGETS, opts.target)) return { fail: { code: EXIT.NOT_FOUND, error: `unknown target ${opts.target}; known: ${list.join(', ')}`, targets: list } };
  return { target: opts.target };
}

function branchOf(opts) {
  return typeof opts.branch === 'string' && opts.branch.trim() ? opts.branch.trim() : null;
}

// Разбор и вызывающий до блокировки: {target, me, ctx} или {fail}.
function prepare(action, args, opts, env) {
  const a = argsOf(action, args, opts);
  if (a.fail) return a;
  const t = targetOf(opts);
  if (t.fail) return t;
  // Снимок claude agents (до 15 с) — до блокировки цели: claim ждёт её 10 с.
  const ctx = { env, at: Date.now() };
  snapOf(ctx);
  return { target: t.target, ctx };
}
async function whoCalls(opts, ctx, target) {
  const me = await caller(opts, ctx);
  return me.fail ? { fail: { code: EXIT.REFUSED, error: me.fail, target } } : { me };
}
const nameOf = (me, ctx) => (me.id === MANUAL ? MANUAL : (me.name ?? snapOf(ctx).agents?.find((a) => a.sessionId === me.id)?.name ?? null));

// SIGINT/SIGTERM у claim --wait: только флаг и побудка сна. Ставится до первого снимка claude agents,
// иначе сигнал во время снимка убил бы процесс без обещанной JSON-строки.
function trapSignals() {
  const stop = { sig: null, wake: null };
  const on = (sig) => () => { stop.sig ??= sig; stop.wake?.(); };
  const onInt = on('SIGINT');
  const onTerm = on('SIGTERM');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  stop.off = () => { process.off('SIGINT', onInt); process.off('SIGTERM', onTerm); stop.wake?.(); };
  return stop;
}

export async function claim(args, opts, env) {
  if (opts.stand !== undefined) {
    const log = [];
    return journaled(env, await claimStand(args, opts, env, log), log);
  }
  if (opts.wait !== true) return claimAs(args, opts, env, null);
  const stop = trapSignals();
  try {
    return await claimAs(args, opts, env, stop);
  } finally {
    stop.off();
  }
}

async function claimAs(args, opts, env, stop) {
  const t0 = Date.now(); // срок --wait считается от начала команды, снимки живости — внутри него
  const p = prepare('claim', args, opts, env);
  if (p.fail) return p.fail;
  const { target, ctx } = p;
  const f = claimFields(opts);
  if (f.error) return { code: EXIT.REFUSED, error: f.error, target };
  const { branch, pr } = f;
  const wait = opts.wait === true;
  let timeoutS = WAIT_TIMEOUT_S;
  if (opts.timeout !== undefined) {
    if (!wait) return { code: EXIT.REFUSED, error: '--timeout goes only with --wait; nothing changed', target };
    if (!/^[0-9]+(\.[0-9]+)?$/.test(String(opts.timeout)) || !(Number(opts.timeout) > 0)) return { code: EXIT.REFUSED, error: '--timeout must be seconds > 0', target };
    timeoutS = Number(opts.timeout);
  }
  const w = await whoCalls(opts, ctx, target);
  if (w.fail) return w.fail;
  const { me } = w;
  const fields = { target, branch, pr };
  if (opts.here !== true) {
    const log = [];
    const spare = suggestStand(env, target, branch, me, ctx, log);
    if (spare) return journaled(env, spare, log);
  }
  if (!wait) {
    const log = [];
    return journaled(env, await locked(env, target, () => step(env, target, me, ctx, claimKids(target, me, ctx), fields, null, log)), log);
  }

  const self = selfProc(ctx);
  if (!self) return { code: EXIT.REFUSED, error: 'claim --wait cannot read its own process in /proc: other waiters would take its queue entry for dead; nothing changed', target };
  return waitLoop(env, target, me, ctx, fields, self, timeoutS, t0, stop);
}

// --branch и --pr у claim: {branch, pr} или {error}.
function claimFields(opts) {
  const branch = branchOf(opts);
  if (!branch) return { error: '--branch <branch> is required' };
  if (opts.pr === undefined) return { branch, pr: null };
  if (!/^[0-9]+$/.test(String(opts.pr)) || Number(opts.pr) < 1) return { error: '--pr must be a PR number' };
  return { branch, pr: Number(opts.pr) };
}

// Машина стенда отвечает? Спящий или выключенный стенд захват получить не должен.
function reachable(host, env) {
  const r = spawnSync(env.CLAUDE_WT_SSH || 'ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host, 'exit 0'], { timeout: SSH_TIMEOUT_MS, env, stdio: 'ignore' });
  return r.status === 0;
}

// Кто сейчас за машиной: {user, session}, никого — {}, не прочитать — {error}. В qwinsta у отключённой
// сессии пустое имя сеанса, у подключённой rdp-tcp#N или console; слова состояния локализованы.
function connected(host, env) {
  const r = spawnSync(env.CLAUDE_WT_SSH || 'ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host, 'qwinsta'], { encoding: 'utf8', timeout: SSH_TIMEOUT_MS, env, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0) return { error: `cannot read the sessions on ${host}: ${String(r.stderr ?? '').trim() || r.error?.message || `exit code ${r.status}`}` };
  const m = /^[ >](\S+)\s+([^\d\s]\S*)\s+\d+\s/m.exec(r.stdout);
  return m ? { user: m[2], session: m[1] } : {};
}

// Причины пропуска стенда (их же в skipped): unreachable, connected, error - про машину, screen, held,
// queue - про захваты. Машина: null или {target, reason, ...}.
function hostBlock(env, target) {
  const { host, personal } = TARGETS[target];
  if (!reachable(host, env)) return { target, reason: 'unreachable' };
  if (!personal) return null;
  const c = connected(host, env);
  if (c.error) return { target, reason: 'error', error: c.error };
  return c.user ? { target, reason: 'connected', ...c } : null;
}

// Чужой живой держатель другого приложения на той же машине: его клики идут по тому же экрану.
// null или причина screen: screen - занятая цель соседа.
function screenHolder(env, target, me, ctx) {
  const [machine, repo] = target.split(':');
  for (const other of STAND_REPOS.filter((x) => x !== repo)) {
    const t = `${machine}:${other}`;
    const cur = readClaim(env, t);
    if (!cur) continue;
    const live = liveness(cur, ctx);
    if (live.alive && !isMine(cur, me, live)) return { target, reason: 'screen', holder: holderOf(cur, live), screen: t };
  }
  return null;
}

const liveQueue = (env, target, ctx) => readQueue(env, target).filter((e) => waiterAlive(e, ctx));

// Проверка стенда без захвата теми же условиями, что у --stand: null - свободен. Свой захват здесь тоже
// held: свои стенды вызывающий смотрит раньше (ownStand).
function standBlock(env, target, me, ctx) {
  const block = hostBlock(env, target) ?? screenHolder(env, target, me, ctx);
  if (block) return block;
  const cur = readClaim(env, target);
  const live = cur ? liveness(cur, ctx) : null;
  if (live?.alive) return { target, reason: 'held', holder: holderOf(cur, live) };
  return liveQueue(env, target, ctx).length ? { target, reason: 'queue' } : null;
}

// Стенд этого репо, который вызывающий уже держит, или undefined; нечитаемый захват - не свой.
function ownStand(env, repo, me, ctx) {
  return STANDS.map((m) => `${m}:${repo}`).find((target) => {
    try {
      const cur = readClaim(env, target);
      return Boolean(cur) && isMine(cur, me, liveness(cur, ctx));
    } catch (e) {
      if (e instanceof ClaimUnreadable) return false;
      throw e;
    }
  });
}

// claim --target занятого стенда из SPARE_STANDS, ветка не master/main: второй свободен - отказ с
// подсказкой --stand вместо очереди. null - вести себя как обычно (цель берётся сразу, свободного второго
// нет, проверка не вышла). Без блокировок и без записи захватов и очередей; ssh - только когда цель занята
// чужой живой сессией или чужой очередью.
function suggestStand(env, target, branch, me, ctx, log) {
  const [machine, repo] = target.split(':');
  if (!SPARE_STANDS.includes(machine) || !STAND_REPOS.includes(repo) || DEFAULT_BRANCHES.includes(branch)) return null;
  try {
    // Очередь раньше захвата, как в status.
    const queue = liveQueue(env, target, ctx);
    const cur = readClaim(env, target);
    const live = cur ? liveness(cur, ctx) : null;
    // Свой ждущий в очереди, свой захват или потомка - ответит обычный путь.
    if (queue.some((e) => e.sessionId === me.id)) return null;
    if (cur && (isMine(cur, me, live) || isKid(cur, claimKids(target, me, ctx), live))) return null;
    const holder = live?.alive ? holderOf(cur, live) : null;
    if (!holder && !queue.length) return null;
    // Уже есть свой стенд этого репо: --stand вернул бы его, а не второй.
    if (ownStand(env, repo, me, ctx)) return null;
    const free = `${SPARE_STANDS.find((m) => m !== machine)}:${repo}`;
    if (standBlock(env, free, me, ctx)) return null;
    const busy = holder ? `is held by ${heldBy(holder)}`
      : `is free, but ${queue.length} session(s) wait in its queue, first ${queue[0].name ?? '?'} (${queue[0].sessionId})`;
    log.push(logEvent('refused', target, me.id, nameOf(me, ctx), new Date().toISOString(), { holder: holder ? logHolder(holder) : null }));
    return {
      code: EXIT.REFUSED, error: `${target} ${busy}; ${free} is free: deploy claim --stand ${repo} --branch ${branch} (or add --here to wait for ${machine})`,
      target, holder, queue: queue.map((e) => waiterOf(e)), free,
    };
  } catch {
    return null;
  }
}

const skipText = (s) => `${s.target} ${{
  held: () => `is held by ${heldBy(s.holder)}`,
  screen: () => `shares the screen with ${heldBy(s.holder)}`,
  connected: () => `has ${s.user} connected (${s.session})`,
  queue: () => 'has a queue',
  unreachable: () => 'does not answer ssh',
  error: () => `failed: ${s.error}`,
}[s.reason]()}`;

// claim --stand: первый свободный стенд из STANDS — без захвата живой сессии и без очереди, экран машины
// не у чужой сессии, машина отвечает по ssh. Свой захват на одном из стендов остаётся своим: ветка уже
// там. Захват берёт обычный step под замком цели; замок «deploy-stand» сверху — чтобы два --stand разных
// репо не разошлись по одному экрану. Потомков не берём: их стенд занят. Очереди нет: claim --target --wait.
async function claimStand(args, opts, env, log) {
  const a = argsOf('claim', args, opts);
  if (a.fail) return a.fail;
  const repo = opts.stand;
  const no = (error, code = EXIT.REFUSED) => ({ code, error: `${error}; nothing changed` });
  if (opts.target !== undefined) return no('--stand picks the target itself and does not go with --target');
  if (opts.wait === true || opts.timeout !== undefined) return no('--stand does not queue: --wait and --timeout go only with --target');
  if (opts.here !== undefined) return no('--here goes only with --target');
  if (!STAND_REPOS.includes(repo)) return no(`unknown stand repo ${repo}; known: ${STAND_REPOS.join(', ')}`, EXIT.NOT_FOUND);
  const f = claimFields(opts);
  if (f.error) return no(f.error);
  const ctx = { env, at: Date.now() };
  snapOf(ctx);
  const w = await whoCalls(opts, ctx, null);
  if (w.fail) return w.fail;
  const { me } = w;

  const targets = STANDS.map((m) => `${m}:${repo}`);
  // Пропущенный стенд - ещё не отказ: в журнал идёт один refused на всю команду, ниже.
  const take = (target) => locked(env, target, () => {
    const events = [];
    const r = step(env, target, me, ctx, new Set(), { target, ...f }, null, events);
    log.push(...events.filter((e) => e.event !== 'refused'));
    return r;
  });
  const taken = (target, r) => ({ ...r, host: TARGETS[target].host });
  const own = ownStand(env, repo, me, ctx);
  // Свой захват остаётся своим, но за машиной Стаса сторож стенд уже погасил: катить туда нечего.
  if (own) {
    const c = TARGETS[own].personal ? connected(TARGETS[own].host, env) : {};
    return { ...taken(own, await take(own)), ...(c.user || c.error ? { connected: c } : {}) };
  }

  const skipped = [];
  for (const target of targets) {
    const host = hostBlock(env, target);
    if (host) {
      skipped.push(host);
      continue;
    }
    const r = await locked(env, 'deploy-stand', async () => {
      const screen = screenHolder(env, target, me, ctx);
      return screen ? { code: EXIT.REFUSED, screen } : take(target);
    });
    if (r.code === EXIT.OK) return { ...taken(target, r), ...(skipped.length ? { skipped } : {}) };
    if (r.screen) skipped.push(r.screen);
    else if (r.holder && r.holder.alive !== false) skipped.push({ target, reason: 'held', holder: r.holder });
    else if (r.queue?.length) skipped.push({ target, reason: 'queue' });
    else skipped.push({ target, reason: 'error', error: r.error });
  }
  // claim --wait на человека за машиной не смотрит: к такому стенду в очередь не зовём.
  const next = skipped.find((s) => !['unreachable', 'error', 'connected'].includes(s.reason));
  // При занятом экране своя цель свободна: claim --wait взял бы её сразу, поверх чужих кликов. Ждать
  // цель соседа; после неё --stand возьмёт эту машину, а захват соседа больше не нужен.
  let hint = '';
  if (next) {
    // Отказ «занято» записывается на ту цель, которую подсказка зовёт ждать.
    log.push(logEvent('refused', next.screen ?? next.target, me.id, nameOf(me, ctx), new Date().toISOString(), { holder: logHolder(next.holder) }));
    hint = `; queue: deploy claim --target ${next.screen ?? next.target} --branch ${f.branch} --wait`;
    if (next.screen) hint += `, then claim --stand again and release ${next.screen}`;
  }
  return { code: EXIT.REFUSED, error: `no free stand for ${repo}: ${skipped.map(skipText).join('; ')}${hint}`, skipped };
}

// Запись очереди этого ждущего: его сессия и его процесс.
const isEntry = (e, sessionId, self) => e.sessionId === sessionId && e.pid === self.pid && e.pidStarted === self.pidStarted;

// Одно решение под блокировкой цели: захват ({code: 0, ...}), отказ ({code: 1, ...}) или, у ждущего
// (self не null), {waiting: true, ...} — встал или остался в очереди. Мёртвых ждущих снимает.
// w — память ждущего между опросами: deadBefore — ключ держателя, которого прошлый опрос уже видел
// мёртвым; selfDeadBefore — прошлый опрос не нашёл живой свою сессию; joinedAt — начало ожидания.
function step(env, target, me, ctx, kids, fields, self, log, w = {}) {
  const cur = readClaim(env, target);
  const q0 = readQueue(env, target);
  const now = new Date().toISOString();
  const isSelf = (e) => Boolean(self) && isEntry(e, me.id, self);
  // Своя запись продлевает аренду каждым опросом. Убитый ждущий ушёл из очереди последним своим renewed.
  const queue = q0.filter((e) => {
    if (isSelf(e) || waiterAlive(e, ctx)) return true;
    log.push(leftQueue(target, e, 'dead', e.renewed));
    return false;
  }).map((e) => (isSelf(e) ? { ...e, renewed: now } : e));
  const save = (q) => { if (JSON.stringify(q) !== JSON.stringify(q0)) writeQueue(env, target, q); };
  const myName = nameOf(me, ctx);
  const rec = recordOf(me, myName, { ...fields, since: now, updated: now });
  const extra = {};
  const live = cur ? liveness(cur, ctx) : null;
  // Сначала захват, потом очередь: status без блокировки читает очередь раньше захвата и поэтому не
  // увидит посреди передачи «свободна, никто не ждёт».
  const take = () => {
    writeClaim(env, target, rec);
    save(queue.filter((e) => !isSelf(e)));
    // Обновление своего захвата - не новый захват: ни released, ни claimed.
    if (cur && !extra.updated) log.push(released({ ...cur, target }, holderOf(cur, live), extra.takenFrom ? 'taken' : 'replaced', now));
    if (at >= 0) log.push(leftQueue(target, queue[at], 'claimed', now));
    if (!extra.updated) log.push(logEvent('claimed', target, rec.sessionId, rec.name, rec.since, { branch: rec.branch, pr: rec.pr }));
    return { code: EXIT.OK, target, claim: rec, ...extra, text: `${target}: claimed by ${rec.name ?? me.id} for ${fields.branch}` };
  };
  const at = queue.findIndex(isSelf);
  // Своя сессия умерла, а процесс жив (осиротевший фоновый claim --wait) — уходит сам, есть его запись в
  // очереди или нет. Мёртвой считается на втором опросе подряд, как держатель.
  let selfDead = false;
  if (self && !liveness({ sessionId: me.id, ...(me.agent ? { agent: me.agent } : {}), updated: w.joinedAt }, ctx).alive) {
    if (w.selfDeadBefore) {
      save(queue.filter((e) => !isSelf(e)));
      if (at >= 0) log.push(leftQueue(target, queue[at], 'gone', now));
      return { code: EXIT.REFUSED, error: `${target}: this session is no longer live; left the queue`, sessionGone: true, target, holder: cur ? holderOf(cur, live) : null };
    }
    selfDead = true;
  }
  // Та же сессия уже ждёт другим живым процессом — отказ до любого захвата (свой, потомка, свободной цели):
  // иначе два ждущих одной сессии оба ответили бы успехом.
  const twin = self && at < 0 ? queue.find((e) => e.sessionId === me.id) : null;
  if (twin) {
    save(queue);
    return { code: EXIT.REFUSED, error: `${target}: this session already waits in its queue (pid ${twin.pid}); stop that claim --wait first`, target, holder: cur ? holderOf(cur, live) : null, queue: queue.map((e) => waiterOf(e)) };
  }
  if (self && selfDead) {
    // Первый опрос без своей сессии: ничего не берём и не занимаем, ждём подтверждения.
    save(queue);
    return { waiting: true, joined: false, selfDead: true, position: at + 1, holder: cur ? holderOf(cur, live) : null, deadKey: null, queue: queue.map((e) => waiterOf(e)) };
  }
  if (cur && isMine(cur, me, live)) {
    // Ждущий уже в очереди, а цель тем временем взяла его же сессия обычным claim на другую ветку или PR:
    // не затираем её захват, уходим с отказом (иначе обе команды ответили бы успехом про разные ветки).
    if (self && (at >= 0 || w.joined) && (cur.branch !== fields.branch || (cur.pr ?? null) !== fields.pr)) {
      save(queue.filter((e) => !isSelf(e)));
      if (at >= 0) log.push(leftQueue(target, queue[at], 'claimed', now));
      const holder = holderOf(cur, live);
      return { code: EXIT.REFUSED, error: `${target}: this session took it meanwhile for ${heldBy(holder)}, not ${fields.branch}; left the queue`, target, holder };
    }
    rec.since = cur.since ?? now;
    if (!rec.name) rec.name = cur.name ?? null;
    extra.updated = true;
    return take();
  }
  // Предок берёт захват потомка сразу, мимо очереди (ADR 0002, 0003).
  if (cur && isKid(cur, kids, live)) {
    extra.takenFrom = holderOf(cur, live);
    return take();
  }
  const holder = cur ? holderOf(cur, live) : null;
  let free = !cur || !live.alive;
  // Ждущий опрашивает сотни раз в час, и один неполный снимок claude agents отдал бы ему цель живого
  // держателя: мёртвым держатель считается только на втором опросе подряд. Обычный claim — как в ADR 0002.
  let deadKey = null;
  if (self && cur && !live.alive) {
    deadKey = JSON.stringify([cur.sessionId, cur.since ?? null, cur.updated ?? null]);
    if (deadKey !== (w.deadBefore ?? null)) free = false;
  }
  // Перед вызывающим: у ждущего — все до его записи; у обычного claim — вся очередь, и ждущий его же
  // сессии тоже: цель берёт сам ждущий процесс, иначе он взял бы её снова после release этой сессии.
  const before = self ? (at < 0 ? queue : queue.slice(0, at)) : queue;
  if (free && before.length === 0) {
    if (cur) extra.replaced = { ...holder, reason: 'holder session is not live' };
    else extra.created = true;
    return take();
  }
  const waiters = queue.map((e) => waiterOf(e));
  if (!self) {
    save(queue);
    log.push(logEvent('refused', target, me.id, myName, now, { holder: free ? null : logHolder(holder) }));
    if (!free) return { code: EXIT.REFUSED, error: `${target} is held by ${heldBy(holder)}`, target, holder, queue: waiters };
    const first = waiters[0];
    const own = waiters.find((e) => e.sessionId === me.id);
    const hint = own ? `this session waits in it (pid ${own.pid}): its claim --wait takes the target, or stop that process first` : 'claim --wait to queue';
    return {
      code: EXIT.REFUSED, error: `${target} is free, but ${before.length} session(s) wait in its queue, first ${first.name ?? '?'} (${first.sessionId}); ${hint}`, target, holder, queue: waiters,
    };
  }
  const mine = at < 0
    ? [...queue, recordOf(me, myName, { branch: fields.branch, pr: fields.pr, ...self, since: now, updated: now, renewed: now, pollMs: pollMs(env) })]
    : queue;
  save(mine);
  if (at < 0) log.push(logEvent('queued', target, me.id, myName, now, { branch: fields.branch, pr: fields.pr, holder: logHolder(holder) }));
  return { waiting: true, joined: at < 0, position: mine.findIndex(isSelf) + 1, holder, deadKey, queue: mine.map((e) => waiterOf(e)) };
}

const nap = (ms, stop) => new Promise((resolve) => {
  const done = () => { clearTimeout(t); stop.wake = null; resolve(); };
  const t = setTimeout(done, ms);
  stop.wake = done;
});

// claim --wait: опрос под блокировкой до захвата, срока или сигнала. Сигнал только ставит флаг и
// будит сон — запись из очереди снимает сам цикл под блокировкой, иначе итерация могла бы взять
// захват, пока обработчик отвечает «прервано».
async function waitLoop(env, target, me, ctx0, fields, self, timeoutS, started, stop) {
  const deadline = started + timeoutS * 1000;
  const poll = pollMs(env);
  let ctx = ctx0;
  let queuedAt = null; // первое вступление в очередь: от него считается waited
  let last = null;
  // joined — команда хоть раз вставала в очередь (её запись могли потом снять по аренде).
  const w = { deadBefore: null, selfDeadBefore: false, joinedAt: new Date(started).toISOString(), joined: false };
  const warnings = [];
  const note = async (log) => {
    const warn = await writeDeployLog(env, log);
    if (warn && !warnings.includes(warn)) warnings.push(warn);
  };
  const done = (res) => (warnings.length ? { ...res, warnings } : res);
  const leave = async (outcome) => {
    // Снять свою запись — только если вставали в очередь; без снимка живости (чужих судят по процессу и
    // аренде) и с коротким ожиданием блокировки. Не вышло — процесс всё равно уходит, и его запись снимет
    // следующий claim по мёртвому pid.
    if (!w.joined) return null;
    for (let i = 0; i < 2; i++) {
      try {
        const c = { env, at: Date.now() };
        const log = [];
        const left = await withLock({ dir: dirOf(env), env }, lockName(target), () => {
          const q0 = readQueue(env, target);
          const q = q0.filter((e) => {
            const own = isEntry(e, me.id, self);
            if (!own && waiterAlive(e, c)) return true;
            log.push(leftQueue(target, e, own ? outcome : 'dead', own ? new Date().toISOString() : e.renewed));
            return false;
          });
          if (q.length !== q0.length) writeQueue(env, target, q);
          return q.map((e) => waiterOf(e));
        }, { waitMs: LEAVE_LOCK_MS });
        await note(log);
        return left;
      } catch { /* ещё раз */ }
    }
    return null;
  };
  try {
    for (;;) {
      if (stop.sig || Date.now() >= deadline) break;
      if (!ctx) {
        ctx = { env, at: Date.now() };
        snapOf(ctx); // до блокировки: claude agents — до 15 с
      }
      const kids = claimKids(target, me, ctx);
      let r;
      const log = [];
      try {
        // Блокировку ждём не дольше остатка срока; срок и сигнал — ещё раз под ней: пока ждали flock,
        // мог прийти сигнал или выйти срок, и тогда захват не берём.
        const bus = { dir: dirOf(env), env };
        const waitMs = Math.max(1, Math.min(lockWaitMs(bus), deadline - Date.now()));
        r = await withLock(bus, lockName(target), () => (stop.sig || Date.now() >= deadline ? null : step(env, target, me, ctx, kids, fields, self, log, w)), { waitMs });
      } catch (e) {
        if (e instanceof ClaimUnreadable) {
          await leave('interrupted');
          return done({ code: EXIT.REFUSED, error: e.message, target });
        }
        // Блокировку не дали за срок или flock прервал сигнал — следующий круг. Опрос не состоялся:
        // счёт «мёртв два опроса подряд» начинается заново.
        if (stop.sig || e.message === 'lock timeout') {
          r = null;
          w.deadBefore = null;
          w.selfDeadBefore = false;
        }
        else {
          await leave('interrupted');
          throw e;
        }
      }
      const polled = Date.now(); // до записи журнала: её замок не входит в waited
      await note(log);
      ctx = null; // каждый круг — свежий снимок живости
      if (r && !r.waiting) {
        if (r.code === EXIT.OK && queuedAt !== null) r.waited = Math.round((polled - queuedAt) / 1000);
        return done(r);
      }
      if (r) {
        last = r;
        if (r.joined) {
          w.joined = true;
          queuedAt ??= polled;
        }
        w.deadBefore = r.deadKey; // не мёртв на этом опросе — счёт заново
        w.selfDeadBefore = Boolean(r.selfDead);
      }
      const left = deadline - Date.now();
      if (left > 0 && !stop.sig) await nap(Math.min(poll, left), stop);
    }
    const queue = await leave(stop.sig ? 'interrupted' : 'timeout');
    const tail = { target, holder: last?.holder ?? null, ...(queue ? { queue } : {}) };
    if (stop.sig) return done({ code: EXIT.REFUSED, error: `${target}: claim --wait interrupted by ${stop.sig}; left the queue`, interrupted: stop.sig, ...tail });
    return done({ code: EXIT.TIMEOUT, error: `${target}: gave up waiting after ${timeoutS} s; left the queue`, timedOut: true, ...tail });
  } finally {
    stop.wake?.();
  }
}

export async function release(args, opts, env) {
  const p = prepare('release', args, opts, env);
  if (p.fail) return p.fail;
  const { target, ctx } = p;
  const w = await whoCalls(opts, ctx, target);
  if (w.fail) return w.fail;
  const { me } = w;
  const force = opts.force === true;
  const kids = descendantsOf(me, ctx);

  const log = [];
  const res = await locked(env, target, () => {
    const cur = readClaim(env, target);
    if (!cur) return { code: EXIT.OK, target, released: null, text: `${target}: not claimed, nothing to release` };
    const live = liveness(cur, ctx);
    const holder = holderOf(cur, live);
    const drop = (how) => {
      rmSync(fileOf(env, target), { force: true });
      log.push(released({ ...cur, target }, holder, how, new Date().toISOString()));
    };
    // manual снимает только --force, и из терминала тоже: «свой» у manual — любой без сессии.
    const manual = cur.sessionId === MANUAL;
    if (!manual && isMine(cur, me, live)) {
      drop('released');
      return { code: EXIT.OK, target, released: holder, text: `${target}: released` };
    }
    if (!manual && isKid(cur, kids, live)) {
      drop('taken');
      return { code: EXIT.OK, target, released: holder, takenFrom: holder, text: `${target}: released (taken from ${holder.name ?? holder.sessionId})` };
    }
    if (force) {
      drop('forced');
      return { code: EXIT.OK, target, released: holder, forced: true, text: `${target}: released by force, holder was ${heldBy(holder)}` };
    }
    const why = manual ? 'a manual claim goes only with release --force' : 'only the holder releases it (--force for a manual release)';
    return { code: EXIT.REFUSED, error: `${target} is held by ${heldBy(holder)}; ${why}`, target, holder };
  });
  return journaled(env, res, log);
}

// Штамп плагина (deploy-stamp.json, пишет скрипт выкатки): объект или причина, по которой ему нельзя верить.
// Файл мог лечь с BOM (PowerShell) и CRLF; JSON.parse переживает CRLF и пробелы JSON, один BOM снимаем сами
// (trim() и второй BOM снимать нельзя: он сотрёт то, что JSON не считает пробелом, и испорченный файл станет «верным»).
// Ветки по умолчанию: плагин возвращают на них после мержа (штамп с ними при --branch X — не отказ, см. judgeStamps).
const DEFAULT_BRANCHES = ['master', 'main'];
const STAMP_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
function parseStamp(text, plugin) {
  let o;
  try { o = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return { bad: 'is not valid JSON' }; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { bad: 'is not a JSON object' };
  if (typeof o.commit !== 'string' || !STAMP_COMMIT.test(o.commit)) return { bad: 'has no full commit sha' };
  if (typeof o.branch !== 'string' || !o.branch.trim()) return { bad: 'has no branch' };
  if (typeof o.dirty !== 'boolean') return { bad: 'has no boolean dirty' };
  // Штамп чужого плагина в этой папке (скопировали папку целиком) — не доказательство про этот.
  if (o.plugin !== plugin) return { bad: `is the stamp of ${typeof o.plugin === 'string' ? JSON.stringify(o.plugin) : 'no plugin'}` };
  return { stamp: { commit: o.commit.toLowerCase(), branch: o.branch, dirty: o.dirty, builtAt: typeof o.builtAt === 'string' ? o.builtAt : null } };
}

// Штампы плагинов цели одним ssh (cmd.exe на цели раскрывает %APPDATA%): {stamps: {плагин: штамп}, notes}
// или {warning} (не дошли, не прочли). Плагин без штампа и битый штамп — в notes, не отказ. Маркеры
// ##stamp/##end разделяют файлы; echo. между ними — на случай файла без перевода строки в конце;
// 2>nul — отсутствие файла не ошибка, ##end в конце — доказательство, что cmd дошёл до конца.
function remoteStamps(target, env) {
  const t = TARGETS[target];
  const { plugins, dir, file } = t.stamp;
  const cmd = `${plugins.map((p) => `echo ##stamp ${p} & type "${dir.replace('{plugin}', p)}\\${file}" 2>nul & echo.`).join(' & ')} & echo ##end`;
  const r = spawnSync(env.CLAUDE_WT_SSH || 'ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', t.host, cmd], { encoding: 'utf8', timeout: SSH_TIMEOUT_MS, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const where = `${t.host}:${t.path}`;
  const why = String(r.stderr ?? '').trim().split(/\r?\n/).slice(-1)[0] || r.error?.message || (r.signal ? `killed by ${r.signal}` : `exit code ${r.status}`);
  if (r.error || r.signal || r.status === 255) return { warning: `${where} is not reachable (${why}): the deployed build is not verified` };
  if (r.status !== 0) return { warning: `cannot read the deploy stamps on ${where} (${why}): not verified` };
  // Ровно по одному маркеру каждого плагина, в порядке запроса, и один ##end: строка-маркер внутри чужого
  // файла (или лишний вывод) не должна затереть соседний штамп — такой ответ не верим целиком.
  const body = new Map();
  const markers = [];
  let cur = null;
  for (const line of String(r.stdout).split(/\r?\n/)) {
    const m = /^##(?:stamp (\S+)|(end))\s*$/.exec(line.replace(/^\uFEFF/, ''));
    if (m) {
      markers.push(m[1] ?? '##end');
      cur = m[1] ?? null;
      if (cur) body.set(cur, []);
    } else if (cur) body.get(cur).push(line);
  }
  if (markers.join('\n') !== [...plugins, '##end'].join('\n')) return { warning: `unexpected answer from ${where} (the stamp listing is not one record per plugin and an end marker): not verified` };
  const stamps = {};
  const notes = [];
  for (const p of plugins) {
    const text = body.get(p).join('\n');
    if (!text.trim()) {
      notes.push(`${p} is not stamped (never deployed, or deployed by a script that writes no stamp): skipped`);
      continue;
    }
    const s = parseStamp(text, p);
    if (s.bad) notes.push(`the stamp of ${p} ${s.bad}: skipped`);
    else stamps[p] = s.stamp;
  }
  return { stamps, notes };
}

// Вердикт check по штампам: {refuse: {...поля ответа}} или {ok: {...поля ответа}}.
function judgeStamps(h, branch, target) {
  const entries = Object.entries(h.stamps);
  const warnings = [...h.notes];
  if (!entries.length) {
    return { ok: { headVerified: false, head: null, warnings: [...warnings, `no plugin of ${target} carries a deploy stamp: the deployed build is not verified`] } };
  }
  const stamps = Object.fromEntries(entries);
  for (const [p, s] of entries) {
    if (s.dirty) warnings.push(`${p} was built from a dirty working tree (commit ${s.commit.slice(0, 9)})`);
  }
  // Скрипт выкатывает один плагин за запуск: второй остаётся на ветке по умолчанию (master, main), куда плагин
  // возвращают, — это не отказ. Ветка штампа — как её напечатал git, без обрезки; HEAD — отсоединённая сборка,
  // не ветка ни при каком --branch. С --branch master/main штамп другой ветки по умолчанию — чужая ветка.
  const trunk = (b) => DEFAULT_BRANCHES.includes(b);
  const short = (s) => s.commit.slice(0, 9);
  const mine = entries.filter(([, s]) => s.branch === branch && branch !== 'HEAD');
  const rest = entries.filter((e) => !mine.includes(e));
  const parked = trunk(branch) ? [] : rest.filter(([, s]) => trunk(s.branch));
  const wrong = rest.filter((e) => !parked.includes(e));
  if (wrong.length) {
    const heads = [...new Set(wrong.map(([, s]) => s.branch))].join(', ');
    return { refuse: { error: `${target}: the deployed build is from ${wrong.map(([p, s]) => `${p} ${s.branch === 'HEAD' ? 'detached HEAD' : s.branch} (${short(s)})`).join(', ')}, not ${branch}`, headVerified: true, head: heads, stamps, ...(warnings.length ? { warnings } : {}) } };
  }
  // Ни один плагин не на ветке: забыли выкатить — главное, что ловит check.
  if (!mine.length) {
    const heads = [...new Set(parked.map(([, s]) => s.branch))].join(', ');
    return { refuse: { error: `${target}: branch ${branch} is not deployed: every stamped plugin is on ${heads} (${parked.map(([p, s]) => `${p} ${short(s)}`).join(', ')})`, headVerified: true, head: heads, stamps, ...(warnings.length ? { warnings } : {}) } };
  }
  for (const [p, s] of parked) warnings.push(`${p} is on ${s.branch} (${short(s)}): not part of this branch's deploy`);
  if (new Set(mine.map(([, s]) => s.commit)).size > 1) warnings.push('the plugins are built from different commits (a partial deploy?)');
  return { ok: { headVerified: true, head: branch, stamps, ...(warnings.length ? { warnings } : {}) } };
}

const localPath = (t, env) => t.path.replace(/^~(?=\/|$)/, env.HOME || homedir());
// GIT_DIR и компания (вызов из git-хука) git ставит выше -C: прочёл бы чужой репозиторий.
const gitEnv = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => !GIT_REPO_ENV.has(k)));
const gitOut = (path, args, env) => {
  const r = spawnSync('git', ['-C', path, ...args], { encoding: 'utf8', timeout: SSH_TIMEOUT_MS, env: gitEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
  return r.status === 0 ? String(r.stdout) : '';
};
const shellArg = (s) => (/^[\w./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

// Готовые команды починки, когда копия на цели не на ветке: {fix: [команды], warnings?} или {}. Два
// случая: detached HEAD и (только локальная цель) ветка занята другим worktree — тогда checkout не
// пройдёт. Команду выполнят не глядя: ветка с чем-то кроме букв, цифр и ./_- — без команд.
function fixOf(target, branch, head, env) {
  const t = TARGETS[target];
  if (!/^(?!-)[\w./-]+$/.test(branch)) return {};
  if (t.os !== 'local') {
    if (head !== 'HEAD') return {};
    const git = t.os === 'win' ? `cd /d ${t.path} && git checkout ${branch}` : `git -C ${t.path} checkout ${branch}`;
    return { fix: [`ssh ${t.host} "${git}"`] };
  }
  const path = localPath(t, env);
  const real = (p) => { try { return realpathSync(p); } catch { return p; } };
  const holder = gitOut(path, ['worktree', 'list', '--porcelain'], env).split('\n\n')
    .map((block) => block.split('\n'))
    .find((lines) => lines.includes(`branch refs/heads/${branch}`));
  const wt = holder?.[0].replace(/^worktree /, '');
  const busy = wt && real(wt) !== real(path);
  if (!busy && head !== 'HEAD') return {};
  return {
    fix: [...(busy ? [`git -C ${shellArg(wt)} checkout --detach`] : []), `git -C ${shellArg(path)} checkout ${branch}`],
    ...(busy && gitOut(wt, ['status', '--porcelain'], env).trim() ? { warnings: [`${wt} has uncommitted changes: they are not in ${branch}`] } : {}),
  };
}

// Ветка рабочей копии на цели: {branch} или {warning} (не дошли, не прочли).
function remoteHead(target, env) {
  const t = TARGETS[target];
  if (t.stamp) return remoteStamps(target, env);
  let bin;
  let argv;
  let runEnv = env;
  if (t.os === 'local') {
    bin = 'git';
    argv = ['-C', localPath(t, env), 'rev-parse', '--abbrev-ref', 'HEAD'];
    runEnv = gitEnv(env);
  } else {
    const cmd = t.os === 'win'
      ? `cd /d ${t.path} && git rev-parse --abbrev-ref HEAD`
      : `git -C ${t.path} rev-parse --abbrev-ref HEAD`;
    bin = env.CLAUDE_WT_SSH || 'ssh';
    argv = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', t.host, cmd];
  }
  const r = spawnSync(bin, argv, { encoding: 'utf8', timeout: SSH_TIMEOUT_MS, env: runEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const where = t.host ? `${t.host}:${t.path}` : t.path;
  const why = String(r.stderr ?? '').trim().split(/\r?\n/).slice(-1)[0] || r.error?.message || (r.signal ? `killed by ${r.signal}` : `exit code ${r.status}`);
  if (r.error || r.signal || (t.os !== 'local' && r.status === 255)) {
    return { warning: `${where} is not reachable (${why}): the working copy's branch is not verified` };
  }
  if (r.status !== 0) return { warning: `cannot read the branch of ${where} (${why}): not verified` };
  const branch = String(r.stdout).trim().split(/\r?\n/).pop()?.trim();
  return branch ? { branch } : { warning: `empty answer from ${where}: not verified` };
}

export async function check(args, opts, env) {
  const log = [];
  return journaled(env, await checkClaim(args, opts, env, log), log);
}

async function checkClaim(args, opts, env, log) {
  const p = prepare('check', args, opts, env);
  if (p.fail) return p.fail;
  const { target, ctx } = p;
  if (TARGETS[target].queue) return { code: EXIT.REFUSED, error: `${target} is a queue: nothing to check or merge, only claim and release`, target };
  const branch = branchOf(opts);
  if (!branch) return { code: EXIT.REFUSED, error: '--branch <branch> is required', target };
  const w = await whoCalls(opts, ctx, target);
  if (w.fail) return w.fail;
  const { me } = w;
  const kids = descendantsOf(me, ctx);

  const r = await locked(env, target, () => {
    const cur = readClaim(env, target);
    if (!cur) return { code: EXIT.REFUSED, error: `${target} is not claimed: run deploy claim first`, target, holder: null };
    const live = liveness(cur, ctx);
    const holder = holderOf(cur, live);
    const mine = isMine(cur, me, live);
    if (!mine && !isKid(cur, kids, live)) return { code: EXIT.REFUSED, error: `${target} is held by ${heldBy(holder)}, not by you`, target, holder };
    if (cur.branch !== branch) return { code: EXIT.REFUSED, error: `${target} is claimed for branch ${cur.branch}, not ${branch}`, target, holder };
    if (cur.sessionId === me.id) return { claim: cur };
    // Захват потомка (или свой под старым id треда codex): вызывающий становится держателем.
    const now = new Date().toISOString();
    const rec = recordOf(me, nameOf(me, ctx), { ...dropAgent(cur), ...(mine ? {} : { since: now }), updated: now });
    writeClaim(env, target, rec);
    if (!mine) {
      log.push(released({ ...cur, target }, holder, 'taken', now), logEvent('claimed', target, rec.sessionId, rec.name, now, { branch: rec.branch, pr: rec.pr ?? null }));
    }
    return { claim: rec, ...(mine ? {} : { takenFrom: holder }) };
  });
  if (r.code !== undefined) return r;

  const out = { code: EXIT.OK, target, claim: r.claim, ...(r.takenFrom ? { takenFrom: r.takenFrom } : {}) };
  if (opts['no-remote'] === true) return { ...out, headVerified: false, remote: 'skipped', text: `${target}: claimed by you for ${branch} (working copy not checked)` };
  // Проба — без блокировки (ssh до 15 с, а claim ждёт блокировку 10 с); после неё захват
  // перечитываем под блокировкой: пока шла проба, его мог взять предок или снять держатель.
  const h = remoteHead(target, env);
  const moved = await locked(env, target, () => {
    const cur = readClaim(env, target);
    // Любая запись после первого чтения (ветка туда и обратно, новый PR) меняет updated: сверяем всю запись.
    if (cur && JSON.stringify(cur) === JSON.stringify({ ...r.claim, target })) return null;
    const holder = cur ? holderOf(cur, liveness(cur, ctx)) : null;
    const now = holder ? `held by ${heldBy(holder)}` : 'not claimed';
    return { code: EXIT.REFUSED, error: `${target}: the claim changed while the working copy was checked, now ${now}`, target, holder };
  });
  if (moved) return moved;
  if (h.warning) return { ...out, headVerified: false, head: null, warnings: [h.warning], text: `${target}: claimed by you for ${branch}; ${h.warning}` };
  if (h.stamps) {
    const v = judgeStamps(h, branch, target);
    if (v.refuse) return { code: EXIT.REFUSED, ...v.refuse, target, claim: r.claim, ...(r.takenFrom ? { takenFrom: r.takenFrom } : {}) };
    const stampNote = (v.ok.warnings ?? []).length ? `; ${v.ok.warnings.join('; ')}` : '';
    return { ...out, ...v.ok, text: v.ok.headVerified ? `${target}: claimed by you, deployed build from ${branch}${stampNote}` : `${target}: claimed by you for ${branch}${stampNote}` };
  }
  if (h.branch !== branch) {
    const fix = fixOf(target, branch, h.branch, env);
    const how = fix.fix ? `; fix: ${fix.fix.join(' && ')}` : '';
    return { code: EXIT.REFUSED, error: `${target}: the working copy is on ${h.branch}, not ${branch}${how}`, target, claim: r.claim, headVerified: true, head: h.branch, ...fix, ...(r.takenFrom ? { takenFrom: r.takenFrom } : {}) };
  }
  return { ...out, headVerified: true, head: h.branch, text: `${target}: claimed by you, working copy on ${branch}` };
}

// check и, только при его 0, gh pr merge. PR берётся из репо цели (не из cwd) и должен быть из той же
// ветки, иначе проверка защищала бы не тот мерж; --match-head-commit — чтобы пуш между просмотром PR и
// мержем не уехал вместе с ним.
export async function merge(args, opts, env) {
  const a = argsOf('merge', args, opts);
  if (a.fail) return a.fail;
  const t = targetOf(opts);
  if (t.fail) return t.fail;
  const { target } = t;
  const { pr: prArg, ...rest } = opts;
  if (!/^[1-9][0-9]*$/.test(String(prArg))) return { code: EXIT.REFUSED, error: '--pr <number> is required; nothing merged', target };
  const pr = Number(prArg);

  const checked = await check(args, rest, env);
  if (checked.code !== EXIT.OK) return { ...checked, merged: false };

  const { repo } = TARGETS[target];
  const { branch } = checked.claim;
  const gh = ghRunner(env);
  const no = (error, code = EXIT.REFUSED) => ({ code, error: `${target}: ${error}`, target, pr, merged: false });
  const view = async () => {
    const r = await gh(['pr', 'view', String(pr), '--repo', repo, '--json', 'state,headRefName,headRefOid,isCrossRepository']);
    if (!r.ok) return { error: r.error };
    try { return { v: JSON.parse(r.stdout) }; } catch { return { error: 'gh gave bad JSON' }; }
  };
  const before = await view();
  if (before.error) return no(`cannot read PR #${pr} of ${repo} (${before.error}); nothing merged`);
  const { state, headRefName, headRefOid, isCrossRepository } = before.v ?? {};
  if (state !== 'OPEN') return no(`PR #${pr} of ${repo} is ${state}, not OPEN; nothing merged`);
  if (isCrossRepository !== false || headRefName !== branch) {
    return no(`PR #${pr} of ${repo} is from ${isCrossRepository !== false ? 'a fork, ' : ''}branch ${headRefName}, not ${branch}; nothing merged`);
  }
  if (!/^[0-9a-f]{40,64}$/.test(headRefOid ?? '')) return no(`PR #${pr} of ${repo} has no head commit in the answer of gh; nothing merged`);
  const run = await gh(['pr', 'merge', String(pr), '--repo', repo, '--merge', '--match-head-commit', headRefOid], { timeoutMs: GH_MERGE_TIMEOUT_MS });
  if (!run.ok) {
    // Отказ gh ещё не значит «не смержено» (таймаут, обрыв после запроса): спрашиваем PR.
    const after = await view();
    if (after.error) return { ...no(`${run.error}; PR #${pr} cannot be read back: check it before retrying`, EXIT.UNKNOWN), merged: null };
    if (after.v?.state !== 'MERGED') return no(`${run.error}; not merged`);
  }
  return {
    code: EXIT.OK, target, pr, repo, branch, merged: true, head: headRefOid, headVerified: checked.headVerified,
    ...(checked.warnings ? { warnings: checked.warnings } : {}), ...(checked.takenFrom ? { takenFrom: checked.takenFrom } : {}),
  };
}

export async function status(args, opts, env) {
  const a = argsOf('status', args, opts);
  if (a.fail) return a.fail;
  let list = Object.keys(TARGETS);
  if (opts.target !== undefined) {
    const t = targetOf(opts);
    if (t.fail) return t.fail;
    list = [t.target];
  }
  const ctx = { env, at: Date.now() };
  // Без блокировки и без записи: мёртвых ждущих status не показывает, снимает их следующий claim.
  const readOr = (read) => {
    try {
      return { value: read() };
    } catch (e) {
      if (e instanceof ClaimUnreadable) return { error: e.message };
      throw e;
    }
  };
  const rows = list.map((target) => {
    // Очередь раньше захвата: при передаче цели захват пишется раньше очереди (step, take).
    const q = readOr(() => readQueue(env, target));
    const c = readOr(() => readClaim(env, target));
    const queue = (q.value ?? []).map((e) => waiterOf(e, ctx)).filter((e) => e.alive).map(({ alive: _a, ...e }) => e);
    const error = [c.error, q.error].filter(Boolean).join('; ') || undefined;
    return {
      target, holder: c.value ? holderOf(c.value, liveness(c.value, ctx)) : null, queue, ...(error ? { error } : {}),
    };
  });
  const warnings = ctx.snap?.agents === null ? ['claude agents --json failed: holders and waiters count as alive'] : undefined;
  const errors = rows.filter((r) => r.error).map((r) => r.error);
  const line = (r) => {
    const head = r.holder ? `${heldBy(r.holder)}${r.holder.alive ? '' : ' [not live]'}` : 'free';
    const q = r.queue.length ? `; queue: ${r.queue.map((e) => `${e.name ?? e.sessionId} (${e.branch})`).join(', ')}` : '';
    return `${r.target}: ${r.error ? `UNREADABLE: ${r.error}` : `${head}${q}`}`;
  };
  const text = rows.map(line).join('\n');
  // Нечитаемый захват — не «свободно»: exit 1, остальные цели всё равно в targets.
  return {
    code: errors.length ? EXIT.REFUSED : EXIT.OK, targets: rows, ...(errors.length ? { error: errors.join('; ') } : {}), ...(warnings ? { warnings } : {}), text,
  };
}
