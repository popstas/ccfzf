// claude-wt msg: письма между сессиями агентов через шину (cli/lib/bus).
// Каждая команда - (rest, opts, env, ctx). ctx нужен тестам: bus (иначе openBus(env)), startPid (с кого искать
// процесс агента, иначе родитель CLI), readStdin, sleep; у hook ещё pauses, write, waitMs, waiter, runWaiter и
// spawn (запуск отдельных процессов хука). Отказ - код 1 и ничего не изменено.
import {
  closeSync, constants, fstatSync, openSync,
} from 'node:fs';
import { join as pathJoin } from 'node:path';
import { EXIT } from '../out.mjs';
import { AGENTS } from '../agents.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { realSleep } from '../bus/adapters/common.mjs';
import {
  asSelf, caller, joinSelf, leaveSelf, standing, whoAmI,
} from '../bus/identity.mjs';
import {
  send as sendLetter, sendCode, deliver as deliverTo, positiveMinutes,
} from '../bus/core.mjs';
import {
  LIMITS, ack as ackLetters, letterIds, peek, take,
} from '../bus/mailbox.mjs';
import {
  busStopped, chainEnd, currentMember, listMembers, MEMBERS_UNREADABLE, memberRecords, resolveMember, visibleName,
} from '../bus/members.mjs';
import { PROC_UNKNOWN, processState } from '../bus/proc.mjs';
import { checkId, listDir } from '../bus/store.mjs';
import { renderFor } from '../from-head.mjs';
import { ALLOWED, MSG_FLAGS } from '../msg-flags.mjs';
import { HOOK_INPUT_MAX, readCapped } from './msg-hook.mjs';
import {
  askText, dropReplyWait, replyWaits, set as waitSet,
} from './wait.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const POLL_MS = 1000;
const REVIEW_DOC = 'docs/agent-review.md';

const refused = (error, extra = {}) => ({ code: EXIT.REFUSED, error, ...extra });

function badFlag(action, opts) {
  const extra = MSG_FLAGS.find((k) => opts[k] !== undefined && !ALLOWED[action].includes(k));
  return extra ? refused(`unknown option for msg ${action}: --${extra}`) : null;
}

// Общее начало команд: флаги (flags: false - их уже проверили), шина, вызывающий (если нужен).
function setup(action, opts, env, ctx = {}, { caller = true, flags = true } = {}) {
  const bad = flags ? badFlag(action, opts) : null;
  if (bad) return { result: bad };
  const bus = ctx.bus ?? openBus(env);
  if (!caller) return { bus };
  const who = whoAmI(bus, ctx.startPid ?? process.ppid);
  if (who.error) return { result: refused(who.error) };
  return { bus, who };
}

// --- текст письма ---

// Файл письма: только обычный файл и не больше предела. O_NONBLOCK - чтобы FIFO не повесил открытие.
function readBodyFile(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (e) {
    return { error: `cannot read --file: ${e.code ?? e.message}` };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { error: '--file is not a regular file' };
    if (st.size > LIMITS.body) return { error: `the letter is over ${LIMITS.body} bytes` };
    return { bytes: readCapped(fd, LIMITS.body) };
  } catch (e) {
    return { error: `cannot read --file: ${e.code ?? e.message}` };
  } finally {
    closeSync(fd);
  }
}

