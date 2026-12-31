// Таблица агентов cli/lib/agents.mjs: все поля во всех записях, unknown без возможностей,
// ключи совпадают с адаптерами шины.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AGENTS, KINDS, agentOf, agentOfEnv, busKinds, perAgent } from '../../cli/lib/agents.mjs';
import { ADAPTERS } from '../../cli/lib/bus/adapters/index.mjs';

const BOOLEAN_FIELDS = ['agentIdInRecord', 'spawnable', 'refusesClaudeAliases', 'sandbox', 'folderTrust',
  'presenceLock', 'followsMovedTo', 'waitClearedByHook', 'questionMidTurn', 'costInLoki', 'hookMailStdout'];

test('every record has the same field set', () => {
  assert.deepEqual(Object.keys(AGENTS), ['claude', 'codex', 'agy', 'unknown']);
  const fields = Object.keys(AGENTS.claude).sort();
  for (const k of Object.keys(AGENTS)) assert.deepEqual(Object.keys(AGENTS[k]).sort(), fields, k);
});

test('unknown has no capability', () => {
  for (const [field, value] of Object.entries(AGENTS.unknown)) {
    if (field === 'key') assert.equal(value, 'unknown');
    else if (BOOLEAN_FIELDS.includes(field)) assert.equal(value, false, field);
    else assert.equal(value, null, field);
  }
});

test('known keys equal ADAPTERS keys', () => {
  assert.deepEqual(KINDS, Object.keys(ADAPTERS));
  assert.deepEqual(busKinds(), ['codex', 'agy']);
});

test('agentOf', () => {
  for (const word of ['', undefined, null]) assert.equal(agentOf(word), AGENTS.claude);
  assert.equal(agentOf('agy'), AGENTS.agy);
  for (const word of ['gemini', 'constructor', 'unknown']) {
    assert.equal(agentOf(word).key, 'unknown', word);
    assert.equal(agentOf(word).word, word);
  }
});

test('agents.mjs imports nothing', () => {
  const source = readFileSync(new URL('../../cli/lib/agents.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^\s*import\s/m);
});

test('values pinned', () => {
  assert.deepEqual(KINDS.filter(k => AGENTS[k].hookMailStdout), ['codex']);
  assert.deepEqual([...AGENTS.codex.efforts], ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.equal(AGENTS.agy.wrapperModelEffortMark, 'CCFZF_AGY_MODEL_EFFORT_V1');
  assert.equal(AGENTS.claude.endSignal, 'SIGINT');
});

test('perAgent', () => {
  const onBus = (r) => r.liveFrom === 'bus';
  assert.throws(() => perAgent({ codex: 1 }, onBus), /agy/);
  const map = { codex: 1, agy: 2 };
  assert.equal(perAgent(map, onBus), map);
});

test('agentOfEnv', () => {
  const gem = agentOfEnv({ CLAUDE_WT_AGENT: 'gemini', CLAUDE_CODE_SESSION_ID: 'x' });
  assert.deepEqual([gem.key, gem.word], ['unknown', 'gemini']);
  assert.equal(agentOfEnv({ ANTIGRAVITY_CONVERSATION_ID: 'x' }), AGENTS.agy);
  assert.equal(agentOfEnv({ CODEX_THREAD_ID: 'x' }), AGENTS.codex);
  assert.equal(agentOfEnv({ CLAUDE_CODE_SESSION_ID: 'x' }), AGENTS.claude);
  assert.equal(agentOfEnv({}), null);
});
