// Адаптер Claude Code: приёмник ждёт писем сам (waiter), сроки ответа умеет, у пары Claude свой канал (SendMessage).
// Какая это сессия, говорит только запись реестра ~/.claude/sessions/<pid>.json того же запуска процесса.
// CLAUDE_CODE_SESSION_ID id не выбирает: он может только дать отказ, если разговор сменился. CODEX_THREAD_ID
// и другие чужие переменные не читаются вовсе.
import {
  lstatSync, readFileSync, readdirSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  checkId, journal, memberFile, readJson, withLock,
} from '../store.mjs';
import {
  arrive, getMember, MEMBERS_UNREADABLE, sameServed,
} from '../members.mjs';
import { errorText } from '../core.mjs';
import { runWaiter } from '../waiter.mjs';
import { paths } from '../../sources.mjs';
import { readWait } from '../../commands/wait.mjs';

const UNKNOWN = 'cannot tell which session this is';

const sessionsDir = (env) => join(env?.HOME || homedir(), '.claude', 'sessions');

// Запись реестра процесса {pid, started}: kind interactive, тот же procStart (на Linux - 22-е поле stat, строкой
// или числом) и годный sessionId. Иначе null: файла нет, он битый, это фоновая сессия или другой запуск.
function sessionRecord(env, pid, started) {
  if (!Number.isInteger(pid) || pid <= 0 || started == null) return null;
  let rec;
  try { rec = JSON.parse(readFileSync(join(sessionsDir(env), `${pid}.json`), 'utf8')); } catch { return null; }
  if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) return null;
  if (rec.kind !== 'interactive') return null;
  if ((typeof rec.procStart !== 'string' && typeof rec.procStart !== 'number') || String(rec.procStart) !== String(started)) return null;
  try { checkId(rec.sessionId); } catch { return null; }
  return rec;
}

const text = (v) => (typeof v === 'string' && v !== '' ? v : null);

const TOOL = 'claude';
// Причины SessionStart, которые знает шина; любое другое значение source - 'unknown'.
const SOURCES = new Set(['startup', 'resume', 'clear', 'compact']);
// Паузы между попытками регистрации на SessionStart: попыток на одну больше (10), всего 5 минут пауз.
// Короткие паузы в начале - для таймаута members и временной ошибки чтения /proc (секунды), длинные в конце -
// для нечитаемой записи: её исправляет человек, это минуты. Хук идёт с asyncRewake и сессию не держит,
// блокировок между попытками не держит тоже. Попытка сама может ждать members до 10 с.
export const RETRY_PAUSES_MS = [1000, 2000, 4000, 8000, 15000, 30000, 60000, 60000, 120000];
const EAGAIN_PAUSE_MS = 10;

const realSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
// Ошибка для журнала: у ошибки файловой системы - только код (в её сообщении путь), у остальных - текст.
const errorOf = (e) => (typeof e?.code === 'string' && e.code !== '' ? e.code : errorText(e));

// Процесс прочитан целиком: pid, время запуска и непустая загрузка без пробелов по краям (как у checkProc шины).
const isFull = (p) => Boolean(p) && Number.isInteger(p.pid) && Number.isFinite(p.started)
  && typeof p.boot === 'string' && p.boot !== '' && p.boot === p.boot.trim();

// Записать всё до последнего байта: stderr бывает неблокирующим (EAGAIN - подождать и повторить) и принимает
// не всё сразу. Другая ошибка (EPIPE: читатель закрыл канал) - исключение: приёмник тогда ничего не удаляет.
export async function writeAll(fd, value, { write = writeSync, pause = realSleep } = {}) {
  const buf = Buffer.from(value, 'utf8');
  for (let off = 0; off < buf.length;) {
    try {
      off += write(fd, buf, off, buf.length - off);
    } catch (e) {
      if (e?.code !== 'EAGAIN') throw e;
      await pause(EAGAIN_PAUSE_MS);
    }
  }
}

// Есть ли каталог шины. Его нет - хук ничего не создаёт: журнал и блокировки создали бы его.
function busExists(bus) {
  try { lstatSync(bus.dir); return true; } catch (e) { return !(e.code === 'ENOENT' || e.code === 'ENOTDIR'); }
}

