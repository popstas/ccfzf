// Часть 2 из 3: session-close.test.mjs, session-close-codex.test.mjs, session-close-self.test.mjs. Общее - session-close-world.mjs.
import './bus-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  CLOSE, e, proc, codexChild, liveChild, isAlive, busyState, selfProc, watchers, SELF, sleepMs, setState, setReg, selfWorld, logLines, result, selfClose, writeVendorMember, watched,
} from './session-close-world.mjs';
import { agyHead, codexHead, run, runAsync, liveProcess } from './legacy-world.mjs';

test('close codex: занят по хвосту rollout (state.json молчит) - отказ', async () => {
  const c = codexChild();
  e.write(`.codex/sessions/2026/12/19/rollout-2026-12-19T06-00-00-${c.agentId}.jsonl`,
    `${JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } })}\n`);
  const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '5'], { ...e.env, CODEX_HOME: join(e.home, '.codex') });
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.busy, 'busy');
  assert.equal(isAlive(proc.pid), true);
});

test('close codex: имя берётся с шины, после выхода - отметка <member.id>.closed.json', async () => {
  const c = codexChild({ name: 'old-name' }, { name: 'bus-name' });
  busyState(c.agentId, 'review');
  const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '5'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual([r.json.name, r.json.busy], ['bus-name', 'idle']);
  assert.equal(e.exists(`.claude/claude-wt/${c.agentId}.closed.json`), true);
});

test('--self: сразу ответ scheduled, Bash-вызов не ждёт наблюдателя', () => {
  const env = selfWorld();
  const t0 = Date.now();
  const r = run(CLOSE, SELF(), env); // spawnSync с каналами: держи наблюдатель их - вызов висел бы до таймаута
  if (r.json?.watcherPid) watchers.push(r.json.watcherPid);
  assert.equal(r.timedOut, false);
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const { watcherPid, next, ...rest } = r.json; // текст next проверяет session-close-self.test.mjs
  assert.ok(isAlive(watcherPid), 'наблюдатель жив после конца вызова');
  assert.deepEqual(rest, {
    ok: true, sessionId: e.me.sessionId, name: 'boss', pid: selfProc.pid, scheduled: true, waitIdle: 600,
    log: join(e.home, '.ccfzf', 'tmp', `self-close-${e.me.sessionId}.log`),
  });
});

test('--self: пока ход идёт (active, question, review при busy) - сигнала нет; review и idle - SIGINT и уборка', async () => {
  const env = selfWorld();
  e.write(`.ccfzf/prompts/${e.me.sessionId}.md`, 'x');
  const r = await selfClose(env);
  assert.equal(r.code, 0, r.stdout);
  for (const [state, status] of [['active', 'busy'], ['question', 'idle'], ['review', 'busy'], ['unknown', 'idle'], ['review', 'waiting']]) {
    setState(state);
    setReg({ status });
    await sleepMs(700);
    assert.ok(isAlive(selfProc.pid), `${state}/${status}: сигнала нет`);
    assert.equal(logLines(r).find((l) => l.result), undefined, `${state}/${status}`);
  }
  setState('review');
  setReg({ status: 'idle' });
  const last = await result(r);
  assert.equal(last.result, 'closed', JSON.stringify(logLines(r)));
  assert.equal(last.signal, 'SIGINT');
  assert.deepEqual(await selfProc.exited, { code: null, signal: 'SIGINT' });
  const sig = logLines(r).find((l) => l.ev === 'signal');
  assert.equal(sig.state, 'review');
  assert.equal(sig.status, 'idle');
  const mark = e.read(`.claude/claude-wt/${e.me.sessionId}.closed.json`);
  assert.equal(mark.by, e.me.sessionId);
  assert.equal(e.exists(`.ccfzf/prompts/${e.me.sessionId}.md`), false, 'спутники убраны');
});

