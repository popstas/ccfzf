import test from 'node:test';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fakeBus, fakeProc, gate, journalLines, soon } from './bus-fake.mjs';
import { codex, claimCodexMail } from '../../cli/lib/bus/adapters/codex.mjs';
import { RETRY_PAUSES_MS } from '../../cli/lib/bus/adapters/common.mjs';
import { register } from '../../cli/lib/bus/members.mjs';
import { memberFile, writeJson } from '../../cli/lib/bus/store.mjs';
import { deliver, send } from '../../cli/lib/bus/core.mjs';
import { fit, preview, saveHookState, sweepHookMail } from '../../cli/lib/bus/codex-hook.mjs';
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
  const retries = [];
  t.after(cleanup);
  bus.env.CLAUDE_WT_AGENT = 'codex';
  const pending = [];
  bus.adapters.codex = { ...codex, deliverLater: (b, box) => { pending.push(deliver(b, { id: box })); return true; }, deliver: bus.adapters.fake.deliver, spawnRetry: (args, env) => retries.push({ args, env }) };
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
  const sweep = async () => { const n = await sweepHookMail(bus); await Promise.all(pending); return n; };
  return { bus, member, calls, join, mail, run, retries, sweep };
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

for (const damage of ['JSON', 'generation', 'turn', 'idle', 'wake', 'EISDIR']) {
  test('ошибка mail-hooks сохраняет письмо до восстановления: ' + damage, async (t) => {
    const { bus, mail, calls, run } = await setup(t);
    await run(submit);
    const path = join(bus.dir, 'mail-hooks', id + '.json');
    const original = readFileSync(path, 'utf8');
    if (damage === 'EISDIR') {
      rmSync(path);
      mkdirSync(path);
    } else {
      const broken = { ...JSON.parse(original), [damage]: null };
      writeFileSync(path, damage === 'JSON' ? '{' : JSON.stringify(broken));
    }
    const letter = await mail('повтор');
    assert.equal(letter.results[0].status, 'stored');
    assert.equal(calls.length, 0);
    assert.deepEqual(await run(submit), {});
    assert.deepEqual(peek(bus, id).letters.map(l => l.id), [letter.id]);
    if (damage === 'EISDIR') rmSync(path, { recursive: true });
    writeFileSync(path, original);
    assert.ok((await run(post)).hookSpecificOutput.additionalContext.includes(letter.id));
    assert.deepEqual(peek(bus, id).letters, []);
  });
}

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

