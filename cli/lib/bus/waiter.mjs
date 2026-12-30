// Приёмник: ждёт писем и наступивших сроков участника, пока сессия простаивает. Когда есть что отдать и
// нечего удерживать, пишет текст через write и выходит с кодом 2: агент получит его новым ходом.
// Код 0 - агент текста не увидит: ничего не отдано, или отдано, но ничего не подтверждено.
// Между проходами не опрашивает, а ждёт: события каталогов шины (fs.watch), таймер ближайшего своего срока или
// страховку раз в SAFETY_MS. Ждать стало нечего (worthWaiting) - уходит с кодом 0.
// Порядок захвата: waiter-* -> members -> box-* -> expect. waiter-* (одна на процесс агента) держим всю жизнь
// приёмника, до конца подтверждения. Во время hold и write держим только её: stderr может встать.
import { readFileSync, unlinkSync, watch } from 'node:fs';
import { join } from 'node:path';
import {
  checkId, isObject, journal, listDir, mailDir, present, readJson, tryLock, withLock, writeJson, waiterFile, READ_ONCE,
} from './store.mjs';
import { processState } from './proc.mjs';
import {
  currentMember, isAlive, listMembers, MEMBERS_UNREADABLE, sameServed, visibleName,
} from './members.mjs';
import {
  LIMITS, ackLetters, letterIds, peek,
} from './mailbox.mjs';
import { dropExpects, dueExpects } from './expect.mjs';
import {
  cleanName, errorMessage, errorText, REASON_MAX, renderNotice,
} from './render.mjs';
import { renderFor } from '../from-head.mjs';
import { aboutLetter, waiterAlive } from './core.mjs';
import {
  batchDir, hasBatches, hasSub, importBatches, touchSub,
} from './telegram-in.mjs';
import { realSleep } from './adapters/common.mjs';

// Весь текст одного выхода, вместе с разделителями. Одно письмо уходит целиком, даже если оно больше.
const TEXT_MAX = LIMITS.body;
const SEPARATOR = '\n\n';
// Как часто новый приёмник пробует блокировку процесса, пока её держит прежний.
const TAKEOVER_STEP_MS = 100;
// Страховочный проход без события: смерть процесса агента или участника, пропущенное событие fs.watch.
// Срок ответа приходит по своему таймеру, но и без него - не позже SAFETY_MS.
export const SAFETY_MS = 15000;
// Таймер срока ставим чуть позже dueAt: проход раньше срока ничего не отдаст.
const DUE_SLACK_MS = 5;
// Пока какой-то каталог не удаётся смотреть (не ENOENT: лимит inotify, права), проход не реже этого: иначе
// новый приёмник после clear ждал бы прежнего до страховки, дольше takeoverMs.
const UNWATCHED_MS = 1000;
// Каталога ещё нет - это не сбой наблюдения: его появление увидит наблюдатель родителя.
const NOT_THERE = new Set(['ENOENT', 'ENOTDIR']);

// Своя копия шины: те же поля (тесты меняют bus.now на ходу), но одинаковая ошибка чтения пишется
// в журнал один раз за жизнь приёмника - проходов за его жизнь много.
function quiet(bus) {
  const copy = Object.create(bus);
  copy[READ_ONCE] = new Set();
  return copy;
}

// Строка журнала один раз за жизнь приёмника на каждое значение key.
function once(w, key, entry) {
  if (w.noted.has(key)) return;
  w.noted.add(key);
  journal(w.bus, entry);
}

const paused = (w, reason) => once(w, `paused\n${reason}`, { ev: 'waiter-paused', to: w.id, reason });
const left = (w, reason) => journal(w.bus, { ev: 'waiter-exit', to: w.id, reason });
const failed = (w, error) => journal(w.bus, { ev: 'waiter-failed', to: w.id, error });

