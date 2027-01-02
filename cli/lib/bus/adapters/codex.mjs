// Адаптер codex: до подключения хуков работает push через `codex queue`, сроков ответа и своего канала у пары
// codex нет, удерживать нечего (письмо в занятый тред ждёт в очереди самого codex). В шину вступает только окно,
// которое запустил claude-wt agent codex (метка CLAUDE_WT_AGENT=codex в окружении), и только SessionStart-хуком.
// Какая это сессия в командах msg, говорит CODEX_THREAD_ID; CLAUDE_CODE_SESSION_ID codex не читает.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkId, isObject, journal, readJson, withLock, writeJson,
} from '../store.mjs';
import { paths, UUID } from '../../sources.mjs';
import { AUTO_ENV } from '../../calls.mjs';
import {
  FLAGS_ENV, parseFlags, recordCodexSession, validFlags,
} from './codex-sessions.mjs';
import { claimMail as claimCodexMail, dropHookState, hookState, mailOutput, reserveWake, saveHookState, wakeToken } from '../codex-hook.mjs';
import { markExternalMail } from '../mail-marks.mjs';
import { firstGroup } from '../mailbox.mjs';
import { sameServed, getMember, currentMember, listMembers, register, servedBy } from '../members.mjs';
import { isFullBoot, PROC_UNKNOWN, processState, sameProcess } from '../proc.mjs';
import { UNKNOWN_SESSION } from '../identity.mjs';
import { errorCode } from '../render.mjs';
import {
  bellGeneration, bellMailRecipientCurrent, cancelMailMute, onRegisterLocked, prepareMailMute, retireMovedBellMail, syncWakeMute, wakeMuteRequest,
} from './codex-bell-mail.mjs';
import {
  RETRY_PAUSES_MS, realSleep, reasonOf, SOURCES, text,
} from './common.mjs';

// Первый промпт без задачи: SessionStart codex приходит только после первого промпта (проба 1).
export const FIRST_PROMPT = 'Answer with the single word READY.';
// То же при resume без своего промпта: ход всё равно нужен (resume без него SessionStart не зовёт), а на голый
// READY codex изредка продолжал прошлую работу.
export const RESUME_PROMPT = 'This session was reopened. Do not continue any task and do not run any tools. '
  + 'Answer with the single word READY.';
// Метка шины и имя окна: их ставит claude-wt agent codex, codex передаёт их хуку.
export const AGENT_ENV = 'CLAUDE_WT_AGENT';
export const NAME_ENV = 'CLAUDE_WT_AGENT_NAME';
// spawn-id окна, которое открыл session spawn --agent codex: его ставит claude-wt-new, claude-wt agent передаёт
// codex. Хук по нему дописывает id codex в запись ребёнка (session close находит по нему процесс). Дальше хука
// не уходит (cleanEnv): повтор получает его во входных данных.
export const SPAWN_ENV = 'CLAUDE_WT_SPAWN_ID';
// Входные данные отдельного процесса повтора (JSON). Только для него: ни команды, ни флага, ни строки справки.
export const RETRY_ENV = 'CLAUDE_WT_CODEX_RETRY';
// Срок одного `codex queue`; переменная - для тестов.
const QUEUE_TIMEOUT_MS = 60000;
const TIMEOUT_ENV = 'CLAUDE_WT_CODEX_TIMEOUT_MS';

const TOOL = 'codex';
const QUIET = { code: 0 };
const BLOCK_WAKE = { code: 0, stdout: JSON.stringify({ decision: 'block', reason: 'Stale wake token' }) };
const DELETED = ' (deleted)';
const CLI = fileURLToPath(new URL('../../../claude-wt.mjs', import.meta.url));

const codeOf = (e) => (typeof e?.code === 'string' && /^[A-Z0-9_]+$/.test(e.code) ? e.code : 'error');

// --- какой это процесс codex ---

