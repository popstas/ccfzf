// Клиент Loki стека claude-otel: деньги Claude за период по сессиям. Claude Code шлёт OTel-логи на pc-virt,
// событие `api_request` несёт `cost_usd`, метки `session_id`, `project`, `model`. Спека:
// docs/superpowers/specs/2026-12-06-efficiency-metrics-design.md, часть 2.
//
// Период - полуоткрытый интервал [fromMs, toMs). Instant-запрос `sum_over_time(... [R])` в момент t
// покрывает (t - R, t], поэтому запрос идёт в t = to - 1 нс с диапазоном R = to - from: попадает всё,
// что не раньше from и строго раньше to. Период режется на сегменты по суткам (Europe/Belgrade, как
// дни отчётов), каждый сегмент - свой запрос: так длинный период не упирается в `max-query-series`
// (5000). Сегмент, отвергнутый по этому лимиту, делится пополам и считается по частям.

export const LOKI_DEFAULT_URL = 'http://127.0.0.1:33100';
export const LOKI_TZ = 'Europe/Belgrade';

export function lokiUrl(env = process.env) {
  return (env.CCFZF_LOKI_URL || LOKI_DEFAULT_URL).replace(/\/+$/, '');
}

// --- сутки в Europe/Belgrade ---

const DAY_FMT = new Intl.DateTimeFormat('en-CA', { timeZone: LOKI_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const CLOCK_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: LOKI_TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
});

// Дата «YYYY-MM-DD» момента ms по часам Europe/Belgrade.
export const dayKey = (ms) => DAY_FMT.format(new Date(ms));

