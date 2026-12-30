// claude-wt session context [--session-id <uuid>]: единый снимок заполненности контекста
// для Claude Code (status.json → state.json), agy (state.json) и codex (хвост rollout → state.json).
// Выход 0: {"ok":true,"sessionId","agent","contextTokens","contextPct","compactPct","source"}.
// Выход 2: {"ok":false,"error":"no session id"}, если id не найден ни в --session-id, ни в env.
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AGENTS, agentOfEnv } from '../agents.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { findCodexRollout } from '../codex-busy.mjs';
import { exit } from '../legacy.mjs';
import { callerSessionId } from '../own.mjs';
import { paths, readJson } from '../sources.mjs';

const CODEX_TAIL = 512 * 1024;
const CODEX_BASELINE = 12000;
const CODEX_LIMIT_RE = /^\s*model_auto_compact_token_limit\s*=\s*([0-9]+(?:_[0-9]+)*)\s*(?:#.*)?$/;

const intOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null);

function codexHomeOf(env) {
  return env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
}

// Совпадает с codex_context_pct в ccfzf (Codex CLI 0.177.3: TokenUsage::percent_of_context_window_remaining).
function codexContextPct(used, windowSize) {
  if (windowSize <= CODEX_BASELINE) return 100;
  const effective = windowSize - CODEX_BASELINE;
  const remaining = Math.max(0, effective - Math.max(0, used - CODEX_BASELINE));
  return 100 - Math.floor((remaining / effective) * 100 + 0.5);
}

// Верхний уровень config.toml codex: `[секция]` завершает поиск.
function codexCompactLimit(codexHome) {
  let text;
  try { text = readFileSync(join(codexHome, 'config.toml'), 'utf8'); } catch { return null; }
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith('[')) break;
    const m = CODEX_LIMIT_RE.exec(line);
    if (m) {
      const n = Number.parseInt(m[1].replaceAll('_', ''), 10);
      return Number.isSafeInteger(n) && n > 0 ? n : null;
    }
  }
  return null;
}

function codexCompactPct(used, windowSize, limit) {
  if (!Number.isInteger(limit) || limit <= 0 || !Number.isInteger(windowSize) || limit >= windowSize || used <= 0) {
    return null;
  }
  return Math.min(100, Math.floor((used * 100) / limit + 0.5));
}

function readTailLines(file) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    if (size <= 0) return [];
    const start = Math.max(0, size - CODEX_TAIL);
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const n = readSync(fd, buf, offset, len - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    const lines = buf.subarray(0, offset).toString('utf8').split('\n');
    return start > 0 ? lines.slice(1) : lines; // первая строка хвоста могла быть обрезана
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function readCodexRolloutContext(id, env) {
  const file = findCodexRollout(env, id);
  if (!file) return null;
  const lines = readTailLines(file);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const raw = lines[i].trim();
    if (!raw) continue;
    let o;
    try { o = JSON.parse(raw); } catch { continue; }
    if (!o || typeof o !== 'object' || o.type !== 'event_msg') continue;
    const p = o.payload;
    if (!p || typeof p !== 'object' || p.type !== 'token_count') continue;
    const info = p.info && typeof p.info === 'object' ? p.info : {};
    const used = info.last_token_usage?.total_tokens;
    const windowSize = intOrNull(info.model_context_window);
    if (typeof used !== 'number' || !Number.isInteger(used) || used < 0 || !windowSize) continue;
    return {
      contextTokens: used,
      contextPct: codexContextPct(used, windowSize),
      compactPct: codexCompactPct(used, windowSize, codexCompactLimit(codexHomeOf(env))),
    };
  }
  return null;
}

function readStateFile(stateDir, id, suffix) {
  const exact = readJson(join(stateDir, `${id}.${suffix}.json`));
  if (exact && typeof exact === 'object' && !Array.isArray(exact)) return exact;
  const lower = id.toLowerCase();
  if (lower !== id) {
    const alt = readJson(join(stateDir, `${lower}.${suffix}.json`));
    if (alt && typeof alt === 'object' && !Array.isArray(alt)) return alt;
  }
  return null;
}