test('письма head в контексте и Stop сохраняют пометку отправителя', async (t) => {
  const { bus, run, mail } = await setup(t);
  bus.env.CCFZF_CHILDREN_DIR = bus.dir;
  writeFileSync(join(bus.dir, id + '.json'), JSON.stringify({ sessionId: id, headId: 'aaaaaa01-0000' }));
  await run(submit);
  for (const input of [post, stop]) {
    await mail('письмо');
    const full = renderLetter(peek(bus, id).letters[0], { fromHead: true });
    const output = await run(input);
    assert.equal(output.reason ?? output.hookSpecificOutput.additionalContext, full);
  }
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

const wake = (prompt, turn) => ({ ...event('UserPromptSubmit', turn), prompt });

async function idle(t) {
  const w = await setup(t);
  await w.run(submit);
  await w.run(stop);
  const retry = async (index = 0) => {
    const { args, env } = w.retries[index];
    assert.deepEqual(args, ['msg', 'hook', 'codex']);
    await codex.hook({ ...w.bus, env }, {}, { sleep: async () => {} });
  };
  return { ...w, retry };
}

test('обход не перехватывает повторы при постоянном отказе queue: попытки кончаются', async (t) => {
  const { bus, member, mail, retries, sweep } = await idle(t);
  let now = bus.now();
  bus.now = () => now;
  let calls = 0;
  // Отказ по таймауту: сама попытка тоже съедает минуту резервации.
  bus.adapters.codex.deliver = async () => { calls += 1; now += 60000; return { ok: false, reason: 'codex queue timed out' }; };
  await mail('не доходит');
  // Обход - под конец каждой паузы. Перехваченная цепочка бесконечна, отсюда предел цикла.
  let swept = 0;
  const sleep = async (ms) => {
    now += ms - 1;
    swept += await sweep();
    now += 1;
  };
  for (let i = 0; i < retries.length && i < 3 * RETRY_PAUSES_MS.length; i++) {
    await codex.hook({ ...bus, env: retries[i].env }, {}, { sleep });
  }
  assert.equal(swept, 0);
  assert.equal(calls, RETRY_PAUSES_MS.length + 1);
  assert.ok(codex.hookState(bus, member).failed);
});

test('ошибка чтения ящика до выдачи Stop не оставляет окно занятым', async (t) => {
  const { bus, member, run, mail, calls } = await setup(t);
  await run(submit);
  const letter = await mail('после восстановления');
  const box = join(bus.dir, 'mail', id);
  renameSync(box, box + '.saved');
  writeFileSync(box, '');
  await assert.rejects(claimCodexMail(bus, member, stop, assert.fail), { code: 'ENOTDIR' });
  rmSync(box);
  renameSync(box + '.saved', box);
  assert.equal(calls.length, 0);
  assert.deepEqual(peek(bus, id).letters.map(l => l.id), [letter.id]);
  await deliver(bus, member);
  assert.equal(calls.length, 1);
  const result = await run(wake(calls[0].text, 'retry'));
  assert.ok(result.hookSpecificOutput.additionalContext.includes(letter.id));
});

test('сбой Stop не завершает одноимённый ход нового поколения', async (t) => {
  const { bus, member, run, mail, calls } = await setup(t);
  await run(submit);
  const letter = await mail('новому поколению');
  await assert.rejects(claimCodexMail(bus, member, stop, () => {
    const next = { ...member, bellGeneration: codex.mailGeneration(member) + 1 };
    writeJson(memberFile(bus, id), next, { fsync: true });
    saveHookState(bus, next, { turn: stop.turn_id, idle: false });
    throw new Error('EPIPE');
  }), /EPIPE/);
  assert.equal(calls.length, 0);
  const result = await run(post);
  assert.ok(result.hookSpecificOutput.additionalContext.includes(letter.id));
});

test('EPIPE на Stop будит окно и оставляет письмо до принятия wake', async (t) => {
  const { bus, run, mail, calls } = await setup(t);
  await run(submit);
  const letter = await mail('после сбоя');
  assert.deepEqual(await run(stop, () => { throw new Error('EPIPE'); }), {});
  assert.deepEqual(peek(bus, id).letters.map(l => l.id), [letter.id]);
  assert.deepEqual(journalLines(bus).filter(e => e.ev === 'hand'), []);
  assert.equal(calls.length, 1);
  const result = await run(wake(calls[0].text, 'retry'));
  assert.ok(result.hookSpecificOutput.additionalContext.includes(letter.id));
  assert.deepEqual(peek(bus, id).letters, []);
});

test('EPIPE старого Stop не завершает новый ход', async (t) => {
  const { bus, member, run, mail, calls } = await setup(t);
  await run(submit);
  const letter = await mail('новому ходу');
  await run(stop, () => {
    saveHookState(bus, member, { turn: 'new', idle: false });
    throw new Error('EPIPE');
  });
  assert.equal(calls.length, 0);
  assert.deepEqual(peek(bus, id).letters.map(l => l.id), [letter.id]);
  const result = await run(event('PostToolUse', 'new'));
  assert.ok(result.hookSpecificOutput.additionalContext.includes(letter.id));
});

test('одна queue на пачку, успех queue не подтверждает письма', async (t) => {
  const { bus, mail, calls, run, retry } = await idle(t);
  const a = await mail('тело а');
  const now = bus.now();
  bus.now = () => now + 1;
  const b = await mail('тело б');
  assert.equal(calls.length, 1);
  const token = calls[0].text;
  assert.match(token, /^\[claude-wt wake [a-f0-9-]{36}\]$/);
  assert.deepEqual([a, b].map(r => r.results[0].status), ['stored', 'stored']);
  assert.deepEqual(journalLines(bus).filter(e => e.ev === 'hand'), []);
  assert.deepEqual(peek(bus, id).letters.map(l => l.id), [a.id, b.id]);
  const context = (await run(wake(token, 'wake'))).hookSpecificOutput.additionalContext;
  assert.deepEqual([...context.matchAll(/\[claude-wt mail ([^\]]+)\]/g)].map(m => m[1]), [a.id, b.id]);
  assert.deepEqual(await run(wake(token, 'duplicate')), { decision: 'block', reason: 'Stale wake token' });
  await retry();
  assert.equal(calls.length, 1);
});

test('queue отпускает обе блокировки, ввод человека опережает сигнал', async (t) => {
  const { bus, mail, run, retry } = await idle(t);
  const started = gate(), finish = gate();
  bus.adapters.codex.deliver = async (_, token) => {
    started.open(token);
    await finish.opened;
    return { ok: true };
  };
  const sending = mail('ручной');
  try {
    const token = await soon(started.opened);
    assert.equal((await soon(mail('ещё'))).results[0].status, 'stored');
    const result = await soon(run(wake('MANUAL', 'manual')));
    assert.match(result.hookSpecificOutput.additionalContext, /ручной/);
    assert.equal((await run(wake(token, 'late'))).decision, 'block');
  } finally { finish.open(); }
  assert.equal((await sending).results[0].status, 'handed');
  await retry();
  assert.deepEqual(peek(bus, id).letters, []);
});

for (const reason of ['cannot run codex: ENOENT', 'codex queue timed out', null]) {
  test('повтор без подтверждения хука: ' + (reason ?? 'queue приняла сигнал'), async (t) => {
    const { bus, mail, retry, run } = await idle(t);
    const calls = [];
    bus.adapters.codex.deliver = async (_, token) => {
      calls.push(token);
      if (calls.length === 1) return reason ? { ok: false, reason } : { ok: true };
      return { ok: true };
    };
    const a = await mail('повтор');
    assert.equal(a.results[0].status, 'stored');
    assert.equal(calls.length, 1);
    await retry();
    assert.notEqual(calls[0], calls[1]);
    assert.equal((await run(wake(calls[0], 'late'))).decision, 'block');
    assert.deepEqual(peek(bus, id).letters.map(l => l.id), [a.id]);
    assert.match((await run(wake(calls[1], 'ok'))).hookSpecificOutput.additionalContext, /повтор/);
    assert.deepEqual(peek(bus, id).letters, []);
    await retry(1);
    assert.equal(calls.length, 2);
  });
}

test('после resume повтор не будит нового получателя', async (t) => {
  const { bus, mail, join, calls, retry } = await idle(t);
  const a = await mail('ожидает');
  await join(21);
  await retry();
  assert.equal(calls.length, 1);
  assert.deepEqual(peek(bus, id).letters.map(l => l.id), [a.id]);
});

test('ошибка вывода хука оставляет резерв для повтора', async (t) => {
  const { bus, calls, mail, run, retry } = await idle(t);
  const a = await mail('ещё раз');
  await run(wake(calls[0].text, 'broken'), () => { throw Error('EPIPE'); });
  await retry();
  assert.equal(calls.length, 2);
  assert.deepEqual(peek(bus, id).letters.map(l => l.id), [a.id]);
  assert.match((await run(wake(calls[1].text, 'ok'))).hookSpecificOutput.additionalContext, /ещё раз/);
});

test('последний сигнал остаётся действительным до конца ожидания', async (t) => {
  const { RETRY_PAUSES_MS } = await import('../../cli/lib/bus/adapters/common.mjs');
  const { calls, mail, retry, run } = await idle(t);
  await mail('последнее');
  for (let i = 0; i < RETRY_PAUSES_MS.length; i++) await retry(i);
  assert.equal(calls.length, RETRY_PAUSES_MS.length + 1);
  assert.match((await run(wake(calls.at(-1).text, 'last'))).hookSpecificOutput.additionalContext, /последнее/);
});

test('помеченное пробуждение активирует mute по точному тексту только на принятом ходе', async (t) => {
  const { bus, calls, mail, run } = await idle(t);
  const requests = [];
  bus.adapters.codex.syncWakeMute = request => requests.push(request);
  const a = await mail('сигнал');
  const attempt = '11111111-2222-4333-8444-555555555555';
  const prompt = calls[0].text + '\n[claude-wt bell-mail ' + attempt + ']';
  await run(wake(prompt, 'accepted'));
  await run(wake(prompt, 'late'));
  const { createHash } = await import('node:crypto');
  assert.deepEqual(requests, [{
    operation: 'activate', sessionId: id, turnId: 'accepted', letterId: a.id,
    attemptId: attempt, promptHash: createHash('sha256').update(prompt).digest('hex'),
  }]);
});

test('поздний токен в прежнем процессе после resume блокируется без ответа', async (t) => {
  const { calls, mail, join, run } = await idle(t);
  await mail('до resume');
  await join(21);
  assert.deepEqual(await run(wake(calls[0].text, 'late')), { decision: 'block', reason: 'Stale wake token' });
});

test('повтор не теряется при временной ошибке members', async (t) => {
  const { bus, calls, mail, retry, retries } = await idle(t);
  await mail('подождёт');
  const { withLock } = await import('../../cli/lib/bus/store.mjs');
  retries[0].env.CCFZF_BUS_LOCK_WAIT_MS = '30';
  await withLock(bus, 'members', () => retry());
  assert.equal(calls.length, 1);
  assert.equal(retries.length, 2);
  await retry(1);
  assert.equal(calls.length, 2);
});

test('адаптер queue передаёт только токен, повторная сверка отсекает уже принятый сигнал', async (t) => {
  const { writeFileSync, readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { bus, member, mail, run } = await idle(t);
  const proc = bus.procOf(member.pid);
  proc.exe = join(bus.dir, 'queue-stub');
  const log = join(bus.dir, 'queue.jsonl');
  writeFileSync(proc.exe, `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`, { mode: 0o700 });
  bus.adapters.codex.deliver = codex.deliver;
  const a = await mail('секретное тело');
  assert.equal(a.results[0].status, 'stored');
  const [letter] = peek(bus, id).letters;
  const args = JSON.parse(readFileSync(log, 'utf8'));
  const token = args.at(-1);
  assert.deepEqual(args.slice(0, -1), ['queue', '--thread', id, '--message']);
  assert.match(token, /^\[claude-wt wake [a-f0-9-]{36}\]$/);
  await run(wake('MANUAL', 'manual'));
  const result = await codex.deliver(member, token, { env: bus.env, bus, proc, letter, token });
  assert.equal(result.ok, false);
  assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), args);
});