test('--self: фоновая задача (status shell) после конца хода не держит закрытие', async () => {
  const env = selfWorld({ state: 'idle', status: 'shell' });
  const r = await selfClose(env, ['--wait-idle', '5']);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.waitIdle, 5);
  assert.equal((await result(r)).result, 'closed');
  assert.equal(logLines(r).find((l) => l.ev === 'signal').status, 'shell');
});

test('--self: ход оборвался на секунду короче SETTLE - сигнала нет, отсчёт заново', async () => {
  const env = { ...selfWorld({ state: 'review', status: 'idle' }), CLAUDE_WT_SELF_CLOSE_SETTLE_MS: '3000' };
  const r = await selfClose(env);
  const exitedAt = selfProc.exited.then(() => performance.now());
  let seen = await watched(r, 'review');
  await sleepMs(1000); // столько review идёт до обрыва: без сброса отсчёта сигнал пришёл бы на это раньше
  setState('active'); // Stop-хук с block или письмо шины: ход продолжился
  seen = await watched(r, 'active', seen);
  const again = performance.now();
  setState('review');
  assert.equal((await result(r)).result, 'closed');
  assert.ok((await exitedAt) - again >= 3000, 'review не продержался SETTLE подряд');
});

test('--self: таймаут без конца хода - сигнала нет', async () => {
  const env = selfWorld();
  const r = await selfClose(env, ['--wait-idle', '1']);
  const last = await result(r);
  assert.equal(last.result, 'timeout');
  assert.equal(last.state, 'active');
  assert.ok(isAlive(selfProc.pid));
  assert.equal(e.exists(`.claude/claude-wt/${e.me.sessionId}.closed.json`), false);
});

test('--self: pid не сходится с реестром - отказ сразу или в наблюдателе, сигнала нет', async () => {
  let env = selfWorld();
  setReg({ procStart: '1' });
  let r = await selfClose(env);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /does not match the session registry/);
  assert.equal(r.json.watcherPid, undefined);

  env = selfWorld();
  r = await selfClose(env);
  assert.equal(r.code, 0, r.stdout);
  setReg({ procStart: '1', status: 'idle' });
  setState('review');
  assert.equal((await result(r)).result, 'pid-mismatch');
  assert.ok(isAlive(selfProc.pid));
});

test('--self: сессия вышла сама до сигнала - gone, уборки нет', async () => {
  const env = selfWorld();
  const r = await selfClose(env);
  selfProc.kill();
  await selfProc.exited;
  assert.equal((await result(r)).result, 'gone');
  assert.equal(e.exists(`.claude/claude-wt/${e.me.sessionId}.closed.json`), false);
});

test('--self: живые дети - отказ со списком; --force - закрыться всё равно; мёртвые не считаются', async () => {
  const env = selfWorld();
  const kid = liveProcess();
  try {
    const sid = randomUUID();
    e.write(`.claude/sessions/${kid.pid}.json`, { pid: kid.pid, sessionId: sid, name: 'kid', procStart: kid.procStart });
    e.write(`.ccfzf/children/${sid}.json`, { sessionId: sid, name: 'kid', headId: e.me.sessionId });
    const ghost = randomUUID();
    e.write(`.ccfzf/children/${ghost}.json`, { sessionId: ghost, name: 'gone', headId: e.me.sessionId });
    const other = randomUUID();
    e.write(`.ccfzf/children/${other}.json`, { sessionId: other, name: 'theirs', headId: 'O' });
    const c = codexChild({ headId: e.me.sessionId });
    let r = await selfClose(env);
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.json.why, 'live children: close them first, or --force');
    const byName = (a) => [...a].sort((x, y) => x.name.localeCompare(y.name));
    assert.deepEqual(byName(r.json.children), [
      { name: 'kid', sessionId: sid },
      { name: 'kid-codex', sessionId: c.sid, agent: 'codex' },
    ]);
    assert.equal(r.json.watcherPid, undefined);
    r = await selfClose(env, ['--force']);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.scheduled, true);
    assert.equal(r.json.children.length, 2);
  } finally { kid.kill(); }
});

