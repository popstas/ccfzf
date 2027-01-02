// Журнал решений шины (`up`/`answer`) для agy, codex и кросс-вендорных пар.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { register } from '../../cli/lib/bus/members.mjs';
import { send } from '../../cli/lib/bus/core.mjs';
import { ADAPTERS } from '../../cli/lib/bus/adapters/index.mjs';
import { fakeBus, fakeProc, T0 } from './bus-fake.mjs';

const { claude, agy, codex } = ADAPTERS;

const HEAD = '11111111-1111-4111-8111-111111111111';
const COORD_SPAWN = '22222222-2222-4222-8222-222222222222';
const COORD_AGENT = '33333333-3333-4333-8333-333333333333';
const EXEC_SPAWN = '44444444-4444-4444-8444-444444444444';
const EXEC_AGENT = '55555555-5555-4555-8555-555555555555';

const QUESTIONS = [
  'Нужны решения:',
  '',
  '**1.** Какой формат выбрать?',
  '- a) JSON (рекомендую)',
  '- b) YAML',
  '',
  '**2.** Мержить PR? (ок)',
  '- a) Да (рекомендую)',
  '- b) Нет',
].join('\n');

function writeJsonFile(file, data) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(data));
}

function readRows(env) {
  const log = join(env.HOME, '.ccfzf', 'decisions', 'decisions.jsonl');
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

test('bus-up и bus-answer: кросс-вендорная пара agy-coord <-> claude-head и codex-executor <-> agy-coord', async (t) => {
  const w = fakeBus();
  t.after(w.cleanup);
  const { bus, procs } = w;
  bus.adapters = { claude, agy, codex };

  const pHead = fakeProc(201, { comm: 'claude' });
  const pCoord = fakeProc(202, { comm: 'agy', argv: ['agy'] });
  const pExec = fakeProc(203, { comm: 'codex', argv: ['codex', '--no-daemon'] });
  procs.set(201, pHead);
  procs.set(202, pCoord);
  procs.set(203, pExec);

  writeJsonFile(join(bus.env.HOME, '.ccfzf', 'heads', `${HEAD}.json`), { sessionId: HEAD, name: 'my-head' });
  writeJsonFile(join(bus.env.HOME, '.ccfzf', 'children', `${COORD_SPAWN}.json`), {
    sessionId: COORD_SPAWN, headId: HEAD, agent: 'agy', agentId: COORD_AGENT, name: 'co-parity',
  });
  writeJsonFile(join(bus.env.HOME, '.ccfzf', 'children', `${EXEC_SPAWN}.json`), {
    sessionId: EXEC_SPAWN, headId: COORD_AGENT, agent: 'codex', agentId: EXEC_AGENT, name: 'impl-1',
  });

  await register(bus, { id: HEAD, tool: 'claude', name: 'my-head', cwd: '/tmp/proj', proc: pHead, reason: 'startup', at: T0 });
  await register(bus, { id: COORD_AGENT, tool: 'agy', name: 'co-parity', cwd: '/tmp/proj', proc: pCoord, reason: 'startup', at: T0 });
  await register(bus, { id: EXEC_AGENT, tool: 'codex', name: 'impl-1', cwd: '/tmp/proj', proc: pExec, reason: 'startup', at: T0 });

  // 1) codex-executor отправляет вопросы agy-coord -> строка up (by: executor, headId: COORD_AGENT, rootHead: HEAD)
  await send(bus, { from: { id: EXEC_AGENT, tool: 'codex' }, to: [COORD_AGENT], body: QUESTIONS });
  let rows = readRows(bus.env);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'up');
  assert.equal(rows[0].sessionId, EXEC_AGENT);
  assert.equal(rows[0].headId, COORD_AGENT);
  assert.equal(rows[0].rootHead, HEAD);
  assert.equal(rows[0].to, COORD_AGENT);
  assert.equal(rows[0].by, 'executor');
  assert.equal(rows[0].n, 1);
  assert.equal(rows[0].ok, 1);

  // 2) agy-coord отвечает codex-executor -> строка answer (by: coord, sessionId: COORD_AGENT, headId: HEAD, childId: EXEC_AGENT)
  await send(bus, { from: { id: COORD_AGENT, tool: 'agy' }, to: [EXEC_AGENT], body: 'Принято: 1b, 2a.' });
  rows = readRows(bus.env);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].kind, 'answer');
  assert.equal(rows[1].sessionId, COORD_AGENT);
  assert.equal(rows[1].headId, HEAD);
  assert.equal(rows[1].rootHead, HEAD);
  assert.equal(rows[1].by, 'coord');
  assert.equal(rows[1].childId, EXEC_AGENT);
  assert.equal(rows[1].n, 1);
  assert.equal(rows[1].ok, 1);
  assert.equal(rows[1].answers.find((a) => a.n === 1).kind, 'diverge');

  // 3) agy-coord задаёт вопрос claude-head -> строка up (by: coord, headId: HEAD)
  await send(bus, { from: { id: COORD_AGENT, tool: 'agy' }, to: [HEAD], body: QUESTIONS });
  // claude-head отвечает agy-coord -> строка answer (by: head, sessionId: HEAD, childId: COORD_AGENT)
  await send(bus, { from: { id: HEAD, tool: 'claude' }, to: [COORD_AGENT], body: '1a 2a' });
  rows = readRows(bus.env);
  assert.equal(rows.length, 4);
  assert.equal(rows[2].kind, 'up');
  assert.equal(rows[2].by, 'coord');
  assert.equal(rows[2].headId, HEAD);
  assert.equal(rows[3].kind, 'answer');
  assert.equal(rows[3].by, 'head');
  assert.equal(rows[3].childId, COORD_AGENT);
});

