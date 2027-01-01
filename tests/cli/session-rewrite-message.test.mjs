// claude-wt session rewrite-message: переписать черновик сообщения по указанию фоновым форком сессии. Вместо
// claude - скрипт, который записывает argv, stdin и окружение и отвечает тем, что велел тест. Сам запуск форка
// (cwd, модель, effort, поиск по хвосту) общий с clarify и проверен в session-clarify.test.mjs.
import './bus-guard.mjs';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { legacyWorld } from './legacy-world.mjs';
import { CLI, runCli } from './helpers.mjs';

const FAKE = `#!${process.execPath}
const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(process.env.FAKE_OUT, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin, env: process.env }));
if (process.env.FAKE_HANG) setTimeout(() => {}, 30000);
else {
  process.stdout.write(process.env.FAKE_RESULT);
  process.exitCode = Number(process.env.FAKE_EXIT || 0);
}
`;
const result = (text, over = {}) => JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0.02,
  usage: { cache_read_input_tokens: 1000, cache_creation_input_tokens: 30 }, ...over,
});

let e;
let sid;
let proj;
let out;

beforeEach(() => {
  e = legacyWorld();
  sid = randomUUID();
  proj = join(e.home, 'proj');
  mkdirSync(proj, { recursive: true });
  out = join(e.home, 'fake.json');
  writeFileSync(join(e.home, 'bin', 'claude'), FAKE);
  chmodSync(join(e.home, 'bin', 'claude'), 0o755);
  Object.assign(e.env, { FAKE_OUT: out, FAKE_RESULT: result('Принял.') });
});
afterEach(() => e.cleanup());

const rec = (o) => JSON.stringify(o);
function transcript() {
  e.write(`.claude/projects/${proj.replace(/[^a-zA-Z0-9]/g, '-')}/${sid}.jsonl`, `${[
    rec({ type: 'user', cwd: proj }),
    rec({ type: 'assistant', isSidechain: false, cwd: proj, effort: 'high', message: { model: 'claude-opus-9' } }),
  ].join('\n')}\n`);
}

const BODY = {
  text: 'Договор получил.\n\n**Проверю** сегодня', quote: 'Проверю сегодня', ask: 'мягче и короче',
};

const rewrite = (body = BODY, { vars = {}, args = ['--session-id', sid] } = {}) => new Promise((resolve) => {
  const c = spawn(process.execPath, [CLI, 'session', 'rewrite-message', ...args], { env: { ...e.env, ...vars } });
  let stdout = '';
  let stderr = '';
  c.stdout.on('data', (d) => (stdout += d));
  c.stderr.on('data', (d) => (stderr += d));
  c.stdin.end(typeof body === 'string' ? body : JSON.stringify(body));
  c.on('close', (code) => {
    let json = null;
    try { json = JSON.parse(stdout); } catch {}
    resolve({ code, stdout, stderr, json });
  });
});
const fake = () => JSON.parse(readFileSync(out, 'utf8'));
const outcome = (r) => [r.code, r.json?.error];

test('ответ - одна строка с новым текстом; в промпте весь text, quote и ask', async () => {
  transcript();
  const r = await rewrite();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trimEnd().split('\n').length, 1);
  const { ms, ...rest } = r.json;
  assert.deepEqual(rest, { ok: true, text: 'Принял.', costUsd: 0.02, cacheRead: 1000, cacheWrite: 30 });
  assert.equal(typeof ms, 'number');
  const f = fake();
  for (const part of [BODY.text, BODY.quote, BODY.ask]) assert.ok(f.stdin.includes(part), part);
  assert.equal(f.cwd, proj);
  assert.ok(f.argv.includes('--fork-session'));
  assert.ok(f.argv.includes('--no-session-persistence'));
  // Хуки на форке молчат по той же переменной, что у clarify.
  assert.deepEqual(Object.keys(f.env).filter((k) => k.startsWith('CLAUDE')), ['CLAUDE_WT_CLARIFY']);
  const settings = JSON.parse(f.argv[f.argv.indexOf('--settings') + 1]);
  const hook = spawnSync('sh', ['-c', settings.hooks.PreToolUse[0].hooks[0].command], { input: '{}', encoding: 'utf8' });
  assert.equal(JSON.parse(hook.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('без quote правится весь текст', async () => {
  transcript();
  const r = await rewrite({ text: 'Привет', ask: 'на вы' });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(!fake().stdin.includes('фрагмент'));
});

test('снимается одна внешняя ограда, внутренние остаются', async () => {
  transcript();
  for (const [answer, want] of [
    ['```\nПринял.\n```', 'Принял.'],
    ['```message\nПринял.\n\nЗавтра.\n```\n', 'Принял.\n\nЗавтра.'],
    ['~~~~text\nПринял.\n~~~~', 'Принял.'],
    ['````\nКоманда:\n```\nls\n```\n````', 'Команда:\n```\nls\n```'],
    ['```\na\n```\nи\n```\nb\n```', '```\na\n```\nи\n```\nb\n```'],
    ['Принял.\n```\nls\n```', 'Принял.\n```\nls\n```'],
    ['```\nне закрыта', '```\nне закрыта'],
  ]) {
    const r = await rewrite(BODY, { vars: { FAKE_RESULT: result(answer) } });
    assert.equal(r.json.text, want, JSON.stringify(answer));
  }
});

test('bad-text: пустой ответ и длиннее 4096 знаков', async () => {
  transcript();
  for (const answer of ['', '  \n ', '```\n\n```', 'ы'.repeat(4097)]) {
    const r = await rewrite(BODY, { vars: { FAKE_RESULT: result(answer) } });
    assert.deepEqual(outcome(r), [1, 'bad-text'], JSON.stringify(answer).slice(0, 20));
    assert.ok(r.json.why);
  }
  const r = await rewrite(BODY, { vars: { FAKE_RESULT: result('ы'.repeat(4096)) } });
  assert.equal(r.json.text.length, 4096);
});

test('usage: кривой id, не JSON, нет text или ask, незнакомый флаг - форк не запущен', async () => {
  transcript();
  for (const [body, opts] of [
    [BODY, { args: ['--session-id', 'x'] }], [BODY, { args: [] }], [BODY, { args: ['--session-id', sid, '--force'] }],
    ['не json', {}], [{ ...BODY, text: ' ' }, {}], [{ ...BODY, ask: '' }, {}], [{ text: 'x' }, {}], [{ ...BODY, quote: 7 }, {}],
  ]) {
    const r = await rewrite(body, opts);
    assert.deepEqual(outcome(r), [1, 'usage'], r.stdout);
    assert.equal(r.json.ok, false);
  }
  assert.equal(existsSync(out), false);
});

test('сбои форка - как у clarify: unknown-session, unsupported-agent, failed, timeout', async () => {
  assert.deepEqual(outcome(await rewrite()), [1, 'unknown-session']);
  e.write(`.claude/claude-wt/${sid}.state.json`, { source: 'codex' });
  assert.deepEqual(outcome(await rewrite()), [1, 'unsupported-agent']);
  transcript();
  assert.deepEqual(outcome(await rewrite(BODY, { vars: { FAKE_RESULT: '', FAKE_EXIT: '1' } })), [1, 'failed']);
  const r = await rewrite(BODY, { vars: { FAKE_HANG: '1', SESSION_CLARIFY_TIMEOUT_MS: '1000' } });
  assert.deepEqual(outcome(r), [3, 'timeout']);
});

test('справка называет команду', () => {
  const r = runCli(['session', 'rewrite-message', '--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /session rewrite-message --session-id <id>/);
});
