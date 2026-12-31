// Служебный HTTP-протокол для получателя Codex. Этим же модулем
// пользуется UserPromptSubmit из codex-choices.py, без новой команды CLI.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, readSync, readdirSync,
} from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { post } from '../../manager.mjs';
import { paths, TRACKER_MAX_AGE_SEC, UUID } from '../../sources.mjs';
import { sessionsFile } from './codex-sessions.mjs';
import { acknowledgeRegistration, getMember } from '../members.mjs';
import { isObject, journal, syncDir, withLock, writeJson } from '../store.mjs';

const ROUTE = '/claude-wt/bell-mail';
const BUDGET_MS = 1000;
const TRACKER_RETRY_MS = 50;
const CLEAR_RESERVE_MS = 250;
const ENDPOINT_TTL_MS = 2100 * 1000;
// Недавно недоступный менеджер получает запрос с коротким сроком.
const DOWN_TTL_MS = 60 * 1000;
const DOWN_TIMEOUT_MS = 150;
const MAX_MEMBERS = 2048;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const BUDGET_ENV = 'CLAUDE_WT_BELL_MAIL_BUDGET_MS';
// BUDGET_ENV - для тестов под нагрузкой: растягивает бюджет и окна внутри него в той же пропорции.
// Секунду самого hook (hooks/codex-bell-mail.py) он не продлевает.
export function timesOf(env) {
  const ms = Number(env?.[BUDGET_ENV]);
  const budget = ms > 0 ? ms : BUDGET_MS;
  const scaled = (value) => value * budget / BUDGET_MS;
  return {
    budget,
    trackerRetry: scaled(TRACKER_RETRY_MS),
    clearReserve: scaled(CLEAR_RESERVE_MS),
    downTimeout: scaled(DOWN_TIMEOUT_MS),
  };
}
const MARKER_LINE = /^\[claude-wt bell-mail ([0-9a-f-]{36})\]\r?$/i;
const validId = (id) => typeof id === 'string' && UUID.test(id);
const remaining = (deadline) => Math.floor(deadline - performance.now());
const busFor = (env) => ({ env, dir: paths(env).busDir, now: Date.now });

