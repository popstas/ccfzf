// mark important: пометка «сохрани итог хода» в <id>.mark.json своей сессии.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli, world } from './helpers.mjs';

const ME = 'dddddddd-0000-4000-8000-000000000001';

function env() {
  const w = world({ state: { sessions: [], snapshots: [] }, children: [], caller: ME });
  const stateDir = join(w.dir, 'claude-wt');
  return { w, file: join(stateDir, `${ME}.mark.json`), env: { ...w.env, CLAUDE_WT_STATE_DIR: stateDir } };
}

test('mark important пишет пометку своей сессии', () => {
  const { w, file, env: e } = env();
  try {
    const before = Math.floor(Date.now() / 1000);
    const r = runCli(['mark', 'important', '--json'], e);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual({ ok: out.ok, sessionId: out.sessionId }, { ok: true, sessionId: ME });
    const mark = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(mark), ['at']);
    assert.ok(mark.at >= before && mark.at <= Math.floor(Date.now() / 1000));
  } finally { w.cleanup(); }
});

test('mark: без вызывающей сессии, из codex и agy, с лишним — отказ без файла', () => {
  const { w, file, env: e } = env();
  try {
    const { CLAUDE_CODE_SESSION_ID, ...noCaller } = e;
    const none = runCli(['mark', 'important'], noCaller);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /CLAUDE_CODE_SESSION_ID/);
    for (const extra of [{ CODEX_THREAD_ID: 'x' }, { ANTIGRAVITY_CONVERSATION_ID: 'x' }, { CLAUDE_WT_AGENT: 'agy' }]) {
      const r = runCli(['mark', 'important'], { ...e, ...extra });
      assert.equal(r.status, 1, JSON.stringify(extra));
      assert.match(r.stderr, /only Claude Code sessions keep an answers history/);
    }
    const other = runCli(['mark', 'later'], e);
    assert.equal(other.status, 1);
    assert.match(other.stderr, /unknown command: mark later[\s\S]*usage:/);
    assert.equal(runCli(['mark', 'important', 'deadbeef'], e).status, 1);
    assert.equal(existsSync(file), false);
  } finally { w.cleanup(); }
});
