// Ящики: письма, которые ещё не подтверждены. Письмо - файл mail/<id получателя>/<ts>-<id письма>.json.
// Все изменения ящика идут под блокировкой `box-<id>`. Чтение без блокировки (peek) должно
// переживать файлы, которые исчезают или переезжают прямо во время чтения.
// Блокировки не реентерантные: имя, которое уже держим, повторно не берём.
// Порядок захвата: members -> box-* (по возрастанию id) -> expect.
import {
  readdirSync, existsSync, renameSync, unlinkSync, linkSync, rmdirSync, statSync, lstatSync,
} from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  checkId, ensureDir, writeJson, journal, journalOnce, withLock, memberFile, mailDir, readChecked, readOnce, listDir, present, HELD,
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

// Чем шина продолжает имя письма `<ts>-<id>.json`, когда файл испорчен:
// - карантин (quarantine в store.mjs): `.bad`, а если это имя занято - `.<6 знаков hex>.bad`;
// - перенос такого файла под занятым именем (variants): номер от 1 до FREE_TRIES перед `.bad`;
// - перенос ещё не попавшего в карантин письма под занятым именем (moveUnderNextTs): номер без `.bad`.
// Следующие переносы могут добавлять номера дальше. Других имён шина не даёт.
const FREE_NUMBER = '(?:\\.(?:[1-9]\\d{0,2}|1000))';
const DAMAGED_TAIL = new RegExp(`^(?:(?:\\.[0-9a-f]{6})?${FREE_NUMBER}*\\.bad|${FREE_NUMBER}+)$`);

// id письма, от которого остался этот испорченный файл, или null. Решает только имя: to в нём нет,
// а содержимому верить нельзя. В id нет точек, поэтому имя письма кончается первым `.json`.
function damagedId(name) {
  const end = name.indexOf('.json') + '.json'.length;
  return DAMAGED_TAIL.test(name.slice(end)) ? parseName(name.slice(0, end))?.id ?? null : null;
}

