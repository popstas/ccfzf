// claude-wt session context: единый снимок контекста (contextTokens, contextPct, compactPct)
// для Claude Code (status.json → state.json), agy (state.json) и codex (хвост rollout → state.json).
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { legacyWorld, run } from './legacy-world.mjs';

const CTX = ['session', 'context'];
const cleanup = [];

afterEach(() => {
  while (cleanup.length) cleanup.pop().cleanup();
});

function world(opts) {
  const w = legacyWorld(opts);
  cleanup.push(w);
  return w;
}

function cleanEnv(env) {
  const out = { ...env };
  delete out.CLAUDE_CODE_SESSION_ID;
  delete out.CLAUDE_PID;
  delete out.CLAUDE_WT_AGENT;
  delete out.ANTIGRAVITY_CONVERSATION_ID;
  delete out.CODEX_THREAD_ID;
  delete out.CLAUDE_WT_STATE_DIR;
  delete out.CODEX_HOME;
  return out;
}

function dayDir(ms, deltaDays = 0) {
  const d = new Date(ms + deltaDays * 86400000);
  const pad = (n) => String(n).padStart(2, '0');
  return join(String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
}

function uuidv7(ms, tail = '123456789abc') {
  const hex = ms.toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-${tail}`;
}

function tokenEvent(totalTokens, windowSize) {
  return JSON.stringify({
    timestamp: '2026-12-30T10:00:00.000Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: { total_tokens: totalTokens },
        model_context_window: windowSize,
      },
    },
  });
}

test('claude: предпочитает status.json над state.json', () => {
  const w = world();
  const id = w.me.sessionId;
  w.write(`.claude/claude-wt/${id}.status.json`, { contextTokens: 280000, contextPct: 28, compactPct: 70 });
  w.write(`.claude/claude-wt/${id}.state.json`, { contextTokens: 120000, contextPct: 12, compactPct: 30 });

  const r = run(CTX, [], w.env);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  assert.deepEqual(r.json, {
    ok: true,
    sessionId: id,
    agent: 'claude',
    contextTokens: 280000,
    contextPct: 28,
    compactPct: 70,
    source: 'status',
  });
});

test('claude: без status.json (или без contextTokens в нём) откатывается на state.json', () => {
  const w = world();
  const id = w.me.sessionId;
  w.write(`.claude/claude-wt/${id}.status.json`, { costUsd: 1.5 });
  w.write(`.claude/claude-wt/${id}.state.json`, { contextTokens: 195000, contextPct: 20, compactPct: 49 });

  const r = run(CTX, [], w.env);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  assert.deepEqual(r.json, {
    ok: true,
    sessionId: id,
    agent: 'claude',
    contextTokens: 195000,
    contextPct: 20,
    compactPct: 49,
    source: 'state',
  });
});

test('agy: нормализует id в lowercase и читает state.json (игнорирует status.json)', () => {
  const w = world();
  const lower = '11111111-2222-4333-8444-55555555abcd';
  const upper = '11111111-2222-4333-8444-55555555ABCD';
  w.write(`.claude/claude-wt/${lower}.status.json`, { contextTokens: 999999, contextPct: 99, compactPct: 99 });
  w.write(`.claude/claude-wt/${lower}.state.json`, {
    source: 'agy',
    contextTokens: 321430,
    contextPct: 32,
    compactPct: 64,
  });

  const env = { ...cleanEnv(w.env), ANTIGRAVITY_CONVERSATION_ID: upper };
  const r = run(CTX, [], env);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  assert.deepEqual(r.json, {
    ok: true,
    sessionId: lower,
    agent: 'agy',
    contextTokens: 321430,
    contextPct: 32,
    compactPct: 64,
    source: 'state',
  });
});

test('codex: читает самый свежий token_count из rollout по UUIDv7 и лимит из config.toml', () => {
  const w = world();
  const ms = Date.UTC(2026, 11, 30, 12, 0, 0);
  const id = uuidv7(ms);
  const day = dayDir(ms);
  w.write(`.codex/config.toml`, 'model = "gpt"\nmodel_auto_compact_token_limit = 348_800  # limit\n[tui]\nx = 1\n');
  w.write(`.codex/sessions/${day}/rollout-2026-12-30T12-00-00-${id}.jsonl`, [
    JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/p/demo' } }),
    tokenEvent(50000, 828400),
    tokenEvent(174400, 828400),
    '',
  ].join('\n'));
  w.write(`.claude/claude-wt/${id}.state.json`, { source: 'codex-choices', contextTokens: 10000, contextPct: 1 });

  const env = { ...cleanEnv(w.env), CODEX_THREAD_ID: id };
  const r = run(CTX, [], env);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  // codex_context_pct(174400, 828400) = 100 - round((816400 - 162400) / 816400 * 100) = 20
  assert.deepEqual(r.json, {
    ok: true,
    sessionId: id,
    agent: 'codex',
    contextTokens: 174400,
    contextPct: 20,
    compactPct: 50,
    source: 'rollout',
  });
});

test('codex: без model_auto_compact_token_limit возвращает compactPct null и считает contextPct как ccfzf', () => {
  const w = world();
  const ms = Date.UTC(2026, 11, 30, 12, 0, 0);
  const id = uuidv7(ms, '000000000002');
  const day = dayDir(ms);
  w.write(`.codex/sessions/${day}/rollout-2026-12-30T12-00-00-${id}.jsonl`, [
    JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/p/demo' } }),
    tokenEvent(104554, 258400),
    '',
  ].join('\n'));

  const env = { ...cleanEnv(w.env), CODEX_THREAD_ID: id, CODEX_HOME: join(w.home, '.codex') };
  const r = run(CTX, [], env);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  assert.deepEqual(r.json, {
    ok: true,
    sessionId: id,
    agent: 'codex',
    contextTokens: 104554,
    contextPct: 38,
    compactPct: null,
    source: 'rollout',
  });
});

test('codex: обрезанная первая строка в хвосте >512 KiB не мешает найти более поздний token_count', () => {
  const w = world();
  const ms = Date.UTC(2026, 11, 30, 12, 0, 0);
  const id = uuidv7(ms, '000000000003');
  const day = dayDir(ms);
  const huge = JSON.stringify({ type: 'response_item', payload: { text: 'x'.repeat(600 * 1024) } });
  w.write(`.codex/sessions/${day}/rollout-2026-12-30T12-00-00-${id}.jsonl`, [
    JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/p/demo' } }),
    tokenEvent(10000, 200000),
    huge,
    tokenEvent(50000, 200000),
    '',
  ].join('\n'));

  const env = { ...cleanEnv(w.env), CODEX_THREAD_ID: id };
  const r = run(CTX, [], env);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  assert.equal(r.json.source, 'rollout');
  assert.equal(r.json.contextTokens, 50000);
  assert.equal(r.json.contextPct, 20);
  assert.equal(r.json.compactPct, null);
});

test('codex: не-UUIDv7 id откатывается на сканирование sessions/*/*/*', () => {
  const w = world();
  const id = '11111111-2222-4333-8444-555555556666';
  w.write(`.codex/sessions/2026/11/15/rollout-2026-11-15T09-00-00-${id}.jsonl`, [
    JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/p/demo' } }),
    tokenEvent(13500, 112000),
    '',
  ].join('\n'));

  const env = { ...cleanEnv(w.env), CODEX_THREAD_ID: id };
  const r = run(CTX, [], env);
  assert.equal(r.code, 0, r.stderr || r.stdout);
  assert.equal(r.json.agent, 'codex');
  assert.equal(r.json.source, 'rollout');
  assert.equal(r.json.contextTokens, 13500);
  assert.equal(r.json.contextPct, 1);
});

test('codex: без rollout откатывается на state.json, а без него — на source "none"', () => {
  const w = world();
  const idState = '019abb00-1000-7000-8000-0000000000aa';
  const idNone = '019abb00-1000-7000-8000-0000000000bb';
  w.write(`.claude/claude-wt/${idState}.state.json`, {
    source: 'codex-choices',
    contextTokens: 88000,
    contextPct: 44,
    compactPct: 55,
  });

  const env1 = { ...cleanEnv(w.env), CODEX_THREAD_ID: idState };
  const r1 = run(CTX, [], env1);
  assert.equal(r1.code, 0, r1.stderr || r1.stdout);
  assert.deepEqual(r1.json, {
    ok: true,
    sessionId: idState,
    agent: 'codex',
    contextTokens: 88000,
    contextPct: 44,
    compactPct: 55,
    source: 'state',
  });

  const env2 = { ...cleanEnv(w.env), CODEX_THREAD_ID: idNone };
  const r2 = run(CTX, [], env2);
  assert.equal(r2.code, 0, r2.stderr || r2.stdout);
  assert.deepEqual(r2.json, {
    ok: true,
    sessionId: idNone,
    agent: 'codex',
    contextTokens: null,
    contextPct: null,
    compactPct: null,
    source: 'none',
  });
});

test('--session-id переопределяет env и проверяет rollout / status / state', () => {
  const w = world();
  const ms = Date.UTC(2026, 11, 30, 12, 0, 0);
  const codexId = uuidv7(ms, '0000000000c1');
  const claudeId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee1';
  const agyId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee2';
  const customStateDir = join(w.home, 'custom-state');
  const customCodexHome = join(w.home, 'custom-codex');
  const day = dayDir(ms);

  w.write(`custom-codex/sessions/${day}/rollout-2026-12-30T12-00-00-${codexId}.jsonl`, [
    tokenEvent(260000, 828400),
    '',
  ].join('\n'));
  w.write(`custom-state/${claudeId}.status.json`, { contextTokens: 150000, contextPct: 15, compactPct: 38 });
  w.write(`custom-state/${agyId}.state.json`, { source: 'agy', contextTokens: 270000, contextPct: 27, compactPct: 54 });

  const env = { ...w.env, CLAUDE_WT_STATE_DIR: customStateDir, CODEX_HOME: customCodexHome };

  const rCodex = run(CTX, ['--session-id', codexId], env);
  assert.equal(rCodex.code, 0, rCodex.stderr || rCodex.stdout);
  assert.equal(rCodex.json.agent, 'codex');
  assert.equal(rCodex.json.source, 'rollout');
  assert.equal(rCodex.json.contextTokens, 260000);

  const rClaude = run(CTX, ['--session-id', claudeId], env);
  assert.equal(rClaude.code, 0, rClaude.stderr || rClaude.stdout);
  assert.equal(rClaude.json.agent, 'claude');
  assert.equal(rClaude.json.source, 'status');
  assert.equal(rClaude.json.contextTokens, 150000);

  const rAgy = run(CTX, ['--session-id', agyId.toUpperCase()], env);
  assert.equal(rAgy.code, 0, rAgy.stderr || rAgy.stdout);
  assert.equal(rAgy.json.sessionId, agyId);
  assert.equal(rAgy.json.agent, 'agy');
  assert.equal(rAgy.json.source, 'state');
  assert.equal(rAgy.json.contextTokens, 270000);
});

test('--session-id на agy-сессии с обоими файлами (status.json и state.json) выбирает agy/state.json', () => {
  const w = world();
  const agyId = '9971cf66-ee6b-4cf9-81d9-35500b56cfb0';
  const agyNoCtxId = '9971cf66-ee6b-4cf9-81d9-35500b56cfb1';
  w.write(`.claude/claude-wt/${agyId}.status.json`, { contextTokens: 154427, contextPct: 37, compactPct: 37 });
  w.write(`.claude/claude-wt/${agyId}.state.json`, {
    source: 'agy',
    contextTokens: 210000,
    contextPct: 42,
    compactPct: 42,
  });
  w.write(`.claude/claude-wt/${agyNoCtxId}.status.json`, { contextTokens: 154427, contextPct: 37, compactPct: 37 });
  w.write(`.claude/claude-wt/${agyNoCtxId}.state.json`, { source: 'agy' });

  const r = run(CTX, ['--session-id', agyId.toUpperCase()], cleanEnv(w.env));
  assert.equal(r.code, 0, r.stderr || r.stdout);
  assert.deepEqual(r.json, {
    ok: true,
    sessionId: agyId,
    agent: 'agy',
    contextTokens: 210000,
    contextPct: 42,
    compactPct: 42,
    source: 'state',
  });

  const rNone = run(CTX, ['--session-id', agyNoCtxId], cleanEnv(w.env));
  assert.equal(rNone.code, 0, rNone.stderr || rNone.stdout);
  assert.deepEqual(rNone.json, {
    ok: true,
    sessionId: agyNoCtxId,
    agent: 'agy',
    contextTokens: null,
    contextPct: null,
    compactPct: null,
    source: 'none',
  });
});

test('нет session id ни в env, ни в --session-id → код 2 и ok: false', () => {
  const w = world();
  const r = run(CTX, [], cleanEnv(w.env));
  assert.equal(r.code, 2, r.stderr || r.stdout);
  assert.deepEqual(r.json, { ok: false, error: 'no session id' });
});