// Списки ниже сверены с `codex --help` 0.172.0. Подкоманду ближайшего codex в SessionStart не читали: argv
// окна выведен из процесса окна, запущенного claude-wt agent codex (хук codex в той пробе не ставился).
// Подкоманды codex, которые не окно (resume и fork - окно). Несколько старых имён не из справки 0.172
// оставлены: они ничего не портят.
const NOT_WINDOW = new Set([
  'agents', 'exec', 'e', 'review', 'login', 'logout', 'mcp', 'plugin', 'app-server', 'remote-control', 'completion',
  'update', 'doctor', 'sandbox', 'debug', 'apply', 'a', 'queue', 'archive', 'delete', 'migrate-rollouts',
  'migrate-nfs-db', 'unarchive', 'cloud', 'exec-server', 'features', 'help',
  'mcp-server', 'generate-ts', 'responses-api-proxy', 'stdio-to-uds',
]);
// Глобальные флаги без значения (--full-auto и --yolo в справке 0.172 нет, оставлены). Незнакомые флаги
// без «=» могут взять следующее слово: что идёт за ними, может быть и значением, и подкомандой.
const NO_VALUE = new Set([
  '--no-daemon', '--strict-config', '--oss', '--approve-for-me', '--dangerously-bypass-approvals-and-sandbox',
  '--dangerously-bypass-hook-trust', '--worktree', '--search', '--no-alt-screen', '--full-auto', '--yolo',
  '-h', '--help', '-V', '--version',
]);
// Глобальные флаги со значением: следующее слово (если это не флаг) - всегда значение, а не подкоманда.
// -i/--image принимает несколько значений; здесь - одно, а следующие слова идут по общим правилам (через
// запятую codex их тоже принимает).
const VALUE = new Set([
  '-c', '--config', '-m', '--model', '-p', '--profile', '-s', '--sandbox', '-a', '--ask-for-approval',
  '-C', '--cd', '-i', '--image', '--add-dir', '--enable', '--disable', '--local-provider', '--remote',
  '--remote-auth-token-env',
]);
const WORD = /^[a-z][a-z0-9-]*$/;

// argv ближайшего codex: 'interactive' - окно (без подкоманды, с промптом, resume или fork) с --no-daemon,
// иначе 'other'. Слово после флага из VALUE - его значение. Подкоманда - первое позиционное слово, если все
// слова перед ним могли быть значениями незнакомых флагов.
// Подкоманда не окна, которая могла стоять на этом месте при любом прочтении флагов, - 'other'. Незнакомое
// слово там, где значения флага быть не может, - тоже подкоманда (новая, не окно). Слова после `--` -
// промпт, --no-daemon среди них не считается.
function windowKind(argv) {
  const args = Array.isArray(argv) ? argv.slice(1) : [];
  let noDaemon = false;
  let mayTake = false; // предыдущее слово - флаг, который мог взять это слово значением
  let open = true; // все прежние позиционные могли быть значениями: это слово ещё может быть подкомандой
  let decided = false; // подкоманда (resume, fork) или промпт уже найдены
  let value = false; // предыдущее слово - флаг из VALUE: это слово - его значение
  for (const a of args) {
    if (a === '--') break;
    if (a.startsWith('-') && a !== '-') {
      if (a === '--no-daemon') noDaemon = true;
      value = VALUE.has(a);
      // --flag=value и -mVALUE значение уже несут.
      mayTake = !value && !a.includes('=') && !NO_VALUE.has(a) && !/^-[^-]./.test(a);
      continue;
    }
    if (value) {
      value = false;
      continue;
    }
    if (!decided && open) {
      if (a === 'resume' || a === 'fork') decided = true;
      else if (NOT_WINDOW.has(a)) return 'other';
      else if (!mayTake && WORD.test(a)) return 'other';
      else if (!mayTake) decided = true;
    }
    open = open && mayTake;
    mayTake = false;
  }
  return noDaemon ? 'interactive' : 'other';
}

// Бинарник того же codex, что у живого процесса (у хука и CLI может быть другой PATH). exe с хвостом
// « (deleted)» (codex обновили) - тот же путь, если там уже лежит новый файл. Иначе CODEX_BIN, затем codex.
export function codexBinary(proc, env = process.env) {
  return liveExe(proc) ?? text(env?.CODEX_BIN) ?? 'codex';
}