// Stop не приходит при Esc и лимите, а таймаут диспетчера убивает хук. Конец хода тогда виден только в rollout.
function rollout(bus, events) {
  bus.env.CODEX_HOME = join(bus.dir, 'codex-home');
  const day = join(bus.env.CODEX_HOME, 'sessions', '2026', '12', '31');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, `rollout-2026-12-31T00-00-00-${id}.jsonl`), events
    .map(([type, turn_id, at = 0]) => JSON.stringify({ timestamp: new Date(at).toISOString(), type: 'event_msg', payload: { type, turn_id } }) + '\n').join(''));
}
const wakes = (calls) => calls.filter(c => JSON.stringify(c).includes('claude-wt wake')).length;

for (const end of ['turn_aborted', 'task_complete']) {
  test('ход кончился без Stop: письмо будит окно по rollout, ' + end, async (t) => {
    const { bus, member, mail, calls, sweep } = await setup(t);
    await claimCodexMail(bus, member, submit);
    rollout(bus, [['task_started', 'turn1']]);
    const a = await mail('во время хода');
    assert.equal(wakes(calls), 0);
    assert.equal(await sweep(), 0);
    rollout(bus, [['task_started', 'turn1'], [end, 'turn1']]);
    assert.equal(await sweep(), 1);
    assert.equal(wakes(calls), 1);
    assert.equal(await sweep(), 0);
    const { wake } = codex.hookState(bus, member);
    const got = await claimCodexMail(bus, member, { ...event('UserPromptSubmit', 'turn2'), prompt: wake.token });
    assert.deepEqual(got.letters.map(l => l.id), [a.id]);
  });
}

