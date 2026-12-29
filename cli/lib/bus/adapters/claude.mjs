// Адаптер Claude Code: приёмник ждёт писем сам (waiter), сроки ответа умеет, у пары Claude свой канал (SendMessage).
// Какая это сессия, говорит только запись реестра ~/.claude/sessions/<pid>.json того же запуска процесса.
// CLAUDE_CODE_SESSION_ID id не выбирает: он может только дать отказ, если разговор сменился. CODEX_THREAD_ID
// и другие чужие переменные не читаются вовсе.
import {
  lstatSync, readdirSync, statSync, writeSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  checkId, isObject, journal, memberFile, readJson, withLock, writeJson, writeText,
} from '../store.mjs';
import {
  arrive, getMember, joinBus, MEMBERS_UNREADABLE, sameServed,
} from '../members.mjs';
import { SESSION_CHANGED, UNKNOWN_SESSION } from '../identity.mjs';
import { isFullProc, procOf } from '../proc.mjs';
import { cleanName, errorCode } from '../render.mjs';
import { runWaiter, worthWaiting } from '../waiter.mjs';
import {
  connectDir, hasBatches, hasSub, ownWriteAt,
} from '../telegram-in.mjs';
import {
  RETRY_PAUSES_MS, realSleep, reasonOf, text,
} from './common.mjs';
import { jsonFiles, paths, readChildren } from '../../sources.mjs';
import { descendants } from '../../lineage.mjs';
import { readWait } from '../../commands/wait.mjs';

// Тесты берут паузы отсюда.
export { RETRY_PAUSES_MS };

// Без окружения (null или undefined) - как раньше: от домашнего каталога, без подмен.
const sessionsDir = (env) => paths(env ?? {}).sessionsDir;

// Запись реестра процесса {pid, started}: kind interactive, тот же procStart (на Linux - 22-е поле stat, строкой
// или числом) и годный sessionId. Иначе null: файла нет, он битый, это фоновая сессия или другой запуск.
function sessionRecord(env, pid, started) {
  if (!Number.isInteger(pid) || pid <= 0 || started == null) return null;
  const rec = readJson(join(sessionsDir(env), `${pid}.json`));
  if (!isObject(rec)) return null;
  if (rec.kind !== 'interactive') return null;
  if ((typeof rec.procStart !== 'string' && typeof rec.procStart !== 'number') || String(rec.procStart) !== String(started)) return null;
  try { checkId(rec.sessionId); } catch { return null; }
  return rec;
}

// Имена живых интерактивных сессий Claude Code из реестра ~/.claude/sessions/*.json.
// Ошибки чтения каталога или отдельных записей пропускаются (fail-open).
export function liveClaudeNames(env = process.env, readProc = null) {
  const out = new Set();
  const dir = sessionsDir(env);
  const of = readProc ?? (env?.CCFZF_PROC_DIR ? (pid) => procOf(pid, env.CCFZF_PROC_DIR) : procOf);
  for (const f of jsonFiles(dir)) {
    const rec = readJson(join(dir, f));
    if (!isObject(rec)) continue;
    if (rec.kind !== undefined && rec.kind !== 'interactive') continue;
    if (!Number.isInteger(rec.pid) || rec.pid <= 0) continue;
    const started = rec.procStart;
    if ((typeof started !== 'string' || started === '') && !(typeof started === 'number' && Number.isFinite(started))) continue;
    let proc;
    try { proc = of(rec.pid); } catch { continue; }
    if (!proc || String(proc.started) !== String(started)) continue;
    const name = cleanName(rec.name);
    if (name) out.add(name);
  }
  return out;
}

const TOOL = 'claude';
const EAGAIN_PAUSE_MS = 10;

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
    if (isFullProc(proc) && sameServed(rec, TOOL, proc)) return { go: true };
    if (rec.tool === TOOL && Number.isInteger(rec.pid)) candidates = true;
  }
  if (unreadable) return { go: false, unreadable };
  return !isFullProc(proc) && candidates ? { go: false, unreadable: 'process unreadable' } : { go: false };
}

