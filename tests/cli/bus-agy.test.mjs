// Адаптер шины agy: matchProcess, session, liveName, хуки SessionStart/PreInvocation/Stop,
// доставка через PTY-сокет (push) без потерь и дублей, fail-open protojson в msg hook.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import * as msg from '../../cli/lib/commands/msg.mjs';
import * as msgHook from '../../cli/lib/commands/msg-hook.mjs';
import {
  agy, WAKE_TRIGGER, wakeSocketPath, writeAnnotationTitle,
} from '../../cli/lib/bus/adapters/agy.mjs';
import { ADAPTERS } from '../../cli/lib/bus/adapters/index.mjs';
import { send } from '../../cli/lib/bus/core.mjs';
import { getMember, register, visibleName } from '../../cli/lib/bus/members.mjs';
import { letterIds, put as putLetter, take } from '../../cli/lib/bus/mailbox.mjs';
import { UNKNOWN_SESSION } from '../../cli/lib/bus/identity.mjs';
import { tempDir } from './bus-guard.mjs';
import {
  fakeBus, fakeProc, journalLines, T0,
} from './bus-fake.mjs';

const SENDER = 'aaaaaaaa-0000-4000-8000-000000000001';
const AGY_ID = '11111111-2222-4333-8444-555555555555';
const ROOT_ID = '99999999-2222-4333-8444-555555555555';
const SPAWN_ID = '22222222-3333-4444-8555-666666666666';
const AGY_PID = 50;
const HOOK_PID = 51;

function agyProc(pid = AGY_PID, argv = ['agy'], over = {}) {
  return fakeProc(pid, {
    comm: 'agy',
    argv,
    exe: '/usr/local/bin/agy',
    ppid: 5,
    started: 1000 + pid,
    ...over,
  });
}

function makeWorld(t, envOver = {}) {
  const f = fakeBus();
  t.after(f.cleanup);
  const root = tempDir('agy-bus-world-');
  const stateDir = join(root, 'state');
  const agyDir = join(root, 'agy');
  const childrenDir = join(root, 'children');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(agyDir, 'annotations'), { recursive: true });
  mkdirSync(childrenDir, { recursive: true });

  const { bus, procs } = f;
  bus.adapters = { ...bus.adapters, agy };
  bus.env = {
    ...bus.env,
    CLAUDE_WT_STATE_DIR: stateDir,
    CCFZF_AGY_DIR: agyDir,
    CCFZF_CHILDREN_DIR: childrenDir,
    CLAUDE_WT_AGENT: 'agy',
    CLAUDE_WT_AGENT_NAME: 'co-test',
    ANTIGRAVITY_CONVERSATION_ID: AGY_ID,
    ANTIGRAVITY_ROOT_CONVERSATION_ID: AGY_ID,
    CCFZF_AGY_DELIVER_ACK_MS: '800',
    ...envOver,
  };
  let now = T0;
  bus.now = () => { now += 1; return now; };

  procs.set(1, fakeProc(1, { comm: 'systemd', ppid: 0 }));
  procs.set(5, fakeProc(5, { comm: 'bash', ppid: 1 }));
  procs.set(10, fakeProc(10, { comm: 'fake', ppid: 5 }));
  procs.set(AGY_PID, agyProc(AGY_PID));
  procs.set(HOOK_PID, fakeProc(HOOK_PID, { comm: 'node', ppid: AGY_PID }));

  return {
    bus, procs, root, stateDir, agyDir, childrenDir,
  };
}

function startMockSocket(t, sockPath, handler) {
  mkdirSync(join(sockPath, '..'), { recursive: true });
  try { unlinkSync(sockPath); } catch { /* нет файла */ }
  const received = [];
  const server = net.createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      const line = buf.slice(0, idx);
      const req = JSON.parse(line);
      received.push(req);
      Promise.resolve(handler(req)).then((resp) => {
        conn.end(`${JSON.stringify(resp)}\n`);
      });
    });
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(sockPath, () => {
      t.after(() => {
        server.close();
        try { unlinkSync(sockPath); } catch { /* нет файла */ }
      });
      resolve({ server, received });
    });
  });
}

