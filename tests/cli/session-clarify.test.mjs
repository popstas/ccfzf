import './bus-guard.mjs';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { legacyWorld } from './legacy-world.mjs';
import { CLI } from './helpers.mjs';
import { hook as msgHook } from '../../cli/lib/commands/msg-hook.mjs';

// claude-wt session clarify: пояснить вопрос фоновым форком сессии. Вместо claude - скрипт, который
// записывает argv, cwd, stdin и окружение и отвечает тем, что велел тест.

const HOOKS = fileURLToPath(new URL('../../hooks/', import.meta.url));
const FAKE = `#!${process.execPath}
const fs = require('node:fs');
const out = process.env.FAKE_OUT;
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(out, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), stdin, env: process.env }));
if (process.env.FAKE_HANG) {
  const c = require('node:child_process').spawn('sleep', ['30'], { stdio: 'ignore' });
  fs.writeFileSync(out + '.pids', JSON.stringify([process.pid, c.pid]));
  setTimeout(() => {}, 30000);
} else {
  process.stdout.write(process.env.FAKE_RESULT);
  process.exitCode = Number(process.env.FAKE_EXIT || 0);
}
`;
const RESULT = {
  type: 'result', subtype: 'success', is_error: false, result: 'Объяснение', total_cost_usd: 0.02,
  usage: { cache_read_input_tokens: 1000, cache_creation_input_tokens: 30 },
};

let e;
let sid;
let proj;
let out;

beforeEach(() => {
  e = legacyWorld();
  sid = randomUUID();
  proj = join(e.home, 'proj.x');
  mkdirSync(join(proj, 'sub'), { recursive: true });
  out = join(e.home, 'fake.json');
  writeFileSync(join(e.home, 'bin', 'claude'), FAKE);
  chmodSync(join(e.home, 'bin', 'claude'), 0o755);
  Object.assign(e.env, { FAKE_OUT: out, FAKE_RESULT: JSON.stringify(RESULT) });
});
afterEach(() => e.cleanup());

const slug = (p) => p.replace(/[^a-zA-Z0-9]/g, '-');
const rec = (o) => JSON.stringify(o);
const asst = (model, effort, o = {}) => rec({ type: 'assistant', isSidechain: false, cwd: proj, effort, message: { model }, ...o });
function transcript(lines = [rec({ type: 'user', cwd: proj }), asst('claude-opus-9', 'medium')]) {
  e.write(`.claude/projects/${slug(proj)}/${sid}.jsonl`, `${lines.join('\n')}\n`);
}

const BODY = {
  n: 123,
  question: 'Какой вариант выбрать?',
  options: [{ letter: 'a', text: 'первый' }, { letter: 'b', text: 'второй' }],
  ask: "'; rm -rf ~",
  earlier: [{ ask: 'что такое первый', text: 'прошлый ответ' }],
};