// Имя для новой записи: из записи реестра этого процесса, если она уже про этот id. Иначе null (запись
// сохранит прежнее имя или получит имя по умолчанию).
function sessionName(env, proc, id) {
  if (!isFullProc(proc)) return null;
  const rec = sessionRecord(env, proc.pid, proc.started);
  return rec && rec.sessionId === id ? text(rec.name) : null;
}

// Приёмник в этом же процессе хука. member - запись, которую вернули под members (arrive или проверка Stop),
// а не снимок без блокировки. Ждать нечего (worthWaiting) - кода 0 без процесса приёмника и без журнала.
function startWaiter(bus, member, opts) {
  if (!worthWaiting(bus, member.id).go) return { code: 0 };
  const write = opts.write ?? ((value) => writeAll(2, value));
  return (opts.runWaiter ?? runWaiter)(bus, member, { ...opts.waiter, write });
}

// Записи участника нет (session close и end удаляют её), а подписка на чат Telegram или несданная пачка из него
// остались (ADR 0009). Нечитаемая запись - не «нет».
function lostChat(bus, id) {
  if (!hasSub(bus.env, id) && !hasBatches(bus.env, id)) return false;
  try { return getMember(bus, id) === null; } catch { return false; }
}

// SessionStart: arrive (не register) после проверки без блокировок. Сорвалась - повтор с теми же id, at и
// reason, пока проверка без блокировок (она идёт заново перед каждой попыткой) говорит «звать», не больше
// 1 + RETRY_PAUSES_MS.length попыток. Перед каждым повтором процесс читается заново (findProc: цепочка родителей и запись реестра того же
// запуска). Если раньше процесс был прочитан целиком, новый должен совпасть по pid и времени запуска.
async function sessionStart(bus, { event, id, proc, at }, opts) {
  const reason = reasonOf(event.source);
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
  let first = isFullProc(proc) ? proc : null;
  let error = null;
  for (let attempt = 1; ; attempt += 1) {
    // Записи участника нет, а чат подключён (lostChat): возвращаем в шину тем же путём, что msg join. precheck
    // не спрашиваем - новому процессу не с чем совпасть. arrive всё равно первым: после /resume внутри окна
    // процесс ещё записан за прежним разговором, и join отказал бы.
    const lost = isFullProc(cur) && lostChat(bus, id);
    const pre = lost ? { go: true } : precheck(bus, id, cur);
    if (!pre.go) {
      if (error) return end(attempt - 1, error, 'not a member');
      if (pre.unreadable) journal(bus, { ev: 'arrive-skipped', id, reason, error: pre.unreadable });
      return { code: 0 };
    }
    let r;
    try {
      let res = await arrive(bus, { ...args, proc: cur }, { waitMs: opts.waitMs });
      if (lost) {
        res = await joinBus(bus, {
          ...args, name: null, newName: args.name, proc: cur,
        });
        if (res.refused === 'stopped') throw new Error(MEMBERS_UNREADABLE);
      }
      r = res;
    } catch (e) {
      error = errorCode(e);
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
    if (!first && isFullProc(again)) first = again;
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
  if (rec === undefined || !isFullProc(proc)) {
    journal(bus, { ev: 'hook-failed', to: id, error: rec === undefined ? MEMBERS_UNREADABLE : 'process unreadable' });
    return { code: 0 };
  }
  const mine = (m) => Boolean(m) && m.movedTo == null && sameServed(m, TOOL, proc);
  if (!mine(rec)) return { code: 0 };
  // Ждать нечего - и members не берём. Под ней проверяется только запись; условие снова смотрит startWaiter.
  if (!worthWaiting(bus, id).go) return { code: 0 };
  let member;
  try {
    member = await withLock(bus, 'members', () => { const m = getMember(bus, id); return mine(m) ? m : null; }, { waitMs: opts.waitMs });
  } catch (e) {
    journal(bus, { ev: 'hook-failed', to: id, error: errorCode(e) });
    return { code: 0 };
  }
  return member ? startWaiter(bus, member, opts) : { code: 0 };
}

// Единственный открытый вопрос снят тем, что Стас после него сам написал в подключённый чат: спрашивали обычно,
// отправить ли ответ, а письмо из чата иначе ждало бы ответа в окне. Вопросов несколько - держим: остальные могут
// быть о другом, а новые вопросы хода по письму заменили бы их. Время вопроса - mtime <id>.asked.json: файл кладёт
// хук вместе с choices, ход извне без новых вопросов его не трогает. Файла нет - время неизвестно, держим.
// Вопросы без вариантов в choices не входят: их видно по номеру «**2.**» в остальном тексте ответа (message).
const NUMBERED = /^\s*\*\*\d+\.\*\*/m;
function answeredInChat(env, id, choices) {
  if (choices.questions?.length !== 1) return false;
  const ownAt = ownWriteAt(env, id);
  if (ownAt === null) return false;
  const file = join(paths(env).stateDir, `${id}.asked.json`);
  try {
    return ownAt > statSync(file).mtimeMs && !NUMBERED.test(readJson(file)?.message ?? '');
  } catch { return false; }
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
    if (!rec) return { error: UNKNOWN_SESSION };
    const fromEnv = env.CLAUDE_CODE_SESSION_ID;
    if (fromEnv !== undefined && fromEnv !== rec.sessionId) return { error: SESSION_CHANGED };
    return { id: rec.sessionId, name: text(rec.name), cwd: text(rec.cwd) };
  },

  // Имя, которое сессия видит сейчас (его меняет /rename): запись реестра того же процесса и того же id.
  liveName(member, env = process.env) {
    const rec = sessionRecord(env, member?.pid, member?.pidStarted);
    return rec && rec.sessionId === member.id ? text(rec.name) : null;
  },

  // Отметки писем извне для хуков и пикера (unsnooze). Извне - не от своих по дереву head (отчёты детей и
  // head будить не должны), из notice шины - только чат Telegram. <id>.mail.json {"at"} - `mailAt`, когда
  // письмо пришло в ящик (ts, а не миг проверки: повторы отметку не двигают). <id>.mailin - письмо отдано
  // сессии (handed), хук делает этот ход громким.
  mail(id, letters, env = process.env, handed = false) {
    const { childrenDir, stateDir } = paths(env);
    let children = null;
    const below = (root, other) => descendants(root, childrenDir, children ??= readChildren(childrenDir)).has(other);
    const times = letters.filter(({ from, body }) => (from
      ? !below(id, from.id) && !below(from.id, id)
      : body.startsWith('[telegram-connect]'))).map(({ ts }) => Math.floor(ts / 1000));
    if (times.length === 0) return;
    const file = join(stateDir, `${checkId(id)}.mail.json`);
    const at = Math.max(...times);
    if (!(readJson(file)?.at >= at)) writeJson(file, { at });
    if (handed) writeText(join(stateDir, `${id}.mailin`), '');
  },

  // Причина не начинать ход: состояние хуков <id>.state.json (active, question, вопросы с вариантами в последнем
  // ответе) и объявленное ожидание decision или review. Нет state.json или он битый - тоже причина: ход вслепую
  // хуже задержки. Вопрос не держит, если Стас ответил в чате сам (answeredInChat). review и idle без вариантов и без такого ожидания (external не держит) - null.
  hold(member, env = process.env) {
    const st = readJson(join(paths(env).stateDir, `${checkId(member?.id)}.state.json`));
    if (!isObject(st) || typeof st.state !== 'string') return 'no state';
    if (st.state === 'active' || st.state === 'question') return st.state;
    if (st.choices != null && !answeredInChat(env, member.id, st.choices)) return 'choices';
    const wait = readWait(env, member.id);
    if (wait?.kind === 'decision' || wait?.kind === 'review') return `wait ${wait.kind}`;
    return null;
  },

  // Что смотреть приёмнику, пока hold держит письмо: каталог состояний хуков, только файлы этой сессии
  // (<id>.state.json и <id>.wait.json; запись через rename, поэтому каталог, а не файл), и ответ resender с ownAt.
  holdWatch(member, env = process.env) {
    const prefix = `${checkId(member?.id)}.`;
    const tg = connectDir(env);
    return [{ dir: paths(env).stateDir, prefix }, ...(tg ? [{ dir: join(tg, 'state'), prefix }] : [])];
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
      journal(bus, { ev: 'hook-failed', error: errorCode(e) });
      return { code: 0 };
    }
  },
};
