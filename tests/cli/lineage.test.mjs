// Цепочка head → родитель по ~/.ccfzf/children и где работает сессия.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { TEST_TMP } from './tmp.mjs';
import { join } from 'node:path';
import { ancestors, sessionCwd } from '../../cli/lib/lineage.mjs';

function dirs() {
  const root = mkdtempSync(join(TEST_TMP, 'claude-wt-lineage-'));
  const d = { headsDir: join(root, 'heads'), childrenDir: join(root, 'children'), sessionsDir: join(root, 'sessions') };
  for (const x of Object.values(d)) mkdirSync(x);
  const put = (dir, file, o) => writeFileSync(join(dir, file), JSON.stringify(o));
  return { ...d, put, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('ancestors: родитель, дед, до записи без headId', () => {
  const d = dirs();
  try {
    d.put(d.childrenDir, 'C.json', { headId: 'B' });
    d.put(d.childrenDir, 'B.json', { headId: 'A' });
    d.put(d.childrenDir, 'A.json', { name: 'top' });
    assert.deepEqual(ancestors('C', d.childrenDir), ['B', 'A']);
    assert.deepEqual(ancestors('A', d.childrenDir), []);
    assert.deepEqual(ancestors('nobody', d.childrenDir), []);
    assert.deepEqual(ancestors('C', '/nonexistent/children'), []);
  } finally { d.cleanup(); }
});

test('ancestors: петля в цепочке headId останавливается', () => {
  const d = dirs();
  try {
    d.put(d.childrenDir, 'X.json', { headId: 'P' });
    d.put(d.childrenDir, 'P.json', { headId: 'Q' });
    d.put(d.childrenDir, 'Q.json', { headId: 'P' });
    assert.deepEqual(ancestors('X', d.childrenDir), ['P', 'Q']);
    d.put(d.childrenDir, 'S.json', { headId: 'T' });
    d.put(d.childrenDir, 'T.json', { headId: 'S' });
    assert.deepEqual(ancestors('S', d.childrenDir), ['T'], 'на себя не возвращается');
  } finally { d.cleanup(); }
});

test('ancestors: проходит через vendor agentId (agy/codex coord -> topHead)', () => {
  const d = dirs();
  const TOP = '11111111-0000-4000-8000-000000000001';
  const SPAWN1 = '22222222-0000-4000-8000-000000000001';
  const COORD_AID = '22222222-0000-4000-8000-000000000002';
  const SPAWN2 = '33333333-0000-4000-8000-000000000001';
  const EXEC_AID = '33333333-0000-4000-8000-000000000002';
  try {
    d.put(d.childrenDir, `${SPAWN1}.json`, { sessionId: SPAWN1, agent: 'agy', agentId: COORD_AID, headId: TOP });
    d.put(d.childrenDir, `${SPAWN2}.json`, { sessionId: SPAWN2, agent: 'codex', agentId: EXEC_AID, headId: COORD_AID });
    assert.deepEqual(ancestors(COORD_AID, d.childrenDir), [TOP]);
    assert.deepEqual(ancestors(EXEC_AID, d.childrenDir), [COORD_AID, TOP]);
    assert.deepEqual(ancestors(SPAWN2, d.childrenDir), [COORD_AID, TOP]);
  } finally { d.cleanup(); }
});

test('sessionCwd: метка, затем запись ребёнка, затем реестр', () => {
  const d = dirs();
  try {
    d.put(d.sessionsDir, '42.json', { pid: 42, sessionId: 'S', cwd: '/p/from-registry' });
    assert.equal(sessionCwd('S', d), '/p/from-registry');
    d.put(d.childrenDir, 'S.json', { headId: 'H', cwd: '/p/from-child' });
    assert.equal(sessionCwd('S', d), '/p/from-child');
    d.put(d.headsDir, 'S.json', { sessionId: 'S', cwd: '/p/from-mark' });
    assert.equal(sessionCwd('S', d), '/p/from-mark');
    assert.equal(sessionCwd('ghost', d), null);
    assert.equal(sessionCwd('S', { headsDir: '/no', childrenDir: '/no', sessionsDir: '/no' }), null);
  } finally { d.cleanup(); }
});
