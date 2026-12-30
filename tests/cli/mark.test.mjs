// mark important: пометка «сохрани итог хода» в <id>.mark.json своей сессии (Claude, agy, codex).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli, world } from './helpers.mjs';

const ME = 'dddddddd-0000-4000-8000-000000000001';
const AGY_MIXED = 'AAAAAAAA-1111-4222-8333-444444444444';
const AGY_ID = AGY_MIXED.toLowerCase();
const AGY_ROOT = 'bbbbbbbb-1111-4222-8333-444444444444';
const CODEX_A = 'cccccccc-1111-4222-8333-444444444441';
const CODEX_B = 'cccccccc-1111-4222-8333-444444444442';

function env() {
  const w = world({ state: { sessions: [], snapshots: [] }, children: [], caller: ME });
  const stateDir = join(w.dir, 'claude-wt');
  const busDir = join(w.dir, 'bus');
  return {
    w,
    stateDir,
    busDir,
    file: join(stateDir, `${ME}.mark.json`),
    env: { ...w.env, CLAUDE_WT_STATE_DIR: stateDir, CCFZF_BUS_DIR: busDir },
  };
}

function writeMember(busDir, member) {
  mkdirSync(join(busDir, 'members'), { recursive: true });
  writeFileSync(join(busDir, 'members', `${member.id}.json`), JSON.stringify(member));
}

test('mark important пишет пометку своей сессии (Claude)', () => {
  const { w, file, env: e } = env();
  try {
    const before = Math.floor(Date.now() / 1000);
    const r = runCli(['mark', 'important', '--json'], e);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out, { code: 0, ok: true, sessionId: ME });
    const mark = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(Object.keys(mark), ['at']);
    assert.ok(mark.at >= before && mark.at <= Math.floor(Date.now() / 1000));
  } finally { w.cleanup(); }
});

test('mark important в agy: приводит id к lower-case, игнорирует протёкший CLAUDE_CODE_SESSION_ID', () => {
  const { w, stateDir, file, env: e } = env();
  try {
    const before = Math.floor(Date.now() / 1000);
    const r = runCli(['mark', 'important', '--json'], {
      ...e,
      ANTIGRAVITY_CONVERSATION_ID: AGY_MIXED,
      ANTIGRAVITY_ROOT_CONVERSATION_ID: AGY_MIXED,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { code: 0, ok: true, sessionId: AGY_ID, agent: 'agy' });
    const agyFile = join(stateDir, `${AGY_ID}.mark.json`);
    const mark = JSON.parse(readFileSync(agyFile, 'utf8'));
    assert.ok(mark.at >= before && mark.at <= Math.floor(Date.now() / 1000));
    assert.equal(existsSync(file), false, 'протёкший CLAUDE_CODE_SESSION_ID не помечен');
  } finally { w.cleanup(); }
});

test('mark important в agy: сабагент получает отказ без записи файла', () => {
  const { w, stateDir, file, env: e } = env();
  try {
    const r = runCli(['mark', 'important'], {
      ...e,
      CLAUDE_WT_AGENT: 'agy',
      ANTIGRAVITY_CONVERSATION_ID: AGY_MIXED,
      ANTIGRAVITY_ROOT_CONVERSATION_ID: AGY_ROOT,
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /subagent cannot mark important/);
    assert.equal(existsSync(join(stateDir, `${AGY_ID}.mark.json`)), false);
    assert.equal(existsSync(file), false);
  } finally { w.cleanup(); }
});

test('mark important в codex: без и с цепочкой movedTo, игнорирует протёкший CLAUDE_CODE_SESSION_ID', () => {
  const { w, stateDir, busDir, file, env: e } = env();
  try {
    const r1 = runCli(['mark', 'important', '--json'], {
      ...e,
      CODEX_THREAD_ID: CODEX_A,
    });
    assert.equal(r1.status, 0, r1.stderr);
    assert.deepEqual(JSON.parse(r1.stdout), { code: 0, ok: true, sessionId: CODEX_A, agent: 'codex' });
    assert.equal(existsSync(join(stateDir, `${CODEX_A}.mark.json`)), true);
    assert.equal(existsSync(file), false, 'протёкший CLAUDE_CODE_SESSION_ID не помечен');

    // После /clear в шине: CODEX_A -> movedTo -> CODEX_B.
    writeMember(busDir, { id: CODEX_A, tool: 'codex', movedTo: CODEX_B });
    writeMember(busDir, { id: CODEX_B, tool: 'codex', movedTo: null });
    const r2 = runCli(['mark', 'important', '--json'], {
      ...e,
      CLAUDE_WT_AGENT: 'codex',
      CODEX_THREAD_ID: CODEX_A,
    });
    assert.equal(r2.status, 0, r2.stderr);
    assert.deepEqual(JSON.parse(r2.stdout), { code: 0, ok: true, sessionId: CODEX_B, agent: 'codex' });
    assert.equal(existsSync(join(stateDir, `${CODEX_B}.mark.json`)), true);

    // Битая запись шины не ломает mark important: откатывается на CODEX_A.
    writeFileSync(join(busDir, 'members', `${CODEX_A}.json`), '{broken');
    const r3 = runCli(['mark', 'important', '--json'], {
      ...e,
      CLAUDE_WT_AGENT: 'codex',
      CODEX_THREAD_ID: CODEX_A,
    });
    assert.equal(r3.status, 0, r3.stderr);
    assert.deepEqual(JSON.parse(r3.stdout), { code: 0, ok: true, sessionId: CODEX_A, agent: 'codex' });
  } finally { w.cleanup(); }
});

test('mark: без вызывающей сессии, с битым id, неизвестным CLAUDE_WT_AGENT или лишним — отказ без файла', () => {
  const { w, file, env: e } = env();
  try {
    const { CLAUDE_CODE_SESSION_ID, ...noCaller } = e;
    const none = runCli(['mark', 'important'], noCaller);
    assert.equal(none.status, 1);
    assert.match(none.stderr, /CLAUDE_CODE_SESSION_ID/);
    for (const extra of [
      { CODEX_THREAD_ID: 'not-a-uuid' },
      { ANTIGRAVITY_CONVERSATION_ID: 'not-a-uuid' },
      { CLAUDE_WT_AGENT: 'agy' },
      { CLAUDE_WT_AGENT: 'codex' },
      { CLAUDE_WT_AGENT: 'gemini' },
    ]) {
      const r = runCli(['mark', 'important'], { ...noCaller, ...extra });
      assert.equal(r.status, 1, JSON.stringify(extra));
    }
    const other = runCli(['mark', 'later'], e);
    assert.equal(other.status, 1);
    assert.match(other.stderr, /unknown command: mark later[\s\S]*usage:/);
    assert.equal(runCli(['mark', 'important', 'deadbeef'], e).status, 1);
    assert.equal(existsSync(file), false);
  } finally { w.cleanup(); }
});