// Проверка до регистрации, без блокировок: стоит ли звать arrive. Да - если файл записи этого id есть (lstat
// отвечает чем угодно, кроме ENOENT, даже если запись не прочитать) или этот процесс есть среди читаемых записей
// (с movedTo или без). Иначе {go: false}; unreadable - что-то не прочитали (запись, members/, сам процесс),
// и о пропуске нужна строка журнала. Процесс, который не прочитан целиком, ни с одной записью не сравнить.
function precheck(bus, id, proc) {
  try {
    lstatSync(memberFile(bus, id));
    return { go: true };
  } catch (e) {
    if (e.code !== 'ENOENT') return { go: true };
  }
  let names;
  try {
    names = readdirSync(join(bus.dir, 'members'));
  } catch (e) {
    return e.code === 'ENOENT' ? { go: false } : { go: false, unreadable: MEMBERS_UNREADABLE };
  }
  let unreadable = null;
  let candidates = false;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let rec;
    try { rec = getMember(bus, name.slice(0, -5)); } catch { unreadable = MEMBERS_UNREADABLE; continue; }
    if (!rec) continue;
    if (isFull(proc) && sameServed(rec, TOOL, proc)) return { go: true };
    if (rec.tool === TOOL && Number.isInteger(rec.pid)) candidates = true;
  }
  if (unreadable) return { go: false, unreadable };
  return !isFull(proc) && candidates ? { go: false, unreadable: 'process unreadable' } : { go: false };
}

// Имя для новой записи: из записи реестра этого процесса, если она уже про этот id. Иначе null (запись
// сохранит прежнее имя или получит имя по умолчанию).
function sessionName(env, proc, id) {
  if (!isFull(proc)) return null;
  const rec = sessionRecord(env, proc.pid, proc.started);
  return rec && rec.sessionId === id ? text(rec.name) : null;
}

// Приёмник в этом же процессе хука. member - запись, которую вернули под members (arrive или проверка Stop),
// а не снимок без блокировки.
function startWaiter(bus, member, opts) {
  const write = opts.write ?? ((value) => writeAll(2, value));
  return (opts.runWaiter ?? runWaiter)(bus, member, { ...opts.waiter, write });
}

// SessionStart: arrive (не register) после проверки без блокировок. Сорвалась - повтор с теми же id, at и
// reason, пока проверка без блокировок (она идёт заново перед каждой попыткой) говорит «звать», не больше
// 1 + RETRY_PAUSES_MS.length попыток. Перед каждым повтором процесс читается заново (findProc: цепочка родителей и запись реестра того же
// запуска). Если раньше процесс был прочитан целиком, новый должен совпасть по pid и времени запуска.
async function sessionStart(bus, { event, id, proc, at }, opts) {
  const reason = SOURCES.has(event.source) ? event.source : 'unknown';
  const pauses = opts.pauses ?? RETRY_PAUSES_MS;
  const sleep = opts.sleep ?? realSleep;
  const args = {
    id, tool: TOOL, name: sessionName(bus.env, proc, id), cwd: text(event.cwd), reason, at,
  };
  const end = (attempts, error, why) => {
    journal(bus, {
      ev: 'arrive-failed', id, reason, attempts, error, end: why,
    });
    return { code: 0 };
  };
  let cur = proc;
  let first = isFull(proc) ? proc : null;
  let error = null;
  for (let attempt = 1; ; attempt += 1) {
    const pre = precheck(bus, id, cur);
    if (!pre.go) {
      if (error) return end(attempt - 1, error, 'not a member');
      if (pre.unreadable) journal(bus, { ev: 'arrive-skipped', id, reason, error: pre.unreadable });
      return { code: 0 };
    }
    let r;
    try {
      r = await arrive(bus, { ...args, proc: cur }, { waitMs: opts.waitMs });
    } catch (e) {
      error = errorOf(e);
      // Строка сразу: если хук завершат во время пауз, след сорвавшейся регистрации останется.
      if (attempt === 1) journal(bus, { ev: 'arrive-retry', id, reason, error });
    }
    if (r) return r.ignored || !r.member ? { code: 0 } : startWaiter(bus, r.member, opts);
    if (attempt > pauses.length) return end(attempt, error, 'attempts');
    await sleep(pauses[attempt - 1]);
    const again = opts.findProc ? opts.findProc() : cur;
    // Окна Claude над хуком больше нет (или это уже не окно): регистрировать нечего.
    if (again === null || again === undefined) return end(attempt, error, 'process gone');
    if (first && again && Number.isInteger(again.pid) && (again.pid !== first.pid || again.started !== first.started)) {
      return end(attempt, error, 'process changed');
    }
    if (!first && isFull(again)) first = again;
    cur = again;
  }
}

