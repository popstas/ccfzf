// Журнал решений ~/.ccfzf/decisions/decisions.jsonl: строка на событие, append-only. Пишут хук
// (hooks/decisions.py: вопросы вверх, ответы head, вето), notify (ADR автопилота), decision count
// (решения без события) и разовый бэкфилл; читает claude-wt stats decisions вместе с журналом
// расхождений (ответы Стаса, divergence.jsonl). Формат и роли - docs/hooks.md «Decisions journal».
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { paths, jsonFiles, readJson } from './sources.mjs';
import { vendorAgentId } from './lineage.mjs';
import { projectOf, readStats, statsFile } from './stats.mjs';

const home = (env) => env.HOME || homedir();
// Пустая переменная - журнал выключен (как у хука: ${CCFZF_DECISIONS_LOG-…}).
export const decisionsFile = (env) => env.CCFZF_DECISIONS_LOG ?? join(home(env), '.ccfzf', 'decisions', 'decisions.jsonl');
export const divergenceFile = (env) => env.CCFZF_DIVERGENCE_LOG ?? join(home(env), '.ccfzf', 'decisions', 'divergence.jsonl');

// ADR автопилота: OP_ID `autopilot-<sid8>-<repo>-<NNNN>` (шаблон head-session). `taste-*` (вопрос вкуса
// Стасу) и `report-*` (отчёт) - не решения; у них хвост из 12 цифр, но имена исключены и явно.
const ADR_OP = /^autopilot-([0-9a-f]{8})-(.+)-(\d{4})$/;
export function adrOfOp(op) {
  const m = ADR_OP.exec(op ?? '');
  if (!m || m[2] === 'taste' || m[2] === 'report') return null;
  return { sid8: m[1], repo: m[2], adr: m[3] };
}

const DEPTH = 16;

// Дерево сессий по ~/.ccfzf/children, журналу запусков и меткам head ~/.ccfzf/heads: headId, корень, роль, имя.
export function readTree(env) {
  const p = paths(env);
  const records = new Map();
  const hasKids = new Set();
  for (const f of jsonFiles(p.childrenDir)) {
    const r = readJson(join(p.childrenDir, f));
    if (!r || typeof r.sessionId !== 'string') continue;
    records.set(r.sessionId, r);
    const aid = vendorAgentId(r);
    if (aid) records.set(aid, r);
    if (typeof r.headId === 'string' && r.headId) hasKids.add(r.headId);
  }
  // Метка head - только своя: sessionId внутри совпадает (как head_mark в decisions.py).
  const headMark = (sid) => {
    const m = readJson(join(p.headsDir, `${sid}.json`));
    return m?.sessionId === sid ? m : null;
  };
  // У закрытого ребёнка записи уже нет - родитель из журнала запусков, последняя строка (как stats durations).
  const spawnHead = new Map(readStats(statsFile(home(env))).rows.map((r) => [r.sessionId, r.headId]));
  const headOf = (sid) => {
    const r = records.get(sid);
    const h = r ? r.headId : spawnHead.get(sid);
    return typeof h === 'string' && h && h !== sid ? h : null;
  };
  const rootOf = (sid) => {
    let cur = sid;
    for (let i = 0; i < DEPTH; i++) {
      const h = headOf(cur);
      if (!h || h === sid) return cur;
      cur = h;
    }
    return cur;
  };
  // Имя из реестра Claude Code (~/.claude/sessions) - для корня без записи ребёнка и метки head.
  let registry = null;
  const registryName = (sid) => {
    if (!registry) {
      registry = new Map();
      for (const f of jsonFiles(p.sessionsDir)) {
        const r = readJson(join(p.sessionsDir, f));
        if (typeof r?.sessionId === 'string' && typeof r.name === 'string' && r.name) registry.set(r.sessionId, r.name);
      }
    }
    return registry.get(sid) ?? null;
  };
  // Имя: запись ребёнка, метка head, реестр - тот же порядок, что name_of в hooks/decisions.py.
  const nameOf = (sid) => {
    for (const n of [records.get(sid)?.name, headMark(sid)?.name]) if (typeof n === 'string' && n) return n;
    return registryName(sid);
  };
  // coord - имя co-*; head - есть дети или метка head; иначе executor. Тот же порядок, что в decisions.py.
  const roleOf = (sid, name) => {
    const n = name ?? nameOf(sid);
    if (typeof n === 'string' && n.startsWith('co-')) return 'coord';
    if (hasKids.has(sid) || headMark(sid)) return 'head';
    return 'executor';
  };
  return { records, headOf, rootOf, nameOf, roleOf };
}

export function decisionRow(tree, { sessionId, cwd = null, project, kind, n, by, source, name, at, ...extra }) {
  return {
    at: at ?? new Date().toISOString(),
    sessionId,
    headId: tree.headOf(sessionId),
    rootHead: tree.rootOf(sessionId),
    project: project ?? (cwd ? projectOf(cwd) : null),
    cwd,
    by: by ?? tree.roleOf(sessionId, name),
    kind,
    n,
    source,
    ...extra,
  };
}

