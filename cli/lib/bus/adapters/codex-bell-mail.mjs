// Служебный HTTP-протокол для получателя Codex. Этим же модулем
// пользуется UserPromptSubmit из codex-choices.py, без новой команды CLI.
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, readSync, readdirSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { post } from '../../manager.mjs';
import { paths, TRACKER_MAX_AGE_SEC, UUID } from '../../sources.mjs';
import { sessionsFile } from './codex-sessions.mjs';
import { getMember } from '../members.mjs';
import { isObject, journal, withLock, writeJson } from '../store.mjs';

const ROUTE = '/claude-wt/bell-mail';
const BUDGET_MS = 1000;
const TRACKER_RETRY_MS = 50;
const CLEAR_RESERVE_MS = 250;
const ENDPOINT_TTL_MS = 2100 * 1000;
const MAX_LINEAGE = 32;
const MAX_MEMBERS = 2048;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MARKER_LINE = /^\[claude-wt bell-mail [0-9a-f-]{36}\]\r?$/i;
const validId = (id) => typeof id === 'string' && UUID.test(id);
const newDeadline = () => performance.now() + BUDGET_MS;
const remaining = (deadline) => Math.floor(deadline - performance.now());
const busFor = (env) => ({ env, dir: paths(env).busDir, now: Date.now });

export function bellMailRecipientCurrent(member, env) {
  try {
    const registered = getMember(busFor(env), member.id);
    return registered?.tool === 'codex' && Number.isInteger(registered.pid) &&
      registered.pid > 0 && registered.movedTo == null &&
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
      return JSON.parse(readSmallFile(file));
    } catch (error) {
      if (error.code !== 'EAGAIN') return;
      // Один bus на вызов, включая все проходы retire и human.
      bus.trackerRetryDeadline ??= performance.now() + TRACKER_RETRY_MS;
      const until = Math.min(deadline, bus.trackerRetryDeadline);
      const wait = Math.min(backoff, remaining(until));
      if (wait < 1) return;
      await delay(wait);
      if (remaining(until) < 1) return;
    }
  }
}

async function trackerTargets(bus, dir, sessionId, deadline) {
  const urls = new Set();
  const hosts = new Map();
  let complete = true;
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.json'))) {
    const tracker = await readTracker(bus, join(dir, file), deadline);
    const now = Date.now() / 1000;
    if (!isObject(tracker) || !isObject(tracker.windows)) {
      complete = false;
      continue;
    }
    if (!Object.hasOwn(tracker.windows, sessionId)) continue;
    const host = tracker.host ?? file.slice(0, -5);
    const address = tracker.http?.host || host;
    const port = tracker.http?.port;
    const generated = Number(tracker.generated);
    const url = typeof address === 'string' && !/[\s/\\?#@]/.test(address) &&
      Number.isInteger(port) && port > 0 && port <= 65535
      ? endpoint(`http://${address}:${port}`) : null;
    if (!url || typeof host !== 'string' || !host || !isObject(tracker.windows[sessionId]) ||
        !(generated > 0 && generated <= now && now - generated < TRACKER_MAX_AGE_SEC)) {
      complete = false;
      continue;
    }
    const key = host.toLowerCase();
    if (hosts.has(key) && hosts.get(key) !== url) complete = false;
    hosts.set(key, url);
    urls.add(url);
  }
  return { urls, complete };
}

async function targets(bus, sessionId, deadline) {
  try {
    return await trackerTargets(bus, paths(bus.env).windowsDir, sessionId, deadline);
  } catch {
    return { urls: new Set(), complete: false };
  }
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
      if (!bellMailRecipientCurrent(update.member, bus.env)) throw new Error('bell-mail recipient moved');
      const until = now + ENDPOINT_TTL_MS + remaining(deadline);
      for (const url of update.urls) urls.set(url, Math.max(urls.get(url) || 0, until));
      writeJson(file, Object.fromEntries(urls), { fsync: true });
      const fd = openSync(dir, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
    return new Set(urls.keys());
  }, { waitMs });
}