// Stop: id не меняется, register и arrive не вызываются. Своей записи нет - код 0 без блокировок и записей.
// Запись есть, без movedTo и её обслуживает этот процесс - то же проверяется под members, и приёмник получает
// запись, прочитанную под ней. Чужие нечитаемые записи приёмнику не мешают начать: он ждёт, пока шина стоит.
async function stop(bus, { id, proc }, opts) {
  let rec;
  try { rec = getMember(bus, id); } catch { rec = undefined; }
  if (rec === null) return { code: 0 };
  if (rec === undefined || !isFull(proc)) {
    journal(bus, { ev: 'hook-failed', to: id, error: rec === undefined ? MEMBERS_UNREADABLE : 'process unreadable' });
    return { code: 0 };
  }
  const mine = (m) => Boolean(m) && m.movedTo == null && sameServed(m, TOOL, proc);
  if (!mine(rec)) return { code: 0 };
  let member;
  try {
    member = await withLock(bus, 'members', () => { const m = getMember(bus, id); return mine(m) ? m : null; }, { waitMs: opts.waitMs });
  } catch (e) {
    journal(bus, { ev: 'hook-failed', to: id, error: errorOf(e) });
    return { code: 0 };
  }
  return member ? startWaiter(bus, member, opts) : { code: 0 };
}

export const claude = {
  tool: 'claude',
  wake: 'waiter',
  deadlines: true,
  nativePeer: 'SendMessage',
  // Вступает сам: по msg join или первым msg send.
  joinsByCommand: true,
  notMember: 'not a member: run claude-wt msg join',
  servesOther: (other, id) => `this window is still registered as ${other}. If this doesn't change, ask the user to close this window and run claude --resume ${id}; then run claude-wt msg join`,

  // Процесс claude без своей записи реестра (claude -p, фоновая сессия, другой запуск с тем же pid) - не окно.
  matchProcess(proc, env = process.env) {
    if (proc?.comm !== 'claude') return null;
    return sessionRecord(env, proc.pid, proc.started) ? 'interactive' : 'other';
  },

  // Id и имя - из записи реестра. Переменная окружения есть и не совпала (в том числе пустая) - отказ;
  // её нет - не отказ (тогда смену разговора она не ловит).
  session({ env = process.env, proc } = {}) {
    const rec = sessionRecord(env, proc?.pid, proc?.started);
    if (!rec) return { error: UNKNOWN };
    const fromEnv = env.CLAUDE_CODE_SESSION_ID;
    if (fromEnv !== undefined && fromEnv !== rec.sessionId) return { error: 'session changed, run the command again' };
    return { id: rec.sessionId, name: text(rec.name), cwd: text(rec.cwd) };
  },

  // Имя, которое сессия видит сейчас (его меняет /rename): запись реестра того же процесса и того же id.
  liveName(member, env = process.env) {
    const rec = sessionRecord(env, member?.pid, member?.pidStarted);
    return rec && rec.sessionId === member.id ? text(rec.name) : null;
  },

  // Причина не начинать ход: состояние хуков <id>.state.json (active, question, вопросы с вариантами в последнем
  // ответе) и объявленное ожидание decision или review. Нет state.json или он битый - тоже причина: ход вслепую
  // хуже задержки. review и idle без вариантов и без такого ожидания (external не держит) - null.
  hold(member, env = process.env) {
    const st = readJson(join(paths(env).stateDir, `${checkId(member?.id)}.state.json`));
    if (st === null || typeof st !== 'object' || Array.isArray(st) || typeof st.state !== 'string') return 'no state';
    if (st.state === 'active' || st.state === 'question') return st.state;
    if (st.choices != null) return 'choices';
    const wait = readWait(env, member.id);
    if (wait?.kind === 'decision' || wait?.kind === 'review') return `wait ${wait.kind}`;
    return null;
  },

  // Хук SessionStart и Stop (claude-wt msg hook claude). proc - ответ findProc: процесс окна Claude, PROC_UNKNOWN
  // (цепочку не прочитать) или null (не окно: claude -p, вне агента). at - начало хука, до чтения stdin.
  // opts (тесты и msg hook): findProc, sleep и pauses повтора, write, waitMs (members), waiter (параметры
  // runWaiter), runWaiter. Итог {code: 0 | 2}; любая ошибка - код 0 и строка журнала, если каталог шины есть.
  async hook(bus, { event, proc, at } = {}, opts = {}) {
    if (!busExists(bus)) return { code: 0 };
    try {
      const kind = event?.hook_event_name;
      let id = null;
      try { id = checkId(event?.session_id); } catch { /* ниже */ }
      if (!id || (kind !== 'SessionStart' && kind !== 'Stop')) {
        journal(bus, { ev: 'hook-failed', error: 'bad input' });
        return { code: 0 };
      }
      if (proc === null || proc === undefined) return { code: 0 };
      if (kind === 'Stop') return await stop(bus, { id, proc }, opts);
      return await sessionStart(bus, {
        event, id, proc, at: Number.isFinite(at) ? at : bus.now(),
      }, opts);
    } catch (e) {
      journal(bus, { ev: 'hook-failed', error: errorOf(e) });
      return { code: 0 };
    }
  },
};