// Ровно один источник: текст, --stdin или --file. {body} или {error}.
function letterBody(pos, opts, ctx) {
  const sources = [pos.length > 0, opts.stdin === true, opts.file !== undefined].filter(Boolean).length;
  if (sources !== 1) return { error: 'give the letter exactly one way: <text>, --stdin or --file <path>' };
  if (pos.length > 1) return { error: 'give the text as one argument (quote it)' };
  let bytes;
  if (pos.length === 1) bytes = Buffer.from(pos[0], 'utf8');
  else if (opts.stdin) {
    try { bytes = (ctx.readStdin ?? (() => readCapped(0, LIMITS.body)))(); } catch (e) { return { error: `cannot read stdin: ${e.code ?? e.message}` }; }
  } else {
    const r = readBodyFile(opts.file);
    if (r.error) return r;
    bytes = r.bytes;
  }
  if (bytes.length > LIMITS.body) return { error: `the letter is over ${LIMITS.body} bytes` };
  if (bytes.length === 0) return { error: 'the letter is empty' };
  // Неверный UTF-8 становится U+FFFD (3 байта): предел - у текста, который уйдёт в письмо.
  const body = bytes.toString('utf8');
  if (Buffer.byteLength(body, 'utf8') > LIMITS.body) return { error: `the letter is over ${LIMITS.body} bytes` };
  return { body };
}

// Всё, что можно проверить до вступления и записи.
function sendInput(pos, opts, ctx) {
  const to = opts.to ?? [];
  if (to.length === 0) return { error: 'msg send needs --to <member>' };
  const b = letterBody(pos, opts, ctx);
  if (b.error) return b;
  const replyTo = opts['reply-to'];
  if (replyTo !== undefined && !UUID.test(replyTo)) return { error: '--reply-to must be a letter id (a UUID)' };
  let replyWithin;
  if (opts['reply-within'] !== undefined) {
    replyWithin = Number(opts['reply-within']);
    // Срок хранится в миллисекундах и тоже должен остаться конечным (как в core).
    if (opts['reply-within'].trim() === '' || !positiveMinutes(replyWithin)) {
      return { error: '--reply-within must be a positive number of minutes' };
    }
  }
  let wait;
  if (opts.wait !== undefined) {
    const a = askText(opts.wait, '--wait');
    if (a.error) return { error: a.error };
    wait = a.ask;
  }
  return {
    to, body: b.body, replyTo, replyWithin, wait,
  };
}

// Ожидание отправителя после отправки, той же записью, что `wait set`. Письмо уже ушло, поэтому
// сбой - только предупреждение.
async function declareWait(ask, replyFrom, env) {
  try {
    const r = await waitSet([], { kind: 'external', ask, replyFrom }, env);
    return r.error ? `wait not set: ${r.error}` : null;
  } catch (e) {
    return `wait not set: ${e?.message ?? e}`;
  }
}

// Наше письмо - ответ тем, кто принял его (to) и объявил send --wait ради нас: их ожидание снимаем.
// Id сверяются по цепочке movedTo. waits прочитаны до отправки: объявленное уже в ответ не снимется.
// Итог - предупреждения.
function clearAnswered(bus, env, me, to, waits) {
  if (to.length === 0 || waits.length === 0) return [];
  let byId = new Map();
  try { byId = new Map(listMembers(bus).map((m) => [m.id, m])); } catch { /* шина стоит: без цепочек */ }
  const cur = (id) => chainEnd(bus, byId.get(id), (next) => byId.get(next))?.id ?? id;
  const accepted = new Set(to.map(cur));
  const self = cur(me);
  return waits.flatMap(([owner, wait]) => {
    if (!accepted.has(cur(owner)) || !wait.replyFrom.some((id) => cur(id) === self)) return [];
    try {
      dropReplyWait(env, owner, wait);
      return [];
    } catch (e) {
      return [`wait not cleared: ${e.code ?? e.message}`];
    }
  });
}

// --- вывод ---

const statusLine = (r) => `${r.to}: ${r.status}${r.reason ? ` (${r.reason})` : ''}${r.candidates ? ` candidates: ${r.candidates.map((c) => `${c.id} ${c.name}`).join(', ')}` : ''}`;

const lettersText = (bus, id, letters, remaining) => {
  if (letters.length === 0) return 'no letters';
  const more = remaining > 0 ? [`(${remaining} more in the mailbox)`] : [];
  return [...letters.map(renderFor(bus, id)), ...more].join('\n\n');
};

// --- команды ---