test('префильтр пропускает все формы вопросов, которые разбирает choices.py', async (t) => {
  const w = fakeBus();
  t.after(w.cleanup);
  const { bus, procs } = w;
  bus.adapters = { claude, agy };
  const pHead = fakeProc(221, { comm: 'claude' });
  const pCoord = fakeProc(222, { comm: 'agy', argv: ['agy'] });
  procs.set(221, pHead);
  procs.set(222, pCoord);
  writeJsonFile(join(bus.env.HOME, '.ccfzf', 'children', `${COORD_SPAWN}.json`), {
    sessionId: COORD_SPAWN, headId: HEAD, agent: 'agy', agentId: COORD_AGENT, name: 'co-forms',
  });
  await register(bus, { id: HEAD, tool: 'claude', name: 'head', cwd: '/tmp', proc: pHead, reason: 'startup', at: T0 });
  await register(bus, { id: COORD_AGENT, tool: 'agy', name: 'co-forms', cwd: '/tmp', proc: pCoord, reason: 'startup', at: T0 });

  const forms = [
    '**1.** Мержить 1?\n(a) Да\n(b) Нет',
    '+ 1\\. Мержить 2?\n+ a) Да\n+ b) Нет',
    '1. Мержить 3? a) да b) нет',
    'Мержить 4?\n1a) Да\n1b) Нет',
    '## 1) Мержить 5?\n__a)__ Да\n__b)__ Нет',
  ];
  for (const [i, body] of forms.entries()) {
    await send(bus, { from: { id: COORD_AGENT, tool: 'agy' }, to: [HEAD], body });
    assert.equal(readRows(bus.env).length, i + 1, body);
  }
});

test('обычное письмо без вопросов не пишет в decisions.jsonl и fail-open при пустом CCFZF_DECISIONS_LOG', async (t) => {
  const w = fakeBus();
  t.after(w.cleanup);
  const { bus, procs } = w;
  bus.adapters = { claude, agy };
  const pHead = fakeProc(211, { comm: 'claude' });
  const pCoord = fakeProc(212, { comm: 'agy', argv: ['agy'] });
  procs.set(211, pHead);
  procs.set(212, pCoord);

  writeJsonFile(join(bus.env.HOME, '.ccfzf', 'children', `${COORD_SPAWN}.json`), {
    sessionId: COORD_SPAWN, headId: HEAD, agent: 'agy', agentId: COORD_AGENT, name: 'co-quiet',
  });
  await register(bus, { id: HEAD, tool: 'claude', name: 'head', cwd: '/tmp', proc: pHead, reason: 'startup', at: T0 });
  await register(bus, { id: COORD_AGENT, tool: 'agy', name: 'co-quiet', cwd: '/tmp', proc: pCoord, reason: 'startup', at: T0 });

  await send(bus, { from: { id: COORD_AGENT, tool: 'agy' }, to: [HEAD], body: 'Готово, всё зелёное.' });
  assert.deepEqual(readRows(bus.env), []);

  bus.env.CCFZF_DECISIONS_LOG = '';
  await send(bus, { from: { id: COORD_AGENT, tool: 'agy' }, to: [HEAD], body: QUESTIONS });
  assert.deepEqual(readRows(bus.env), []);
});
