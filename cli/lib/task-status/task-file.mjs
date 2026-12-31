// Задачи в tasks.md вольтов: открытые пункты верхнего уровня и их прямые подпункты.
import { randomBytes } from 'node:crypto';
import { closeSync, fchmodSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { cleanLabel } from '../durations.mjs';
import { legacyPaths, liveAgents } from '../legacy.mjs';
import { paths } from '../sources.mjs';
import { vendorSessions } from '../bus-sessions.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { agyDirOf, readAnnotationTitle } from '../bus/adapters/agy.mjs';
import { readCodexSessions } from '../bus/adapters/codex-sessions.mjs';
import { listMembers, visibleName } from '../bus/members.mjs';
import { withLock } from '../bus/store.mjs';

// Сколько раз перечитать файл, который меняют под рукой (Obsidian, syncthing).
const TRIES = 3;
const AHEAD_DAYS = 180;

// Задачи текста: [{title, subs: [{i, prefix, body}]}], i - номер строки, body - без маркера списка и \r.
export function tasksIn(text) {
  const tasks = [];
  let task = null;
  text.split('\n').forEach((line, i) => {
    if (/^\S/.test(line)) {
      task = /^- \[ \] /.test(line) ? { title: cleanLabel(line).slice(0, 160), subs: [] } : null;
      if (task) tasks.push(task);
      return;
    }
    const m = task && line.match(/^([ \t]+)([-*] )(.*?)\r?$/);
    if (m) task.subs.push({ i, indent: m[1].length, prefix: m[1] + m[2], body: m[3] });
  });
  // Только прямые подпункты: наименьший отступ среди пунктов задачи.
  for (const t of tasks) {
    const min = Math.min(...t.subs.map((s) => s.indent));
    t.subs = t.subs.filter((s) => s.indent === min);
  }
  return tasks;
}

export const statusSub = (task) => task.subs.find((s) => /^Статус:/.test(s.body));

// "Статус: <название> - <подробность>"; дата ожидания в название не входит ("Отложена до 2026-12-30").
export function parseStatus(body) {
  const rest = body.replace(/^Статус:\s*/, '').trim();
  const [, head, detail = ''] = rest.match(/^(.*?)(?:\s+-\s+(.*))?$/);
  return { name: head.replace(/\s+до\s+(\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{2}(\.\d{4})?)$/, ''), detail };
}

// Файл задач вольта. Нет файла - пусто; другая ошибка чтения не проглатывается: без одного вольта две задачи
// выглядели бы одной.
const tasksFile = ({ vault, tasks }) => resolve(vault, tasks);

export function readTasks(vaults) {
  const out = [];
  const seen = new Set();
  for (const v of vaults) {
    const path = tasksFile(v);
    if (seen.has(path)) continue;
    seen.add(path);
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    for (const t of tasksIn(text)) out.push({ ...t, file: path, vault: basename(v.vault), vaultPath: resolve(v.vault) });
  }
  return out;
}

// Подпись `Сессия <имя>`; kb не находит kb-head, тест - тестирование (\w в JS - только латиница).
function signed(task, names) {
  const res = names.map((n) => new RegExp(`^Сессия\\s+\`?${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\`?(?![\\p{L}\\p{N}_.-])`, 'u'));
  return task.subs.some((s) => res.some((re) => re.test(s.body)));
}

// Задача сессии среди открытых задач всех вольтов: {task, why: null|'none'|'many'}.
export function findTask(vaults, names, statuses) {
  const hits = readTasks(vaults).filter((t) => signed(t, names));
  if (hits.length !== 1) return { task: null, why: hits.length ? 'many' : 'none' };
  const [t] = hits;
  const sub = statusSub(t);
  let status = null;
  if (sub) {
    const { name, detail } = parseStatus(sub.body);
    const known = statuses.find((s) => s.name.toLowerCase() === name.toLowerCase());
    status = { name, id: known?.id ?? null, detail, line: sub.i, body: sub.body };
  }
  return { task: { file: t.file, vault: t.vault, vaultPath: t.vaultPath, title: t.title, status }, why: null };
}

const custom = Buffer.from('"custom-title"');

// Все заголовки сессии из транскриптов, по порядку. Файл бывает в сотни мегабайт: ищем в байтах, разбираем
// только строки с меткой.
function titlesOf(home, sid) {
  const root = join(home, '.claude', 'projects');
  let dirs = [];
  try { dirs = readdirSync(root); } catch { /* проектов нет */ }
  const files = [];
  for (const d of dirs) {
    const file = join(root, d, `${sid}.jsonl`);
    try { files.push({ file, at: statSync(file).mtimeMs }); } catch { /* не в этом каталоге */ }
  }
  const titles = [];
  for (const { file } of files.sort((a, b) => a.at - b.at)) {
    const buf = readFileSync(file);
    for (let i = buf.indexOf(custom); i >= 0;) {
      const start = buf.lastIndexOf(10, i) + 1;
      const end = buf.indexOf(10, i);
      const line = buf.toString('utf8', start, end < 0 ? buf.length : end);
      try {
        const d = JSON.parse(line);
        if (d.type === 'custom-title' && typeof d.customTitle === 'string' && d.customTitle) titles.push(d.customTitle);
      } catch { /* оборванная запись */ }
      i = end < 0 ? -1 : buf.indexOf(custom, end);
    }
  }
  return { found: files.length > 0, titles };
}

// Имена сессии всех трёх агентов: {known, current, names}. names - текущее и прежние (custom-title транскрипта),
// кроме тех, что сейчас носит другая живая сессия. known - есть процесс, участник шины или запись на диске.
export function sessionInfo(env, sid) {
  const claude = liveAgents(legacyPaths(env), env, { pipe: true });
  let bus = [];
  let member = null;
  try {
    bus = vendorSessions(paths(env), env);
    const b = openBus(env);
    const m = listMembers(b).find((x) => x.id === sid);
    member = m ? visibleName(b, m) : null;
  } catch { /* шину не прочитать - только Claude */ }
  const mine = (s) => s.sessionId === sid || s.agentId === sid;
  const live = [...claude, ...bus];
  const { found, titles } = titlesOf(env.HOME || homedir(), sid);
  const active = live.find(mine);
  const known = found || Boolean(active) || member !== null;
  const record = known ? null : readCodexSessions({ env }).get(sid);
  const saved = typeof record?.name === 'string' && record.name.trim() ? record.name : null;
  const current = active?.name ?? member ?? titles.at(-1) ?? saved ?? (known ? null : readAnnotationTitle(agyDirOf(env), sid));
  const taken = new Set(live.filter((s) => !mine(s)).map((s) => s.name));
  const names = [...new Set([current, ...titles.reverse()])].filter((n) => n && !taken.has(n));
  return { known: known || current !== null, current, names, cwd: active?.cwd ?? null };
}

export const sessionNames = (env, sid) => sessionInfo(env, sid).names;

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

// Первая дата от сегодня до полугода вперёд: YYYY-MM-DD, DD.MM.YYYY, DD.MM (не часть версии или числа).
export function futureDate(text, now) {
  const today = addDays(now, 0);
  const last = addDays(now, AHEAD_DAYS);
  const re = /(?<!\d)(\d{4})-(\d\d)-(\d\d)(?!\d)|(?<![\w.,$])(\d{1,2})\.(\d\d)(?:\.(\d{4}))?(?!\d|\.\d)/g;
  for (const m of text.matchAll(re)) {
    const month = Number(m[2] ?? m[5]);
    const day = Number(m[3] ?? m[4]);
    const year = m[1] ?? m[6];
    let date = new Date(Number(year ?? today.getFullYear()), month - 1, day);
    if (!year && date < today) date = new Date(today.getFullYear() + 1, month - 1, day);
    if (date.getMonth() !== month - 1 || date.getDate() !== day) continue;
    if (date >= today && date <= last) return iso(date);
  }
  return null;
}

// Текст подпункта "Статус: ..." для статуса из списка. date - из futureDate, at - когда определён.
export function statusLine(status, { session, at, date }) {
  const two = (n) => String(n).padStart(2, '0');
  const seen = `см. ответ ${session} ${two(at.getDate())}.${two(at.getMonth() + 1)} ${two(at.getHours())}:${two(at.getMinutes())}`;
  const head = `Статус: ${status.name}`;
  if (status.id === 'working') return `${head} - ${session}`;
  if (status.date === 'name') return `${head} до ${date ?? iso(addDays(at, 7))} - ${seen}`;
  if (status.date === 'detail' && date) return `${head} - ${status.id === 'check' ? 'бот ' : ''}до ${date}, ${seen}`;
  return `${head} - ${seen}`;
}

const fail = (code, message) => Object.assign(new Error(message), { code });
const indentOf = (line) => line.match(/^[ \t]*/)[0].length;

// Новый текст файла: строка Статус задачи заменена на body, вставлена (её нет) или удалена (body null).
function edit(text, task, body) {
  const lines = text.split('\n');
  const sub = statusSub(task);
  const cr = (i) => (lines[i].endsWith('\r') ? '\r' : '');
  if (body === null) {
    lines.splice(sub.i, 1);
    if (sub.i === lines.length && sub.i > 0) lines[sub.i - 1] = lines[sub.i - 1].replace(/\r$/, '');
  } else if (sub) {
    lines[sub.i] = `${sub.prefix}${body}${cr(sub.i)}`;
  } else {
    const anchor = task.subs.filter((s) => /^(Сессия|Задача|Проект)(?![\wа-яё])/u.test(s.body)).at(-1);
    let i = anchor.i; // под пунктом могут быть свои подпункты: вставка после них
    while (i + 1 < lines.length && lines[i + 1].trim() && indentOf(lines[i + 1]) > anchor.indent) i++;
    const end = cr(i);
    if (i === lines.length - 1 && text.includes('\r\n')) lines[i] += '\r';
    lines.splice(i + 1, 0, `${anchor.prefix}${body}${end}`);
  }
  return lines.join('\n');
}

function rewrite(task, names, body, { expect, beforeRename }) {
  const path = realpathSync(task.file);
  for (let n = 0; n < TRIES; n++) {
    const before = readFileSync(path);
    const text = before.toString('utf8');
    if (!Buffer.from(text).equals(before)) throw fail('failed', `${path} is not UTF-8`);
    const hits = tasksIn(text).filter((t) => signed(t, names));
    if (hits.length !== 1 || hits[0].title !== task.title) throw fail('changed', `the task is no longer found once in ${path}`);
    const previous = statusSub(hits[0])?.body ?? null;
    if (expect !== undefined && previous !== expect) throw fail('changed', 'the status line was changed meanwhile');
    const mode = statSync(path).mode & 0o7777;
    // Случайное имя и 'wx': по подложенной ссылке чужой файл не перезаписать.
    const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
    const fd = openSync(tmp, 'wx', mode);
    try {
      try {
        fchmodSync(fd, mode);
        writeFileSync(fd, edit(text, hits[0], body));
      } finally { closeSync(fd); }
      beforeRename?.();
      if (readFileSync(path).equals(before)) {
        renameSync(tmp, path);
        return { previous, line: body };
      }
    } finally { rmSync(tmp, { force: true }); }
  }
  throw fail('busy', `${path} keeps changing`);
}

// Записать строку статуса задачи (body "Статус: ..." без маркера; null - удалить вставленную). expect - что
// должно стоять сейчас. Замок: вызовы с nb и мака идут по одному.
export function writeStatus(task, names, body, { env = process.env, ...opts } = {}) {
  const dir = join(env.HOME || homedir(), '.ccfzf');
  return withLock({ dir, env }, 'task-status', () => rewrite(task, names, body, opts));
}