export async function join(rest, opts, env, ctx = {}) {
  const { result, bus, who } = setup('join', opts, env, ctx);
  if (result) return result;
  if (rest.length > 0) return refused(`unexpected argument: ${rest[0]}`);
  const r = await joinSelf(bus, who, { name: opts.name });
  if (r.error) return refused(r.error);
  const name = visibleName(bus, r.member);
  return {
    code: EXIT.OK, id: r.member.id, name, joined: r.joined, text: `${r.joined ? 'joined' : 'already a member'}: ${name} (${r.member.id})`,
  };
}

export async function leave(rest, opts, env, ctx = {}) {
  const { result, bus, who } = setup('leave', opts, env, ctx);
  if (result) return result;
  if (rest.length > 0) return refused(`unexpected argument: ${rest[0]}`);
  const r = await leaveSelf(bus, who);
  if (r.error) return refused(r.error);
  return { code: EXIT.OK, left: r.value, text: `left the bus: ${r.value}` };
}

export async function members(rest, opts, env, ctx = {}) {
  const { result, bus } = setup('members', opts, env, ctx, { caller: false });
  if (result) return result;
  let list;
  try {
    list = memberRecords(bus);
  } catch (e) {
    return refused(`${MEMBERS_UNREADABLE}: cannot list members (${e.code ?? e.message})`);
  }
  const shown = list.members.map((m) => ({
    id: m.id,
    name: visibleName(bus, m),
    tool: m.tool,
    cwd: m.cwd ?? null,
    state: processState(m, bus.procOf),
    ...(m.movedTo == null ? {} : { movedTo: m.movedTo }),
  }));
  const lines = shown.map((m) => `${m.name}  ${m.id}  ${m.tool}  ${m.movedTo ? `moved to ${m.movedTo}` : m.state}`);
  if (list.unreadable.length === 0) {
    return {
      code: EXIT.OK, members: shown, unreadable: [], text: lines.length ? lines.join('\n') : 'no members',
    };
  }
  const bad = list.unreadable.map((u) => `${u.id} (${u.reason})`);
  // Список и причина нужны вместе: emit не печатает text рядом с error, поэтому stderr - отсюда.
  (ctx.stderr ?? ((s) => process.stderr.write(s)))(`claude-wt: The list is incomplete: ${list.unreadable.length} member record(s) can't be read: ${bad.join(', ')}. The bus is stopped until they are repaired. See ${REVIEW_DOC}\n`);
  return {
    code: EXIT.REFUSED,
    members: shown,
    unreadable: list.unreadable,
    text: [...lines, ...bad.map((b) => `unreadable: ${b}`), '(incomplete)'].join('\n'),
  };
}

export async function send(rest, opts, env, ctx = {}) {
  const bad = badFlag('send', opts);
  if (bad) return bad;
  // Ввод - до всего остального: плохой флаг никого не регистрирует.
  const input = sendInput(rest, opts, ctx);
  if (input.error) return refused(input.error);
  const { result, bus, who } = setup('send', opts, env, ctx, { flags: false });
  if (result) return result;
  // Первое письмо Claude вступает. Шина стоит - вступления нет, а send ответит отказом каждому адресу.
  const joined = await joinSelf(bus, who);
  if (joined.error && !joined.stopped) return refused(joined.error);
  const waits = replyWaits(env);
  let r;
  try {
    r = await sendLetter(bus, {
      from: { id: who.id, tool: who.tool }, to: input.to, body: input.body, replyTo: input.replyTo, replyWithin: input.replyWithin,
    }, { check: () => standing(bus, who), ...(ctx.waitMs ? { waitMs: ctx.waitMs } : {}) });
  } catch (e) {
    return refused(String(e?.message ?? e));
  }
  const accepted = r.results.filter((x) => ['handed', 'stored', 'pending'].includes(x.status)).map((x) => x.to);
  const warnings = [...(r.warnings ?? []), ...clearAnswered(bus, env, who.id, accepted, waits)];
  const notSet = input.wait && accepted.length ? await declareWait(input.wait, accepted, env) : null;
  if (notSet) warnings.push(notSet);
  return {
    code: sendCode(r.results), ...r, ...(warnings.length ? { warnings } : {}),
    text: [`letter ${r.id}`, ...r.results.map(statusLine)].join('\n'),
  };
}