test('agy зарегистрирован в ADAPTERS', () => {
  assert.equal(ADAPTERS.agy, agy);
  assert.equal(agy.tool, 'agy');
  assert.equal(agy.wake, 'push');
  assert.equal(agy.deadlines, false);
  assert.equal(agy.nativePeer, null);
  assert.equal(agy.joinsByCommand, false);
});

test('agy.matchProcess отличает интерактивные окна от подкоманд, print-режима и чужих процессов', () => {
  assert.equal(agy.matchProcess(agyProc(50, ['agy'])), 'interactive');
  assert.equal(agy.matchProcess(agyProc(50, ['agy', '-r', AGY_ID])), 'interactive');
  assert.equal(agy.matchProcess(agyProc(50, ['agy', '--mode', 'auto', '-i', 'hello'])), 'interactive');
  assert.equal(agy.matchProcess(agyProc(50, ['agy', '--model', 'gemini-4-neon-high'])), 'interactive');

  assert.equal(agy.matchProcess(agyProc(50, ['agy', '-p', 'hi'])), 'other');
  assert.equal(agy.matchProcess(agyProc(50, ['agy', '--print', 'hi'])), 'other');
  assert.equal(agy.matchProcess(agyProc(50, ['agy', 'models'])), 'other');
  assert.equal(agy.matchProcess(agyProc(50, ['agy', 'conversations', 'list'])), 'other');
  assert.equal(agy.matchProcess(agyProc(50, ['agy', 'acp'])), 'other');

  assert.equal(agy.matchProcess(fakeProc(50, { comm: 'codex', argv: ['codex'] })), null);
});

test('agy.session читает ANTIGRAVITY_CONVERSATION_ID или возвращает UNKNOWN_SESSION', () => {
  assert.deepEqual(
    agy.session({ env: { ANTIGRAVITY_CONVERSATION_ID: AGY_ID } }),
    { id: AGY_ID, name: null, cwd: null },
  );
  assert.deepEqual(agy.session({ env: {} }), { error: UNKNOWN_SESSION });
  assert.deepEqual(agy.session({ env: { ANTIGRAVITY_CONVERSATION_ID: 'not-a-uuid' } }), { error: UNKNOWN_SESSION });
});

test('SessionStart: игнорирует без CLAUDE_WT_AGENT=agy и субагентов', async (t) => {
  const w1 = makeWorld(t, { CLAUDE_WT_AGENT: '' });
  const r1 = await msg.hook(['agy'], {}, w1.bus.env, {
    bus: w1.bus,
    startPid: HOOK_PID,
    readStdin: () => JSON.stringify({ hookEventName: 'SessionStart', conversationId: AGY_ID, cwd: '/work' }),
  });
  assert.equal(r1.code, 0);
  assert.equal(r1.text, '{}');
  assert.equal(getMember(w1.bus, AGY_ID), null);

  const w2 = makeWorld(t, { ANTIGRAVITY_ROOT_CONVERSATION_ID: ROOT_ID });
  const r2 = await msg.hook(['agy'], {}, w2.bus.env, {
    bus: w2.bus,
    startPid: HOOK_PID,
    readStdin: () => JSON.stringify({ hookEventName: 'SessionStart', conversationId: AGY_ID, cwd: '/work' }),
  });
  assert.equal(r2.code, 0);
  assert.equal(r2.text, '{}');
  assert.equal(getMember(w2.bus, AGY_ID), null);
});

