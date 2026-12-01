// Ящики: письма, которые ещё не подтверждены. Письмо - файл mail/<id получателя>/<ts>-<id письма>.json.
// Все изменения ящика идут под блокировкой `box-<id>`. Чтение без блокировки (peek) должно
// переживать файлы, которые исчезают или переезжают прямо во время чтения.
// Блокировки не реентерантные: имя, которое уже держим, повторно не берём.
// Порядок захвата: members -> box-* (по возрастанию id) -> expect.
import {
  readdirSync, existsSync, renameSync, unlinkSync, linkSync, rmdirSync, statSync,
} from 'node:fs';
import { join, dirname, relative } from 'node:path';
import {
  checkId, ensureDir, writeJson, journal, withLock, memberFile, mailDir, readChecked, readOnce, listDir, present, HELD,
} from './store.mjs';

export const LIMITS = {
  body: 65536, count: 256, bytes: 1048576, batch: 32,
};

// Имя письма: <ts цифрами>-<id>.json. Всё остальное (.tmp, .bad, чужие файлы) письмом не считается.
// Не больше 16 цифр: ts должен точно помещаться в число.
const LETTER_NAME = /^(\d{1,16})-([^.]+)\.json$/;

// Разбор имени: {ts, id} или null. id проходит checkId, как всё, что попадает в путь.
function parseName(name) {
  const m = LETTER_NAME.exec(name);
  if (!m) return null;
  try { return { ts: Number(m[1]), id: checkId(m[2]) }; } catch { return null; }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Форма письма: одна на запись и на чтение, чтобы put не принял то, что читатель отвергнет.
// id обязан совпасть с именем файла: подмена имени не должна дать два письма с одним id.
// Обычное письмо: from с тремя строками (id, tool, name), без notice. Уведомление шины:
// from === null только вместе с notice === true, и replyTo у него нет.
function isLetter(v, id) {
  if (!isObject(v) || v.id !== id) return false;
  if (typeof v.to !== 'string' || typeof v.body !== 'string' || !Number.isFinite(v.ts)) return false;
  if (v.replyTo !== undefined && typeof v.replyTo !== 'string') return false;
  if (v.from === null) return v.notice === true && v.replyTo === undefined;
  return isObject(v.from) && ['id', 'tool', 'name'].every((k) => typeof v.from[k] === 'string') && v.notice === undefined;
}

// Что ляжет на диск: ts ставит ящик, пустой replyTo (null, undefined) опускается. Объект вызывающего не меняется.
function storable(letter, ts) {
  const { replyTo, ...rest } = letter;
  return { ...rest, ts, ...(replyTo == null ? {} : { replyTo }) };
}

// Верхняя граница размера письма, которое не удалось прочитать: файл JSON не меньше UTF-8 текста.
// null - файла уже нет, он не считается ни в чём. Не смогли узнать размер - берём предел одного письма.
function sizeBound(file) {
  try {
    return statSync(file).size;
  } catch (e) {
    return e.code === 'ENOENT' ? null : LIMITS.body;
  }
}

// Письма ящика по порядку: сначала число ts, затем id. Битые файлы (R15) уходят в .bad,
// пропавшие по ходу чтения пропускаются: это чьё-то ack или перенос.
// Нечитаемое письмо (права, ввод-вывод) остаётся в списке с letter === null и верхней границей
// размера: оно занимает место, id и номер ts, а выдавать его нечем. Иначе повтор создал бы дубль,
// а новые письма получили бы ts меньше него.
// lock: HELD (под блокировкой ящика; нельзя перечислить - исключение) или имя блокировки читателя
// без блокировки (нельзя перечислить - строка в журнале и пусто).
function listBox(bus, id, lock) {
  const dir = mailDir(bus, id);
  const out = [];
  for (const name of listDir(bus, dir, { strict: lock === HELD })) {
    const parsed = parseName(name);
    if (!parsed) continue;
    const file = join(dir, name);
    const entry = { ts: parsed.ts, id: parsed.id, name, file, letter: null, bound: 0 };
    const r = readChecked(bus, file, (v) => isLetter(v, parsed.id), lock);
    if (r.ok) {
      entry.letter = r.value;
    } else if (r.why === 'error') {
      const bound = sizeBound(file);
      if (bound === null) continue;
      entry.bound = bound;
    } else {
      continue;
    }
    out.push(entry);
  }
  return out.sort((a, b) => (a.ts - b.ts) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// Не больше batch за раз, даже если попросили больше. Не число - полный пакет.
const clampLimit = (limit) => (Number.isFinite(limit) ? Math.max(0, Math.min(Math.floor(limit), LIMITS.batch)) : LIMITS.batch);

const bytesOf = (letter) => Buffer.byteLength(letter.body, 'utf8');
const usedBy = (e) => (e.letter ? bytesOf(e.letter) : e.bound);

function putLocked(bus, letter) {
  // Записи получателя нет: ящик без записи никто не вычистит. Каталог не создаём.
  if (!present(memberFile(bus, letter.to))) return { ok: false, reason: 'not found' };
  const box = listBox(bus, letter.to, HELD);
  // Повтор того же письма (другой ts не важен) второго файла не создаёт и лимитами не отклоняется.
  if (box.some((e) => e.id === letter.id)) return { ok: true };
  const used = box.reduce((sum, e) => sum + usedBy(e), 0);
  if (box.length >= LIMITS.count || used + bytesOf(letter) > LIMITS.bytes) return { ok: false, reason: 'mailbox full' };
  // Время ставит ящик: часы могли уйти назад, а порядок письма не должен.
  const ts = Math.max(bus.now(), (box.at(-1)?.ts ?? -1) + 1);
  const stored = storable(letter, ts);
  if (!isLetter(stored, stored.id)) throw new Error('bad letter'); // страховка: проверка до блокировки уже прошла
  writeJson(join(mailDir(bus, letter.to), `${ts}-${letter.id}.json`), stored);
  return { ok: true };
}

export async function put(bus, letter) {
  checkId(letter?.id);
  checkId(letter.to);
  // Проверяем ровно то, что будет записано (кроме ts), до блокировки и до любых следов на диске:
  // письмо, которое читатель отвергнет, отправитель не должен считать сохранённым.
  if (!isLetter(storable(letter, 0), letter.id)) throw new Error('bad letter');
  return withLock(bus, `box-${letter.to}`, () => putLocked(bus, letter));
}

// Без блокировки: письмо может исчезнуть во время чтения, тогда его просто нет в ответе.
export function peek(bus, id, limit = LIMITS.batch) {
  checkId(id);
  const all = listBox(bus, id, `box-${id}`).filter((e) => e.letter);
  const letters = all.slice(0, clampLimit(limit)).map((e) => e.letter);
  return { letters, remaining: all.length - letters.length };
}

// Есть ли в ящике письмо `id` именно для `to`: 'yes', 'no' или 'unknown'. Один send кладёт всем
// получателям письма с одним id, а перенос не меняет to, поэтому одного id мало.
// Смотрим имена всех файлов (peek показывает только первую пачку), читаем только файлы с этим id.
// Не смогли прочитать - 'unknown', а не «нет». Своя и чужая копия вместе - тоже: ack по id удалит обе.
function copyIn(bus, box, { id, to }) {
  const dir = mailDir(bus, box);
  let names;
  try { names = listDir(bus, dir, { strict: true }); } catch { return 'unknown'; }
  const copies = names.filter((name) => parseName(name)?.id === id)
    .map((name) => join(dir, name))
    .map((file) => readOnce(bus, file, relative(bus.dir, file), (v) => isLetter(v, id)))
    .filter((r) => r.why !== 'gone');
  if (copies.some((r) => !r.ok)) return 'unknown';
  const mine = copies.filter((r) => r.value.to === to).length;
  if (mine === 0) return 'no';
  return mine === copies.length ? 'yes' : 'unknown';
}

// В каких ящиках лежит письмо {id, to}. Сначала ожидаемые, остальные - только если в них письма нет:
// после clear и настоящего resume старого id письмо остаётся у другого id, и movedTo к нему не ведёт.
// unknown - часть ящиков или копий не прочитать, и «не нашли» не значит «нет». Файлы не меняет.
// Вызывать под `members`: иначе перенос уведёт письмо в ящик, который уже посмотрели.
export function findLetter(bus, { id, to }, expected) {
  checkId(id);
  const found = { boxes: [], unknown: false };
  const look = (boxes) => {
    for (const box of boxes) {
      const answer = copyIn(bus, box, { id, to });
      if (answer === 'yes') found.boxes.push(box);
      if (answer === 'unknown') found.unknown = true;
    }
  };
  const first = new Set(expected);
  look(first);
  if (found.boxes.length > 0) return found;
  let names;
  try { names = listDir(bus, join(bus.dir, 'mail'), { strict: true }); } catch { return { ...found, unknown: true }; }
  look(names.filter((name) => {
    try { return !first.has(checkId(name)); } catch { return false; }
  }).sort());
  return found;
}

// Строка журнала на каждое удалённое письмо: её должны получить все, кто подтверждает письма,
// поэтому она здесь, а не у вызывающих.
const journalAck = (bus, box, msgId) => journal(bus, { ev: 'ack', msgId, to: box });

// Чтение и ack под одной блокировкой: два читателя не заберут одно письмо дважды.
// Возвращаем только то, что действительно удалили: неудалённое придёт в следующий раз.
export async function take(bus, id, limit = LIMITS.batch) {
  checkId(id);
  return withLock(bus, `box-${id}`, () => {
    const all = listBox(bus, id, HELD).filter((e) => e.letter);
    const letters = [];
    for (const e of all.slice(0, clampLimit(limit))) {
      try {
        unlinkSync(e.file);
      } catch (err) {
        if (err.code === 'ENOENT') continue;
        // Дальше не идём: порядок не должен нарушиться, уже удалённые вернём вызывающему.
        journal(bus, { ev: 'take-failed', box: id, code: err.code ?? 'unknown' });
        break;
      }
      journalAck(bus, id, e.id);
      letters.push(e.letter);
    }
    return { letters, remaining: all.length - letters.length };
  });
}

// Все id проверяются до первого удаления. Ищем по имени файла: подтвердить можно и письмо,
// которое сейчас не читается. Только ящик `id`: чужое письмо не подтверждается.
export async function ack(bus, id, msgIds) {
  checkId(id);
  if (!Array.isArray(msgIds)) throw new Error('bad id');
  const want = new Set(msgIds.map((m) => checkId(m)));
  return withLock(bus, `box-${id}`, () => {
    const dir = mailDir(bus, id);
    const deleted = new Set();
    for (const name of listDir(bus, dir, { strict: true })) {
      const parsed = parseName(name);
      if (!parsed || !want.has(parsed.id)) continue;
      try {
        unlinkSync(join(dir, name));
        if (!deleted.has(parsed.id)) journalAck(bus, id, parsed.id);
        deleted.add(parsed.id);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    return msgIds.filter((m, i) => deleted.has(m) && msgIds.indexOf(m) === i);
  });
}

const sameFile = (a, b) => {
  try {
    const x = statSync(a);
    const y = statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch { return false; }
};

// Письма нового ящика по id: перенос не должен порождать второй файл того же письма.
function idsIn(dir) {
  const ids = new Map();
  for (const name of readdirSync(dir)) {
    const p = parseName(name);
    if (p) ids.set(p.id, name);
  }
  return ids;
}

// Перенос одного письма: link, потом unlink. Сбой между ними оставляет один и тот же файл в двух
// ящиках, и повтор просто убирает источник.
function moveLetter(bus, src, dst, name, known) {
  const p = parseName(name);
  const from = join(src, name);
  const same = join(dst, name);
  if (existsSync(same) && sameFile(from, same)) { unlinkSync(from); return; }
  const other = known.get(p.id);
  if (other !== undefined) {
    // То же письмо уже лежит в новом ящике, возможно с другим ts: оставляем копию нового ящика.
    // Но только целую: битая уйдёт в .bad, и тогда переносим свою, чтобы письмо не пропало.
    const copy = readChecked(bus, join(dst, other), (v) => isLetter(v, p.id), HELD);
    if (copy.ok) { unlinkSync(from); return; }
    // Прочитать копию нельзя (права, ввод-вывод): не знаем, целая ли она, источник не трогаем.
    if (copy.why === 'error') throw new Error('mailbox copy unreadable');
    known.delete(p.id);
  }
  linkSync(from, same);
  unlinkSync(from);
  known.set(p.id, name);
}

// Имя для не-письма: `<имя>.<n>`. У `.bad` номер идёт перед расширением, чтобы оно осталось `.bad`.
const FREE_TRIES = 1000;
function variants(name) {
  const bad = name.endsWith('.bad');
  const stem = bad ? name.slice(0, -4) : name;
  return [name, ...Array.from({ length: FREE_TRIES }, (_, i) => `${stem}.${i + 1}${bad ? '.bad' : ''}`)];
}

// Не письмо переносится под своим именем, а если оно занято другим файлом - под свободным.
// Если тот же файл уже лежит в новом ящике (сбой после link), источник просто убираем,
// иначе повтор сделал бы ещё одну копию.
function moveOther(src, dst, name) {
  const from = join(src, name);
  for (const candidate of variants(name)) {
    const to = join(dst, candidate);
    if (!existsSync(to)) {
      linkSync(from, to);
      unlinkSync(from);
      return;
    }
    if (sameFile(from, to)) { unlinkSync(from); return; }
  }
  throw new Error('no free name');
}

function moveBoxLocked(bus, oldId, newId) {
  const src = mailDir(bus, oldId);
  const dst = mailDir(bus, newId);
  if (!present(src)) return;
  if (!present(dst)) {
    ensureDir(dirname(dst));
    renameSync(src, dst);
    return;
  }
  const known = idsIn(dst);
  for (const ent of readdirSync(src, { withFileTypes: true })) {
    if (ent.isDirectory()) continue;
    const name = ent.name;
    if (name.endsWith('.tmp')) { unlinkSync(join(src, name)); continue; } // оборванная запись, не письмо
    if (parseName(name)) moveLetter(bus, src, dst, name, known);
    else moveOther(src, dst, name);
  }
  try { rmdirSync(src); } catch { /* осталось то, что не удалось перенести: запись о нём не теряем */ }
}

// Ящик старого id переходит к новому. Обе блокировки берём по возрастанию id, даже если
// каталога ещё нет: встречные переносы не должны ждать друг друга по кругу.
export async function moveBox(bus, oldId, newId) {
  checkId(oldId);
  checkId(newId);
  if (oldId === newId) return;
  const [first, second] = oldId < newId ? [oldId, newId] : [newId, oldId];
  await withLock(bus, `box-${first}`, () => withLock(bus, `box-${second}`, () => moveBoxLocked(bus, oldId, newId)));
}