export async function read(rest, opts, env, ctx = {}) {
  const { result, bus, who } = setup('read', opts, env, ctx);
  if (result) return result;
  if (rest.length > 0) return refused(`unexpected argument: ${rest[0]}`);
  if (opts.timeout !== undefined && !opts.wait) return refused('--timeout works only with --wait');
  let timeoutMs = Infinity;
  if (opts.timeout !== undefined) {
    const s = Number(opts.timeout);
    if (opts.timeout.trim() === '' || !Number.isFinite(s) || s <= 0) return refused('--timeout must be a positive number of seconds');
    timeoutMs = s * 1000;
  }
  const done = (r) => (r.error ? refused(r.error) : {
    code: EXIT.OK, letters: r.value.letters, remaining: r.value.remaining, text: lettersText(bus, who.id, r.value.letters, r.value.remaining),
  });
  if (!opts.wait) {
    // Без --ack ничего не меняется. Ящик не перечислить - ошибка, а не пустой ответ.
    return done(await asSelf(bus, who, (m) => (opts.ack ? take(bus, m.id) : peek(bus, m.id, LIMITS.batch, { strict: true }))));
  }
  // --wait: чтение вместе с ack, не чаще раза в секунду. Каждый раз - полная проверка; любая её ошибка - код 1.
  const sleep = ctx.sleep ?? realSleep;
  const now = ctx.now ?? Date.now;
  const end = now() + timeoutMs;
  for (;;) {
    const r = await asSelf(bus, who, (m) => take(bus, m.id));
    if (r.error || r.value.letters.length > 0) return done(r);
    const left = end - now();
    if (left <= 0) return done(r);
    await sleep(Math.min(POLL_MS, left));
  }
}

export async function ack(rest, opts, env, ctx = {}) {
  const { result, bus, who } = setup('ack', opts, env, ctx);
  if (result) return result;
  if (rest.length === 0) return refused('msg ack needs <msgId>...');
  for (const id of rest) {
    try { checkId(id); } catch { return refused(`bad letter id: ${id}`); }
  }
  const ids = [...new Set(rest)];
  const r = await asSelf(bus, who, (m) => ackLetters(bus, m.id, ids));
  if (r.error) return refused(r.error);
  const missing = ids.filter((id) => !r.value.includes(id));
  return {
    code: EXIT.OK,
    acked: r.value,
    missing,
    text: [`acked: ${r.value.length ? r.value.join(', ') : 'none'}`, ...(missing.length ? [`not in your mailbox: ${missing.join(', ')}`] : [])].join('\n'),
  };
}

// Ящики с письмами, у которых конечный участник получает письма через push. Ящики с movedTo тоже: доставка
// сама перенесёт их к нынешнему id.
function pushBoxes(bus) {
  const out = [];
  for (const name of listDir(bus, pathJoin(bus.dir, 'mail'), { strict: true }).sort()) {
    try { checkId(name); } catch { continue; }
    if (letterIds(bus, name).length === 0) continue;
    const member = currentMember(bus, name);
    if (member && bus.adapters?.[member.tool]?.wake === 'push') out.push(name);
  }
  return out;
}