test('SessionStart: регистрирует в шине, линкует spawnId и пишет title в .pbtxt без перезаписи существующего', async (t) => {
  const w = makeWorld(t, { CLAUDE_WT_SPAWN_ID: SPAWN_ID });
  const childFile = join(w.childrenDir, `${SPAWN_ID}.json`);
  writeFileSync(childFile, JSON.stringify({ sessionId: SPAWN_ID, headId: SENDER, agent: 'agy' }));

  const r = await msg.hook(['agy'], {}, w.bus.env, {
    bus: w.bus,
    startPid: HOOK_PID,
    readStdin: () => JSON.stringify({ hookEventName: 'SessionStart', conversationId: AGY_ID, cwd: '/work/repo' }),
  });
  assert.equal(r.code, 0);
  assert.equal(r.text, '{}');

  const m = getMember(w.bus, AGY_ID);
  assert.equal(m?.tool, 'agy');
  assert.equal(m?.name, 'co-test');
  assert.equal(m?.cwd, '/work/repo');

  assert.equal(m.spawnId, SPAWN_ID);
  const linked = JSON.parse(readFileSync(childFile, 'utf8'));
  assert.equal(linked.agentId, AGY_ID);

  const pbtxtPath = join(w.agyDir, 'annotations', `${AGY_ID}.pbtxt`);
  assert.ok(existsSync(pbtxtPath));
  assert.match(readFileSync(pbtxtPath, 'utf8'), /title:\s*"co-test"/);

  // Повторный SessionStart с другим именем не перезаписывает уже заданный title в .pbtxt.
  writeAnnotationTitle(w.agyDir, AGY_ID, 'manual-rename', { onlyIfMissing: false });
  assert.equal(visibleName(w.bus, m), 'manual-rename');

  await msg.hook(['agy'], {}, { ...w.bus.env, CLAUDE_WT_AGENT_NAME: 'other-name' }, {
    bus: { ...w.bus, env: { ...w.bus.env, CLAUDE_WT_AGENT_NAME: 'other-name' } },
    startPid: HOOK_PID,
    readStdin: () => JSON.stringify({ hookEventName: 'SessionStart', conversationId: AGY_ID, cwd: '/work/repo' }),
  });
  assert.match(readFileSync(pbtxtPath, 'utf8'), /title:\s*"manual-rename"/);
  assert.equal(agy.liveName(m, w.bus.env), 'manual-rename');
});

test('writeAnnotationTitle: `$` в названии не трактуется строкой замены', (t) => {
  const w = makeWorld(t);
  const file = join(w.agyDir, 'annotations', `${AGY_ID}.pbtxt`);
  writeAnnotationTitle(w.agyDir, AGY_ID, 'старое');
  writeAnnotationTitle(w.agyDir, AGY_ID, 'цена $& и $$ и $1');
  assert.equal(readFileSync(file, 'utf8'), 'title: "цена $& и $$ и $1"\n');
});

test('PreInvocation: дорегистрирует при resume, инжектит письма ровно один раз и пишет hand ok', async (t) => {
  const w = makeWorld(t);
  await register(w.bus, {
    id: SENDER, tool: 'fake', name: 'head', cwd: '/work', proc: w.procs.get(10), reason: 'join', at: T0,
  });

  // Имитация resume без SessionStart: сначала регистрируем на лету на PreInvocation.
  const r0 = await msg.hook(['agy'], {}, w.bus.env, {
    bus: w.bus,
    startPid: HOOK_PID,
    readStdin: () => JSON.stringify({
      hookEventName: 'PreInvocation', conversationId: AGY_ID, cwd: '/work', invocationNum: 0,
    }),
  });
  assert.equal(r0.code, 0);
  assert.equal(r0.text, '{}');
  assert.equal(getMember(w.bus, AGY_ID)?.tool, 'agy');

  // Кладём два письма в ящик agy.
  await putLetter(w.bus, {
    id: 'msg-000001',
    from: { id: SENDER, tool: 'fake', name: 'head' },
    to: AGY_ID,
    ts: 0,
    body: 'Первое письмо',
  });
  await putLetter(w.bus, {
    id: 'msg-000002',
    from: { id: SENDER, tool: 'fake', name: 'head' },
    to: AGY_ID,
    ts: 0,
    body: 'Второе письмо',
  });

  writeFileSync(join(w.bus.env.CCFZF_CHILDREN_DIR, 'spawn-1.json'), JSON.stringify({ sessionId: 'spawn-1', agentId: AGY_ID, headId: SENDER }));

  const r1 = await msg.hook(['agy'], {}, w.bus.env, {
    bus: w.bus,
    startPid: HOOK_PID,
    readStdin: () => JSON.stringify({
      hookEventName: 'PreInvocation', conversationId: AGY_ID, cwd: '/work', invocationNum: 1,
    }),
  });
  assert.equal(r1.code, 0);
  const parsed = JSON.parse(r1.text);
  assert.equal(parsed.injectSteps.length, 1);
  const sysMsg = parsed.injectSteps[0].systemMessage.systemMessage;
  assert.match(sysMsg, /Первое письмо/);
  assert.match(sysMsg, /Второе письмо/);
  assert.equal(sysMsg.match(/\), your head$/gm)?.length, 2);
  assert.deepEqual(letterIds(w.bus, AGY_ID), []);

  const hands = journalLines(w.bus).filter((l) => l.ev === 'hand' && l.to === AGY_ID && l.result === 'ok');
  assert.equal(hands.length, 2);

  // Повторный PreInvocation в том же ходе: ноль дублей.
  const r2 = await msg.hook(['agy'], {}, w.bus.env, {
    bus: w.bus,
    startPid: HOOK_PID,
    readStdin: () => JSON.stringify({
      hookEventName: 'PreInvocation', conversationId: AGY_ID, cwd: '/work', invocationNum: 2,
    }),
  });
  assert.equal(r2.text, '{}');
});