function contextOf(obj) {
  if (!obj) return null;
  const contextTokens = intOrNull(obj.contextTokens);
  if (contextTokens === null) return null;
  return {
    contextTokens,
    contextPct: intOrNull(obj.contextPct),
    compactPct: intOrNull(obj.compactPct),
  };
}

function agentFromState(st) {
  const s = st?.source;
  if (s === AGENTS.agy.key) return AGENTS.agy.key;
  if (s === AGENTS.codex.key || s === 'codex-choices') return AGENTS.codex.key;
  if (s === undefined || s === null || s === '' || s === AGENTS.claude.key) return AGENTS.claude.key;
  return AGENTS.unknown.key;
}

const reply = (sessionId, agent, ctx, source) => ({
  ok: true,
  sessionId: agent === AGENTS.agy.key ? sessionId.toLowerCase() : sessionId,
  agent,
  contextTokens: ctx ? ctx.contextTokens : null,
  contextPct: ctx ? ctx.contextPct : null,
  compactPct: ctx ? ctx.compactPct : null,
  source,
});

function resolveByOverride(id, stateDir, env) {
  const rollout = readCodexRolloutContext(id, env);
  if (rollout) return reply(id, AGENTS.codex.key, rollout, 'rollout');

  const st = readStateFile(stateDir, id, 'state');
  const stateAgent = st ? agentFromState(st) : null;
  if (stateAgent === AGENTS.agy.key) {
    const stateCtx = contextOf(st);
    return reply(id, AGENTS.agy.key, stateCtx, stateCtx ? 'state' : 'none');
  }

  const statusCtx = contextOf(readStateFile(stateDir, id, 'status'));
  if (statusCtx) return reply(id, stateAgent ?? AGENTS.claude.key, statusCtx, 'status');

  const stateCtx = contextOf(st);
  if (stateCtx) return reply(id, stateAgent, stateCtx, 'state');

  return reply(id, stateAgent ?? AGENTS.unknown.key, null, 'none');
}

function resolveByAgent(id, agentKey, stateDir, env) {
  if (agentKey === AGENTS.codex.key) {
    const rollout = readCodexRolloutContext(id, env);
    if (rollout) return reply(id, agentKey, rollout, 'rollout');
    const stateCtx = contextOf(readStateFile(stateDir, id, 'state'));
    if (stateCtx) return reply(id, agentKey, stateCtx, 'state');
    return reply(id, agentKey, null, 'none');
  }

  if (agentKey === AGENTS.claude.key) {
    const statusCtx = contextOf(readStateFile(stateDir, id, 'status'));
    if (statusCtx) return reply(id, agentKey, statusCtx, 'status');
    const stateCtx = contextOf(readStateFile(stateDir, id, 'state'));
    if (stateCtx) return reply(id, agentKey, stateCtx, 'state');
    return reply(id, agentKey, null, 'none');
  }

  if (agentKey === AGENTS.agy.key) {
    const stateCtx = contextOf(readStateFile(stateDir, id, 'state'));
    if (stateCtx) return reply(id, agentKey, stateCtx, 'state');
    return reply(id, agentKey, null, 'none');
  }

  return reply(id, AGENTS.unknown.key, null, 'none');
}

export default async function sessionContext(argv, env = process.env) {
  const { flags } = parseLegacyArgs(argv);
  const rawOverride = flags['session-id'];
  const overrideId = typeof rawOverride === 'string' && rawOverride.trim() ? rawOverride.trim() : null;
  const sessionId = overrideId ?? callerSessionId(env);
  if (!sessionId) exit(2, { ok: false, error: 'no session id' });

  const stateDir = paths(env).stateDir;
  const out = overrideId
    ? resolveByOverride(sessionId, stateDir, env)
    : resolveByAgent(sessionId, agentOfEnv(env)?.key ?? AGENTS.unknown.key, stateDir, env);
  exit(0, out);
}