test('rollout отстал от хука нового хода: окно остаётся занятым', async (t) => {
  const { bus, member, mail, calls, sweep } = await setup(t);
  await claimCodexMail(bus, member, event('UserPromptSubmit', 'turn2'));
  rollout(bus, [['task_started', 'turn1'], ['task_complete', 'turn1']]);
  await mail('рано');
  assert.equal(await sweep(), 0);
  assert.equal(wakes(calls), 0);
  rollout(bus, [['task_started', 'turn2'], ['turn_aborted', 'turn2'], ['task_started', 'turn3']]);
  assert.equal(await sweep(), 0);
});

test('обход не повторяет исчерпанное пробуждение, новое письмо будит снова', async (t) => {
  const { bus, member, mail, calls, retries, sweep } = await setup(t);
  await claimCodexMail(bus, member, submit);
  await claimCodexMail(bus, member, stop);
  await mail('а');
  const input = JSON.parse(retries.at(-1).env.CLAUDE_WT_CODEX_RETRY);
  bus.env.CLAUDE_WT_CODEX_RETRY = JSON.stringify({ ...input, attempt: RETRY_PAUSES_MS.length });
  await codex.hook(bus, {}, { sleep: async () => {} });
  delete bus.env.CLAUDE_WT_CODEX_RETRY;
  assert.equal(wakes(calls), 1);
  assert.equal(await sweep(), 0);
  rollout(bus, [['task_complete', 'turn2', Date.now() + 1000]]);
  assert.equal(await sweep(), 1);
  assert.equal(wakes(calls), 2);
});