test('Stop: при непустом ящике возвращает decision continue, а при continuationActive=true молчит', async (t) => {
  const w = makeWorld(t);
  await register(w.bus, {
    id: AGY_ID, tool: 'agy', name: 'co-test', cwd: '/work', proc: w.procs.get(AGY_PID), reason: 'startup', at: T0,
  });
  await putLetter(w.bus, {
    id: 'msg-stop-1',
    from: { id: SENDER, tool: 'fake', name: 'head' },
    to: AGY_ID,
    ts: 0,
    body: 'Успело до Stop',
  });

  // При continuationActive=true письма НЕ забираются и возвращается {}.
  const rSkip = await msg.hook(['agy'], {}, w.bus.env, {
    bus: w.bus,
    startPid: HOOK_PID,
    readStdin: () => JSON.stringify({
      hookEventName: 'Stop', conversationId: AGY_ID, continuationActive: true,
    }),
  });
  assert.equal(rSkip.text, '{}');
  assert.deepEqual(letterIds(w.bus, AGY_ID), ['msg-stop-1']);

  // При !continuationActive забирает и возвращает continue.
  const rCont = await msg.hook(['agy'], {}, w.bus.env, {
    bus: w.bus,
    startPid: HOOK_PID,
    readStdin: () => JSON.stringify({
      hookEventName: 'Stop', conversationId: AGY_ID, continuationActive: false,
    }),
  });
  const parsed = JSON.parse(rCont.text);
  assert.equal(parsed.decision, 'continue');
  assert.match(parsed.reason, /Успело до Stop/);
  assert.deepEqual(letterIds(w.bus, AGY_ID), []);

  // Пустой ящик -> {}.
  const rEmpty = await msg.hook(['agy'], {}, w.bus.env, {
    bus: w.bus,
    startPid: HOOK_PID,
    readStdin: () => JSON.stringify({
      hookEventName: 'Stop', conversationId: AGY_ID, continuationActive: false,
    }),
  });
  assert.equal(rEmpty.text, '{}');
});

