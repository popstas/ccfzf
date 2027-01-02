// Общие отметки внешней почты шины (`<id>.mail.json` / `<id>.mailin`) для claude, agy и codex.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { register } from '../../cli/lib/bus/members.mjs';
import { send } from '../../cli/lib/bus/core.mjs';
import { ADAPTERS } from '../../cli/lib/bus/adapters/index.mjs';
import { markExternalMail } from '../../cli/lib/bus/mail-marks.mjs';
import { fakeBus, fakeProc, T0 } from './bus-fake.mjs';

const { agy, codex, claude } = ADAPTERS;

const HEAD = '11111111-1111-4111-8111-111111111111';
const COORD_SPAWN = '22222222-2222-4222-8222-222222222222';
const COORD_AGENT = '33333333-3333-4333-8333-333333333333';
const EXEC_SPAWN = '44444444-4444-4444-8444-444444444444';
const EXEC_AGENT = '55555555-5555-4555-8555-555555555555';
const PEER = '66666666-6666-4666-8666-666666666666';

function writeChild(env, rec) {
  const dir = join(env.HOME, '.ccfzf', 'children');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${rec.sessionId}.json`), JSON.stringify(rec));
}

function stateFile(env, id, suffix) {
  return join(env.HOME, '.claude', 'claude-wt', `${id}${suffix}`);
}

test('внешнее письмо agy/codex пишет .mail.json при send и .mailin при выдаче в хуке', async (t) => {
  const w = fakeBus();
  t.after(w.cleanup);
  const { bus, procs } = w;
  bus.adapters = { agy, codex, claude };
  const pPeer = fakeProc(101, { comm: 'claude' });
  const pAgy = fakeProc(102, { comm: 'agy', argv: ['agy'] });
  const pCodex = fakeProc(103, { comm: 'codex', argv: ['codex', '--no-daemon'] });
  procs.set(101, pPeer);
  procs.set(102, pAgy);
  procs.set(103, pCodex);

  await register(bus, { id: PEER, tool: 'claude', name: 'peer', cwd: '/tmp', proc: pPeer, reason: 'startup', at: T0 });
  await register(bus, { id: COORD_AGENT, tool: 'agy', name: 'agy-me', cwd: '/tmp', proc: pAgy, reason: 'startup', at: T0 });
  await register(bus, { id: EXEC_AGENT, tool: 'codex', name: 'codex-me', cwd: '/tmp', proc: pCodex, reason: 'startup', at: T0 });

  // 1) Отправка внешнего письма на agy -> .mail.json создан сразу на send (даже до wake)
  bus.now = () => T0 + 5000;
  await send(bus, { from: { id: PEER, tool: 'claude' }, to: [COORD_AGENT], body: 'Внешний вопрос' });
  const agyMail = stateFile(bus.env, COORD_AGENT, '.mail.json');
  assert.ok(existsSync(agyMail), '.mail.json должен появиться на send');
  assert.deepEqual(JSON.parse(readFileSync(agyMail, 'utf8')), { at: Math.floor((T0 + 5000) / 1000) });
  assert.ok(!existsSync(stateFile(bus.env, COORD_AGENT, '.mailin')), 'до выдачи .mailin нет');

  // Выдача через agy.hook (PreInvocation) создаёт .mailin
  bus.env.CLAUDE_WT_AGENT = 'agy';
  const rAgy = await agy.hook(bus, {
    event: { hookEventName: 'PreInvocation', conversationId: COORD_AGENT, cwd: '/tmp' },
    proc: pAgy,
    at: T0 + 6000,
  });
  assert.equal(rAgy.code, 0);
  assert.ok(rAgy.stdout.includes('Внешний вопрос'));
  assert.ok(existsSync(stateFile(bus.env, COORD_AGENT, '.mailin')), 'после take agy должен создать .mailin');

  // 2) Отправка внешнего письма на codex -> .mail.json на send, .mailin при claim в codex.hook
  bus.env.CLAUDE_WT_AGENT = 'codex';
  // Запускаем ход t1, чтобы mail-hooks знал активный turn и send оставил письмо в ящике для PostToolUse
  await codex.hook(bus, {
    event: { hook_event_name: 'UserPromptSubmit', session_id: EXEC_AGENT, turn_id: 't1', prompt: 'привет' },
    proc: pCodex,
    at: T0 + 8000,
  });
  bus.now = () => T0 + 9000;
  await send(bus, { from: { id: PEER, tool: 'claude' }, to: [EXEC_AGENT], body: 'Письмо в codex' });
  const codexMail = stateFile(bus.env, EXEC_AGENT, '.mail.json');
  assert.ok(existsSync(codexMail), 'codex .mail.json должен появиться на send');
  assert.deepEqual(JSON.parse(readFileSync(codexMail, 'utf8')), { at: Math.floor((T0 + 9000) / 1000) });
  assert.ok(!existsSync(stateFile(bus.env, EXEC_AGENT, '.mailin')));

  const rCodex = await codex.hook(bus, {
    event: { hook_event_name: 'PostToolUse', session_id: EXEC_AGENT, turn_id: 't1' },
    proc: pCodex,
    at: T0 + 10000,
  });
  assert.equal(rCodex.code, 0);
  assert.ok(rCodex.stdout.includes('Письмо в codex'));
  assert.ok(existsSync(stateFile(bus.env, EXEC_AGENT, '.mailin')), 'после выдачи codex должен создать .mailin');
});

test('3-уровневая цепочка head -> coord (agy) -> executor (codex) по agentId не считается внешним письмом', async (t) => {
  const w = fakeBus();
  t.after(w.cleanup);
  const { bus } = w;
  writeChild(bus.env, { sessionId: COORD_SPAWN, headId: HEAD, agent: 'agy', agentId: COORD_AGENT, name: 'co-x' });
  writeChild(bus.env, { sessionId: EXEC_SPAWN, headId: COORD_AGENT, agent: 'codex', agentId: EXEC_AGENT, name: 'impl' });

  // Внук (codex, agentId) -> head
  markExternalMail(HEAD, [{ from: { id: EXEC_AGENT, tool: 'codex', name: 'impl' }, body: 'отчёт внука', ts: T0 }], bus.env, true);
  assert.ok(!existsSync(stateFile(bus.env, HEAD, '.mail.json')));
  assert.ok(!existsSync(stateFile(bus.env, HEAD, '.mailin')));

  // Ребёнок (agy coord, agentId) -> head
  markExternalMail(HEAD, [{ from: { id: COORD_AGENT, tool: 'agy', name: 'co-x' }, body: 'отчёт coord', ts: T0 }], bus.env, true);
  assert.ok(!existsSync(stateFile(bus.env, HEAD, '.mail.json')));

  // head -> внук (codex, agentId)
  markExternalMail(EXEC_AGENT, [{ from: { id: HEAD, tool: 'claude', name: 'head' }, body: 'указание', ts: T0 }], bus.env, true);
  assert.ok(!existsSync(stateFile(bus.env, EXEC_AGENT, '.mail.json')));
  assert.ok(!existsSync(stateFile(bus.env, EXEC_AGENT, '.mailin')));

  // Внук -> coord
  markExternalMail(COORD_AGENT, [{ from: { id: EXEC_AGENT, tool: 'codex', name: 'impl' }, body: 'вопрос', ts: T0 }], bus.env, true);
  assert.ok(!existsSync(stateFile(bus.env, COORD_AGENT, '.mail.json')));

  // Посторонний peer -> head (внешнее!)
  markExternalMail(HEAD, [{ from: { id: PEER, tool: 'agy', name: 'peer' }, body: 'привет', ts: T0 + 2000 }], bus.env, true);
  assert.deepEqual(JSON.parse(readFileSync(stateFile(bus.env, HEAD, '.mail.json'), 'utf8')), { at: Math.floor((T0 + 2000) / 1000) });
  assert.ok(existsSync(stateFile(bus.env, HEAD, '.mailin')));

  // Монотонность: более старое ts не откатывает .mail.json
  markExternalMail(HEAD, [{ from: { id: PEER, tool: 'agy', name: 'peer' }, body: 'старое', ts: T0 }], bus.env, false);
  assert.deepEqual(JSON.parse(readFileSync(stateFile(bus.env, HEAD, '.mail.json'), 'utf8')), { at: Math.floor((T0 + 2000) / 1000) });
});