// Смещение зоны от UTC в момент ms (мс); секунды хватает: переходы на целых секундах.
function zoneOffsetMs(ms) {
  const sec = Math.floor(ms / 1000) * 1000;
  const p = Object.fromEntries(CLOCK_FMT.formatToParts(new Date(sec)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - sec;
}

// Полночь даты «YYYY-MM-DD» по Europe/Belgrade в мс. Дважды: смещение берётся в приближённый момент, а в
// сутки перехода оно у полуночи и у предыдущего UTC-момента может различаться.
export function dayStartMs(key) {
  const [y, m, d] = key.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d);
  const first = wall - zoneOffsetMs(wall);
  return wall - zoneOffsetMs(first);
}

export function shiftDay(key, days) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export const nextDayKey = (key) => shiftDay(key, 1);

// Сегменты [from, to) по суткам: [{ day, fromMs, toMs }], первый и последний обрезаны периодом.
export function daySegments(fromMs, toMs) {
  const out = [];
  let day = dayKey(fromMs);
  for (let guard = 0; guard < 4000; guard++) {
    const a = Math.max(fromMs, dayStartMs(day));
    const next = nextDayKey(day);
    const b = Math.min(toMs, dayStartMs(next));
    if (a >= toMs) break;
    if (b > a) out.push({ day, fromMs: a, toMs: b });
    day = next;
  }
  return out;
}

// --- запросы ---

// sessions - только эти сессии (фильтр `| session_id=~"a|b"`): stats outcomes считает окна одного исполнителя и
// его потомков, без тысячи чужих серий.
const QUERY = (rangeMs, sessions) => 'sum by (session_id, project, model) (sum_over_time('
  + `{service_name="claude-code"} | event_name="api_request"${sessions ? ` | session_id=~"${sessions.join('|')}"` : ''}`
  + ` | unwrap cost_usd [${rangeMs}ms]))`;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Отказ по лимиту серий Loki: HTTP 400, тело (проверено на живом Loki 06.12): «maximum number of series (5000) reached
// for a single query; consider reducing ...». У других версий текст другой - ловим и близкие формулировки.
const LIMIT = /maximum number of series|max(?:imum)?[ _-]*(?:query[ _-]*)?series|too many series|series.*(?:limit|exceeded|reached)/i;

class LimitError extends Error {}

const micro = (x) => Math.round(x * 1e6);
const usdOf = (m) => m / 1e6;

async function querySegment(url, fromMs, toMs, fetchImpl, timeoutMs, sessions) {
  const params = new URLSearchParams({ query: QUERY(toMs - fromMs, sessions), time: String(BigInt(toMs) * 1000000n - 1n) });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  let body;
  try {
    res = await fetchImpl(`${url}/loki/api/v1/query?${params}`, { signal: ctl.signal });
    body = await res.text();
  } catch (e) {
    if (ctl.signal.aborted) throw new Error(`timeout after ${timeoutMs} ms`);
    throw new Error(e?.cause?.code ? `${e.message} (${e.cause.code})` : (e?.message ?? String(e)));
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    if (LIMIT.test(body)) throw new LimitError(body.trim().slice(0, 200));
    throw new Error(`HTTP ${res.status}: ${body.trim().slice(0, 200)}`);
  }
  let json;
  try { json = JSON.parse(body); } catch (e) { throw new Error(`bad JSON (${e.message})`); }
  if (json?.status !== 'success' || json?.data?.resultType !== 'vector' || !Array.isArray(json.data.result)) {
    throw new Error(`unexpected reply: ${body.trim().slice(0, 120)}`);
  }
  return json.data.result.map((r) => {
    const v = Number(r?.value?.[1]);
    if (!Number.isFinite(v)) throw new Error(`bad value in reply: ${JSON.stringify(r?.value)}`);
    const m = r.metric ?? {};
    return { sessionId: m.session_id || null, project: m.project || null, model: m.model || null, micro: micro(v) };
  });
}

// Сегмент целиком, а при отказе по лимиту серий - двумя половинами (до миллисекунды).
async function segment(url, fromMs, toMs, fetchImpl, timeoutMs, sessions) {
  try {
    return await querySegment(url, fromMs, toMs, fetchImpl, timeoutMs, sessions);
  } catch (e) {
    if (!(e instanceof LimitError) || toMs - fromMs < 2) throw e;
    const mid = fromMs + Math.floor((toMs - fromMs) / 2);
    return [...await segment(url, fromMs, mid, fetchImpl, timeoutMs, sessions), ...await segment(url, mid, toMs, fetchImpl, timeoutMs, sessions)];
  }
}

// Строки с одним (session_id, project, model) складываются целыми микродолларами: порядок слияния суммы не двигает.
function fold(parts) {
  const by = new Map();
  for (const r of parts) {
    const k = `${r.sessionId}\0${r.project}\0${r.model}`;
    const cur = by.get(k);
    if (cur) cur.micro += r.micro;
    else by.set(k, { sessionId: r.sessionId, project: r.project, model: r.model, micro: r.micro });
  }
  return [...by.values()]
    .sort((a, b) => b.micro - a.micro || String(a.sessionId).localeCompare(String(b.sessionId)) || String(a.model).localeCompare(String(b.model)))
    .map((r) => ({ sessionId: r.sessionId, project: r.project, model: r.model, usd: usdOf(r.micro) }));
}

export async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i], i);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Деньги за [fromMs, toMs) (sessions - только этих сессий): rows - по (сессия, проект, модель), byId - свёрнутые по сессии (для cost и
// outcomes), byDay - те же rows по суткам (для spend --by day), total - итог. Сессия без метки session_id
// остаётся в rows с sessionId null и в total, в byId её нет.
export async function costBySession({ url, fromMs, toMs, fetchImpl = fetch, timeoutMs = 5000, concurrency = 6, sessions }) {
  if (!(toMs > fromMs)) return { ok: false, error: 'empty period' };
  if (sessions !== undefined) {
    if (!Array.isArray(sessions) || !sessions.every((s) => SESSION_ID.test(s))) return { ok: false, error: 'sessions must be session ids' };
    if (!sessions.length) return { ok: true, rows: [], byId: new Map(), byDay: new Map(), total: 0 };
  }
  const segs = daySegments(fromMs, toMs);
  let parts;
  try {
    parts = await pool(segs, concurrency, (s) => segment(url, s.fromMs, s.toMs, fetchImpl, timeoutMs, sessions));
  } catch (e) {
    return { ok: false, error: `${url}: ${e.message}` };
  }
  const rows = fold(parts.flat());
  const byDay = new Map(segs.map((s, i) => [s.day, fold(parts[i])]));
  const sums = new Map();
  let total = 0;
  for (const r of rows) {
    total += micro(r.usd);
    if (r.sessionId) sums.set(r.sessionId, (sums.get(r.sessionId) ?? 0) + micro(r.usd));
  }
  const byId = new Map([...sums].map(([id, m]) => [id, usdOf(m)]));
  return { ok: true, rows, byId, byDay, total: usdOf(total) };
}
