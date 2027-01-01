// claude-wt session find: живая сессия по sessionId или имени, её имя и место окна.
// Вывод и коды — как у find.mjs скилла session-find: 0 найдено, 2 нет, 1 ошибка.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { agyHead, codexHead, legacyWorld, liveProcess, run, runAsync } from './legacy-world.mjs';
import { openBus } from '../../cli/lib/bus/adapters/index.mjs';

const FIND = ['session', 'find'];
const X = '11111111-1111-4111-8111-111111111111';
const Y = '22222222-2222-4222-8222-222222222222';
const agent = (sessionId, name, { cwd = '/p/x', pid = 4242, status = 'idle' } = {}) => ({ pid, cwd, kind: 'interactive', sessionId, name, status });
let e;
beforeEach(() => { e = legacyWorld(); });
afterEach(() => e.cleanup());

test('Codex: find by spawn ID, thread ID or bus name without Claude', () => {
  const env = { ...codexHead(e), CLAUDE_BIN: '/nonexistent/claude' };
  const agentId = env.CODEX_THREAD_ID;
  e.write(`.ccfzf/children/${X}.json`, { sessionId: X, agent: 'codex', agentId });
  e.write('.ccfzf/windows/nb.json', { windows: { [agentId]: { monitor: 2 } } });
  for (const flags of [['--name','home-codex'], ['--session-id', X], ['--session-id', agentId]]) {
    const r = run(FIND, [...flags, '--timeout', '0'], env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.agentId, agentId);
    assert.equal(r.json.sessionId, X);
    assert.equal(r.json.status, 'alive');
    assert.equal(r.json.monitor, 2);
  }
  assert.equal(run(FIND, ['--list'], env).json[0].agentId, agentId);
  codexHead(e, { pidStarted: -1 });
  assert.deepEqual(run(FIND, ['--list'], env).json, []);
});

test('Codex: rename bus member immediately and find by new name', () => {
  const env = codexHead(e);
  const record = { id: env.CODEX_THREAD_ID, name: 'home-codex', cwd: '/p/demo', flags: ['-a','never'], spawnId: X, at: Date.now(), movedFrom: [Y] };
  const file = '.ccfzf/codex-sessions.jsonl';
  e.write(file, JSON.stringify(record) + '\n{"broken":');
  const r = run(['session','rename'], ['--session-id', env.CODEX_THREAD_ID, '--to', 'new-name'], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.titleUpdated, false); // тестовый участник — node без окна Codex
  const last = readFileSync(join(e.home, file), 'utf8').trim().split('\n').at(-1);
  assert.deepEqual(JSON.parse(last), { ...record, name: 'new-name' });
  assert.equal(run(FIND, ['--name','new-name'], env).json.agentId, env.CODEX_THREAD_ID);
});

test('--session-id найден: имя, реестр, место окна', () => {
  e.agents([e.meAgent, agent(X, 'kid')]);
  e.write('.claude/sessions/4242.json', { pid: 4242, sessionId: X, name: 'kid', nameSource: 'rename', formerNames: [{ name: 'old-kid', at: 1 }] });
  e.write('.ccfzf/windows/box-a.json', { host: 'box-a', generated: 100, windows: { [X]: { monitor: 2, zone: 3, slot: 1 } } });
  e.write('.ccfzf/windows/box-b.json', { host: 'box-b', generated: 50, windows: { [X]: { monitor: 9 } } });
  const r = run(FIND, ['--session-id', X], e.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, {
    found: true, sessionId: X, name: 'kid', status: 'idle', kind: 'interactive', cwd: '/p/x', pid: 4242,
    nameSource: 'rename', formerNames: ['old-kid'],
    windowHost: 'box-a', monitor: 2, zone: 3, slot: 1, duplicateName: false,
  });
});

test('место окна: старый файл без monitor/zone/slot — null; файла нет — всё null', () => {
  e.agents([e.meAgent, agent(X, 'kid')]);
  e.write('.ccfzf/windows/box-a.json', { generated: 100, windows: { [X]: { title: 'w', zone: 'x' } } });
  let r = run(FIND, ['--session-id', X], e.env);
  assert.equal(r.code, 0);
  assert.deepEqual([r.json.windowHost, r.json.monitor, r.json.zone, r.json.slot], ['box-a', null, null, null], 'host — из имени файла');
  assert.ok(!('nameSource' in r.json) && !('formerNames' in r.json), 'нет записи реестра — нет и полей');
  e.write('.ccfzf/windows/box-a.json', { host: 'box-a', generated: 100, windows: {} });
  r = run(FIND, ['--session-id', X], e.env);
  assert.deepEqual([r.json.windowHost, r.json.monitor, r.json.zone, r.json.slot], [null, null, null, null]);
});