test('deliver(): при active/question не будит PTY (status stored); при review будит PTY и ждёт take (status handed)', async (t) => {
  const w = makeWorld(t);
  await register(w.bus, {
    id: SENDER, tool: 'fake', name: 'head', cwd: '/work', proc: w.procs.get(10), reason: 'join', at: T0,
  });
  const proc = w.procs.get(AGY_PID);
  await register(w.bus, {
    id: AGY_ID, tool: 'agy', name: 'co-test', cwd: '/work', proc, reason: 'startup', at: T0,
  });

  const sockPath = wakeSocketPath(w.bus, proc.pid, proc.started);
  let mode = 'take';
  const mock = await startMockSocket(t, sockPath, async () => {
    if (mode === 'typing') return { ok: false, reason: 'user typing' };
    if (mode === 'take') {
      // Имитируем PreInvocation: забираем письма из ящика чуть позже пробуждения.
      setTimeout(() => { take(w.bus, AGY_ID).catch(() => {}); }, 40);
      return { ok: true };
    }
    // mode === 'timeout': сокет ответил ok, но PreInvocation не сработал.
    return { ok: true };
  });

  const stateFile = join(w.stateDir, `${AGY_ID}.state.json`);

  // 1. active -> не дергает сокет, status: stored, письмо остаётся в ящике.
  writeFileSync(stateFile, JSON.stringify({ sessionId: AGY_ID, state: 'active' }));
  const sActive = await send(w.bus, {
    from: { id: SENDER, tool: 'fake' }, to: [AGY_ID], body: 'В активный ход',
  });
  assert.equal(sActive.results[0].status, 'stored');
  assert.equal(mock.received.length, 0);
  assert.equal(letterIds(w.bus, AGY_ID).length, 1);

  // Очищаем ящик перед следующим сценарием.
  await take(w.bus, AGY_ID);

  // 2. question -> не дергает сокет, status: stored.
  writeFileSync(stateFile, JSON.stringify({ sessionId: AGY_ID, state: 'question' }));
  const sQuestion = await send(w.bus, {
    from: { id: SENDER, tool: 'fake' }, to: [AGY_ID], body: 'При вопросе',
  });
  assert.equal(sQuestion.results[0].status, 'stored');
  assert.equal(mock.received.length, 0);
  await take(w.bus, AGY_ID);

  // 3. review + user typing -> status: stored, письмо сохранено.
  writeFileSync(stateFile, JSON.stringify({ sessionId: AGY_ID, state: 'review' }));
  mode = 'typing';
  const sTyping = await send(w.bus, {
    from: { id: SENDER, tool: 'fake' }, to: [AGY_ID], body: 'При наборе',
  });
  assert.equal(sTyping.results[0].status, 'stored');
  assert.match(sTyping.results[0].reason, /typing/);
  assert.equal(letterIds(w.bus, AGY_ID).length, 1);
  await take(w.bus, AGY_ID);

  // 4. review + ack timeout -> status: stored, письмо НЕ удаляется (ноль потерь!).
  mode = 'timeout';
  const sTimeout = await send(w.bus, {
    from: { id: SENDER, tool: 'fake' }, to: [AGY_ID], body: 'Без take',
  });
  assert.equal(sTimeout.results[0].status, 'stored');
  assert.equal(letterIds(w.bus, AGY_ID).length, 1);
  await take(w.bus, AGY_ID);

  // 5. review + успешный take -> wake отправлен с WAKE_TRIGGER, status: handed.
  mode = 'take';
  const prevCalls = mock.received.length;
  const sHanded = await send(w.bus, {
    from: { id: SENDER, tool: 'fake' }, to: [AGY_ID], body: 'В простой',
  });
  assert.equal(sHanded.results[0].status, 'handed');
  assert.equal(mock.received.length, prevCalls + 1);
  assert.equal(mock.received.at(-1).text, WAKE_TRIGGER);
  assert.deepEqual(letterIds(w.bus, AGY_ID), []);
});

test('msg hook agy fail-open возвращает {} при битом stdin или сбое, а claude/codex — пустую строку', async () => {
  const rBad = await msgHook.hook(['agy'], {}, {}, {
    readStdin: () => '{broken json',
  });
  assert.equal(rBad.code, 0);
  assert.equal(rBad.text, '{}');

  const rThrow = await msgHook.hook(['agy'], {}, {}, {
    readStdin: () => { throw new Error('boom'); },
  });
  assert.equal(rThrow.code, 0);
  assert.equal(rThrow.text, '{}');

  const rClaude = await msgHook.hook(['claude'], {}, {}, {
    readStdin: () => { throw new Error('boom'); },
  });
  assert.equal(rClaude.code, 0);
  assert.equal(rClaude.text, '');
});