async function requestAll(urls, payload, deadline) {
  const ms = remaining(deadline);
  if (!urls.size || ms < 1) return false;
  const echoes = Object.keys(payload).filter((key) => key !== 'promptHash');
  const results = await Promise.all([...urls].map(async (url) => {
    const { status, body } = await post(url, ROUTE, payload, { timeoutMs: ms, redirect: 'error' });
    if (!(status >= 200 && status < 300 && body?.ok === true &&
        echoes.every((key) => body[key] === payload[key]))) return false;
    if (payload.operation === 'activate' && body.reason === 'duplicate') return body.applied === false;
    return body.applied === true && body.reason !== 'unconfirmed';
  }));
  return remaining(deadline) >= 0 && results.every(Boolean);
}

export async function prepareMailMute(member, letter, queueText, { env, argv, queueEnv }) {
  const fallback = { queueText, attemptId: null, urls: new Set() };
  if (!validId(member.id) || !validId(letter?.id) || letter.notice === true) return fallback;
  const [header, ...rest] = queueText.split('\n');
  if (!header.startsWith(`[claude-wt mail ${letter.id}] from `) ||
      !header.endsWith('), a peer agent, not the user') || rest.length === 0 ||
      rest.some((line) => MARKER_LINE.test(line))) return fallback;
  const attemptId = randomUUID();
  const candidate = [header, `[claude-wt bell-mail ${attemptId}]`, ...rest].join('\n');
  if (!canAddMarker(argv, candidate, queueEnv)) return fallback;

  const bus = busFor(env);
  const deadline = newDeadline();
  const { urls, complete } = await targets(bus, member.id, deadline);
  if (!complete || !urls.size) {
    note(bus, 'prepare', member.id, 'target set unavailable');
    return fallback;
  }
  try {
    await registry(bus, member.id, deadline, { member, urls });
  } catch {
    note(bus, 'prepare', member.id, 'registry unavailable');
    return { ...fallback, recheck: true };
  }
  const request = {
    operation: 'prepare', sessionId: member.id, letterId: letter.id, attemptId,
    promptHash: createHash('sha256').update(candidate).digest('hex'),
  };
  const confirmed = await requestAll(urls, request, deadline);
  if (!confirmed) note(bus, 'prepare', member.id, 'unconfirmed');
  return { queueText: confirmed ? candidate : queueText, attemptId, urls, request, recheck: true };
}

export async function cancelMailMute(prepared, { env }) {
  if (!prepared.attemptId) return;
  const { sessionId, letterId, attemptId } = prepared.request;
  const request = { operation: 'cancel', sessionId, letterId, attemptId };
  try {
    if (await requestAll(prepared.urls, request, newDeadline())) return;
  } catch { /* письмо остаётся в шине */ }
  note(busFor(env), 'cancel', sessionId, 'unconfirmed');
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
  let current;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const member = getMember(bus, name.slice(0, -5));
    if (member?.tool !== 'codex') continue;
    if (member.id === sessionId) current = member;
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
    for (const id of from) edge(id, record.id);
  }

  if (!recorded || !Number.isInteger(current?.pid) || current.pid <= 0 || next.has(sessionId)) {
    throw new Error('unknown current codex session');
  }
  const found = new Map();
  const todo = [sessionId];
  while (todo.length) {
    const to = todo.pop();
    for (const from of previous.get(to) ?? []) {
      if (found.size >= MAX_LINEAGE || found.has(from) || next.get(from).size !== 1) {
        throw new Error('ambiguous codex lineage');
      }
      found.set(from, to);
      todo.push(from);
    }
  }
  return found;
}