test('--timeout 0, не найден, записи ребёнка нет: код 2 и подсказка', () => {
  const r = run(FIND, ['--session-id', X, '--timeout', '0'], e.env);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.deepEqual(Object.keys(r.json), ['found', 'sessionId', 'waitedSec', 'childRecord', 'hint']);
  assert.equal(r.json.found, false);
  assert.equal(r.json.waitedSec, 0);
  assert.equal(r.json.childRecord, null);
  assert.match(r.json.hint, /^no launch record in ~\/\.ccfzf\/children/);
});

test('не найден, запись ребёнка есть: childRecord и подсказка про claude-wt-new', () => {
  const rec = { sessionId: X, name: '.kid', head: 'boss', headId: e.me.sessionId, createdAt: 5 };
  e.write(`.ccfzf/children/${X}.json`, rec);
  const r = run(FIND, ['--session-id', X, '--timeout', '0'], e.env);
  assert.equal(r.code, 2);
  assert.deepEqual(r.json.childRecord, rec);
  assert.match(r.json.hint, /^claude-wt-new recorded the launch/);
});

test('ждёт появления сессии до --timeout', async () => {
  const p = runAsync(FIND, ['--session-id', X, '--timeout', '5', '--interval', '0.2'], e.env);
  await new Promise((r) => setTimeout(r, 600));
  e.agents([e.meAgent, agent(X, 'late')]);
  const r = await p;
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.name, 'late');
});

test('срок короче интервала опроса: интервал не досыпается', () => {
  const from = Date.now();
  const r = run(FIND, ['--session-id', X, '--timeout', '0.1', '--interval', '20'], e.env);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.ok(Date.now() - from < 10000, `ждал ${Date.now() - from} мс`);
});

test('--name: одна — объект; тёзки — массив с duplicateName; нет — код 2', () => {
  e.agents([e.meAgent, agent(X, 'kid'), agent(Y, 'twin', { pid: 1 }), agent('33333333-3333-4333-8333-333333333333', 'twin', { pid: 2 })]);
  let r = run(FIND, ['--name', 'kid'], e.env);
  assert.equal(r.code, 0);
  assert.equal(r.json.sessionId, X);
  assert.equal(r.json.duplicateName, false);
  r = run(FIND, ['--name', 'twin'], e.env);
  assert.equal(r.code, 0);
  assert.ok(Array.isArray(r.json));
  assert.equal(r.json.length, 2);
  assert.ok(r.json.every((h) => h.duplicateName === true));
  r = run(FIND, ['--name', 'ghost'], e.env);
  assert.equal(r.code, 2);
  assert.deepEqual(r.json, { found: false, name: 'ghost' });
});

test('--list и --list --cwd', () => {
  e.agents([e.meAgent, agent(X, 'kid', { cwd: '/p/x' }), agent(Y, 'other', { cwd: '/p/y' })]);
  let r = run(FIND, ['--list'], e.env);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.map((s) => s.name), ['boss', 'kid', 'other']);
  assert.deepEqual(Object.keys(r.json[1]), ['name', 'sessionId', 'status', 'kind', 'cwd']);
  r = run(FIND, ['--list', '--cwd', '/p/y'], e.env);
  assert.deepEqual(r.json, [{ name: 'other', sessionId: Y, status: 'idle', kind: 'interactive', cwd: '/p/y' }]);
});

test('без аргументов: usage в stderr, stdout пуст, код 1', () => {
  const r = run(FIND, [], e.env);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /usage: .*--session-id <uuid>/);
});

test('claude agents упал: сообщение в stderr, код 1', () => {
  e.env.FAKE_AGENTS_FILE = join(e.home, 'missing.json');
  const r = run(FIND, ['--list'], e.env);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  // Своё сообщение команды, а не только stderr заглушки и не стек из main.
  assert.match(r.stderr, /^Command failed: \S+ agents --json$/m);
  assert.doesNotMatch(r.stderr, /^claude-wt: /m);
});

