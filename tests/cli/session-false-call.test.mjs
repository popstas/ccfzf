import './bus-guard.mjs';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { codexHead, legacyWorld } from './legacy-world.mjs';
import { CLI } from './helpers.mjs';

// claude-wt session false-call: пикер по Shift+Q складывает ложный вызов в ~/.ccfzf/stats/false-calls.jsonl.

let e;
let sid;
beforeEach(() => {
  sid = randomUUID();
  e = legacyWorld({ name: 'kb-head', sessionId: sid });
});
afterEach(() => e.cleanup());

const log = () => join(e.home, '.ccfzf', 'stats', 'false-calls.jsonl');
const rows = () => readFileSync(log(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const TEXT = 'Отчёт: "всё" готово.\n\tОжидаю сборку \\ head.';

function call(body = { kind: 'review', text: TEXT }, { id = sid, env = e.env, args = ['--session-id', id] } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, 'session', 'false-call', ...args], { env });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    c.stdin.end(typeof body === 'string' ? body : JSON.stringify(body));
    c.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* не JSON */ }
      resolve({ code, stdout, stderr, json });
    });
  });
}

test('строка со всеми полями, текст целиком', async () => {
  e.write(`.claude/claude-wt/${sid}.state.json`, { sessionId: sid, cwd: e.home, turnFrom: 'notice' });
  e.write(`.claude/claude-wt/${sid}.wait.json`, { sessionId: sid, kind: 'external' });
  e.write(`.claude/claude-wt/${sid}.attention.json`, { at: 100, choice: 'read', p: { read: 0.7 }, quiet: false });
  const r = await call();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, { ok: true });
  const [{ at, ...row }] = rows();
  assert.ok(Math.abs(Date.now() - Date.parse(at)) < 60000, at);
  assert.deepEqual(row, {
    sid, name: 'kb-head', project: e.home.split('/').pop(), cwd: e.home, role: 'plain', kind: 'review', text: TEXT,
    turnFrom: 'notice', wait: 'external', attention: { at: 100, choice: 'read', p: { read: 0.7 }, quiet: false },
  });
  assert.equal(statSync(log()).mode & 0o777, 0o600);
});

test('роль: child по записи ребёнка, head по метке и по детям', async () => {
  e.write(`.ccfzf/children/${sid}.json`, { sessionId: sid, headId: randomUUID() });
  await call({ kind: 'none', text: 'a' });
  e.mark();
  await call({ kind: 'none', text: 'b' });
  assert.deepEqual(rows().map((r) => r.role), ['child', 'head']);
});

test('повтор того же text - duplicate и одна строка; другой text - вторая; одновременные два - одна', async () => {
  assert.deepEqual((await call()).json, { ok: true });
  assert.deepEqual((await call()).json, { ok: true, duplicate: true });
  assert.equal(rows().length, 1);
  assert.deepEqual((await call({ kind: 'choices', text: 'другой' })).json, { ok: true });
  assert.equal(rows().length, 2);
  const both = await Promise.all([call({ kind: 'dialog', text: 'x' }), call({ kind: 'dialog', text: 'x' })]);
  assert.deepEqual(both.map((r) => Boolean(r.json.duplicate)).sort(), [false, true]);
  assert.equal(rows().length, 3);
});

test('нет state.json (codex): запись есть, turnFrom и attention null, cwd из шины', async () => {
  const env = codexHead(e);
  const r = await call(undefined, { id: env.CODEX_THREAD_ID, env });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const [row] = rows();
  assert.deepEqual([row.name, row.cwd, row.project, row.turnFrom, row.wait, row.attention], ['home-codex', '/p/demo', 'demo', null, null, null]);
});

test('пустой text, чужой kind, длинный text, не UUID - usage, файла нет', async () => {
  for (const [body, opts] of [
    [{ kind: 'review', text: '  ' }], [{ kind: 'review' }], [{ kind: 'other', text: 'x' }], ['не json'],
    [{ kind: 'review', text: 'я'.repeat(32769) }], [undefined, { id: 'abc' }], [undefined, { args: [] }],
    [undefined, { args: ['--session-id', sid, '--force'] }],
  ]) {
    const r = await call(body, opts);
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.json.error, 'usage', r.stdout);
  }
  assert.equal(existsSync(log()), false);
});

test('файл недоступен на запись - ok:false, error failed', async () => {
  mkdirSync(log(), { recursive: true });
  const r = await call();
  assert.equal(r.code, 1, r.stdout);
  assert.deepEqual([r.json.ok, r.json.error], [false, 'failed'], r.stdout);
});