// Где сейчас участник для этого приёмника. Один список участников на всю проверку: он же общая проверка шины.
// Итог: {member} - можно работать; {wait: причина} - ничего не печатать и ждать; {leave: причина} - выйти.
// Процесс агента смотрим и тогда, когда записи не прочитать: закрыт - выходим. Неизвестно, жив ли он, -
// ждём (печатать нельзя, уходить не из-за чего). Своей записи нет - выходим, нечитаема (как и любая другая
// или сам список) - ждём: listMembers отличает одно от другого.
const CHECKS = [
  ['id changed', (m) => m.movedTo != null],
  ['process changed', (m, w) => !sameServed(m, w.me.tool, w.proc)],
  ['process serves another id', (m, w, all) => all.some((x) => x !== m && x.movedTo == null && sameServed(x, w.me.tool, w.proc))],
];
function standing(w) {
  const state = processState(w.me, w.bus.procOf);
  if (state === 'gone') return { leave: 'process gone' };
  let all;
  try { all = listMembers(w.bus); } catch { return { wait: MEMBERS_UNREADABLE }; }
  const member = all.find((m) => m.id === w.id);
  if (!member) return { leave: 'not a member' };
  for (const [reason, fails] of CHECKS) if (fails(member, w, all)) return { leave: reason };
  if (state !== 'alive') return { wait: 'process unknown' };
  return { member };
}