test('принятый сигнал ждёт в очереди codex без замены, потраченный впустую заменяется', async (t) => {
  const { bus, mail, calls, retry, sweep } = await idle(t);
  rollout(bus, [['turn_aborted', 'turn1']]);
  await mail('после Esc');
  const later = bus.now() + 100000;
  bus.now = () => later;
  await retry();
  assert.equal(await sweep(), 0);
  await mail('ещё одно, пока очередь стоит');
  assert.equal(wakes(calls), 1);
  rollout(bus, [['task_started', 'x', Date.now()], ['task_complete', 'x', Date.now() + 1000]]);
  assert.equal(await sweep(), 1);
  assert.equal(wakes(calls), 2);
});

test('большое письмо не режется в Stop, пачка в контексте ограничена', async (t) => {
  const { bus, mail, calls, run, sweep } = await setup(t);
  await run(submit);
  const big = await mail('я'.repeat(20000));
  const now = bus.now();
  bus.now = () => now + 1;
  const second = await mail('хвост');
  assert.deepEqual(await run(stop), {});
  assert.equal(wakes(calls), 1);
  const first = (await run(wake(calls.at(-1).text, 'w'))).hookSpecificOutput.additionalContext;
  assert.ok(first.includes(big.id) && first.includes('я'.repeat(20000)) && !first.includes(second.id));
  assert.ok((await run(event('Stop', 'w'))).reason.includes(second.id));
  assert.deepEqual(peek(bus, id).letters, []);
});

test('битое состояние не переживает resume', async (t) => {
  const { bus, member, mail, join: rejoin, calls, sweep } = await setup(t);
  await claimCodexMail(bus, member, submit);
  writeFileSync(join(bus.dir, 'mail-hooks', id + '.json'), '{');
  await rejoin(21);
  await mail('дошло');
  assert.equal(calls.length, 1);
});

test('начало длинного хода дальше хвоста rollout: ход идёт, сигнал не заменяется', async (t) => {
  const { bus, mail, calls, sweep } = await idle(t);
  await mail('ждёт');
  rollout(bus, [['task_started', 'turn2', Date.now()]]);
  const day = join(bus.env.CODEX_HOME, 'sessions', '2026', '12', '31');
  appendFileSync(join(day, `rollout-2026-12-31T00-00-00-${id}.jsonl`), (JSON.stringify({ type: 'x', payload: 'y'.repeat(1000) }) + '\n').repeat(600));
  const later = bus.now() + 100000;
  bus.now = () => later;
  assert.equal(await sweep(), 0);
  assert.equal(wakes(calls), 1);
});

// fit зовётся под замками delivery и members: участники и записи детей читаются раз на пачку.
test('fit: число чтений не растёт с числом писем', () => {
  const reads = (count) => {
    let n = 0;
    const bus = { dir: '/nonexistent', adapters: {}, get env() { n += 1; return { HOME: '/nonexistent' }; } };
    const letters = Array.from({ length: count }, (_, i) => ({ id: `l${i}`, from: { id: 'x', name: 'n' }, body: 'hi' }));
    assert.equal(fit(bus, { id }, letters, 'PostToolUse').length, count);
    return n;
  };
  assert.equal(reads(32), reads(1));
});