// Бинарник живого процесса, если он на месте, иначе null. Общее с agy.
export function liveExe(proc) {
  const exe = typeof proc?.exe === 'string' ? proc.exe : '';
  if (exe === '') return null;
  if (!exe.endsWith(DELETED)) return exe;
  const path = exe.slice(0, -DELETED.length);
  return path !== '' && existsSync(path) ? path : null;
}

const timeoutOf = (env) => {
  const ms = Number(env?.[TIMEOUT_ENV]);
  return Number.isFinite(ms) && ms > 0 ? ms : QUEUE_TIMEOUT_MS;
};

// Окружение отдельных процессов: без входных данных повтора, иначе доставка решила бы, что она - повтор.
export function cleanEnv(env) {
  const out = { ...env };
  delete out[RETRY_ENV];
  delete out[SPAWN_ENV];
  delete out[FLAGS_ENV];
  return out;
}

// --- связь spawn-id с id codex ---

// Записи детей - там же, где их пишет claude-wt-new (legacyPaths().childrenDir).
const childrenDir = (env) => paths(env ?? {}).childrenDir;

// Запись ребёнка spawnId (claude-wt-new, agent: codex) получает agentId: id этого разговора codex. Записи нет,
// она не codex или не того spawn-id - ничего. Уже записан другой id (переменная протекла в другой разговор, или
// окно сделало clear: session close пройдёт цепочку movedTo от первого id) - не переписывается. Чтение, проверка и
// запись - под блокировкой шины children (два хука одного spawn-id не перепишут друг друга), запись - атомарно,
// как у claude-wt-new. Сбой (и блокировку не взять) - строка журнала, регистрация от него не срывается.
export async function linkSpawn(bus, tool, spawnId, id, opts = {}) {
  if (spawnId === null || !UUID.test(spawnId)) return;
  try {
    const file = join(childrenDir(bus.env), `${spawnId.toLowerCase()}.json`);
    await withLock(bus, 'children', () => {
      const rec = readJson(file);
      if (!isObject(rec)) return;
      if (String(rec.sessionId).toLowerCase() !== spawnId.toLowerCase() || rec.agent !== tool) return;
      if (rec.agentId === id) return;
      if (rec.agentId !== undefined) {
        journal(bus, {
          ev: 'spawn-link-skipped', id, spawnId, agentId: rec.agentId,
        });
        return;
      }
      writeJson(file, { ...rec, agentId: id });
    }, { waitMs: opts.waitMs });
  } catch (e) {
    journal(bus, {
      ev: 'spawn-link-failed', id, spawnId, error: errorCode(e),
    });
  }
}

// --- отдельные процессы хука ---

// claude-wt <args> отдельно от хука: своя сессия и группа процессов, stdio закрыты (вывод хука codex
// попал бы в контекст модели, а codex ждал бы конца канала), хук его не ждёт.
function spawnDetached(args, env) {
  const child = spawn(process.execPath, [CLI, ...args], { detached: true, stdio: 'ignore', env });
  child.on('error', () => {});
  child.unref();
}

function launch(bus, args, env, opts) {
  try {
    (opts.spawn ?? spawnDetached)(args, env);
    return true;
  } catch (e) {
    journal(bus, {
      ev: 'spawn-failed', what: args.slice(0, 2).join(' '), error: errorCode(e),
    });
    return false;
  }
}

