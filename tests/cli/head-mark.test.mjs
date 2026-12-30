// claude-wt head mark: метка head ~/.ccfzf/heads/<sessionId>.json; вывод — как у head-mark.mjs.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { agyHead, codexHead, legacyWorld, run } from './legacy-world.mjs';

const MARK = ['head', 'mark'];
let e;
beforeEach(() => { e = legacyWorld(); });
afterEach(() => e.cleanup());

test('Codex mark', () => {
  const env = codexHead(e);
  const r = run(MARK, [], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.sessionId, env.CODEX_THREAD_ID);
  assert.equal(r.json.name, 'home-codex');
  assert.equal(r.json.tool, 'codex');
  assert.equal(r.json.cwd, '/p/demo');
  assert.equal(run(MARK, [], env).json.createdAt, r.json.createdAt);
});

test('Codex rejects ambiguous, missing, foreign and gone callers', () => {
  const env = codexHead(e);
  for (const make of [() => ({ ...env, ...e.env }), () => ({ ...env, CODEX_THREAD_ID: 'other' }),
    () => codexHead(e, { tool: 'claude' }), () => codexHead(e, { pidStarted: -1 })]) {
    const candidate = make();
    assert.equal(run(MARK, [], candidate).code, 1);
    assert.ok(!e.exists(`.ccfzf/heads/${candidate.CODEX_THREAD_ID}.json`));
  }
});

test('ребёнок становится head, parent в выводе', () => {
  e.write(`.ccfzf/children/${e.me.sessionId}.json`, { sessionId: e.me.sessionId, head: 'top', headId: 'T' });
  const r = run(MARK, [], e.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.parent, { head: 'top', headId: 'T' });
  assert.ok(e.exists(`.ccfzf/heads/${e.me.sessionId}.json`));
});

test('вывод целиком: ключи старого скрипта, одна строка JSON', () => {
  const r = run(MARK, [], e.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trim().split('\n').length, 1);
  const file = join(e.home, `.ccfzf/heads/${e.me.sessionId}.json`);
  assert.ok(Number.isInteger(r.json.createdAt));
  assert.deepEqual(r.json, { ok: true, marked: true, already: false, file, sessionId: e.me.sessionId, name: 'boss', cwd: '/p/demo', createdAt: r.json.createdAt, parent: null });
  assert.deepEqual(e.read(`.ccfzf/heads/${e.me.sessionId}.json`), { sessionId: e.me.sessionId, name: 'boss', cwd: '/p/demo', createdAt: r.json.createdAt });
  assert.deepEqual(readdirSync(join(e.home, '.ccfzf/heads')), [`${e.me.sessionId}.json`], 'без .tmp');
});

test('повтор: already и прежний createdAt', () => {
  e.mark();
  const r = run(MARK, [], e.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.already, true);
  assert.equal(r.json.createdAt, 1);
});

test('вне сессии Claude Code: отказ JSON, код 1', () => {
  delete e.env.CLAUDE_PID;
  const r = run(MARK, [], e.env);
  assert.equal(r.code, 1);
  assert.equal(r.json.ok, false);
  assert.match(r.json.error, /CLAUDE_CODE_SESSION_ID \/ CLAUDE_PID missing/);
});

test('нет имени в реестре: отказ', () => {
  e.write(`.claude/sessions/${e.me.pid}.json`, { pid: e.me.pid, sessionId: e.me.sessionId });
  const r = run(MARK, [], e.env);
  assert.equal(r.code, 1);
  assert.match(r.json.error, /no registry name/);
  assert.ok(!e.exists(`.ccfzf/heads/${e.me.sessionId}.json`));
});

const AUTOPILOT = ['head', 'autopilot'];
const markFile = () => `.ccfzf/heads/${e.me.sessionId}.json`;

test('autopilot on / off пишет поле в метку, остальное не трогает', () => {
  e.mark();
  const before = e.read(markFile());
  for (const [word, autopilot] of [['on', true], ['off', false]]) {
    const r = run(AUTOPILOT, [word], e.env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(r.json, { ok: true, sessionId: e.me.sessionId, autopilot });
    assert.deepEqual(e.read(markFile()), { ...before, autopilot });
  }
  assert.deepEqual(readdirSync(join(e.home, '.ccfzf/heads')), [`${e.me.sessionId}.json`], 'без .tmp');
});

test('повторный head mark не стирает autopilot', () => {
  e.mark();
  for (const [word, autopilot] of [['on', true], ['off', false]]) {
    run(AUTOPILOT, [word], e.env);
    assert.equal(run(MARK, [], e.env).code, 0);
    assert.equal(e.read(markFile()).autopilot, autopilot);
  }
});

test('autopilot без своей метки: отказ 1 с подсказкой', () => {
  for (const mark of [undefined, { sessionId: 'чужой' }]) {
    if (mark) e.write(markFile(), mark);
    const r = run(AUTOPILOT, ['on'], e.env);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.json.error, /claude-wt head mark/);
    if (mark) assert.deepEqual(e.read(markFile()), mark);
    else assert.ok(!e.exists(markFile()));
  }
});

test('autopilot: другое слово, лишнее слово или без слова - 2', () => {
  e.mark();
  const before = e.read(markFile());
  for (const args of [[], ['yes'], ['on', 'off']]) {
    const r = run(AUTOPILOT, args, e.env);
    assert.equal(r.code, 2, `${args}: ${r.stdout}${r.stderr}`);
    assert.equal(r.json.ok, false);
  }
  assert.deepEqual(e.read(markFile()), before);
});

for (const [label, makeEnv, idOf] of [
  ['codex', () => codexHead(e), (env) => env.CODEX_THREAD_ID],
  ['agy', () => agyHead(e), (env) => env.ANTIGRAVITY_CONVERSATION_ID],
  ['agy (UPPERCASE)', () => {
    const env = agyHead(e);
    env.ANTIGRAVITY_CONVERSATION_ID = env.ANTIGRAVITY_CONVERSATION_ID.toUpperCase();
    return env;
  }, (env) => env.ANTIGRAVITY_CONVERSATION_ID.toLowerCase()],
]) {
  test(`autopilot из ${label}: без метки отказ, с меткой on/off и повторный mark`, () => {
    const env = makeEnv();
    const id = idOf(env);
    const file = `.ccfzf/heads/${id}.json`;

    // Без метки — отказ 1 с подсказкой claude-wt head mark.
    const missing = run(AUTOPILOT, ['on'], env);
    assert.equal(missing.code, 1, missing.stdout + missing.stderr);
    assert.match(missing.json.error, /claude-wt head mark/);
    assert.ok(!e.exists(file));

    // С меткой — on/off пишут autopilot, сохраняют tool и прочие поля, без .tmp.
    assert.equal(run(MARK, [], env).code, 0);
    const before = e.read(file);
    assert.equal(before.tool, label.startsWith('agy') ? 'agy' : 'codex');
    for (const [word, autopilot] of [['on', true], ['off', false]]) {
      const r = run(AUTOPILOT, [word], env);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.deepEqual(r.json, { ok: true, sessionId: id, autopilot });
      assert.deepEqual(e.read(file), { ...before, autopilot });
      assert.deepEqual(readdirSync(join(e.home, '.ccfzf/heads')), [`${id}.json`], 'без .tmp');

      // Повторный head mark сохраняет autopilot.
      assert.equal(run(MARK, [], env).code, 0);
      assert.equal(e.read(file).autopilot, autopilot);
    }
  });
}