// Свои сроки ответа (owner === id) с любым dueAt: только их сроки, по именам expect/<msgId>.json. Без блокировки,
// без карантина и без журнала. Каталог не перечислить или файл не прочитать - исключение: чей он, неизвестно.
// Битый JSON сроком не считается: его разбирает и переименует dueExpects приёмника.
function ownDues(bus, id) {
  const dir = join(bus.dir, 'expect');
  const dues = [];
  for (const name of listDir(bus, dir, { strict: true })) {
    if (!name.endsWith('.json')) continue;
    let text;
    try {
      text = readFileSync(join(dir, name), 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') continue; // срок сняли или удалили между списком и чтением
      throw e;
    }
    let v;
    try { v = JSON.parse(text); } catch { continue; } // битый файл - не срок; его переименует dueExpects
    if (isObject(v) && v.owner === id && Number.isFinite(v.dueAt)) dues.push(v.dueAt);
  }
  return dues;
}

// Самый ранний срок позже now или null: наступившие сроки ждут hold, а не таймер.
function earliestAfter(dues, now) {
  const later = dues.filter((d) => d > now);
  return later.length > 0 ? Math.min(...later) : null;
}

// Есть ли участнику id чего ждать: свой срок (любой dueAt), подписка на чат Telegram или несданная пачка из него,
// письма в ящике или живой участник, у которого нет
// своего канала между агентами (nativePeer): он пишет только через шину и может ответить в любой момент. Участник
// без movedTo, процесс не доказанно закрыт; адаптера нет - тоже такой участник. Не прочитали что-то из этого - есть: лишний процесс дешевле потерянного
// письма. Без блокировок, ничего не пишет и не бросает. nextDue - самый ранний свой dueAt позже bus.now() или null.
export function worthWaiting(bus, id) {
  let go = false;
  let nextDue = null;
  try {
    const dues = ownDues(bus, id);
    go = dues.length > 0;
    nextDue = earliestAfter(dues, bus.now());
  } catch { return { go: true, nextDue }; }
  if (go || hasSub(bus.env, id) || hasBatches(bus.env, id)) return { go: true, nextDue };
  try {
    if (letterIds(bus, id).length > 0) return { go: true, nextDue };
    const other = listMembers(bus).some((m) => m.id !== id && !bus.adapters?.[m.tool]?.nativePeer && m.movedTo == null
      && processState(m, bus.procOf) !== 'gone');
    return { go: other, nextDue };
  } catch {
    return { go: true, nextDue };
  }
}

// Причина не начинать ход или null. Исключение - тоже причина: ход вслепую хуже задержки.
async function holdReason(w, member) {
  let r;
  try {
    r = await w.bus.adapters?.[member.tool]?.hold(member, w.bus.env);
  } catch (e) {
    return cleanName(`hold failed: ${errorText(e)}`, REASON_MAX);
  }
  if (r == null) return null;
  return cleanName(r, REASON_MAX) || 'held';
}

const holdLine = (w, reason, msgIds) => once(w, `hold\n${reason}`, {
  ev: 'hold', to: w.id, reason, msgIds,
});

// Кто не ответил: нынешний участник по id записи, самый новый id первым. Никого нет - короткий id и gone.
function recipientsOf(bus, expect) {
  return expect.waiting.map(({ ids }) => {
    for (const id of [...ids].reverse()) {
      const m = currentMember(bus, id);
      if (m) return { name: visibleName(bus, m), alive: isAlive(bus, m) };
    }
    return { name: (ids.at(-1) ?? '').slice(0, 8), alive: false };
  });
}

// Сначала сроки, потом письма, по порядку и без пропусков: не больше 32 частей и TEXT_MAX байт вместе
// с разделителями, но хотя бы одна.
function fit(items) {
  const out = [];
  let bytes = 0;
  for (const item of items) {
    const size = Buffer.byteLength(item.text, 'utf8') + (out.length > 0 ? SEPARATOR.length : 0);
    if (out.length > 0 && (out.length === LIMITS.batch || bytes + size > TEXT_MAX)) break;
    out.push(item);
    bytes += size;
  }
  return out;
}

// Под members, один раз перед write: та же проверка, что при опросе, joinedAt и registeredAt записи,
// и всё, что уйдёт. После write это не пересчитывается.
function prepare(w) {
  const s = standing(w);
  if (!s.member) return s;
  const notices = dueExpects(w.bus, w.id).map((expect) => ({ expect, text: renderNotice(expect, recipientsOf(w.bus, expect)) }));
  const render = renderFor(w.bus, w.id);
  const letters = peek(w.bus, w.id, LIMITS.batch, { strict: true }).letters.map((letter) => ({ letter, text: render(letter) }));
  return {
    member: s.member,
    before: { joinedAt: s.member.joinedAt, registeredAt: s.member.registeredAt },
    items: fit([...notices, ...letters]),
  };
}

// Текст писем из ошибки write вырезаем: она идёт в журнал.
function writeError(e, text, items) {
  let msg = errorMessage(e);
  const parts = [text, ...items.map((i) => i.text), ...items.map((i) => i.letter?.body)];
  for (const part of parts.filter((p) => typeof p === 'string' && p !== '').sort((a, b) => b.length - a.length)) {
    msg = msg.replaceAll(part, '[letter]');
  }
  return cleanName(msg, REASON_MAX) || 'write failed';
}

// После write, под той же members, что и удаление: всё ли как перед write. null - да, иначе причина.
function stillSame(w, before) {
  const s = standing(w);
  if (!s.member) return s.leave ?? s.wait;
  const now = s.member;
  if (now.joinedAt !== before.joinedAt || now.registeredAt !== before.registeredAt) return 'registration changed';
  return null;
}

// Один вызов подтверждения (ackLetters или dropExpects): w.confirmed - по тому, что он удалил, и строка ev на каждую
// ошибку из ответа. Сам вызов бросил - строка ev на каждый id из failedIds, а при null - одна строка без msgId.
async function settle(w, ev, call, failedIds) {
  try {
    const r = await call();
    w.confirmed += r.deleted.length;
    for (const { msgId, error } of r.errors) {
      journal(w.bus, {
        ev, msgId, to: w.id, error: errorText(error),
      });
    }
  } catch (e) {
    if (failedIds === null) {
      journal(w.bus, { ev, to: w.id, error: errorText(e) });
    } else {
      for (const msgId of failedIds) {
        journal(w.bus, {
          ev, msgId, to: w.id, error: errorText(e),
        });
      }
    }
  }
}

// Отметка писем адаптером (для пикера и хука). letters() читает письма, только если адаптеру есть
// дело; сбой отметки доставку не срывает.
function markMail(w, handed, letters) {
  try {
    w.bus.adapters?.[w.me.tool]?.mail?.(w.id, letters(), w.bus.env, handed);
  } catch (e) {
    once(w, 'mail-mark', { ev: 'mail-mark-failed', to: w.id, error: errorText(e) });
  }
}

// Подтверждение под одной members: проверка, затем письма (один захват box-<id>), затем сроки (один захват
// expect) - даже после сбоя с письмами. w.confirmed растёт только по тому, что функции удалили на самом деле.
async function confirm(w, { before, items }) {
  const letters = items.filter((i) => i.letter).map((i) => i.letter);
  const expects = items.filter((i) => i.expect).map((i) => i.expect);
  let why;
  try {
    why = await withLock(w.bus, 'members', async () => {
      const changed = stillSame(w, before);
      if (changed) return changed;
      if (letters.length > 0) {
        await settle(w, 'ack-failed', () => ackLetters(w.bus, w.id, letters, { waitMs: w.waitMs }), letters.map((l) => l.id));
      }
      if (expects.length > 0) {
        const keys = () => expects.map(({ msgId, owner, dueAt }) => ({ msgId, owner, dueAt }));
        await settle(w, 'deadline-failed', () => dropExpects(w.bus, keys(), { waitMs: w.waitMs }), null);
      }
      return null;
    }, { waitMs: w.waitMs });
  } catch (e) {
    why = errorText(e);
  }
  if (w.confirmed === 0) {
    failed(w, why ?? 'nothing confirmed');
    return;
  }
  markMail(w, true, () => letters);
  for (const letter of letters) {
    journal(w.bus, {
      ev: 'hand', ...aboutLetter(letter), to: w.id, result: 'ok',
    });
  }
  for (const { msgId, owner, waiting } of expects) {
    journal(w.bus, {
      ev: 'deadline', msgId, owner, recipients: waiting.flatMap(({ ids }) => ids),
    });
  }
}

// Сколько ждать до следующего прохода: до ближайшего своего срока (таймер), но не дольше страховки.
function pauseFor(w) {
  let next = null;
  try { next = earliestAfter(ownDues(w.bus, w.id), w.bus.now()); } catch { /* не прочитали - страховка */ }
  if (next === null) return w.safetyMs;
  return Math.max(0, Math.min(w.safetyMs, next - w.bus.now() + DUE_SLACK_MS));
}

// Чего ждать, пока hold держит письмо: файлы, которые читает hold адаптера (например, состояние сессии).
function holdTargets(w, member) {
  try {
    const list = w.bus.adapters?.[member.tool]?.holdWatch?.(member, w.bus.env);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

// Уход, когда ждать нечего. Запись приёмника снимаем до второй проверки: отправитель, который положил письмо
// после неё, уже не увидит живого приёмника и честно скажет stored, а письмо до неё увидит эта проверка.
// 'wait' - есть чего ждать; 'left' - ушли; 'again' - между проверками стало чего ждать: запись возвращена, нужен
// проход сразу.
function leaveIfIdle(w, mine) {
  if (worthWaiting(w.bus, w.id).go) return 'wait';
  dropOwn(w, mine);
  if (!worthWaiting(w.bus, w.id).go) { left(w, 'nothing to wait'); return 'left'; }
  writeJson(waiterFile(w.bus, w.id), mine);
  return 'again';
}

// Проходы: сначала только имена писем и сроки, hold - только если есть что отдать, тела писем - только
// если hold ничего не удерживает. Между проходами - w.wait: событие, таймер срока или страховка.
async function serve(w, mine) {
  for (let pause = null; ; ) {
    if (pause !== null) await w.wait(pause);
    pause = w.safetyMs;
    w.watch?.arm();
    const s = standing(w);
    if (s.leave) { left(w, s.leave); return; }
    if (s.wait) { paused(w, s.wait); continue; }
    // Запись приёмника пропала (leave и новое вступление), а участник есть: пишем снова.
    if (!present(waiterFile(w.bus, w.id))) writeJson(waiterFile(w.bus, w.id), mine);
    // Подписка жива, пока жив приёмник; пачки из чата становятся письмами до чтения ящика.
    touchSub(w.bus.env, w.id);
    await importBatches(w.bus, w.id);
    const due = dueExpects(w.bus, w.id).map((e) => e.msgId);
    const ids = letterIds(w.bus, w.id);
    if (due.length === 0 && ids.length === 0) {
      w.watch?.arm([]);
      const idle = leaveIfIdle(w, mine);
      if (idle === 'left') return;
      pause = idle === 'again' ? null : pauseFor(w);
      continue;
    }
    // Письмо отмечаем, как только увидели, - до hold: удержанное тоже событие. Один раз на состав ящика.
    const seen = `mail\n${ids.join()}`;
    if (ids.length > 0 && !w.noted.has(seen)) {
      w.noted.add(seen);
      markMail(w, false, () => peek(w.bus, w.id).letters);
    }
    // Файлы hold смотрим до его чтения: смена между чтением и началом наблюдения не потеряется.
    w.watch?.arm(holdTargets(w, s.member));
    const msgIds = [...due, ...ids].slice(0, LIMITS.batch);
    const reason = await holdReason(w, s.member);
    if (reason) { holdLine(w, reason, msgIds); pause = pauseFor(w); continue; }
    const batch = await withLock(w.bus, 'members', () => prepare(w), { waitMs: w.waitMs });
    if (batch.leave) { left(w, batch.leave); return; }
    if (batch.wait) { paused(w, batch.wait); continue; }
    if (batch.items.length === 0) { pause = pauseFor(w); continue; }
    const again = await holdReason(w, batch.member);
    if (again) { holdLine(w, again, msgIds); pause = pauseFor(w); continue; }
    const text = batch.items.map((i) => i.text).join(SEPARATOR);
    try {
      await w.write(text);
    } catch (e) {
      journal(w.bus, { ev: 'write-failed', to: w.id, error: writeError(e, text, batch.items) });
      return;
    }
    await confirm(w, batch);
    return;
  }
}

// Наблюдатель шины для w.wait. Смотрит каталоги, а не файлы (запись идёт через rename): bus.dir (появление и
// пропажа mail, expect, members), mail/ (появление и пропажа ящика), mail/<id>, expect/, members/ и, пока
// письмо держит hold, файлы hold с фильтром по началу имени. Каталога нет - его увидит наблюдатель родителя, и
// следующий arm начнёт смотреть его самого. Ошибка наблюдателя - закрыть его и сделать проход. Событие во время
// прохода не теряется: следующий wait вернётся сразу. Каталог есть, а смотреть его не вышло - строка журнала
// watch-failed (одна на код) и паузы не дольше UNWATCHED_MS, пока следующий arm не взведёт его.
const BUS_SUBDIRS = new Set(['mail', 'expect', 'members']);
function busWatcher(w) {
  const open = new Map();
  let dirty = false;
  let wake = null;
  let holdKeys = new Set();
  const unwatched = new Set();
  const poke = () => {
    if (!wake) { dirty = true; return; }
    const f = wake;
    wake = null;
    f();
  };
  const drop = (key) => {
    const fw = open.get(key);
    if (!fw) return;
    open.delete(key);
    try { fw.close(); } catch { /* уже закрыт */ }
  };
  const add = (key, dir, accept = () => true, after = () => {}) => {
    if (open.has(key)) return;
    let fw;
    try {
      fw = watch(dir, { persistent: true });
    } catch (e) {
      if (NOT_THERE.has(e?.code)) return;
      const code = typeof e?.code === 'string' ? e.code : 'unknown';
      unwatched.add(key);
      once(w, `watch\n${code}`, { ev: 'watch-failed', to: w.id, error: code });
      return;
    }
    unwatched.delete(key);
    fw.on('change', (type, name) => {
      const n = name == null ? null : String(name);
      if (n !== null && !accept(n)) return;
      after(n);
      poke();
    });
    fw.on('error', () => { drop(key); poke(); });
    open.set(key, fw);
  };
  return {
    // hold: список {dir, prefix} - смотреть только его из файлов hold; не задан - как было.
    arm(hold) {
      const { dir } = w.bus;
      unwatched.clear();
      add('bus', dir, (n) => BUS_SUBDIRS.has(n), (n) => {
        for (const sub of n === null ? BUS_SUBDIRS : [n]) drop(sub);
        if (n === null || n === 'mail') drop('box');
      });
      add('mail', join(dir, 'mail'), (n) => n === w.id, () => drop('box'));
      add('box', mailDir(w.bus, w.id));
      add('expect', join(dir, 'expect'));
      add('members', join(dir, 'members'));
      // Пачки из Telegram. Папку убрал disconnect - наблюдатель мёртв, следующий arm возьмёт новую.
      const batches = batchDir(w.bus.env, w.id);
      if (batches) add('telegram', batches, (n) => !n.startsWith('.'), (n) => { if (n === w.id) drop('telegram'); });
      if (hold === undefined) return;
      const keys = new Set();
      for (const t of hold) {
        if (typeof t?.dir !== 'string' || typeof t.prefix !== 'string') continue;
        const key = `hold\n${t.dir}\n${t.prefix}`;
        keys.add(key);
        add(key, t.dir, (n) => n.startsWith(t.prefix));
      }
      for (const key of holdKeys) if (!keys.has(key)) drop(key);
      holdKeys = keys;
    },
    wait(ms) {
      if (dirty) { dirty = false; return Promise.resolve(); }
      if (unwatched.size > 0) ms = Math.min(ms, UNWATCHED_MS);
      return new Promise((resolve) => {
        const timer = setTimeout(() => { wake = null; resolve(); }, ms);
        wake = () => { clearTimeout(timer); resolve(); };
      });
    },
    close() {
      for (const key of [...open.keys()]) drop(key);
      poke();
      dirty = false;
    },
  };
}

// Блокировка процесса агента. Занята, а приёмник того же id жив - выходим сразу. Иначе ждём прежнего до
// takeoverMs (время - сумма пауз), проверяя запись приёмника на каждой попытке: прежний берёт блокировку
// раньше, чем пишет запись. После последней паузы блокировку пробуем ещё раз. Итог - снятие или null.
async function takeLock(w) {
  const name = `waiter-${w.me.tool}-${w.me.pid}-${w.me.pidStarted}`;
  for (let waited = 0; ; ) {
    const release = tryLock(w.bus, name);
    if (release) return release;
    if (waiterAlive(w.bus, { id: w.id })) { left(w, 'receiver already running'); return null; }
    if (waited >= w.takeoverMs) { failed(w, 'takeover timeout'); return null; }
    const step = Math.min(TAKEOVER_STEP_MS, w.takeoverMs - waited);
    await w.sleep(step);
    waited += step;
  }
}

// Запись приёмника о себе: pid, время запуска и загрузка процесса самого приёмника.
function selfRecord(bus, pid) {
  const p = bus.procOf(pid);
  if (!p || typeof p.boot !== 'string' || p.boot === '') throw new Error('waiter process unreadable');
  return { pid, pidStarted: p.started, boot: p.boot };
}

// Удаляет запись приёмника только её владелец: тот же pid, время запуска и загрузка.
function dropOwn(w, mine) {
  const file = waiterFile(w.bus, w.id);
  const cur = readJson(file);
  if (cur && cur.pid === mine.pid && cur.pidStarted === mine.pidStarted && cur.boot === mine.boot) unlinkSync(file);
}

// Приёмник участника member (запись, которую обслуживает процесс агента). write(text) может быть async и
// бросает, если текст записан не целиком. waiterPid - процесс самого приёмника, waitMs - ожидание members,
// box-* и expect (меняют только тесты). wait(ms) - ожидание между проходами (по умолчанию наблюдатель шины,
// тесты подменяют), safetyMs - страховка, sleep - только паузы takeover. Итог {code: 0 | 2}; никогда не бросает.
// Код 2 - этот приёмник удалил хотя бы одно письмо или срок из тех, что написал; что бы ни случилось потом.
export async function runWaiter(bus, member, {
  write, wait, safetyMs = SAFETY_MS, takeoverMs = 5000, sleep = realSleep, waiterPid = process.pid, waitMs,
} = {}) {
  const w = {
    bus: quiet(bus),
    id: typeof member?.id === 'string' ? cleanName(member.id, REASON_MAX) : null,
    me: {
      tool: member?.tool, pid: member?.pid, pidStarted: member?.pidStarted, boot: member?.boot,
    },
    proc: { pid: member?.pid, started: member?.pidStarted, boot: member?.boot },
    write,
    wait,
    watch: null,
    safetyMs,
    takeoverMs,
    sleep,
    waitMs,
    noted: new Set(),
    confirmed: 0,
  };
  let release = null;
  let mine = null;
  try {
    checkId(member?.id);
    release = await takeLock(w);
    if (release) {
      mine = selfRecord(w.bus, waiterPid);
      if (typeof w.wait !== 'function') {
        w.watch = busWatcher(w);
        w.wait = (ms) => w.watch.wait(ms);
      }
      writeJson(waiterFile(w.bus, w.id), mine);
      await serve(w, mine);
    }
  } catch (e) {
    failed(w, errorText(e));
  } finally {
    w.watch?.close();
    if (release) {
      if (mine) { try { dropOwn(w, mine); } catch { /* запись останется, её сверят по процессу */ } }
      try { release(); } catch { /* снятие и так не бросает */ }
    }
  }
  return { code: w.confirmed > 0 ? 2 : 0 };
}