// Строка журнала codex-сессий (codex-sessions.mjs): имя и cwd - итоговые из записи участника, флаги запуска -
// от обёртки. Сбой - строка журнала шины, регистрация от него не срывается и не повторяется.
// movedFrom - id, которые этот id сменил (/clear, compact с новым id): записи участников удаляются на выходе, а
// ccfzf по журналу показывает только конец цепочки.
// Поколение берём из той же записи, что и movedTo: её писали под members при переносе,
// и после resume предка оно уже было бы другим.
function movedFrom(bus, id) {
  try {
    return listMembers(bus).filter((m) => m.movedTo === id)
      .map((m) => ({ id: m.id, generation: bellGeneration(m) }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  } catch {
    return [];
  }
}

async function recordSession(bus, member, flags, spawnId, opts) {
  const from = movedFrom(bus, member.id);
  try {
    await recordCodexSession(bus, {
      id: member.id, name: member.name, cwd: member.cwd, flags, spawnId, at: member.registeredAt ?? bus.now(),
      movedFrom: from.map((m) => m.id),
    }, { waitMs: opts.waitMs });
  } catch (e) {
    journal(bus, { ev: 'codex-session-failed', id: member.id, error: errorCode(e) });
  }
  return from;
}

// После регистрации: запоздалый compact (ignored) - ничего. Иначе строка журнала codex-сессий, накопленное
// нынешнего id отдаёт отдельный msg deliver, а после clear - ещё по одному для каждого предупреждённого
// отправителя с push (приёмник waiter возьмёт предупреждение сам).
async function afterRegister(bus, r, reason, opts, spawnId = null, flags = null) {
  if (r.ignored) return;
  // SessionStart в codex идёт через msg hook codex: сбросить кеш соседей, чтобы следующий ход получил полный список.
  try {
    const ndir = join(bus.env?.HOME || homedir(), '.ccfzf', 'neighbors');
    rmSync(join(ndir, `${r.member.id}.json`), { force: true });
    rmSync(join(ndir, `${r.member.id}.checked`), { force: true });
  } catch { /* сброс кеша соседей вторичен */ }
  await linkSpawn(bus, TOOL, spawnId, r.member.id, opts);
  const from = await recordSession(bus, r.member, flags, spawnId, opts);
  try { await retireMovedBellMail(r.member, from, bus.env); } catch {
    journal(bus, { ev: 'bell-mail', operation: 'retire', id: r.member.id, reason: 'unconfirmed' });
  }
  // msg deliver отсюда - вызов из хука, в stats calls не считается.
  const env = { ...cleanEnv(bus.env), [AUTO_ENV]: '1' };
  const ids = new Set([r.member.id]);
  launch(bus, ['msg', 'deliver', r.member.id], env, opts);
  if (reason !== 'clear') return;
  for (const sender of r.notified) {
    let m;
    try { m = currentMember(bus, sender); } catch { continue; }
    if (!m || ids.has(m.id) || bus.adapters?.[m.tool]?.wake !== 'push') continue;
    ids.add(m.id);
    launch(bus, ['msg', 'deliver', m.id], env, opts);
  }
}

// --- SessionStart ---

// Вступает, только если всё сразу: метка, session_id, transcript_path и ближайший процесс агента - окно codex.
// Иначе код 0, ничего не пишется и не создаётся, блокировок нет. Процесс над хуком не прочитать - код 0 и
// одна строка журнала, без повтора. Первая попытка - здесь; сорвалась - остальные отдаются отдельному процессу,
// а хук сразу выходит с кодом 0 (окно codex он не держит).
async function sessionStart(bus, { event, proc, at }, opts) {
  const env = bus.env ?? {};
  if (env[AGENT_ENV] !== TOOL) return QUIET;
  if (event === null || typeof event !== 'object' || event.hook_event_name !== 'SessionStart') return QUIET;
  let id;
  try { id = checkId(event.session_id); } catch { return QUIET; }
  if (text(event.transcript_path) === null) return QUIET;
  if (proc === null || proc === undefined) return QUIET;
  const reason = reasonOf(event.source);
  if (proc === PROC_UNKNOWN) {
    journal(bus, {
      ev: 'register-skipped', id, reason, error: 'process unreadable',
    });
    return QUIET;
  }
  const args = {
    id, tool: TOOL, name: text(env[NAME_ENV]), cwd: text(event.cwd), reason, at: Number.isFinite(at) ? at : bus.now(),
  };
  const spawnId = text(env[SPAWN_ENV]);
  const flags = parseFlags(env[FLAGS_ENV]);
  let error;
  let r;
  try {
    r = await register(bus, { ...args, spawnId, proc }, { waitMs: opts.waitMs });
  } catch (e) {
    error = errorCode(e);
  }
  if (r) {
    await afterRegister(bus, r, reason, opts, spawnId, flags);
    return QUIET;
  }
  // Строка сразу: если отдельный процесс не запустится или его завершат, след сорвавшейся регистрации останется.
  journal(bus, {
    ev: 'register-retry', id, reason, error,
  });
  const pauses = opts.pauses ?? RETRY_PAUSES_MS;
  const end = (why) => {
    journal(bus, {
      ev: 'register-failed', id, reason, attempts: 1, error, end: why,
    });
    return QUIET;
  };
  if (pauses.length === 0) return end('attempts');
  const input = {
    ...args, pid: proc.pid, started: proc.started, boot: typeof proc.boot === 'string' ? proc.boot : '', pauses, error, spawnId, flags,
  };
  if (!launch(bus, ['msg', 'hook', TOOL], { ...cleanEnv(env), [RETRY_ENV]: JSON.stringify(input) }, opts)) return end('no retry');
  return QUIET;
}

// --- повтор в отдельном процессе ---

// Входные данные от хука; что-то не так - null.
function retryInput(v) {
  if (v === null || typeof v !== 'object') return null;
  try { checkId(v.id); } catch { return null; }
  const optional = (s) => s === null || typeof s === 'string';
  if (v.tool !== TOOL || !(SOURCES.has(v.reason) || v.reason === 'unknown') || !Number.isFinite(v.at)) return null;
  if (!optional(v.name) || !optional(v.cwd) || !optional(v.error ?? null) || !optional(v.spawnId ?? null)) return null;
  const flags = v.flags ?? null;
  if (flags !== null && !validFlags(flags)) return null;
  if (!Number.isInteger(v.pid) || v.pid <= 0 || !Number.isFinite(v.started) || typeof v.boot !== 'string') return null;
  if (!Array.isArray(v.pauses) || v.pauses.length > RETRY_PAUSES_MS.length || !v.pauses.every((ms) => Number.isFinite(ms) && ms >= 0)) return null;
  return {
    args: {
      id: v.id, tool: TOOL, name: v.name, cwd: v.cwd, reason: v.reason, at: v.at,
    },
    ref: { pid: v.pid, started: v.started, boot: v.boot },
    pauses: v.pauses,
    error: v.error ?? null,
    spawnId: v.spawnId ?? null,
    flags,
  };
}

// Процесс окна перед попыткой: тот же pid, время запуска и загрузка, что прочитал хук. Отдельный процесс не
// потомок codex и цепочку родителей не пройдёт; процесс по одному pid не выбирается. {gone} - его нет или это
// другой процесс: повторы кончаются. {proc} - он, объект procOf как есть. {} - не прочитать: неудачная попытка.
// Пустая загрузка хука ничего не доказывает: тогда сверяем pid и время запуска, а первая непустая загрузка
// становится образцом (ref меняется).
function windowProcess(bus, ref) {
  if (ref.boot !== '') {
    let seen;
    const of = (pid) => { const p = bus.procOf(pid); if (pid === ref.pid) seen = p; return p; };
    const state = processState({ pid: ref.pid, pidStarted: ref.started, boot: ref.boot }, of);
    if (state === 'gone') return { gone: true };
    return state === 'alive' ? { proc: seen } : {};
  }
  const p = bus.procOf(ref.pid);
  if (p === null || p === undefined) return { gone: true };
  if (p === PROC_UNKNOWN) return {};
  if (p.pid !== ref.pid || p.started !== ref.started) return { gone: true };
  if (isFullBoot(p.boot)) ref.boot = p.boot;
  return { proc: p };
}

// Остальные попытки: те же id, at, reason, имя и cwd; паузы - те же, что у хука Claude (их передал хук).
// Перед каждой процесс читается заново. Удачная - то же, что удачная первая (в том числе ignored).
// Процесса нет - конец, код 0, одна строка журнала. Попытки кончились - тоже.
async function retry(bus, raw, opts) {
  let parsed;
  try { parsed = JSON.parse(raw); } catch { /* ниже общий отказ */ }
  if (parsed?.wake) return retryWake(bus, parsed, opts);
  const input = retryInput(parsed);
  if (!input) {
    journal(bus, { ev: 'hook-failed', error: 'bad retry input' });
    return QUIET;
  }
  const {
    args, ref, pauses, spawnId, flags,
  } = input;
  const sleep = opts.sleep ?? realSleep;
  let { error } = input;
  const end = (attempts, why) => {
    journal(bus, {
      ev: 'register-failed', id: args.id, reason: args.reason, attempts, error, end: why,
    });
    return QUIET;
  };
  for (let i = 0; i < pauses.length; i += 1) {
    await sleep(pauses[i]);
    const seen = windowProcess(bus, ref);
    if (seen.gone) return end(i + 1, 'process gone');
    if (!seen.proc) {
      error = 'process unreadable';
      continue;
    }
    let r;
    try {
      r = await register(bus, { ...args, spawnId, proc: seen.proc }, { waitMs: opts.waitMs });
    } catch (e) {
      error = errorCode(e);
    }
    if (r) {
      await afterRegister(bus, r, args.reason, opts, spawnId, flags);
      return QUIET;
    }
  }
  return end(pauses.length + 1, 'attempts');
}

// --- доставка ---

// Одно письмо через `codex queue`, без shell. Код 0 - принято в очередь codex. Таймаут - SIGKILL самому
// `codex queue` (SIGTERM он мог бы не слушать), spawnSync ждёт его конца. stdio закрыты: вывод не нужен и в
// причину не попадает. Причина - только код выхода, сигнал или код ошибки: ни текста письма, ни argv, ни пути.
// NUL в argv не передать: он заменяется на U+FFFD.
// Ненулевой exit тоже может случиться после принятия сервером (потеря
// ответа). Достоверный отказ до принятия — ошибка запуска execve.
const EXEC_FAILED = new Set(['E2BIG', 'EACCES', 'EINVAL', 'ELOOP', 'ENOENT', 'ENOEXEC', 'ENOTDIR', 'ETXTBSY']);

// Как в core: под блокировкой доставки берём members с обычным сроком шины.
// Во время передачи ящика старый UUID ещё может указывать на тот же процесс.
// Итог - причина отказа или null. Занятый members - не смена получателя.
async function recipientBeforeQueue(member, bus, proc, env, token) {
  const changed = 'codex recipient changed before queue';
  try {
    const store = bus ?? { dir: paths(env).busDir, env, now: Date.now };
    return await withLock(store, 'members', () =>
      bellMailRecipientCurrent(member, env) &&
      (!token || hookState(bus, member)?.wake?.token === token) &&
      (!bus || (servedBy(bus, member.tool, proc)?.id === member.id && sameProcess(member, bus.procOf))),
    ) ? null : changed;
  } catch (e) {
    return e?.message === 'lock timeout' ? 'members lock timeout before queue' : changed;
  }
}

async function deliver(member, letterText, { env = process.env, proc, bus, letter, token } = {}) {
  const ms = timeoutOf(env);
  const binary = codexBinary(proc, env);
  const args = ['queue', '--thread', member.id, '--message'];
  const queueEnv = cleanEnv(env);
  const original = String(letterText).replaceAll('\0', '\uFFFD');
  let prepared = { queueText: original };
  try {
    prepared = await prepareMailMute(member, letter, original, { env, argv: [binary, ...args], queueEnv, token });
  } catch { /* сбой подготовки не задерживает исходное письмо */ }
  const refused = (bus || prepared.recheck) ? await recipientBeforeQueue(member, bus, proc, env, token) : null;
  if (refused) {
    // /clear мог уже переместить письмо. Обычный drain нового id его увидит.
    await cancelMailMute(prepared, { env });
    return { ok: false, reason: refused };
  }
  let r;
  try {
    r = spawnSync(binary, [...args, prepared.queueText], {
      shell: false, stdio: 'ignore', env: queueEnv, timeout: ms, killSignal: 'SIGKILL',
    });
  } catch (e) {
    return { ok: false, reason: `cannot run codex: ${codeOf(e)}` };
  }
  if (r.error) {
    if (EXEC_FAILED.has(r.error.code)) await cancelMailMute(prepared, { env });
    return { ok: false, reason: r.error.code === 'ETIMEDOUT' ? `codex queue timed out after ${ms} ms` : `cannot run codex: ${codeOf(r.error)}` };
  }
  if (r.signal) return { ok: false, reason: `codex queue ended by ${r.signal}` };
  if (r.status !== 0) return { ok: false, reason: `codex queue exited with code ${r.status}` };
  return { ok: true };
}

// Успех queue не подтверждает ход. Отдельный процесс проверяет токен
// после паузы и повторяет только пока хук его не забрал. Принятый сигнал, который ещё ждёт в очереди
// codex, не заменяем: каждый лишний дал бы пустой ход. За ним дальше смотрит sweepHookMail.
async function wakeIdle(bus, member, letter, token, attempt = 0) {
  const adapter = bus.adapters[TOOL];
  let ok = false;
  const at = Date.now();
  try {
    const proc = bus.procOf(member.pid);
    const result = await adapter.deliver(member, token, { bus, proc, env: bus.env, letter, token });
    ok = result?.ok === true;
  } catch { /* письмо по-прежнему в ящике */ }
  try {
    // Резервация должна дожить до проверки: иначе обход бота сменит токен и начнёт повторы заново.
    await withLock(bus, 'members', () => {
      const state = hookState(bus, member);
      if (state?.wake?.token !== token) return;
      const until = Math.max(state.wake.until, bus.now() + retryDelay(attempt, ok) + 30000);
      saveHookState(bus, member, { ...state, wake: { ...state.wake, until, ...(ok && { queued: at }) } });
    });
  } catch { /* резервация остаётся прежней */ }
  scheduleWakeRetry(bus, { wake: token, id: member.id, generation: bellGeneration(member), attempt, ok });
}

// Пауза перед проверкой попытки attempt: после принятого сигнала - не меньше 15 с.
function retryDelay(attempt, ok) {
  const pause = RETRY_PAUSES_MS[attempt] ?? 15000;
  return ok ? Math.max(15000, pause) : pause;
}

function scheduleWakeRetry(bus, input) {
  const env = { ...cleanEnv(bus.env), [AUTO_ENV]: '1', [RETRY_ENV]: JSON.stringify(input) };
  launch(bus, ['msg', 'hook', TOOL], env, { spawn: bus.adapters[TOOL].spawnRetry });
}

async function retryWake(bus, input, opts) {
  const { id, wake, attempt, ok } = input;
  checkId(id);
  if (!Number.isInteger(attempt) || attempt < 0 || attempt > RETRY_PAUSES_MS.length ||
      !wakeToken({ hook_event_name: 'UserPromptSubmit', prompt: wake })) return QUIET;
  await (opts.sleep ?? realSleep)(retryDelay(attempt, ok));
  let next;
  try {
    next = await withLock(bus, 'members', () => retryWakeLocked(bus, input));
  } catch (e) {
    // При временной ошибке чтения или захвата повторяем тот же токен.
    if (attempt < RETRY_PAUSES_MS.length) scheduleWakeRetry(bus, { ...input, attempt: attempt + 1 });
    else journal(bus, { ev: 'wake-failed', id, error: errorCode(e) });
    return QUIET;
  }
  if (next) await wakeIdle(bus, next.member, next.letter, next.token, attempt + 1);
  return QUIET;
}

async function retryWakeLocked(bus, { id, wake, generation, attempt }) {
  const member = getMember(bus, id);
  if (member?.tool !== TOOL || bellGeneration(member) !== generation) return null;
  const proc = bus.procOf(member.pid);
  if (proc === PROC_UNKNOWN) throw new Error('process unreadable');
  if (!proc || servedBy(bus, TOOL, proc)?.id !== id) return null;
  const state = hookState(bus, member);
  if (state?.wake?.token !== wake) return null;
  if (state.wake.queued && await bus.adapters[TOOL].queuePending(bus, member, state.wake.queued)) return null;
  if (attempt === RETRY_PAUSES_MS.length) {
    saveHookState(bus, member, { turn: state.turn, idle: true, failed: Date.now() });
    journal(bus, { ev: 'wake-failed', id, attempts: attempt + 1 });
    return null;
  }
  const group = firstGroup(bus, id);
  if (!group) return null;
  const token = await reserveWake(bus, member, wake);
  return token ? { member, letter: group.letter, token } : null;
}

// UUIDv7: версия 7 и вариант RFC.
const UUID7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export { claimCodexMail };

const busy = () => import('../../codex-busy.mjs');

export const codex = {
  hookState, reserveWake, wakeIdle, syncWakeMute,
  mailGeneration: bellGeneration,
  deliverLater: (bus, id) => launch(bus, ['msg', 'deliver', id], { ...cleanEnv(bus.env), [AUTO_ENV]: '1' }, {}),
  // Импорт по вызову: codex-busy сам берёт отсюда switchedAt.
  turnEnded: async (bus, member, turn) => (await busy()).codexTurnEnded(bus.env, member.id, turn),
  queuePending: async (bus, member, at) => (await busy()).codexQueuePending(bus.env, member.id, at),
  tool: TOOL,
  onRegisterLocked(bus, member, args) {
    if (!args.continuing) dropHookState(bus, member);
    return onRegisterLocked(bus, member, args);
  },
  wake: 'push',
  deadlines: false,
  nativePeer: null,
  // Вступает только SessionStart-хуком окна с меткой.
  joinsByCommand: false,
  notMember: 'not a member: ask the user to start this session with claude-wt agent codex',
  servesOther: (other, id) => `this window is still registered as ${other}. If this doesn't change, ask the user to close this window and run claude-wt agent codex --resume ${id}`,

  // Решает только ближайший процесс codex: его подкоманда и --no-daemon.
  matchProcess(proc) {
    if (proc?.comm !== TOOL) return null;
    return windowKind(proc.argv);
  },

  // Команды msg: id - только CODEX_THREAD_ID. Нет его - отказ (команда ничего не сделает от чужого имени).
  session({ env = process.env } = {}) {
    const id = text(env?.CODEX_THREAD_ID);
    return id === null ? { error: UNKNOWN_SESSION } : { id, name: null, cwd: null };
  },

  // Когда codex создал этот id: первые 48 бит UUIDv7, миллисекунды. Другой id - null. Проверки времени - в ядре.
  switchedAt(id) {
    if (typeof id !== 'string' || !UUID7.test(id)) return null;
    return Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  },

  // Письмо в занятый тред ждёт в очереди самого codex.
  hold: () => null,

  deliver,

  // Хук SessionStart (claude-wt msg hook codex), а с RETRY_ENV в окружении - отдельный процесс повтора (stdin
  // и процесс над ним тогда не нужны). opts (тесты и msg hook): sleep и pauses повтора, waitMs (members),
  // spawn (запуск отдельных процессов). Код всегда 0, при выдаче письма в stdout JSON.
  async hook(bus, { event, proc, at } = {}, opts = {}) {
    try {
      const raw = bus.env?.[RETRY_ENV];
      if (typeof raw === 'string' && raw !== '') return await retry(bus, raw, opts);
      if (event?.hook_event_name === 'SessionStart') return await sessionStart(bus, { event, proc, at }, opts);
      if (bus.env?.[AGENT_ENV] !== TOOL) return QUIET;
      const token = wakeToken(event ?? {});
      if (!proc || proc === PROC_UNKNOWN) return token ? BLOCK_WAKE : QUIET;
      const member = getMember(bus, event?.session_id);
      if (!member || !sameServed(member, TOOL, proc)) return token ? BLOCK_WAKE : QUIET;
      let stdout = '';
      const result = await claimCodexMail(bus, member, event, async (letters) => {
        const value = JSON.stringify(mailOutput(bus, event, letters));
        if (opts.writeMail) await opts.writeMail(value);
        else stdout = value;
      });
      if (result.letters.length) {
        markExternalMail(member.id, result.letters, bus.env, true);
      }
      if (result.letters.length && token) {
        try {
          await bus.adapters[TOOL].syncWakeMute(wakeMuteRequest(event, result.letters[0]), bus.env);
        } catch { journal(bus, { ev: 'bell-mail', operation: 'wake', id: member.id, reason: 'unconfirmed' }); }
      }
      if (result.blocked) return BLOCK_WAKE;
      return stdout ? { code: 0, stdout } : QUIET;
    } catch (e) {
      journal(bus, { ev: 'hook-failed', error: errorCode(e) });
      return bus.env?.[AGENT_ENV] === TOOL && wakeToken(event ?? {}) ? BLOCK_WAKE : QUIET;
    }
  },
};
