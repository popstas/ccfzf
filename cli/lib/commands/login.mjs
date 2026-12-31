// claude-wt login <service> --reason "..." [--timeout 10m] | login --list: вход на сайт.
// Пароль вводит пикер на машине с окнами (ADR 0014): CLI только просит её менеджер
// окон (windows11-manager) и ждёт итог, значений он не видит.
//   POST /claude-wt/login {id, who, service, reason} → {ok, request} | {id, cancel: <uuid>} → {ok}
//   GET  /claude-wt/login?request=<uuid> → {ok, state: "pending"} | {ok, state: "done", result}
//   GET  /claude-wt/login/services → {ok, services: [{name, title}]}
// Claude, Codex, agy: id и имя - как у head (currentHead).
import { EXIT } from '../out.mjs';
import { currentHead } from '../current-head.mjs';
import { paths, readTrackers } from '../sources.mjs';
import { managerFor, get, post, answer, timeoutMs } from '../manager.mjs';
import { HOST, parseFor } from './notify-card.mjs';
import { dropReplyWait, set as declareWait } from './wait.mjs';

const PATH = '/claude-wt/login';
// Итоги по контракту: другое от менеджера не печатается, а становится error.
const RESULTS = new Set(['signed_in', 'denied', 'timeout', 'unknown_service', 'no_tab', 'several_tabs', 'wrong_origin',
  'form_not_found', 'rejected', 'phone_pending', 'vault_locked', 'busy', 'error']);
const REASON_MAX = 200;
const DEFAULT_WAIT_MS = 10 * 60000;
const MAX_WAIT_MS = 30 * 60000;
const POLL_MS = 2000;
const BAD_ARGS = 2;
const NO_ROUTE = `manager has no ${PATH} (old manager?)`;

const bad = (error) => ({ code: BAD_ARGS, error });
const fail = (error) => ({ code: EXIT.REFUSED, error });
const oneLine = (s) => String(s).replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
// Текст отказа менеджера не пересказывается - только код ответа: он идёт в транскрипт агента.
// Неизвестный путь менеджер отвечает 404. Без ответа (обрыв, таймаут) текст свой.
function refusal(r, res) {
  if (r.status === 404) return NO_ROUTE;
  return r.status ? `manager refused: HTTP ${r.status}` : res.error;
}

// → {url} или готовый отказ. Код 2 у login - только про аргументы: «нет трекера» - это 1.
function manager(opts, env) {
  const trackers = opts.url === undefined ? readTrackers(paths(env).windowsDir) : [];
  const m = managerFor({ host: HOST, trackers, url: opts.url });
  if (!m.error) return m;
  return opts.url === undefined ? fail(m.error) : bad(m.error);
}

async function list(opts, env) {
  const m = manager(opts, env);
  if (m.error) return m;
  const r = await get(m.url, `${PATH}/services`, { timeoutMs: timeoutMs(env) });
  const res = answer(r);
  if (res.code !== EXIT.OK) return fail(refusal(r, res));
  // Только имя и название: что ещё лежит в ответе, агенту не показываем.
  const services = (Array.isArray(res.body.services) ? res.body.services : [])
    .filter((s) => typeof s?.name === 'string' && s.name)
    .map((s) => ({ name: oneLine(s.name), title: typeof s.title === 'string' ? oneLine(s.title) : '' }));
  const text = services.length ? services.map((s) => `${s.name}\t${s.title}`).join('\n')
    : 'no services: the picker has not sent its list (not running, or an old version)';
  return { code: EXIT.OK, url: m.url, services, text };
}

// SIGINT, SIGTERM, SIGHUP: запрос на той стороне надо отменить, поэтому сигнал только будит сон.
function trapSignals() {
  const stop = { sig: null, wake: null };
  const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((sig) => [sig, () => { stop.sig ??= sig; stop.wake?.(); }]);
  for (const [sig, on] of handlers) process.on(sig, on);
  stop.sleep = (ms) => new Promise((resolve) => {
    if (stop.sig) { resolve(); return; }
    const done = () => { clearTimeout(timer); stop.wake = null; resolve(); };
    const timer = setTimeout(done, ms);
    stop.wake = done;
  });
  stop.off = () => { for (const [sig, on] of handlers) process.off(sig, on); };
  return stop;
}

