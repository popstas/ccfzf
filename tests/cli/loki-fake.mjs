// Подставной Loki для тестов: fetchImpl, который считает instant-запрос `sum by (...) (sum_over_time(... [Nms]))`
// по списку событий так же, как настоящий Loki, - окно (t - R, t], время t в наносекундах. Сеть не трогает.
// Событие: { at: <мс или BigInt нс>, session, project, model, usd }.
export function fakeLoki(events, { maxSeries = Infinity, fail = null } = {}) {
  const calls = [];
  const toNs = (at) => (typeof at === 'bigint' ? at : BigInt(at) * 1000000n);
  const fetchImpl = async (url) => {
    const u = new URL(url);
    calls.push(u);
    if (fail) return fail(u);
    const q = u.searchParams.get('query');
    const range = /\[(\d+)(ms|s)\]/.exec(q);
    const rangeNs = BigInt(range[1]) * (range[2] === 'ms' ? 1000000n : 1000000000n);
    const raw = u.searchParams.get('time');
    const t = raw.includes('.') || raw.length <= 10 ? BigInt(Math.round(Number(raw) * 1e9)) : BigInt(raw);
    // Фильтр `| session_id=~"a|b"` (costBySession с sessions) - как у настоящего Loki: только эти сессии.
    const only = /session_id=~"([^"]*)"/.exec(q)?.[1].split('|');
    const sums = new Map();
    for (const e of events) {
      if (only && !only.includes(e.session)) continue;
      const ts = toNs(e.at);
      if (!(ts > t - rangeNs && ts <= t)) continue;
      const k = JSON.stringify([e.session, e.project === undefined ? 'proj' : e.project, e.model === undefined ? 'claude-opus-5-5' : e.model]);
      sums.set(k, (sums.get(k) ?? 0) + e.usd);
    }
    if (sums.size > maxSeries) {
      // Тело - как у настоящего Loki (снято 06.12 с живого, лимит 5000).
      return new Response(`maximum number of series (${maxSeries}) reached for a single query; consider reducing query cardinality by adding more specific stream selectors, reducing the time range, or aggregating results with functions like sum(), count() or topk()`, { status: 400 });
    }
    const result = [...sums].map(([k, v]) => {
      const [session_id, project, model] = JSON.parse(k);
      // Настоящий Loki не отдаёт пустую метку: null - метки нет.
      const metric = Object.fromEntries(Object.entries({ session_id, project, model }).filter(([, x]) => x != null));
      return { metric, value: [Number(t / 1000000000n), String(v)] };
    });
    return new Response(JSON.stringify({ status: 'success', data: { resultType: 'vector', result } }), { status: 200 });
  };
  return { fetchImpl, calls };
}