// msg deliver [<member>]: отдать накопленное участникам с push. Id сессии не нужен. Одно письмо могли отдать
// дважды (ack не удался, а следующий проход отдал его снова), но в ответе каждый id письма один раз.
export async function deliver(rest, opts, env, ctx = {}) {
  const { result, bus } = setup('deliver', opts, env, ctx, { caller: false });
  if (result) return result;
  if (rest.length > 1) return refused(`unexpected argument: ${rest[1]}`);
  if (busStopped(bus)) return refused(MEMBERS_UNREADABLE);
  let targets;
  if (rest.length === 1) {
    const r = resolveMember(bus, rest[0]);
    if (r.error === 'not found') return { code: EXIT.NOT_FOUND, error: `no such member: ${rest[0]}` };
    if (r.error === 'ambiguous') {
      return refused(`ambiguous: ${rest[0]}; give the full id`, { candidates: r.candidates.map((m) => ({ id: m.id, name: visibleName(bus, m), tool: m.tool })) });
    }
    if (r.error) return refused(r.error);
    targets = [r.member.id];
  } else {
    try { targets = pushBoxes(bus); } catch (e) { return refused(`cannot list mailboxes: ${e.code ?? e.message}`); }
  }
  const handed = new Set();
  const stopped = [];
  for (const id of targets) {
    const r = await deliverTo(bus, { id }, ctx.waitMs ? { waitMs: ctx.waitMs } : {});
    for (const msgId of r.handed) handed.add(msgId);
    if (r.reason) stopped.push({ id, reason: r.reason });
  }
  const list = [...handed];
  const unreadable = stopped.some((s) => s.reason === MEMBERS_UNREADABLE);
  return {
    code: unreadable ? EXIT.REFUSED : EXIT.OK,
    handed: list,
    stopped,
    ...(unreadable ? { error: MEMBERS_UNREADABLE } : {}),
    text: [`handed: ${list.length ? list.join(', ') : 'none'}`, ...stopped.map((s) => `${s.id}: ${s.reason}`)].join('\n'),
  };
}

// Процесс агента для хука: ближайший процесс агента среди родителей, если это процесс адаптера хука и он
// интерактивный. Цепочку не прочитать - PROC_UNKNOWN (не путать с «агента нет»), иначе null.
function hookProc(bus, adapter, startPid) {
  const c = caller(bus, startPid);
  if (c.adapter === adapter) return c.proc;
  return c.unreadable ? PROC_UNKNOWN : null;
}

// msg hook <tool>: вход хука агента (только для хуков). Время начала берём до чтения stdin (ctx.at - его уже
// взял тонкий вход msg-hook.mjs, который и прочитал stdin). Дальше решает адаптер. stdout у Codex может содержать JSON, error в ответе не бывает: любая ошибка - код 0 (строку журнала пишет адаптер).
// Код 2 - только когда приёмник отдал письма (текст уже в stderr).
export async function hook(rest, opts, env, ctx = {}) {
  const quiet = { code: EXIT.OK, text: (rest.length === 1 ? AGENTS[rest[0]]?.hookQuietStdout : null) ?? '' };
  try {
    const bus = ctx.bus ?? openBus(env);
    const at = ctx.at ?? bus.now();
    const adapter = rest.length === 1 && Object.hasOwn(bus.adapters ?? {}, rest[0]) ? bus.adapters[rest[0]] : null;
    if (typeof adapter?.hook !== 'function') return quiet;
    let event = null;
    try {
      event = JSON.parse(String((ctx.readStdin ?? (() => readCapped(0, HOOK_INPUT_MAX).toString('utf8')))()));
    } catch { /* битый вход: адаптер ответит кодом 0 */ }
    const startPid = ctx.startPid ?? process.ppid;
    const findProc = () => hookProc(bus, adapter, startPid);
    const r = await adapter.hook(bus, { event, proc: findProc(), at }, {
      findProc,
      writeMail: ctx.writeMail,
      sleep: ctx.sleep,
      pauses: ctx.pauses,
      write: ctx.write,
      waitMs: ctx.waitMs,
      waiter: ctx.waiter,
      runWaiter: ctx.runWaiter,
      spawn: ctx.spawn,
    });
    const outText = typeof r?.stdout === 'string' ? r.stdout : quiet.text;
    return { code: r?.code === 2 ? 2 : EXIT.OK, text: outText };
  } catch {
    return quiet;
  }
}
