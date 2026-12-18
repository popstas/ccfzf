// Квота codex перед claude-wt review: при малом остатке недели или 5h ревью не запускается (решение Стаса 18.12).
// Источник - codex-usage.json (тот же, что у llm-usage). Нет данных или они старые - только предупреждение: сбой
// чужого источника не должен останавливать ревью.
export const USAGE_URL = 'https://files.popstas.ru/llm-usage/codex-usage.json';
const MIN_WEEK = 10;
const MIN_5H = 15;
const STALE_MIN = 60;
const TIMEOUT_MS = 5000;

const skip = (why) => ({ warning: `codex limit: ${why} - ревью идёт без проверки лимита` });

// Остаток окна и время до сброса. Окно, чей сброс прошёл, - полное; без remainingPercent - null (не блокирует).
function windowOf(w, now) {
  if (!Number.isFinite(w?.remainingPercent)) return { left: null, resetMs: null };
  const at = Number.isFinite(w.resetsAtUnix) ? w.resetsAtUnix * 1000 : null;
  if (at !== null && at <= now) return { left: 100, resetMs: null };
  return { left: w.remainingPercent, resetMs: at === null ? null : at - now };
}

function duration(ms) {
  const m = Math.ceil(ms / 60000);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  if (d) return `${d}д${h}ч`;
  return h ? `${h}ч${String(m % 60).padStart(2, '0')}м` : `${m}м`;
}

// Решение по ответу и времени: {refuse: текст} | {warning: текст} | {} - пускать.
export function limitVerdict(data, now) {
  const updatedAt = Date.parse(data?.updated_at);
  if (!Number.isFinite(updatedAt)) return skip('нет данных (нет updated_at)');
  if (now - updatedAt > STALE_MIN * 60000) return skip(`данные старше ${STALE_MIN} мин (${data.updated_at})`);
  const five = windowOf(data.fiveHour, now);
  const week = windowOf(data.weekly, now);
  if (five.left === null && week.left === null) return skip('нет данных (нет остатка ни по одному окну)');
  const low = [[five, MIN_5H, '5h'], [week, MIN_WEEK, 'недели']].filter(([w, min]) => w.left !== null && w.left < min);
  if (!low.length) return {};
  const pct = (w) => (w.left === null ? 'н/д' : `${w.left}%`);
  const resets = low.filter(([w]) => w.resetMs !== null).map(([w, , name]) => `${name} через ${duration(w.resetMs)}`);
  return {
    refuse: `codex limit: осталось 5h ${pct(five)}, неделя ${pct(week)}${resets.length ? `; сброс ${resets.join(', ')}` : ''} - ревью не запущено (--ignore-limit, чтобы обойти)`,
  };
}

// Пустая CCFZF_CODEX_USAGE_URL - проверка выключена (как пустая CCFZF_REVIEWS_LOG).
export async function codexLimit(env) {
  const url = env.CCFZF_CODEX_USAGE_URL ?? USAGE_URL;
  if (!url) return {};
  let data;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch (e) {
    return skip(`нет данных (${e.cause?.code ?? e.message})`);
  }
  return limitVerdict(data, Date.now());
}