// Опрос до итога или срока. → {result} - от менеджера; {result, cancel} - сдались сами.
async function waitResult({ url, request, deadline, env, stop }) {
  const pollMs = Number(env.CLAUDE_WT_LOGIN_POLL_MS) || POLL_MS;
  const gaveUp = (result, why) => ({ result, why, cancel: true });
  let lost = null;
  for (;;) {
    // Запрос не дольше остатка срока, но не короче секунды: иначе последний опрос не успеет.
    const ms = Math.min(timeoutMs(env), Math.max(deadline - Date.now(), 1000));
    const r = await get(url, `${PATH}?request=${encodeURIComponent(request)}`, { timeoutMs: ms });
    const res = answer(r);
    if (res.code === EXIT.OK) {
      lost = null;
      if (res.body.state === 'done') return { result: RESULTS.has(res.body.result) ? res.body.result : 'error' };
    } else if (r.status >= 400 && r.status < 500) {
      return gaveUp('error', refusal(r, res));
    } else {
      // Обрыв, таймаут, 5xx: машина могла на миг пропасть - опрашиваем дальше, до срока.
      lost = refusal(r, res);
    }
    const left = deadline - Date.now();
    if (!stop.sig && left > 0) await stop.sleep(Math.min(pollMs, left));
    if (stop.sig) return gaveUp('error', `interrupted (${stop.sig})`);
    if (left <= 0) return lost ? gaveUp('error', `manager lost: ${lost}`) : gaveUp('timeout');
  }
}

export default async function login(args, opts, env) {
  if (opts.machine !== undefined) return bad(`login goes to ${HOST} only: no --machine, --url names another manager`);
  if (opts.list) {
    if (args.length || opts.reason !== undefined || opts.timeout !== undefined) return bad('--list takes no service, --reason or --timeout');
    return list(opts, env);
  }
  const [service] = args;
  // 100 знаков - предел имени у менеджера.
  if (args.length !== 1 || !/^\S{1,100}$/.test(service)) return bad('login takes one service name (login --list shows them)');
  const reason = typeof opts.reason === 'string' ? oneLine(opts.reason) : '';
  if (!reason) return bad('--reason "<why you need to sign in>" is required');
  if (reason.length > REASON_MAX) return bad(`--reason too long: ${reason.length} chars, ${REASON_MAX} at most`);
  const waitMs = opts.timeout === undefined ? DEFAULT_WAIT_MS : parseFor(opts.timeout);
  if (waitMs === null || waitMs > MAX_WAIT_MS) return bad(`bad --timeout: ${opts.timeout} (30s, 5m; from 1s to 30m)`);

  let me;
  try { me = await currentHead(env); } catch (e) { return fail(`session not identified: ${e.out?.error ?? e.message}`); }
  const m = manager(opts, env);
  if (m.error) return m;

  const id = me.headId;
  const stop = trapSignals();
  try {
    const deadline = Date.now() + waitMs;
    const send = () => post(m.url, PATH, { id, who: me.name, service, reason }, { timeoutMs: timeoutMs(env) });
    let r = await send();
    // Менеджер на миг замер, и дошла ли просьба - неизвестно. Повтор безопасен: та же
    // сессия с тем же сервисом заменяет прежнюю просьбу, второго окна не будет.
    if ((r.timeout || r.lost) && !stop.sig) r = await send();
    const res = answer(r);
    if (res.code !== EXIT.OK) return fail(refusal(r, res));
    const { request } = res.body;
    if (typeof request !== 'string' || !request) return fail('manager answered with no request id');

    // Пока ждём, сессия видна как «ждёт решения». Не записалось (песочница) - вход всё равно идёт.
    const ask = `Sign-in to ${service}: approve in the picker`;
    const declared = await declareWait([], { kind: 'decision', ask }, env).catch((e) => ({ error: e.message }));
    const warnings = declared.wait ? [] : [`wait not declared: ${declared.error}`];
    let end;
    try {
      end = await waitResult({ url: m.url, request, deadline, env, stop });
      // Таймаут, сигнал и обрыв - отказ: окно в пикере закрывается. Не дошло - менеджер снимет по сроку.
      if (end.cancel && answer(await post(m.url, PATH, { id, cancel: request }, { timeoutMs: timeoutMs(env) })).code !== EXIT.OK) {
        warnings.push('cancel not confirmed: the window may stay open until the manager drops the request');
      }
    } finally {
      // Только своё: объявленное заново за время входа остаётся.
      if (declared.wait) {
        try { dropReplyWait(env, declared.id, declared.wait); } catch (e) { warnings.push(`wait not cleared: ${e.message}`); }
      }
    }
    const out = { url: m.url, id, service, result: end.result, ...(warnings.length && { warnings }) };
    if (end.result === 'signed_in') return { ...out, code: EXIT.OK, text: `signed in: ${service}` };
    return { ...out, code: EXIT.REFUSED, error: `${service}: ${end.result}${end.why ? ` - ${end.why}` : ''}` };
  } finally {
    stop.off();
  }
}