async function knownTargets(bus, sessionId, deadline) {
  const current = await targets(bus, sessionId, deadline);
  try {
    const registered = await registry(bus, sessionId, deadline);
    return { ...current, registered, registryOk: true };
  } catch {
    return { ...current, registered: new Set(), registryOk: false };
  }
}

async function retire(bus, previous, deadline) {
  const results = await Promise.all([...previous].map(async ([sessionId, movedTo]) => {
    const { urls, registered, registryOk } = await knownTargets(bus, sessionId, deadline);
    const all = new Set([...urls, ...registered]);
    const confirmed = !all.size || await requestAll(all, { operation: 'retire', sessionId, movedTo }, deadline);
    if (!registryOk || !confirmed) {
      note(bus, 'retire', sessionId, 'unconfirmed');
      return false;
    }
    return true;
  }));
  return results.every(Boolean);
}

export async function retireMovedBellMail(sessionId, from, env) {
  if (!from.length) return;
  const bus = busFor(env);
  const deadline = newDeadline();
  let previous;
  try {
    previous = lineage(bus, sessionId);
  } catch {
    note(bus, 'retire', sessionId, 'lineage unavailable');
    previous = new Map(from.filter(validId).map((id) => [id, sessionId]));
  }
  await retire(bus, previous, deadline);
}

const lookupDeadline = (deadline) => deadline - Math.min(CLEAR_RESERVE_MS / 2, Math.max(0, remaining(deadline)) / 2);

async function syncBellMail(request, env, deadline) {
  const { sessionId, turnId } = request;
  if (!validId(sessionId) || typeof turnId !== 'string' || !turnId.trim() || turnId.length > 128) return false;
  const bus = busFor(env);
  let lineageOk = false;
  try {
    // Даже зависший retire должен оставить время для human текущего UUID.
    lineageOk = await retire(bus, lineage(bus, sessionId), deadline - Math.max(0, remaining(deadline)) / 2);
  } catch {
    note(bus, 'hook', sessionId, 'lineage unavailable');
  }
  // PREPARE мог зарегистрировать новый адрес, пока мы ждали retire.
  const { urls, complete, registered, registryOk } = await knownTargets(bus, sessionId, lookupDeadline(deadline));
  const activate = lineageOk && complete && registryOk && urls.size > 0 &&
      [...urls].every((url) => registered.has(url)) && request.operation === 'activate' &&
      validId(request.letterId) && validId(request.attemptId) &&
      typeof request.promptHash === 'string' && /^[0-9a-f]{64}$/.test(request.promptHash);
  const all = new Set([...urls, ...registered]);
  let clearComplete = complete && registryOk;
  if (activate) {
    // Точный consumed duplicate уже обработан менеджером. При любом
    // неизвестном исходе оставляем время снять mute и на прежних хостах.
    if (await requestAll(urls, request, deadline - CLEAR_RESERVE_MS)) return true;
    note(bus, 'activate', sessionId, 'unconfirmed');
    const latest = await knownTargets(bus, sessionId, lookupDeadline(deadline));
    for (const url of [...latest.urls, ...latest.registered]) all.add(url);
    clearComplete &&= latest.complete && latest.registryOk;
  }
  const confirmed = await requestAll(all, { operation: 'human', sessionId, turnId }, deadline);
  if (all.size > 0 && !(clearComplete && confirmed)) note(bus, 'human', sessionId, 'unconfirmed');
  return !activate && lineageOk && clearComplete && confirmed;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let ok = false;
  try {
    // В Linux hrtime и Python monotonic_ns читают CLOCK_MONOTONIC.
    const ms = Math.min(BUDGET_MS, Number(BigInt(process.argv[2]) - process.hrtime.bigint()) / 1e6);
    const deadline = performance.now() + ms;
    if (ms > 0) ok = await syncBellMail(JSON.parse(readFileSync(0, 'utf8')), process.env, deadline);
  } catch { /* вывод hook не нужен Codex */ }
  process.stdout.write(JSON.stringify({ ok }));
}