function start(env = e.env, body = BODY, args = ['--session-id', sid]) {
  const c = spawn(process.execPath, [CLI, 'session', 'clarify', ...args], { env });
  c.stdin.end(typeof body === 'string' ? body : JSON.stringify(body));
  return c;
}
const clarify = (env, body, args) => new Promise((resolve) => {
  const c = start(env, body, args);
  let stdout = '';
  let stderr = '';
  c.stdout.on('data', (d) => (stdout += d));
  c.stderr.on('data', (d) => (stderr += d));
  c.on('close', (code) => {
    let json = null;
    try { json = JSON.parse(stdout); } catch {}
    resolve({ code, stdout, stderr, json });
  });
});
const fake = () => JSON.parse(readFileSync(out, 'utf8'));
const argOf = (argv, flag) => argv[argv.indexOf(flag) + 1];
const alive = (pid) => {
  try { return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
};
async function until(cond, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) {
    assert.ok(Date.now() - t0 < ms, 'не дождались');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('ответ - одна строка; форк от cwd сессии, модель и effort из транскрипта, а не из настроек', async () => {
  e.write('.claude/settings.json', { model: 'claude-haiku-1', effortLevel: 'low' });
  transcript([
    rec({ type: 'user', cwd: proj }),
    asst('claude-sonnet-1', 'low'),
    asst('claude-opus-9', 'xhigh'),
    asst('claude-haiku-1', 'low', { isSidechain: true }),
    asst('<synthetic>', 'low'),
    rec({ type: 'user', cwd: join(proj, 'sub') }),
  ]);
  const r = await clarify();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trimEnd().split('\n').length, 1);
  const { ms, ...rest } = r.json;
  assert.deepEqual(rest, { ok: true, text: 'Объяснение', costUsd: 0.02, cacheRead: 1000, cacheWrite: 30 });
  assert.equal(typeof ms, 'number');

  const f = fake();
  assert.equal(f.cwd, proj);
  assert.deepEqual(f.argv.slice(0, -1), [
    '-p', '--resume', sid, '--fork-session', '--no-session-persistence', '--model', 'claude-opus-9',
    '--effort', 'xhigh', '--max-turns', '3', '--output-format', 'json', '--settings',
  ]);
  for (const flag of ['--tools', '--disallowedTools', '--allowedTools']) assert.ok(!f.argv.includes(flag), flag);
  assert.equal(f.env.CLAUDE_WT_CLARIFY, '1');
  assert.deepEqual(Object.keys(f.env).filter((k) => k.startsWith('CLAUDE')), ['CLAUDE_WT_CLARIFY']);
  for (const part of ['123', BODY.question, 'первый', 'второй', BODY.ask, 'что такое первый', 'прошлый ответ']) {
    assert.ok(f.stdin.includes(part), part);
  }
});

test('запрет инструментов - хуком PreToolUse из --settings', async () => {
  transcript();
  await clarify();
  const settings = JSON.parse(argOf(fake().argv, '--settings'));
  assert.deepEqual(Object.keys(settings), ['hooks']);
  const [group] = settings.hooks.PreToolUse;
  assert.equal(group.matcher, '*');
  const r = spawnSync('sh', ['-c', group.hooks[0].command], { input: '{"tool_name":"Bash"}', encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout).hookSpecificOutput, {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'clarification only, answer with text',
  });
});

test('пустой ask - «объясни подробнее»; без effort в транскрипте флага нет', async () => {
  transcript([rec({ type: 'user', cwd: proj }), asst('claude-haiku-9', undefined)]);
  const r = await clarify(e.env, { ...BODY, ask: '', earlier: [] });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(!fake().argv.includes('--effort'));
  assert.match(fake().stdin, /объясни подробнее/);
});

test('cwd берётся тот, чей каталог проекта держит транскрипт: сессия сделала cd', async () => {
  transcript([rec({ type: 'user', cwd: proj }), asst('claude-opus-9', 'high', { cwd: join(proj, 'sub') })]);
  const r = await clarify();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(fake().cwd, proj);
});

test('ответ модели дальше первого куска хвоста транскрипта находится', async () => {
  transcript([asst('claude-opus-9', 'high'), rec({ type: 'user', cwd: proj, pad: 'я'.repeat(400000) })]);
  const r = await clarify();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(argOf(fake().argv, '--model'), 'claude-opus-9');
});

test('usage: кривой id, не JSON на входе, нет вопроса', async () => {
  transcript();
  for (const [body, args] of [
    [BODY, ['--session-id', 'x']], [BODY, []], ['не json', undefined], ['null', undefined],
    [{ ...BODY, question: ' ' }, undefined], [{ ...BODY, options: 'ab' }, undefined],
  ]) {
    const r = await clarify(e.env, body, args);
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.json.error, 'usage', r.stdout);
    assert.equal(r.json.ok, false);
  }
  assert.equal(existsSync(out), false);
});

test('unknown-session без транскрипта; codex и agy - unsupported-agent', async () => {
  let r = await clarify();
  assert.deepEqual([r.code, r.json.error], [1, 'unknown-session']);
  for (const source of ['codex', 'agy']) {
    e.write(`.claude/claude-wt/${sid}.state.json`, { source });
    r = await clarify();
    assert.deepEqual([r.code, r.json.error], [1, 'unsupported-agent'], source);
  }
  assert.equal(existsSync(out), false);
});

test('failed: is_error, чужой subtype, не JSON, claude не запустился', async () => {
  transcript();
  for (const [FAKE_RESULT, FAKE_EXIT] of [
    [JSON.stringify({ ...RESULT, is_error: true, result: 'API Error: 500' }), '1'],
    [JSON.stringify({ ...RESULT, subtype: 'error_max_turns', result: undefined }), '1'],
    ['', '1'],
  ]) {
    const r = await clarify({ ...e.env, FAKE_RESULT, FAKE_EXIT });
    assert.deepEqual([r.code, r.json.error], [1, 'failed'], r.stdout);
    assert.ok(r.json.why, r.stdout);
  }
  const r = await clarify({ ...e.env, CLAUDE_BIN: join(e.home, 'нет-такого') });
  assert.deepEqual([r.code, r.json.error], [1, 'failed'], r.stdout);
});

test('empty: пустой result', async () => {
  transcript();
  const r = await clarify({ ...e.env, FAKE_RESULT: JSON.stringify({ ...RESULT, result: '  ' }) });
  assert.deepEqual([r.code, r.json.error], [1, 'empty'], r.stdout);
});