// Годится ли число как ts письма: имя файла и поле внутри письма должны записать его точно.
const safeTs = (n) => Number.isSafeInteger(n) && n >= 0;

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
// без блокировки (нельзя перечислить - строка в журнале и пусто). strict: true - исключение и читателю.
function listBox(bus, id, lock, strict = lock === HELD) {
  const dir = mailDir(bus, id);
  const out = [];
  for (const name of listDir(bus, dir, { strict })) {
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

// Одно ли это письмо, если не смотреть на to и ts. Один send кладёт всем получателям письма с одним id,
// перенос может собрать их в одном ящике, а текст для агента у них одинаковый: это копии.
// Любое другое отличие при том же id - конфликт: это разные письма.
const sameLetter = (a, b) => isDeepStrictEqual(
  [a.id, a.from, a.body, a.replyTo, a.notice],
  [b.id, b.from, b.body, b.replyTo, b.notice],
);

// Читаемые письма ящика группами копий. Группа стоит на месте самой ранней копии (listBox уже упорядочен),
// и выдаётся эта копия. Конфликты не выдаём и не считаем: какое письмо настоящее, шина не знает.
// Их файлы остаются в ящике, в журнале одна строка. Нечитаемая копия в группу не входит.
function readGroups(bus, id, lock, strict) {
  const byId = new Map();
  for (const e of listBox(bus, id, lock, strict)) {
    if (!e.letter) continue;
    if (!byId.has(e.id)) byId.set(e.id, []);
    byId.get(e.id).push(e);
  }
  const groups = [];
  for (const [msgId, copies] of byId) {
    const { letter } = copies[0];
    if (copies.every((e) => sameLetter(e.letter, letter))) groups.push({ letter, copies });
    else noteConflict(bus, id, msgId, lock);
  }
  return groups;
}

const noteConflict = (bus, box, msgId, lock) => journalOnce(bus, { ev: 'id-conflict', msgId, to: box }, lock);

// Не больше batch за раз, даже если попросили больше. Не число - полный пакет.
const clampLimit = (limit) => (Number.isFinite(limit) ? Math.max(0, Math.min(Math.floor(limit), LIMITS.batch)) : LIMITS.batch);

const bytesOf = (letter) => Buffer.byteLength(letter.body, 'utf8');
const usedBy = (e) => (e.letter ? bytesOf(e.letter) : e.bound);

function putLocked(bus, letter) {
  // Записи получателя нет: ящик без записи никто не вычистит. Каталог не создаём.
  if (!present(memberFile(bus, letter.to))) return { ok: false, reason: 'not found' };
  const box = listBox(bus, letter.to, HELD);
  // Повтор того же письма (другой ts не важен) второго файла не создаёт и лимитами не отклоняется.
  // То же письмо - это id и to: рядом может лежать копия другого получателя. Нечитаемый файл
  // с этим id считаем повтором: он может оказаться этим письмом.
  if (box.some((e) => e.id === letter.id && (!e.letter || e.letter.to === letter.to))) return { ok: true };
  const used = box.reduce((sum, e) => sum + usedBy(e), 0);
  if (box.length >= LIMITS.count || used + bytesOf(letter) > LIMITS.bytes) return { ok: false, reason: 'mailbox full' };
  // Время ставит ящик: часы могли уйти назад, а порядок письма не должен.
  // Часы и итог должны быть безопасными целыми: иначе имя файла не разберётся, и письмо пропало бы
  // из виду, хотя отправитель считал бы его сохранённым. Ничего не пишем, даже каталог.
  const clock = bus.now();
  const ts = Math.max(clock, (box.at(-1)?.ts ?? -1) + 1);
  if (!safeTs(clock) || !safeTs(ts)) return { ok: false, reason: 'bad timestamp' };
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
// Группа копий - одно письмо и в ответе, и в limit, и в remaining.
// strict: true - ящик не перечислить - исключение, а не пустой ответ (для того, кто покажет ответ человеку).
export function peek(bus, id, limit = LIMITS.batch, { strict = false } = {}) {
  checkId(id);
  const groups = readGroups(bus, id, `box-${id}`, strict);
  const letters = groups.slice(0, clampLimit(limit)).map((g) => g.letter);
  return { letters, remaining: groups.length - letters.length };
}

// То же для того, кто по ответу будет действовать (приёмник): ящик не перечислить - исключение,
// а не пустой ответ. Без блокировки ящика.
export function peekStrict(bus, id, limit = LIMITS.batch) {
  checkId(id);
  return readGroups(bus, id, `box-${id}`, true).slice(0, clampLimit(limit)).map((g) => g.letter);
}

// id писем ящика по одним именам файлов, без чтения, по порядку ящика и без повторов (у копий id общий).
// Каталога нет - пусто, не перечислить - исключение.
export function letterIds(bus, id) {
  const names = listDir(bus, mailDir(bus, id), { strict: true }).map(parseName).filter(Boolean);
  names.sort((a, b) => (a.ts - b.ts) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return [...new Set(names.map((n) => n.id))];
}

// Первая группа копий ящика: письмо и to всех её копий. Пусто - null.
export function firstGroup(bus, id) {
  checkId(id);
  const [group] = readGroups(bus, id, `box-${id}`);
  return group ? { letter: group.letter, to: [...new Set(group.copies.map((e) => e.letter.to))] } : null;
}

const readLetter = (bus, file, id) => readOnce(bus, file, relative(bus.dir, file), (v) => isLetter(v, id));

// Все файлы ящика с этим id и результат чтения каждого. Смотрим имена всех файлов (peek показывает
// только первую пачку), читаем только нужные и ничего не меняем. Пропавшие по ходу чтения пропускаем.
// Нельзя перечислить ящик - исключение.
function copiesOf(bus, box, id) {
  const dir = mailDir(bus, box);
  return listDir(bus, dir, { strict: true })
    .filter((name) => parseName(name)?.id === id)
    .map((name) => ({ file: join(dir, name), r: readLetter(bus, join(dir, name), id) }))
    .filter(({ r }) => r.why !== 'gone');
}

// Есть ли в ящике письмо `id` именно для `to` (перенос поле to не меняет) и всё ли прочитано.
// Не смогли прочитать - unknown, а не «нет». Копии других получателей рядом не мешают.
// damaged - испорченный файл с этим id тоже unknown: чья это была копия, уже не узнать. Список имён
// для него берём заново и после чтения копий: читатель без members мог переименовать письмо в `.bad`
// между первым списком и чтением, и тогда его нет ни среди копий, ни в первом списке под новым именем.
// Копия нашлась - второй список не нужен: его ошибка скрыла бы находку. Не нашлась, а он не читается - unknown.
function copyIn(bus, box, { id, to }, damaged) {
  try {
    const copies = copiesOf(bus, box, id);
    const here = copies.some(({ r }) => r.ok && r.value.to === to);
    return {
      here,
      unknown: copies.some(({ r }) => !r.ok)
        || (!here && damaged && listDir(bus, mailDir(bus, box), { strict: true }).some((name) => damagedId(name) === id)),
    };
  } catch {
    return { here: false, unknown: true };
  }
}

// Как общий обход mail/ относится к этому имени. Обычный файл не может хранить письмо: skip.
// Имя успело исчезнуть - тоже skip: пропавший ящик и раньше читался как пустой.
// Ссылка или ошибка lstat - doubt: посмотреть можно, но поиск неполный.
function scanKind(path) {
  try {
    const st = lstatSync(path);
    if (st.isFile()) return 'skip';
    return st.isSymbolicLink() ? 'doubt' : 'look';
  } catch (e) {
    return e.code === 'ENOENT' ? 'skip' : 'doubt';
  }
}

// В каких ящиках лежит письмо {id, to}. Сначала ожидаемые, остальные - только если в них письма нет:
// после clear и настоящего resume старого id письмо остаётся у другого id, и movedTo к нему не ведёт.
// unknown - часть ящиков или копий не прочитать, и «не нашли» не значит «нет». Файлы не меняет.
// Обычный файл пропускаем только среди остальных. На месте ожидаемого ящика он делает поиск неполным.
// damaged: true - unknown и тогда, когда лежит испорченный файл с этим id. Это только для статуса, чтобы
// не принять испорченное письмо за отданное. Для подтверждения не годится: старый испорченный файл
// после успешной передачи выглядел бы как сбой ack и останавливал бы очередь.
// Вызывать под `members`: иначе перенос уведёт письмо в ящик, который уже посмотрели.
export function findLetter(bus, { id, to }, expected, { damaged = false } = {}) {
  checkId(id);
  for (const box of expected) checkId(box);
  const found = { boxes: [], unknown: false };
  const look = (boxes) => {
    for (const box of boxes) {
      const { here, unknown } = copyIn(bus, box, { id, to }, damaged);
      if (here) found.boxes.push(box);
      if (unknown) found.unknown = true;
    }
  };
  const first = new Set(expected);
  look(first);
  if (found.boxes.length > 0) return found;
  let names;
  try { names = listDir(bus, join(bus.dir, 'mail'), { strict: true }); } catch { return { ...found, unknown: true }; }
  const rest = names.filter((name) => {
    try { return !first.has(checkId(name)); } catch { return false; }
  }).sort();
  for (const name of rest) {
    const kind = scanKind(mailDir(bus, name));
    if (kind === 'doubt') found.unknown = true;
    if (kind !== 'skip') look([name]);
  }
  return found;
}

// Строка журнала на каждый удалённый файл письма: её должны получить все, кто подтверждает письма,
// поэтому она здесь, а не у вызывающих.
const journalAck = (bus, box, msgId) => journal(bus, { ev: 'ack', msgId, to: box });

// Удаляет копии группы по одной. removed - сколько удалили, error - на чём остановились.
function takeGroup(bus, id, { copies }) {
  let removed = 0;
  for (const e of copies) {
    try {
      unlinkSync(e.file);
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      return { removed, error: err };
    }
    removed += 1;
    journalAck(bus, id, e.id);
  }
  return { removed, error: null };
}

// Чтение и ack под одной блокировкой: два читателя не заберут одно письмо дважды.
// Письмо в ответе, если удалили хотя бы одну его копию. Если остальные удалить не удалось, оно придёт
// ещё раз, но не потеряется. remaining - сколько групп ещё лежит в ящике, вместе с такой.
// Ошибка раньше первого удаления - исключение: пустой ответ выглядел бы как успех. Если хоть что-то удалено,
// не бросаем: эти письма есть только в ответе. Группу, файлы которой уже пропали, забрал кто-то другой:
// в ответ, limit и remaining она не входит.
export async function take(bus, id, limit = LIMITS.batch) {
  checkId(id);
  return withLock(bus, `box-${id}`, () => {
    const groups = readGroups(bus, id, HELD);
    const max = clampLimit(limit);
    const letters = [];
    let remaining = groups.length;
    for (const group of groups) {
      if (letters.length === max) break;
      const { removed, error } = takeGroup(bus, id, group);
      if (removed > 0) letters.push(group.letter);
      if (error) {
        // Дальше не идём: порядок не должен нарушиться, уже удалённые вернём вызывающему.
        journal(bus, { ev: 'take-failed', box: id, code: error.code ?? 'unknown' });
        if (letters.length === 0) throw error;
        break;
      }
      remaining -= 1;
    }
    return { letters, remaining };
  });
}

// Можно ли удалить все файлы с этим id. Несколько файлов читаем и сравниваем: удалять вместе можно
// только копии одного письма. Не прочитали хоть один - копию от конфликта не отличить.
function checkCopies(bus, box, msgId) {
  const copies = copiesOf(bus, box, msgId);
  if (copies.some(({ r }) => !r.ok)) throw new Error(`cannot compare the copies of ${msgId}: one is unreadable`);
  if (!copies.every(({ r }) => sameLetter(r.value, copies[0].r.value))) {
    throw new Error(`id conflict: different letters have the id ${msgId}`);
  }
}

// Все id проверяются до первого удаления, и на конфликте не удаляется ничего. Ищем по имени файла:
// если файл с этим id один, его не читаем, и подтвердить можно и нечитаемое письмо. Удаляем все копии.
// Только ящик `id`: чужое письмо не подтверждается.
export async function ack(bus, id, msgIds) {
  checkId(id);
  if (!Array.isArray(msgIds)) throw new Error('bad id');
  const files = new Map(msgIds.map((m) => [checkId(m), []]));
  return withLock(bus, `box-${id}`, () => {
    const dir = mailDir(bus, id);
    for (const name of listDir(bus, dir, { strict: true })) files.get(parseName(name)?.id)?.push(join(dir, name));
    for (const [msgId, names] of files) if (names.length > 1) checkCopies(bus, id, msgId);
    const deleted = [];
    for (const [msgId, names] of files) {
      let removed = 0;
      for (const file of names) {
        try {
          unlinkSync(file);
        } catch (e) {
          if (e.code === 'ENOENT') continue;
          throw e;
        }
        removed += 1;
        journalAck(bus, id, msgId);
      }
      if (removed > 0) deleted.push(msgId);
    }
    return deleted;
  });
}

// Под box-<box>: удалить читаемые копии письма, для которых `match(to)` истинно. Итог как у ackCopies,
// conflict - рядом другое письмо с этим id, и тогда ничего не удалено. Ящик не перечислить - исключение.
function ackLocked(bus, box, letter, match) {
  const found = { to: [], deleted: [], error: null };
  const copies = copiesOf(bus, box, letter.id).filter(({ r }) => r.ok);
  if (!copies.every(({ r }) => sameLetter(r.value, letter))) {
    noteConflict(bus, box, letter.id, HELD);
    return { found, conflict: true };
  }
  for (const { file, r } of copies) {
    if (!match(r.value.to)) continue;
    found.to.push(r.value.to);
    try {
      unlinkSync(file);
      found.deleted.push(r.value.to);
      journalAck(bus, box, letter.id);
    } catch (e) {
      if (e.code !== 'ENOENT') found.error ??= e;
    }
  }
  return { found, conflict: false };
}

// Подтвердить отданное письмо: удалить в ящике его читаемые копии, для которых `match(to)` истинно.
// Возвращает:
// - to: получатели найденных копий, даже если файл удалить не удалось;
// - deleted: получатели копий, которые действительно удалили;
// - error: первая ошибка удаления. Остальные копии всё равно удаляем, сбой одной им не мешает.
// Рядом оказалось другое письмо с этим id (конфликт) - не удаляем ничего и никого не называем.
export async function ackCopies(bus, box, letter, match) {
  checkId(box);
  return withLock(bus, `box-${box}`, () => ackLocked(bus, box, letter, match).found);
}

// Подтвердить пачку писем в ящике box под одним захватом box-<box>: у каждого письма удалить все читаемые
// копии (тот же id, from, body, replyTo и notice), какой бы ни был их to. Конфликт по id - для этого id
// ничего. Сбой одного письма не останавливает остальные. Итог - что удалено на самом деле и какие были сбои:
// deleted [{msgId, to}], errors [{msgId, error}]. Блокировку не получили - исключение, ничего не удалено.
export async function ackLetters(bus, box, letters, { waitMs } = {}) {
  checkId(box);
  return withLock(bus, `box-${box}`, () => {
    const deleted = [];
    const errors = [];
    for (const letter of letters) {
      try {
        const { found, conflict } = ackLocked(bus, box, letter, () => true);
        for (const to of found.deleted) deleted.push({ msgId: letter.id, to });
        if (conflict) errors.push({ msgId: letter.id, error: new Error(`id conflict: different letters have the id ${letter.id}`) });
        if (found.error) errors.push({ msgId: letter.id, error: found.error });
      } catch (error) {
        errors.push({ msgId: letter.id, error });
      }
    }
    return { deleted, errors };
  }, { waitMs });
}

const sameFile = (a, b) => {
  try {
    const x = statSync(a);
    const y = statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch { return false; }
};

// Имена писем нового ящика по id: перенос не должен порождать второй файл той же копии.
function namesById(dir) {
  const names = new Map();
  for (const name of readdirSync(dir)) {
    const p = parseName(name);
    if (!p) continue;
    if (!names.has(p.id)) names.set(p.id, new Set());
    names.get(p.id).add(name);
  }
  return names;
}

// Первый после ts номер, под которым в ящике нет письма с этим id. Номер идёт и в имя файла, и в число
// внутри письма: вне безопасных целых имя могло бы не разобраться, и письмо пропало бы из виду.
function nextFreeTs(ts, names) {
  const taken = new Set([...names].map((name) => parseName(name).ts));
  let next = ts;
  do {
    next += 1;
    if (!safeTs(next)) throw new Error('no safe ts left for the moved copy');
  } while (taken.has(next));
  return next;
}

// Лежит ли эта копия (то же письмо и to, любой ts) среди писем `names` нового ящика. Битые файлы уходят
// в .bad и из names. unreadable - какой-то файл прочитать нельзя (права, ввод-вывод).
function findSame(bus, dst, id, names, source) {
  let unreadable = false;
  for (const name of [...names]) {
    const r = readChecked(bus, join(dst, name), (v) => isLetter(v, id), HELD);
    if (r.ok) {
      if (source.ok && r.value.to === source.value.to && sameLetter(r.value, source.value)) return { same: true };
    } else if (r.why === 'error') {
      unreadable = true;
    } else {
      names.delete(name);
    }
  }
  return { same: false, unreadable };
}

// Перенос одного письма. Обычно это link и потом unlink: сбой между ними оставляет один и тот же файл
// в двух ящиках, и повтор просто убирает источник. ts и имя не меняются.
// Если в новом ящике уже есть файлы с этим id:
// - та же копия (возможно, с другим ts): оставляем её, источник убираем. Так же повтор после сбоя
//   находит копию, которой перенос успел дать новый ts;
// - копия с другим to или другое письмо (конфликт): остаются оба. Если имя занято, переносимое письмо
//   получает следующий свободный ts. Сначала целиком пишем новый файл, потом убираем источник;
// - файл, который нельзя прочитать: это может быть та же копия, источник не трогаем.
function moveLetter(bus, src, dst, name, known) {
  const p = parseName(name);
  const from = join(src, name);
  const same = join(dst, name);
  if (existsSync(same) && sameFile(from, same)) { unlinkSync(from); return; }
  if (!known.has(p.id)) known.set(p.id, new Set());
  const names = known.get(p.id);
  if (names.size > 0) {
    const source = readLetter(bus, from, p.id);
    const found = findSame(bus, dst, p.id, names, source);
    if (found.same) { unlinkSync(from); return; }
    if (found.unreadable) throw new Error('mailbox copy unreadable');
    if (names.has(name)) {
      moveUnderNextTs(bus, src, dst, name, source, names);
      return;
    }
  }
  linkSync(from, same);
  unlinkSync(from);
  names.add(name);
}

// Имя занято другим письмом с тем же id. Битый источник письмом не станет, его переносим как чужой файл.
// Нечитаемому ts внутри не поменять, поэтому это ошибка, и он остаётся на месте.
function moveUnderNextTs(bus, src, dst, name, source, names) {
  if (source.why === 'bad') { moveOther(src, dst, name); return; }
  if (!source.ok) throw new Error('mailbox letter unreadable');
  const ts = nextFreeTs(parseName(name).ts, names);
  const moved = `${ts}-${source.value.id}.json`;
  writeJson(join(dst, moved), { ...source.value, ts });
  unlinkSync(join(src, name));
  names.add(moved);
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
  const known = namesById(dst);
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