// Старые участники уже имеют registeredAt. Отдельный счётчик переживает
// prune, повторный resume в ту же миллисекунду и перевод часов назад.
export function bellGeneration(member) {
  const value = member?.bellGeneration === undefined ? member?.registeredAt : member.bellGeneration;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function nextBellGeneration(bus, existing, at) {
  const file = join(bus.dir, 'codex-bell-generation.json');
  try {
    let last = 0;
    try {
      last = JSON.parse(readSmallFile(file));
      if (!Number.isSafeInteger(last) || last <= 0) throw new Error('bad generation');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const generation = Math.max(at, last + 1, (bellGeneration(existing) ?? 0) + 1);
    if (!Number.isSafeInteger(generation)) throw new Error('bad generation');
    writeJson(file, generation, { fsync: true });
    syncDir(bus, bus.dir);
    return generation;
  } catch {
    journal(bus, { ev: 'bell-mail', operation: 'generation', reason: 'counter unavailable' });
    return null;
  }
}

// Сохраняем незавершённую очистку вместе с записью нового владельца
// процесса. Следующий переход в том же окне наследует её независимо от mailbox.
export function onRegisterLocked(bus, member, { existing, giving, moving, at, continuing }) {
  member.bellGeneration = continuing ? bellGeneration(existing) : nextBellGeneration(bus, existing, at);
  const pending = new Map();
  const now = Date.now();
  for (const old of [existing, ...giving]) {
    if (old?.pendingRegistration == null) continue;
    const clears = old.pendingRegistration.clears;
    let malformed = !Array.isArray(clears);
    if (!malformed) {
      for (const item of clears) {
        if (!isObject(item) || !validId(item.id) || !validId(item.turnId) ||
            !Number.isSafeInteger(item.until) || item.until <= 0) {
          malformed = true;
          continue;
        }
        if (item.until <= now || item.id === member.id) continue;
        const { generation, ...clear } = item;
        if (generation !== undefined && (!Number.isSafeInteger(generation) || generation <= 0)) {
          malformed = true;
          pending.set(item.id, clear);
        } else {
          pending.set(item.id, item);
        }
      }
    }
    if (malformed) note(bus, 'registration', old.id, 'malformed clears');
  }
  if (!moving) {
    for (const old of giving) {
      if (!old.movedTo && validId(old.id)) {
        const clear = { id: old.id, turnId: randomUUID(), until: now + ENDPOINT_TTL_MS };
        const generation = bellGeneration(old);
        if (generation) clear.generation = generation;
        pending.set(old.id, clear);
      }
    }
  }
  delete member.pendingRegistration;
  if (pending.size) member.pendingRegistration = { token: randomUUID(), clears: [...pending.values()] };
}

export function bellMailRecipientCurrent(member, env, generation) {
  try {
    const registered = getMember(busFor(env), member.id);
    return registered?.tool === 'codex' && Number.isInteger(registered.pid) &&
      registered.pid > 0 && registered.movedTo == null &&
      // Неизменное невалидное поколение запрещает mute, но не доставку.
      (!Object.hasOwn(member, 'bellGeneration') || isDeepStrictEqual(member.bellGeneration, registered.bellGeneration)) &&
      (generation === undefined || generation === bellGeneration(registered)) &&
      ['pid', 'pidStarted', 'boot', 'registeredAt'].every(
        (field) => member[field] === undefined || member[field] === registered[field],
      );
  } catch {
    return false;
  }
}

function note(bus, operation, sessionId, reason) {
  journal(bus, { ev: 'bell-mail', operation, id: sessionId, reason });
}

function endpoint(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

// При write lease ядро уведомляет владельца и возвращает EAGAIN.
// Даём владельцу снять lease, сохраняя O_NONBLOCK на случай подмены FIFO.
async function readTracker(bus, file, deadline) {
  for (let backoff = 1; remaining(deadline) > 0; backoff = Math.min(8, backoff * 2)) {
    try {
      return JSON.parse(await readSmallFileAsync(file));
    } catch (error) {
      if (error.code !== 'EAGAIN') return;
      // Один bus на вызов, включая все проходы retire и human.
      bus.trackerRetryDeadline ??= performance.now() + timesOf(bus.env).trackerRetry;
      const until = Math.min(deadline, bus.trackerRetryDeadline);
      const wait = Math.min(backoff, remaining(until));
      if (wait < 1) return;
      await delay(wait);
      if (remaining(until) < 1) return;
    }
  }
}

// found заполняется по мере чтения: при истёкшем сроке вызывающий берёт
// уже найденное. onUrl получает каждый новый адрес сразу.
async function trackerTargets(bus, dir, sessionId, deadline, found, onUrl) {
  const { urls } = found;
  const hosts = new Map();
  for (const file of (await readdir(dir)).filter((name) => name.endsWith('.json'))) {
    if (found.stopped || remaining(deadline) < 1) {
      found.complete = false;
      break;
    }
    const tracker = await readTracker(bus, join(dir, file), deadline);
    const now = Date.now() / 1000;
    if (!isObject(tracker) || !isObject(tracker.windows)) {
      found.complete = false;
      continue;
    }
    // openSession: false - это мак: маршрута bell-mail у него нет (404), а пропуск набор не портит.
    if (!Object.hasOwn(tracker.windows, sessionId) || tracker.openSession === false) continue;
    const host = tracker.host ?? file.slice(0, -5);
    const address = tracker.http?.host || host;
    const port = tracker.http?.port;
    const generated = Number(tracker.generated);
    const url = typeof address === 'string' && !/[\s/\\?#@]/.test(address) &&
      Number.isInteger(port) && port > 0 && port <= 65535
      ? endpoint(`http://${address}:${port}`) : null;
    if (!url || typeof host !== 'string' || !host || !isObject(tracker.windows[sessionId]) ||
        !(generated > 0 && generated <= now && now - generated < TRACKER_MAX_AGE_SEC)) {
      found.complete = false;
      continue;
    }
    const key = host.toLowerCase();
    if (hosts.has(key) && hosts.get(key) !== url) found.complete = false;
    hosts.set(key, url);
    if (!urls.has(url) && !found.stopped) {
      urls.add(url);
      onUrl?.(url);
    }
  }
}

// Неблокирующий обход в том же процессе: зависший open уходит в пул
// потоков libuv и не держит цикл событий, срок отсчитывает таймер.
async function targets(bus, sessionId, deadline, onUrl) {
  const found = { urls: new Set(), complete: true, stopped: false };
  const ac = new AbortController();
  const late = delay(Math.max(0, remaining(deadline)), 'late', { signal: ac.signal, ref: false }).catch(() => {});
  try {
    if (await Promise.race([trackerTargets(bus, paths(bus.env).windowsDir, sessionId, deadline, found, onUrl), late]) === 'late') {
      found.complete = false;
    }
  } catch {
    found.complete = false;
  } finally {
    ac.abort();
  }
  found.stopped = true;
  return { urls: new Set(found.urls), complete: found.complete };
}

function canAddMarker(argv, message, env) {
  if (process.platform !== 'linux' || process.arch !== 'x64' ||
      !Array.isArray(argv) || !isAbsolute(argv[0]) || !isObject(env) ||
      Buffer.byteLength(message) + 1 > 65536) return false;
  // Linux x64: NUL каждой строки, указатель на неё и два завершающих NULL.
  const argvEnv = [...argv, message];
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || key.includes('=') || key.includes('\0')) return false;
    argvEnv.push(`${key}=${value}`);
  }
  let bytes = 2 * 8;
  for (const value of argvEnv) {
    if (typeof value !== 'string' || value.includes('\0')) return false;
    bytes += Buffer.byteLength(value) + 1 + 8;
    if (bytes > 98304) return false;
  }
  return true;
}

// Ограниченное чтение служебного файла. Ошибка отличима от отсутствия registry;
// нельзя перезаписать нечитаемую запись и потерять старые адреса очистки.
function readSmallFile(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('bad bell-mail file');
    const data = Buffer.alloc(stat.size + 1);
    const length = readSync(fd, data, 0, data.length, 0);
    if (length !== stat.size) throw new Error('bell-mail file changed');
    return data.toString('utf8', 0, length);
  } finally {
    closeSync(fd);
  }
}

async function readSmallFileAsync(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('bad bell-mail file');
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size) throw new Error('bell-mail file changed');
    return data.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

function readRegistry(file, now) {
  let raw;
  try {
    raw = readSmallFile(file);
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw error;
  }
  const data = JSON.parse(raw);
  if (!isObject(data)) throw new Error('bad bell-mail registry');
  const urls = new Map();
  for (const [url, until] of Object.entries(data)) {
    if (endpoint(url) !== url || !Number.isSafeInteger(until)) throw new Error('bad bell-mail registry entry');
    if (until > now) urls.set(url, until);
  }
  return urls;
}

async function registry(bus, sessionId, deadline, update) {
  const dir = paths(bus.env).stateDir;
  const waitMs = remaining(deadline);
  if (waitMs < 1) throw new Error('bell-mail deadline');
  return withLock({ ...bus, dir }, `bell-mail-${sessionId}`, () => {
    if (remaining(deadline) < 1) throw new Error('bell-mail deadline');
    const file = join(dir, `${sessionId}.bell-mail.json`);
    const now = Date.now();
    const urls = readRegistry(file, now);
    if (update) {
      // После /clear запись старого участника уже movedTo или исчезла.
      // Проверка внутри того же lock, под которым retire читает endpoints:
      // пересекающийся sender либо попадёт в этот снимок, либо не даст prepare.
      if (!bellMailRecipientCurrent(update.member, bus.env, update.generation)) throw new Error('bell-mail recipient moved');
      const until = now + ENDPOINT_TTL_MS + remaining(deadline);
      for (const url of update.urls) urls.set(url, Math.max(urls.get(url) || 0, until));
      writeJson(file, Object.fromEntries(urls), { fsync: true });
      const fd = openSync(dir, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
    return new Set(urls.keys());
  }, { waitMs });
}

// Кеш недоступности - только подсказка о сроке: сбой его чтения или записи
// оставляет обычный срок, а запрос уходит всегда.
const downFile = (bus) => join(paths(bus.env).stateDir, 'bell-mail-down.json');

function readDown(bus) {
  try {
    const data = JSON.parse(readSmallFile(downFile(bus)));
    return isObject(data) ? data : {};
  } catch {
    return {};
  }
}

// Значение - момент, с которого отметка действует: конец срока запроса,
// который её поставил. До него запрос ещё может получить ответ.
const live = (from, now) => Number.isSafeInteger(from) && now < from + DOWN_TTL_MS;
const recentDown = (data, url, now) => Object.hasOwn(data, url) && live(data[url], now) && data[url] <= now;

// from - момент начала отметки, null - снять отметки urls.
function markDown(bus, urls, from) {
  try {
    const data = readDown(bus);
    const now = Date.now();
    if (!urls.length || (from === null && !urls.some((url) => Object.hasOwn(data, url)))) return;
    for (const [key, value] of Object.entries(data)) {
      if (!live(value, now)) delete data[key];
    }
    for (const url of urls) {
      // Действующую отметку не переписываем: частые запросы не сдвигают её начало.
      if (from === null) delete data[url];
      else if (!Object.hasOwn(data, url)) data[url] = from;
    }
    writeJson(downFile(bus), data);
  } catch { /* без кеша - обычный срок */ }
}

async function requestAll(bus, urls, payload, deadline) {
  const ms = remaining(deadline);
  if (!urls.size || ms < 1) return false;
  const echoes = Object.keys(payload).filter((key) => key !== 'promptHash');
  const down = readDown(bus);
  const now = Date.now();
  const { downTimeout } = timesOf(bus.env);
  const recent = (url) => recentDown(down, url, now);
  // Отметку ставим до запроса: hook могут убить ровно по сроку, до ответа.
  // Действует она только после этого срока. Короткий срок её не продлевает:
  // живой, но медленный менеджер снова получит полный срок после TTL.
  if (ms > downTimeout) markDown(bus, [...urls].filter((url) => !recent(url)), now + ms);
  const results = await Promise.all([...urls].map(async (url) => {
    const timeoutMs = recent(url) ? Math.min(ms, downTimeout) : ms;
    const reply = await post(url, ROUTE, payload, { timeoutMs, redirect: 'error' });
    // Менеджер ответил или принял соединение - он доступен.
    if (reply.status !== undefined || reply.lost) markDown(bus, [url], null);
    const { status, body } = reply;
    if (!(status >= 200 && status < 300 && body?.ok === true &&
        echoes.every((key) => body[key] === payload[key]))) return false;
    if (payload.operation === 'activateV2' && body.reason === 'duplicate') return body.applied === false;
    return body.applied === true && body.reason !== 'unconfirmed';
  }));
  return remaining(deadline) >= 0 && results.every(Boolean);
}

// Таймер в родителе не зависит от open/read/fsync в помощнике. Даже
// SIGKILL не обязан сразу завершить процесс, ожидающий диск в ядре.
function runHelper(env, task, budgetMs = timesOf(env).budget) {
  if (budgetMs < 1) return;
  const end = process.hrtime.bigint() + BigInt(budgetMs) * 1000000n;
  return new Promise((resolve) => {
    let child;
    let done = false;
    const timer = setTimeout(finish, budgetMs);
    function finish(value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child?.stdin?.destroy();
      child?.stdout?.destroy();
      if (child && child.exitCode === null) {
        child.kill('SIGKILL');
        child.unref();
      }
      resolve(process.hrtime.bigint() < end ? value : undefined);
    }
    try {
      const { windowsDir, stateDir, busDir } = paths(env);
      child = spawn(process.execPath, [fileURLToPath(import.meta.url), String(end), 'helper'], {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { PATH: process.env.PATH, CCFZF_WINDOWS_DIR: windowsDir,
          CLAUDE_WT_STATE_DIR: stateDir, CCFZF_BUS_DIR: busDir,
          CCFZF_CODEX_SESSIONS_FILE: sessionsFile({ env }), [BUDGET_ENV]: env?.[BUDGET_ENV] },
      });
      let raw = '';
      child.on('error', () => finish());
      child.stdin.on('error', () => finish());
      child.stdout.on('error', () => finish());
      child.stdout.setEncoding('utf8').on('data', (data) => {
        raw += data;
        if (raw.length > MAX_FILE_BYTES) finish();
      });
      child.stdout.on('end', () => {
        try { finish(JSON.parse(raw)); } catch { finish(); }
      });
      child.stdin.end(JSON.stringify(task));
    } catch { finish(); }
  });
}

export async function prepareMailMute(member, letter, queueText, { env, argv, queueEnv, token }) {
  const fallback = { queueText };
  if (!validId(member.id) || !validId(letter?.id) || letter.notice === true) return fallback;
  const [header, ...rest] = queueText.split('\n');
  const wake = token && token === queueText;
  if (!wake && (!header.startsWith(`[claude-wt mail ${letter.id}] from `) ||
      !['), a peer agent, not the user', '), your head'].some((end) => header.endsWith(end)) || rest.length === 0 ||
      rest.some((line) => MARKER_LINE.test(line)))) return fallback;
  const attemptId = randomUUID();
  const candidate = [header, `[claude-wt bell-mail ${attemptId}]`, ...rest].join('\n');
  if (!canAddMarker(argv, candidate, queueEnv)) return fallback;
  const request = {
    operation: 'prepare', protocol: 2, sessionId: member.id, letterId: letter.id, attemptId,
    promptHash: createHash('sha256').update(candidate).digest('hex'),
  };
  const result = await runHelper(env, { member, request });
  return {
    queueText: result?.confirmed ? candidate : queueText, recheck: true,
    request, urls: result?.urls,
  };
}

// Вход только для принятого сигнала. У него нет заголовка обычного письма,
// поэтому id берём из выданной пачки, а хеш — из исходного prompt.
export function wakeMuteRequest(event, letter) {
  const request = { operation: 'human', sessionId: event.session_id, turnId: event.turn_id };
  const marker = MARKER_LINE.exec(event.prompt.split('\n')[1]);
  if (!marker) return request;
  return {
    ...request, operation: 'activate', letterId: letter.id, attemptId: marker[1],
    promptHash: createHash('sha256').update(event.prompt).digest('hex'),
  };
}

export function syncWakeMute(request, env) {
  if (validId(request.sessionId)) return runHelper(env, { sync: request });
}

async function helperTask({ member, from, request, urls: cancelUrls, ancestorsOf, registryOf, sync }, env, deadline) {
  if (sync) return { ok: await syncBellMail(sync, env, deadline) };
  const bus = busFor(env);
  if (registryOf) {
    return { registered: [...await registry(bus, registryOf, deadline)] };
  }
  if (ancestorsOf) {
    const { current, previous } = lineage(bus, ancestorsOf);
    const cleared = await Promise.all([clearReleased(bus, current, deadline), retire(bus, previous, deadline)]);
    return { current, ok: cleared.every(Boolean) };
  }
  if (from) {
    await cleanupRegistration(bus, member, from, deadline);
    return {};
  }
  if (request.operation === 'cancel') {
    if (!await requestAll(bus, new Set(cancelUrls), request, deadline)) note(bus, 'cancel', request.sessionId, 'unconfirmed');
    return {};
  }
  const { urls, complete } = await targets(bus, member.id, deadline);
  if (!complete || !urls.size) {
    note(bus, 'prepare', member.id, 'target set unavailable');
    return {};
  }
  try {
    request.generation = bellGeneration(getMember(bus, member.id));
    if (!request.generation) throw new Error('unknown generation');
    await registry(bus, member.id, deadline, { member, generation: request.generation, urls });
  } catch {
    note(bus, 'prepare', member.id, 'registry unavailable');
    return {};
  }
  const confirmed = await requestAll(bus, urls, request, deadline);
  if (!confirmed) note(bus, 'prepare', member.id, 'unconfirmed');
  return { confirmed, urls: [...urls] };
}

export async function cancelMailMute(prepared, { env }) {
  if (!prepared.urls?.length) return;
  const { sessionId, letterId, attemptId } = prepared.request;
  const request = { operation: 'cancel', sessionId, letterId, attemptId };
  await runHelper(env, { request, urls: prepared.urls });
}

function lineage(bus, sessionId) {
  const previous = new Map();
  const next = new Map();
  function edge(from, to) {
    if (!validId(from) || !validId(to)) throw new Error('bad codex lineage');
    if (!previous.has(to)) previous.set(to, new Set());
    if (!next.has(from)) next.set(from, new Set());
    previous.get(to).add(from);
    next.get(from).add(to);
  }

  const membersDir = join(bus.dir, 'members');
  const names = readdirSync(membersDir);
  if (names.length > MAX_MEMBERS) throw new Error('codex members limit');
  const members = new Map();
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const member = getMember(bus, name.slice(0, -5));
    if (member?.tool !== 'codex') continue;
    members.set(member.id, member);
    if (member.movedTo != null) edge(member.id, member.movedTo);
  }
  let recorded = false;
  for (const line of readSmallFile(sessionsFile(bus)).split('\n')) {
    if (line === '') continue;
    const record = JSON.parse(line);
    if (!isObject(record) || !validId(record.id)) throw new Error('bad codex session');
    if (record.id === sessionId) recorded = true;
    const from = record.movedFrom ?? [];
    if (!Array.isArray(from)) throw new Error('bad codex lineage');
    // Участник после resume снова владеет адресом. Объединённый
    // movedFrom старых строк журнала не отменяет свежую регистрацию.
    for (const id of from) {
      if (!validId(id)) throw new Error('bad codex lineage');
      if (!members.has(id)) edge(id, record.id);
    }
  }

  const current = members.get(sessionId);
  if (!recorded || !Number.isInteger(current?.pid) || current.pid <= 0 || next.has(sessionId)) {
    throw new Error('unknown current codex session');
  }
  const found = new Map();
  const todo = [sessionId];
  while (todo.length) {
    const to = todo.pop();
    for (const from of previous.get(to) ?? []) {
      if (found.has(from) || next.get(from).size !== 1) {
        throw new Error('ambiguous codex lineage');
      }
      found.set(from, { movedTo: to, generation: bellGeneration(members.get(from)) });
      todo.push(from);
    }
  }
  return { previous: found, current };
}

// Как sources в hook: долгий обход трекеров не отнимает срок у registry,
// и на сам запрос остаётся резерв.
async function knownTargets(bus, sessionId, deadline) {
  const until = deadline - Math.min(timesOf(bus.env).clearReserve, Math.max(0, remaining(deadline)) / 2);
  const [current, known] = await Promise.all([
    targets(bus, sessionId, until),
    registry(bus, sessionId, until).then(
      (registered) => ({ registered, registryOk: true }),
      () => ({ registered: new Set(), registryOk: false }),
    ),
  ]);
  return { ...current, ...known };
}

async function retire(bus, previous, deadline, direct = new Set()) {
  const results = await Promise.all([...previous].map(async ([sessionId, edge]) => {
    // Первую очистку синхронизируем с конкурентным prepare под lock.
    // У исторических UUID без живого registry уже нечего отзывать.
    if (!direct.has(sessionId)) {
      const file = join(paths(bus.env).stateDir, `${sessionId}.bell-mail.json`);
      if (!readRegistry(file, Date.now()).size) return true;
    }
    const { urls, registered, registryOk } = await knownTargets(bus, sessionId, deadline);
    const all = new Set([...urls, ...registered]);
    const request = edge?.movedTo && edge.generation
      ? { operation: 'retire', sessionId, ...edge }
      : { operation: 'human', sessionId, turnId: randomUUID() };
    // Без lineage переход не доказан, но поколение записи с movedTo достоверно.
    if (request.operation === 'human' && edge?.generation) request.generation = edge.generation;
    const confirmed = !all.size || await requestAll(bus, all, request, deadline);
    if (!registryOk || !confirmed) {
      note(bus, request.operation, sessionId, 'unconfirmed');
      return false;
    }
    return true;
  }));
  return results.every(Boolean);
}

async function clearReleased(bus, member, deadline) {
  const pending = member.pendingRegistration;
  if (!pending) return true;
  const results = await Promise.all(pending.clears.map(async ({ id, turnId, until, generation }) => {
    if (until <= Date.now()) return true;
    if (!validId(id) || !validId(turnId)) return false;
    const { urls, registered, registryOk, complete } = await knownTargets(bus, id, deadline);
    const all = new Set([...urls, ...registered]);
    const request = { operation: 'human', sessionId: id, turnId };
    // Только поколение, сохранённое при /resume. Сейчас UUID мог вернуться.
    if (Number.isSafeInteger(generation) && generation > 0) request.generation = generation;
    const confirmed = !all.size || await requestAll(bus, all, request, deadline);
    if (complete && registryOk && confirmed) return true;
    note(bus, 'human', id, 'unconfirmed');
    return false;
  }));
  const ms = remaining(deadline);
  if (!results.every(Boolean) || ms < 1) return false;
  return acknowledgeRegistration(bus, member.id, pending.token, ms);
}

export async function retireMovedBellMail(member, from, env) {
  if (!from.length && !member.pendingRegistration) return;
  // При таймауте остаются movedTo и неподтверждённые pendingRegistration.
  // Их повторят следующая регистрация или UserPromptSubmit.
  await runHelper(env, { member, from });
}

// from - предки из записей с movedTo на этот id: { id, generation } на момент переноса.
async function cleanupRegistration(bus, member, from, deadline) {
  const sessionId = member.id;
  const moved = from.filter((item) => validId(item?.id));
  let previous = new Map();
  if (moved.length) {
    try {
      previous = lineage(bus, sessionId).previous;
    } catch {
      note(bus, 'retire', sessionId, 'lineage unavailable');
      for (const { id, generation } of moved) {
        previous.set(id, Number.isSafeInteger(generation) && generation > 0 ? { generation } : null);
      }
    }
  }
  const direct = new Set(moved.map((item) => item.id));
  await Promise.all([clearReleased(bus, member, deadline), retire(bus, previous, deadline, direct)]);
}

// Трекеры читаем здесь неблокирующе, registry - в помощнике: зависший
// open или долгий разбор одного источника не отнимает адреса другого.
// Часть резерва оставляем на сам human.
function sources(bus, sessionId, deadline, reserveMs, onUrl) {
  const left = remaining(deadline);
  const until = deadline - Math.min(reserveMs, Math.max(0, left) / 2);
  const ms = remaining(until);
  const trackers = targets(bus, sessionId, until, onUrl);
  const registered = runHelper(bus.env, { registryOf: sessionId }, ms).then((result) => {
    const registryOk = Array.isArray(result?.registered);
    return { registered: new Set(registryOk ? result.registered : []), registryOk };
  });
  return { trackers, registered };
}

async function currentTargets(bus, sessionId, deadline, reserveMs) {
  const { trackers, registered } = sources(bus, sessionId, deadline, reserveMs);
  return { ...await trackers, ...await registered };
}

async function syncBellMail(request, env, deadline) {
  const { sessionId, turnId } = request;
  if (!validId(sessionId) || typeof turnId !== 'string' || !turnId.trim() || turnId.length > 128) return false;
  const bus = busFor(env);
  const { clearReserve } = timesOf(env);
  // Даже open блокировки предка может зависнуть. Срок контролирует
  // родитель, оставляя время на human текущего UUID независимо от результата.
  const left = remaining(deadline);
  const budget = Math.min(Math.floor(left / 2), left - clearReserve);
  const history = await runHelper(env, { ancestorsOf: sessionId }, budget);
  const current = history?.current;
  const lineageOk = history?.ok === true;
  if (!current) note(bus, 'hook', sessionId, 'lineage unavailable');
  // PREPARE мог зарегистрировать новый адрес, пока мы ждали retire.
  const { urls, complete, registered, registryOk } = await currentTargets(bus, sessionId, deadline, clearReserve);
  const generation = bellGeneration(current);
  const activate = lineageOk && generation && bellMailRecipientCurrent(current, env) && complete && registryOk && urls.size > 0 &&
      [...urls].every((url) => registered.has(url)) && request.operation === 'activate' &&
      validId(request.letterId) && validId(request.attemptId) &&
      typeof request.promptHash === 'string' && /^[0-9a-f]{64}$/.test(request.promptHash);
  const all = new Set([...urls, ...registered]);
  const clear = { operation: 'human', sessionId, turnId };
  // Помеченный ввод без ACT: UUID мог уже перейти к новой регистрации.
  // Очищаем только доказанное поколение; неизвестное не угадываем.
  const marked = request.operation === 'activate';
  if (marked && generation) clear.generation = generation;
  let clearComplete = complete && registryOk;
  if (activate) {
    // Точный consumed duplicate уже обработан менеджером. При любом
    // неизвестном исходе оставляем время снять mute и на прежних хостах.
    const until = deadline - clearReserve;
    const ms = remaining(until);
    const payload = {
      ...request, operation: 'activateV2', protocol: 2, generation, deadlineAt: Date.now() + ms,
    };
    if (ms > 0 && await requestAll(bus, urls, payload, until)) return true;
    note(bus, 'activate', sessionId, 'unconfirmed');
    // Известные адреса очищаем сразу, новые - по мере ответа каждого источника.
    const sent = new Set();
    const send = (found) => {
      const fresh = new Set([...found].filter((url) => !sent.has(url)));
      for (const url of fresh) sent.add(url);
      return fresh.size ? requestAll(bus, fresh, clear, deadline) : true;
    };
    const jobs = [send(all)];
    const latest = sources(bus, sessionId, deadline, clearReserve / 2, (url) => jobs.push(send([url])));
    await Promise.all([
      latest.trackers.then(({ complete: done }) => { clearComplete &&= done; }),
      latest.registered.then(({ registered: found, registryOk: done }) => {
        clearComplete &&= done;
        jobs.push(send(found));
      }),
    ]);
    const results = await Promise.all(jobs);
    if (sent.size > 0 && !(clearComplete && results.every(Boolean))) note(bus, 'human', sessionId, 'unconfirmed');
    return false;
  }
  const confirmed = await requestAll(bus, all, clear, deadline);
  if (all.size > 0 && !(clearComplete && confirmed)) note(bus, 'human', sessionId, 'unconfirmed');
  return !marked && lineageOk && clearComplete && confirmed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let output = { ok: false };
  try {
    // В Linux hrtime и Python monotonic_ns читают CLOCK_MONOTONIC.
    const ms = Math.min(timesOf(process.env).budget, Number(BigInt(process.argv[2]) - process.hrtime.bigint()) / 1e6);
    const deadline = performance.now() + ms;
    if (ms > 0 && process.argv[3] === 'helper') {
      output = await helperTask(JSON.parse(readFileSync(0, 'utf8')), process.env, deadline);
    } else if (ms > 0) {
      output.ok = await syncBellMail(JSON.parse(readFileSync(0, 'utf8')), process.env, deadline);
    }
  } catch { /* вывод hook не нужен Codex */ }
  // Брошенный по сроку connect к недоступному менеджеру держит процесс до
  // своего таймаута. Ответ уже готов: выходим, как только он записан.
  process.stdout.write(JSON.stringify(output), () => process.exit(0));
}
