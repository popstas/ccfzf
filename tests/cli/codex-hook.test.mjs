import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fakeBus, fakeProc, gate, journalLines } from './bus-fake.mjs';
import { codex, claimCodexMail } from '../../cli/lib/bus/adapters/codex.mjs';
import { register } from '../../cli/lib/bus/members.mjs';
import { send } from '../../cli/lib/bus/core.mjs';
import { preview } from '../../cli/lib/bus/codex-hook.mjs';
import { peek } from '../../cli/lib/bus/mailbox.mjs';
import { renderLetter } from '../../cli/lib/bus/render.mjs';
import { hook } from '../../cli/lib/commands/msg-hook.mjs';

const id = 'bbbbbb02-0000';
const event = (hook_event_name, turn_id = 'turn1') => ({ hook_event_name, session_id: id, turn_id });
const submit = event('UserPromptSubmit');
const post = event('PostToolUse');
const stop = event('Stop');

async function setup(t) {
  const { bus, procs, calls, cleanup } = fakeBus();
  t.after(cleanup);
  bus.env.CLAUDE_WT_AGENT = 'codex';
  bus.adapters.codex = { ...codex, deliver: bus.adapters.fake.deliver };
  const join = async (pid) => {
    const proc = fakeProc(pid, { comm: 'codex', argv: ['codex', '--no-daemon'] });
    procs.set(pid, proc);
    return (await register(bus, { id, proc, tool: 'codex', reason: pid === 20 ? 'startup' : 'resume' })).member;
  };
  procs.set(10, fakeProc(10));
  const { member: from } = await register(bus, { id: 'aaaaaa01-0000', name: 'x', proc: procs.get(10), tool: 'fake', reason: 'startup' });
  const member = await join(20);
  const mail = (body) => send(bus, { from, to: [id], body });
  const run = async (input, writeMail) => {
    const r = await hook(['codex'], {}, bus.env, { bus, startPid: 20, readStdin: () => JSON.stringify(input), writeMail });
    return JSON.parse(r.text || '{}');
  };
  return { bus, member, calls, join, mail, run };
}

test('две выдачи делят одну очередь, Stop переходит в простой только без писем', async (t) => {
  const { bus, member, mail, calls } = await setup(t);
  await claimCodexMail(bus, member, submit);
  const a = await mail('а');
  const aTime = bus.now();
  bus.now = () => aTime + 1;
  const b = await mail('б');
  assert.equal(a.results[0].status, 'stored');
  assert.equal(calls.length, 0);
  const start = gate();
  const both = [post, post].map(async (e) => { await start.opened; return claimCodexMail(bus, member, e); });
  start.open();
  const receivedIds = (await Promise.all(both)).flatMap(r => r.letters.map(l => l.id));
  assert.deepEqual(receivedIds, [a.id, b.id]);
  await mail('в');
  assert.equal((await claimCodexMail(bus, member, stop)).idle, false);
  assert.equal((await claimCodexMail(bus, member, stop)).idle, true);
  assert.deepEqual((await claimCodexMail(bus, member, post)).letters, []);
});

test('до подключения и после resume работает push, старый процесс не получает писем', async (t) => {
  const { bus, member, mail, join, calls } = await setup(t);
  await mail('legacy');
  await claimCodexMail(bus, member, submit);
  const next = await join(21);
  await mail('legacy2');
  assert.equal(calls.length, 2);
  await claimCodexMail(bus, next, submit);
  const a = await mail('новое');
  assert.deepEqual((await claimCodexMail(bus, member, post)).letters, []);
  assert.deepEqual((await claimCodexMail(bus, next, post)).letters.map(l => l.id), [a.id]);
});

test('msg hook codex: полное письмо, короткое превью, поздний Stop, сбой вывода', async (t) => {
  const { bus, run, mail } = await setup(t);
  await run(submit);
  await mail('\r\nПривет\nмир');
  const full = renderLetter(peek(bus, id).letters[0]);
  assert.deepEqual(await run(event('Stop', 'old')), {});
  await run(post, () => { throw Error('EPIPE'); });
  assert.equal(peek(bus, id).letters.length, 1);
  assert.deepEqual(await run(post), {
    hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: full }, systemMessage: 'x → Привет',
  });
  await mail('следующее');
  const reason = renderLetter(peek(bus, id).letters[0]);
  assert.deepEqual(await run(stop), { decision: 'block', reason });
  assert.deepEqual(await run(stop), {});
  await mail('простой');
  const context = renderLetter(peek(bus, id).letters[0]);
  assert.deepEqual(await run(event('UserPromptSubmit', 'turn2')), {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context },
  });
});

test('превью без заголовков, переносов и оборванных символов', () => {
  assert.equal(preview('x', '\r\nПривет\nмир'), 'x → Привет');
  assert.match(preview('x', 'а'.repeat(200)), /^x → а{1,75}…$/);
  assert.match(preview('x', '界'.repeat(100)), /^x → 界{1,37}…$/);
});

test('поздний сигнал не меняет ручной ход и не забирает следующее письмо', async (t) => {
  const { bus, run, mail } = await setup(t);
  await run(submit);
  await mail('для ручного хода');
  const late = {
    ...event('UserPromptSubmit', 'late'),
    prompt: '[claude-wt wake 11111111-2222-4333-8444-555555555555]',
  };
  assert.deepEqual(await run(late), { decision: 'block', reason: 'Stale wake token' });
  assert.deepEqual(await run(event('Stop', 'late')), {});
  const full = renderLetter(peek(bus, id).letters[0]);
  assert.equal((await run(post)).hookSpecificOutput.additionalContext, full);
});

test('холодный старт CLI доходит до адаптера даже при тихом выходе хука', (t) => {
  const { bus, cleanup } = fakeBus();
  t.after(cleanup);
  const cli = fileURLToPath(new URL('../../cli/claude-wt.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'msg', 'hook', 'codex'], {
    env: { ...bus.env, HOME: bus.dir, CLAUDE_WT_CODEX_RETRY: '{' },
    stdio: 'ignore', timeout: 10000,
  });
  assert.equal(result.status, 0);
  assert.ok(journalLines(bus).some(e => e.ev === 'hook-failed' && e.error === 'bad retry input'));
});