test('--self: usage - с --session-id, --kill, плохой --wait-idle', () => {
  const env = selfWorld();
  for (const args of [['--session-id', e.me.sessionId], ['--kill'], ['--wait-idle', '0'], ['--wait-idle', 'x']]) {
    const r = run(CLOSE, SELF(...args), env);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.json.why, /^usage: claude-wt session close --self/, args.join(' '));
  }
  assert.ok(isAlive(selfProc.pid));
});

test('--self: без CLAUDE_CODE_SESSION_ID - отказ; конфликт env и неизвестный CLAUDE_WT_AGENT - отказ', () => {
  selfWorld();
  const { CLAUDE_CODE_SESSION_ID, ...bare } = e.env;
  let r = run(CLOSE, SELF(), bare);
  assert.equal(r.code, 1);
  assert.match(r.json.why, /CLAUDE_CODE_SESSION_ID missing/);

  r = run(CLOSE, SELF(), {
    ...bare,
    ANTIGRAVITY_CONVERSATION_ID: randomUUID(),
    CODEX_THREAD_ID: randomUUID(),
  });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /conflicting Codex and Antigravity/);
  assert.equal(r.json.watcherPid, undefined);

  r = run(CLOSE, SELF(), { ...bare, CLAUDE_WT_AGENT: 'gemini' });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /unknown agent: gemini/);
  assert.equal(r.json.watcherPid, undefined);
  assert.ok(isAlive(selfProc.pid));
});

test('--self agy: участник шины (даже с протёкшим CLAUDE_CODE_SESSION_ID) планирует наблюдатель с agent: agy', async () => {
  const env = selfWorld();
  const id = randomUUID();
  writeVendorMember('agy', id, selfProc);
  const r = await selfClose({
    ...env,
    CLAUDE_WT_AGENT: 'agy',
    ANTIGRAVITY_CONVERSATION_ID: id,
    CLAUDE_CODE_SESSION_ID: e.me.sessionId,
  });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const { watcherPid, next, ...rest } = r.json;
  assert.ok(isAlive(watcherPid));
  assert.match(next, /full result .* last message of this turn/);
  assert.deepEqual(rest, {
    ok: true, agent: 'agy', sessionId: id, name: 'agy-self', pid: selfProc.pid,
    scheduled: true, waitIdle: 600,
    log: join(e.home, '.ccfzf', 'tmp', `self-close-${id}.log`),
  });
});

for (const [label, make] of [['agy', agyHead], ['codex', codexHead]]) {
  test(`cross-vendor: ${label} head закрывает своего живого Claude-ребёнка и отказывает на чужого`, async () => {
    const env = make(e);
    const headId = env.ANTIGRAVITY_CONVERSATION_ID ?? env.CODEX_THREAD_ID;
    assert.equal(run(['head', 'mark'], [], env).code, 0);

    // Чужой Claude (принадлежит e.me.sessionId) -> отказ, процесс жив.
    const foreignSid = liveChild();
    const rForeign = await runAsync(CLOSE, ['--session-id', foreignSid, '--wait', '5'], env);
    assert.equal(rForeign.code, 1, rForeign.stdout);
    assert.match(rForeign.json.why, /not your child/);
    assert.equal(isAlive(proc.pid), true);
    proc.kill();

    // Свой Claude-ребёнок -> SIGTERM, спутники удалены, .closed.json записан.
    const mySid = liveChild({ head: `home-${label}`, headId });
    e.write(`.ccfzf/prompts/${mySid}.md`, 'intro');
    e.write(`.ccfzf/prompts/${mySid}.model`, 'opus\n');
    const r = await runAsync(CLOSE, ['--session-id', mySid, '--wait', '5'], env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.closed, true);
    assert.equal(r.json.signal, 'SIGTERM');
    assert.equal(e.exists(`.ccfzf/prompts/${mySid}.md`), false);
    assert.equal(e.exists(`.ccfzf/prompts/${mySid}.model`), false);
    assert.equal(e.exists(`.claude/claude-wt/${mySid}.closed.json`), true);
  });
}
