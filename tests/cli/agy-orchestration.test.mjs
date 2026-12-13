// Оркестрация agy -> agy: currentHead, head mark, глубокий lineage (3 уровня),
// session spawn/find/rename/close, claude-wt-new и wait set/clear/show.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { descendants } from '../../cli/lib/lineage.mjs';
import { agyHead, codexHead, legacyWorld, run } from './legacy-world.mjs';

let e;
beforeEach(() => { e = legacyWorld(); });
afterEach(() => e.cleanup());

test('Task 3: head mark в agy пишет tool: agy и находит parent для coord', () => {
  const env = agyHead(e);
  const r = run(['head', 'mark'], [], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.tool, 'agy');
  assert.equal(r.json.sessionId, env.ANTIGRAVITY_CONVERSATION_ID);
  assert.equal(r.json.name, 'home-agy');
  assert.equal(r.json.cwd, '/p/demo');
  assert.equal(r.json.parent, null);

  const saved = e.read(`.ccfzf/heads/${env.ANTIGRAVITY_CONVERSATION_ID}.json`);
  assert.equal(saved.tool, 'agy');

  // Если эта agy-сессия сама является ребёнком (coord у agy head), parent заполняется.
  const spawnId = '22222222-3333-4444-8555-666666666666';
  const topHeadId = '99999999-2222-4333-8444-555555555555';
  e.write(`.ccfzf/children/${spawnId}.json`, {
    sessionId: spawnId,
    agent: 'agy',
    agentId: env.ANTIGRAVITY_CONVERSATION_ID,
    head: 'top-agy',
    headId: topHeadId,
    name: 'home-agy',
    cwd: '/p/demo',
  });
  const r2 = run(['head', 'mark'], [], env);
  assert.equal(r2.code, 0, r2.stdout + r2.stderr);
  assert.equal(r2.json.already, true);
  assert.deepEqual(r2.json.parent, { head: 'top-agy', headId: topHeadId });
});

test('Task 3: currentHead в agy отказывает при конфликте с Claude/Codex и при неживом участнике шины', () => {
  const env = agyHead(e);
  const codexEnv = codexHead(e);
  for (const candidate of [
    { ...env, CLAUDE_CODE_SESSION_ID: e.me.sessionId },
    { ...env, CODEX_THREAD_ID: codexEnv.CODEX_THREAD_ID },
    { ...env, ANTIGRAVITY_CONVERSATION_ID: '00000000-0000-4000-8000-000000000000' },
    agyHead(e, { tool: 'codex' }),
    agyHead(e, { pidStarted: -1 }),
  ]) {
    const r = run(['head', 'mark'], [], candidate);
    assert.equal(r.code, 1, `ожидался отказ: ${r.stdout}`);
  }
});

test('Task 3: descendants() для 3-уровневой цепочки agy head -> agy coord -> agy executor возвращает всех потомков', () => {
  const H = '11111111-0000-4000-8000-000000000001';
  const S1 = '22222222-0000-4000-8000-000000000001';
  const C1 = '22222222-0000-4000-8000-000000000002';
  const S2 = '33333333-0000-4000-8000-000000000001';
  const E1 = '33333333-0000-4000-8000-000000000002';

  const childrenDir = join(e.home, '.ccfzf/children');
  e.write(`.ccfzf/children/${S1}.json`, {
    sessionId: S1, agent: 'agy', agentId: C1, headId: H, name: 'co-task',
  });
  e.write(`.ccfzf/children/${S2}.json`, {
    sessionId: S2, agent: 'agy', agentId: E1, headId: C1, name: 'impl-agy',
  });

  const desc = descendants(H, childrenDir);
  assert.deepEqual([...desc].sort(), [C1, E1, S1, S2].sort());
});