// Все строки одним write с O_APPEND: строки параллельных сессий не перемешиваются. Не бросает:
// возвращает текст ошибки или undefined.
export function appendDecisions(file, rows) {
  if (!file) return 'decisions journal is off (CCFZF_DECISIONS_LOG is empty)';
  let fd;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    fd = openSync(file, 'a', 0o644);
    writeSync(fd, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
    return undefined;
  } catch (e) {
    return `decisions journal not written (${file}): ${e.code ?? e.message}`;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* закрыть не вышло - запись уже ушла */ }
  }
}

// Строки JSONL; битая строка пропускается и считается. Нет файла - пусто.
export function readJsonl(file, timeKey = 'at') {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { rows: [], bad: 0, missing: true };
    throw e;
  }
  const rows = [];
  let bad = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r === 'object' && typeof r[timeKey] === 'string') rows.push(r);
      else bad++;
    } catch { bad++; }
  }
  return { rows, bad, missing: false };
}

// --- сводка (claude-wt stats decisions) ---

// consultant - субагент head-session, отвечающий на вопросы head за Стаса (decision count --consultant).
export const ROLES = ['stas', 'autopilot', 'head', 'coord', 'executor', 'consultant'];

// Буква вне вариантов вопроса («1z» на a/b) - опечатка, не решение; свободный ответ (chosen null) - решение.
export const isTypo = (r) => Boolean(typeof r.chosen === 'string' && r.options && typeof r.options === 'object' && !Object.hasOwn(r.options, r.chosen));

// ADR одного OP_ID - одна строка: бэкфилл мог дописать его рядом со строкой notify. Живая важнее.
export function dedupeAdr(rows) {
  const best = new Map();
  for (const r of rows) {
    if (r.kind !== 'adr' || typeof r.op !== 'string') continue;
    const prev = best.get(r.op);
    if (!prev || (prev.backfill && !r.backfill)) best.set(r.op, r);
  }
  return rows.filter((r) => r.kind !== 'adr' || typeof r.op !== 'string' || best.get(r.op) === r);
}

// Строка журнала расхождений (ответ Стаса на пронумерованный вопрос) в виде строки журнала решений.
// Проект и корень дерева считаются при чтении: журнал расхождений их не пишет.
export function fromDivergence(r, tree, projectCache = new Map()) {
  const cwd = typeof r.cwd === 'string' ? r.cwd : null;
  if (cwd && !projectCache.has(cwd)) projectCache.set(cwd, projectOf(cwd));
  const ok = r.ok === true;
  const invalid = isTypo(r);
  return {
    at: r.ts, sessionId: r.session ?? null, headId: r.session ? tree.headOf(r.session) : null,
    rootHead: r.session ? tree.rootOf(r.session) : null, project: cwd ? projectCache.get(cwd) : null,
    cwd, by: 'stas', kind: 'answer', n: ok || invalid ? 0 : 1, ok: ok && !invalid ? 1 : 0, source: 'divergence',
    ...(invalid ? { invalid: 1 } : {}),
  };
}

const num = (v) => (Number.isInteger(v) && v > 0 ? v : 0);
const emptyRole = () => ({ decided: 0, self: 0, answered: 0, adr: 0, up: 0, upReported: 0, ok: 0, relayed: 0 });

// Решение = self + answered + adr. Вопросы вверх, оки, пересланные от Стаса и вето в сумму не входят:
// вопрос вверх решает тот, кто ответит; ок - не выбор; вето отменяет уже посчитанный ADR.
export function summarizeDecisions(rows) {
  const s = { decisions: 0, stasShare: null, veto: 0, vetoReported: 0, vetoConsultant: 0, backfill: 0, roles: {} };
  for (const r of ROLES) s.roles[r] = emptyRole();
  for (const r of rows) {
    if (r.backfill) s.backfill++;
    const role = s.roles[r.by];
    if (!role) continue;
    const n = num(r.n);
    if (r.kind === 'veto') {
      // Вето консультанта (`вето K<N>`) считается отдельно: по нему решают, включать ли его.
      if (r.of === 'consultant') s.vetoConsultant += n;
      else if (r.source === 'cli') s.vetoReported += n; else s.veto += n;
      continue;
    }
    if (r.kind === 'self') role.self += n;
    else if (r.kind === 'answer') role.answered += n;
    else if (r.kind === 'adr') role.adr += n;
    else if (r.kind === 'up') {
      if (r.source === 'cli') role.upReported += n; else role.up += n;
    }
    role.ok += num(r.ok);
    role.relayed += num(r.relayed);
  }
  for (const r of ROLES) {
    const role = s.roles[r];
    role.decided = role.self + role.answered + role.adr;
    s.decisions += role.decided;
  }
  s.stasShare = s.decisions ? Math.round((s.roles.stas.decided / s.decisions) * 1000) / 1000 : null;
  return s;
}