test('Codex rename without a launch record keeps the old bus name', () => {
  const env = codexHead(e);
  const r = run(['session','rename'], ['--session-id', env.CODEX_THREAD_ID, '--to', 'lost'], env);
  assert.equal(r.code, 1);
  assert.equal(run(FIND, ['--name','home-codex'], env).json.agentId, env.CODEX_THREAD_ID);
});

test('Claude-сессия из оболочки agy (оба id): find видит и agy шины, и живые Claude, и не падает без claude', () => {
  const agyId = '0a1b2c3d-0000-4000-8000-000000000000';
  const proc = openBus(e.env).procOf(process.pid);
  e.write(`.ccfzf/bus/members/${agyId}.json`, {
    id: agyId, name: 'home-agy', tool: 'agy', cwd: '/p/demo', pid: process.pid, boot: proc.boot, pidStarted: proc.started,
  });
  e.agents([e.meAgent, agent(X, 'kid')]);
  const r = run(FIND, ['--list'], { ...e.env, ANTIGRAVITY_CONVERSATION_ID: agyId });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.map((s) => [s.name, s.kind]), [['home-agy', 'agy'], ['boss', 'interactive'], ['kid', 'interactive']]);
  const noBin = run(FIND, ['--list'], { ...e.env, ANTIGRAVITY_CONVERSATION_ID: agyId, CLAUDE_BIN: '/nonexistent/claude' });
  assert.equal(noBin.code, 0, noBin.stdout + noBin.stderr);
  assert.deepEqual(noBin.json.map((s) => [s.name, s.kind]), [['home-agy', 'agy']]);
});

test('agy и codex head находят живого Claude-ребёнка по --session-id (и через fallback без CLAUDE_BIN)', (t) => {
  const p = liveProcess();
  t.after(() => p.kill());
  e.agents([e.meAgent, agent(X, 'consult', { pid: p.pid })]);
  e.write(`.claude/sessions/${p.pid}.json`, { pid: p.pid, sessionId: X, name: 'consult', cwd: '/p/x', kind: 'interactive', procStart: p.procStart, status: 'idle' });
  for (const env of [agyHead(e), codexHead(e)]) {
    const r = run(FIND, ['--session-id', X, '--timeout', '0'], env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.sessionId, X);
    assert.equal(r.json.name, 'consult');
    const fb = run(FIND, ['--session-id', X, '--timeout', '0'], { ...env, CLAUDE_BIN: '/nonexistent/claude' });
    assert.equal(fb.code, 0, fb.stdout + fb.stderr);
    assert.equal(fb.json.sessionId, X);
    assert.equal(fb.json.name, 'consult');
  }
});

// codex-ребёнок head-сессии Claude: участник шины с процессом теста, в записи ребёнка - spawn-id и agentId.
function vendorKid(spawnId, headId) {
  const agentId = '019abb00-2000-7000-8000-123456789abc';
  const proc = openBus(e.env).procOf(process.pid);
  e.write(`.ccfzf/bus/members/${agentId}.json`, {
    id: agentId, name: 'kid-codex', tool: 'codex', cwd: '/p/demo', pid: process.pid, boot: proc.boot, pidStarted: proc.started,
  });
  e.write(`.ccfzf/children/${spawnId}.json`, { sessionId: spawnId, agent: 'codex', agentId, headId, name: 'kid-codex' });
  return agentId;
}

test('head Claude находит codex-ребёнка по spawn-id, thread-id и в списке', () => {
  const agentId = vendorKid(X, e.me.sessionId);
  for (const id of [X, agentId]) {
    const r = run(FIND, ['--session-id', id, '--timeout', '0'], e.env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual([r.json.sessionId, r.json.agentId, r.json.kind, r.json.name], [X, agentId, 'codex', 'kid-codex']);
  }
  const list = run(FIND, ['--list'], e.env);
  assert.deepEqual(list.json.map((s) => [s.name, s.kind]), [['boss', 'interactive'], ['kid-codex', 'codex']]);
});

test('шину не прочитать: head Claude всё равно видит сессии Claude', () => {
  e.write('.ccfzf/bus/members', 'не каталог');
  const r = run(FIND, ['--list'], e.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.map((s) => s.name), ['boss']);
});