test('длинный text обрезан по символу до 8 КБ с «…»', async () => {
  transcript();
  const r = await clarify({ ...e.env, FAKE_RESULT: JSON.stringify({ ...RESULT, result: `x${'я'.repeat(8000)}` }) });
  assert.equal(r.code, 0);
  assert.ok(Buffer.byteLength(r.json.text) <= 8192);
  assert.ok(Buffer.byteLength(r.json.text) > 8180);
  assert.match(r.json.text, /^xя+…$/);
});

test('timeout: код 3, убиты и форк, и его внук', async () => {
  transcript();
  const r = await clarify({ ...e.env, FAKE_HANG: '1', SESSION_CLARIFY_TIMEOUT_MS: '500' });
  assert.deepEqual([r.code, r.json.error], [3, 'timeout'], r.stdout);
  const pids = JSON.parse(readFileSync(`${out}.pids`, 'utf8'));
  await until(() => !pids.some(alive));
});

test('вызывающий умер (оборвался ssh): форк тоже завершается', async () => {
  transcript();
  // bash не делает exec последней команды из-за `; true`: он - «sshd», родитель claude-wt.
  const sh = spawn('bash', ['-c', '"$0" "$1" session clarify --session-id "$2" <<<"$3"; true', process.execPath, CLI, sid, JSON.stringify(BODY)],
    { env: { ...e.env, FAKE_HANG: '1' }, stdio: 'ignore' });
  await until(() => existsSync(`${out}.pids`));
  const pids = JSON.parse(readFileSync(`${out}.pids`, 'utf8'));
  sh.kill('SIGKILL');
  await until(() => !pids.some(alive));
});

test('SIGTERM самой команде убивает форк', async () => {
  transcript();
  const c = start({ ...e.env, FAKE_HANG: '1' });
  await until(() => existsSync(`${out}.pids`));
  const pids = JSON.parse(readFileSync(`${out}.pids`, 'utf8'));
  c.kill('SIGTERM');
  await until(() => !pids.some(alive));
});

// ---- хуки форка: ни state, ни журнала, ни звонка, ни участника шины

const files = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).sort() : []);
const payload = (event, o = {}) => JSON.stringify({ hook_event_name: event, session_id: sid, cwd: proj, source: 'resume', prompt: 'x', tool_name: 'Bash', ...o });

// Письма и регистрация участника: хук обязан выйти, даже не читая вход (иначе форк с тем же транскриптом мог бы
// забрать письмо или имя родителя).
test('msg hook claude с CLAUDE_WT_CLARIFY=1 не читает вход', async () => {
  mkdirSync(join(e.home, '.ccfzf', 'bus', 'members'), { recursive: true });
  let read = false;
  const readStdin = () => { read = true; return payload('Stop'); };
  const r = await msgHook(['claude'], {}, { ...e.env, CLAUDE_WT_CLARIFY: '1' }, { readStdin });
  assert.deepEqual(r, { code: 0, text: '' });
  assert.equal(read, false);
});

test('хуки с CLAUDE_WT_CLARIFY=1 молчат и ничего не создают', () => {
  const state = join(e.home, '.claude', 'claude-wt');
  const dumped = join(e.home, 'dumped');
  writeFileSync(join(e.home, 'bin', 'ccfzf-fake'), `#!/bin/sh\ntouch '${dumped}'\n`);
  chmodSync(join(e.home, 'bin', 'ccfzf-fake'), 0o755);
  const env = { ...e.env, CLAUDE_WT_CLARIFY: '1', CCFZF_BIN: join(e.home, 'bin', 'ccfzf-fake') };
  const before = files(state);
  const hook = (script, args, event, o) => spawnSync('bash', [join(HOOKS, script), ...args], { env, input: payload(event, o), encoding: 'utf8' });
  for (const [script, args, event] of [
    ['wt-progress.sh', ['start'], 'UserPromptSubmit'],
    ['wt-progress.sh', ['tool-start'], 'PreToolUse'],
    ['wt-progress.sh', ['stop'], 'Stop'],
    ['claude-wt-agent-state.sh', ['session'], 'SessionStart'],
    ['claude-wt-statusline.sh', ['--hook'], 'UserPromptSubmit'],
    ['ccfzf-dump.sh', [], 'SessionStart'],
  ]) {
    const r = hook(script, args, event);
    assert.deepEqual([r.status, r.stdout], [0, ''], `${script} ${event}: ${r.stderr}`);
  }
  assert.deepEqual(files(state), before);
  // Дамп уходит в фон: даём ему время появиться, если бы он запускался.
  spawnSync('sleep', ['0.3']);
  assert.equal(existsSync(dumped), false);
});
