// Общее для текстовых отчётов stats codex|review: выравнивание таблицы и подписи чисел.
export function alignTable(rows) {
  const width = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  return rows.map((r) => r.map((c, i) => (i === 0 ? String(c).padEnd(width[i]) : String(c).padStart(width[i]))).join('  ').trimEnd()).join('\n');
}

export const pct = (x) => (x == null ? '' : `${Math.round(x * 100)}%`);

// 1234 -> 1.2k, 3511644 -> 3.5M
export function human(n) {
  if (!Number.isFinite(n)) return '?';
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}

export function minutes(ms) {
  if (!Number.isFinite(ms)) return '?';
  const m = ms / 60000;
  return m >= 10 ? `${Math.round(m)}m` : `${m.toFixed(1)}m`;
}

// Группы по ключу: Map key -> строки, ключи по порядку возрастания.
export function groupBy(rows, keyOf) {
  const buckets = new Map();
  for (const r of rows) {
    const k = keyOf(r);
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(r);
  }
  return [...buckets.keys()].sort().map((k) => [k, buckets.get(k)]);
}
