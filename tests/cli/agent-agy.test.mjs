// Тесты `claude-wt agent agy`: запуск через agy-pty.py, ручной старт без -i (решение 4a),
// --prompt-file -> -i, --resume -> -r + имя из шины/аннотации, чистка ANTIGRAVITY_*, отказ на -p.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, mkdirSync, readFileSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import agent from '../../cli/lib/commands/agent.mjs';
import { openBus } from '../../cli/lib/bus/adapters/index.mjs';
import { register } from '../../cli/lib/bus/members.mjs';
import { tempDir } from './bus-guard.mjs';
import { fakeBus, fakeProc, T0 } from './bus-fake.mjs';

const SID = '11111111-2222-4333-8444-555555555555';
const SPAWN_ID = '22222222-3333-4444-8555-666666666666';

function makeAgyStub(dir) {
  const logFile = join(dir, 'agy-calls.jsonl');
  const stub = join(dir, 'agy-stub.py');
  writeFileSync(stub, `#!/usr/bin/env python3
import json, os, sys
rec = {
    "args": sys.argv[1:],
    "cwd": os.getcwd(),
    "isatty": os.isatty(0),
    "env": {
        "CLAUDE_WT_AGENT": os.environ.get("CLAUDE_WT_AGENT"),
        "CLAUDE_WT_AGENT_NAME": os.environ.get("CLAUDE_WT_AGENT_NAME"),
        "CCFZF_AGY_NAME": os.environ.get("CCFZF_AGY_NAME"),
        "CLAUDE_WT_SPAWN_ID": os.environ.get("CLAUDE_WT_SPAWN_ID"),
        "ANTIGRAVITY_CONVERSATION_ID": os.environ.get("ANTIGRAVITY_CONVERSATION_ID"),
        "ANTIGRAVITY_ROOT_CONVERSATION_ID": os.environ.get("ANTIGRAVITY_ROOT_CONVERSATION_ID"),
        "ANTIGRAVITY_AGENT": os.environ.get("ANTIGRAVITY_AGENT"),
        "ANTIGRAVITY_LS_ADDRESS": os.environ.get("ANTIGRAVITY_LS_ADDRESS"),
        "ANTIGRAVITY_CSRF_TOKEN": os.environ.get("ANTIGRAVITY_CSRF_TOKEN"),
        "ANTIGRAVITY_APP_DATA_DIR": os.environ.get("ANTIGRAVITY_APP_DATA_DIR"),
    },
}
with open(${JSON.stringify(logFile)}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(rec) + "\\n")
sys.exit(int(os.environ.get("AGY_STUB_RC", "0")))
`, 'utf8');
  chmodSync(stub, 0o755);
  return {
    bin: stub,
    calls: () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)),
  };
}

test('agent agy запускает mock agy через PTY без -i, ставит env шины и чистит ANTIGRAVITY_*', async () => {
  const dir = tempDir('agent-agy-manual-');
  const work = join(dir, 'my-proj');
  const busDir = join(dir, 'bus');
  const agyDir = join(dir, 'agy');
  mkdirSync(work, { recursive: true });
  mkdirSync(busDir, { recursive: true });
  mkdirSync(agyDir, { recursive: true });
  const stub = makeAgyStub(dir);

  const env = {
    ...process.env,
    AGY_BIN: stub.bin,
    CCFZF_BUS_DIR: busDir,
    CCFZF_AGY_DIR: agyDir,
    CLAUDE_WT_SESSIONS_DIR: join(dir, 'claude-sessions'),
    CLAUDE_WT_SPAWN_ID: SPAWN_ID,
    ANTIGRAVITY_CONVERSATION_ID: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    ANTIGRAVITY_ROOT_CONVERSATION_ID: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    ANTIGRAVITY_AGENT: '1',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
    ANTIGRAVITY_CSRF_TOKEN: 'secret-token',
    ANTIGRAVITY_APP_DATA_DIR: '/keep/app-data',
  };

  const r = await agent(['agy'], {}, env, { cwd: work });
  assert.equal(r.code, 0, r.error);
  const calls = stub.calls();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, []); // решение 4a: без -i при ручном запуске
  assert.equal(calls[0].isatty, true); // запущено внутри agy-pty.py
  assert.equal(calls[0].env.CLAUDE_WT_AGENT, 'agy');
  assert.equal(calls[0].env.CLAUDE_WT_AGENT_NAME, 'my-proj');
  assert.equal(calls[0].env.CCFZF_AGY_NAME, 'my-proj');
  assert.equal(calls[0].env.CLAUDE_WT_SPAWN_ID, SPAWN_ID);
  assert.equal(calls[0].env.ANTIGRAVITY_CONVERSATION_ID, null);
  assert.equal(calls[0].env.ANTIGRAVITY_ROOT_CONVERSATION_ID, null);
  assert.equal(calls[0].env.ANTIGRAVITY_AGENT, null);
  assert.equal(calls[0].env.ANTIGRAVITY_LS_ADDRESS, null);
  assert.equal(calls[0].env.ANTIGRAVITY_CSRF_TOKEN, null);
  assert.equal(calls[0].env.ANTIGRAVITY_APP_DATA_DIR, '/keep/app-data');
});

test('agent agy с --prompt-file и --name передаёт -i <текст> и дополнительные флаги', async () => {
  const dir = tempDir('agent-agy-prompt-');
  const promptFile = join(dir, 'intro.md');
  writeFileSync(promptFile, 'Привет, пошли READY\n', 'utf8');
  const stub = makeAgyStub(dir);

  const env = {
    ...process.env,
    AGY_BIN: stub.bin,
    CCFZF_BUS_DIR: join(dir, 'bus'),
    CCFZF_AGY_DIR: join(dir, 'agy'),
    CLAUDE_WT_SESSIONS_DIR: join(dir, 'claude-sessions'),
  };

  const r = await agent(['agy', '--mode', 'auto', '--model', 'gemini-4-neon', '--effort', 'high'], {
    'prompt-file': promptFile,
    name: 'co-x',
  }, env, { cwd: dir });
  assert.equal(r.code, 0, r.error);
  const calls = stub.calls();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['--mode', 'auto', '--model', 'gemini-4-neon', '--effort', 'high', '-i', 'Привет, пошли READY\n']);
  assert.equal(calls[0].env.CLAUDE_WT_AGENT_NAME, 'co-x');
  assert.equal(calls[0].env.CCFZF_AGY_NAME, 'co-x');
});

test('agent agy с --resume передаёт -r <uuid> и берёт имя из шины или аннотации .pbtxt', async (t) => {
  const f = fakeBus();
  t.after(f.cleanup);
  const dir = tempDir('agent-agy-resume-');
  const agyDir = join(dir, 'agy');
  mkdirSync(join(agyDir, 'annotations'), { recursive: true });
  writeFileSync(join(agyDir, 'annotations', `${SID}.pbtxt`), 'title: "from-pbtxt"\n', 'utf8');
  const stub = makeAgyStub(dir);

  const env = {
    ...process.env,
    AGY_BIN: stub.bin,
    CCFZF_BUS_DIR: f.bus.dir,
    CCFZF_AGY_DIR: agyDir,
    CLAUDE_WT_SESSIONS_DIR: join(dir, 'claude-sessions'),
  };

  // Сначала без записи в шине -> берёт имя из annotations/<id>.pbtxt.
  const r1 = await agent(['agy'], { resume: SID }, env, { cwd: dir });
  assert.equal(r1.code, 0, r1.error);
  const c1 = stub.calls().at(-1);
  assert.deepEqual(c1.args, ['-r', SID]);
  assert.equal(c1.env.CLAUDE_WT_AGENT_NAME, 'from-pbtxt');

  // С записью в шине -> берёт имя из шины (если pbtxt нет).
  const SID2 = '33333333-4444-4555-8666-777777777777';
  await register(f.bus, {
    id: SID2, tool: 'agy', name: 'from-bus', cwd: dir, proc: fakeProc(99, { comm: 'agy' }), reason: 'startup', at: T0,
  });
  const r2 = await agent(['agy'], { resume: SID2 }, env, { cwd: dir });
  assert.equal(r2.code, 0, r2.error);
  const c2 = stub.calls().at(-1);
  assert.deepEqual(c2.args, ['-r', SID2]);
  assert.equal(c2.env.CLAUDE_WT_AGENT_NAME, 'from-bus');
});

test('agent agy отказывает на неинтерактивных флагах (-p)', async () => {
  const dir = tempDir('agent-agy-refuse-');
  const stub = makeAgyStub(dir);
  const env = {
    ...process.env,
    AGY_BIN: stub.bin,
    CCFZF_BUS_DIR: join(dir, 'bus'),
    CLAUDE_WT_SESSIONS_DIR: join(dir, 'claude-sessions'),
  };

  const r = await agent(['agy', '-p', 'hi'], {}, env, { cwd: dir });
  assert.equal(r.code, 1);
  assert.match(r.error, /not join the bus/i);
});

test('agent agy учитывает живую Claude-сессию в sessionsDir (-> -2) и игнорирует мёртвую/фоновую', async () => {
  const dir = tempDir('agent-agy-claude-collision-');
  const work = join(dir, 'my-proj');
  const busDir = join(dir, 'bus');
  const agyDir = join(dir, 'agy');
  const sessionsDir = join(dir, 'claude-sessions');
  mkdirSync(work, { recursive: true });
  mkdirSync(busDir, { recursive: true });
  mkdirSync(agyDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  const stub = makeAgyStub(dir);
  const env = {
    ...process.env,
    AGY_BIN: stub.bin,
    CCFZF_BUS_DIR: busDir,
    CCFZF_AGY_DIR: agyDir,
    CLAUDE_WT_SESSIONS_DIR: sessionsDir,
  };
  const me = openBus(env).procOf(process.pid);

  // Живая интерактивная Claude-сессия с именем my-proj -> my-proj-2.
  writeFileSync(join(sessionsDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid,
    sessionId: SID,
    kind: 'interactive',
    name: 'my-proj',
    cwd: work,
    procStart: String(me.started),
  }), 'utf8');
  let r = await agent(['agy'], {}, env, { cwd: work });
  assert.equal(r.code, 0, r.error);
  let call = stub.calls().at(-1);
  assert.equal(call.env.CLAUDE_WT_AGENT_NAME, 'my-proj-2');
  assert.equal(call.env.CCFZF_AGY_NAME, 'my-proj-2');

  // Мёртвая (чужой procStart) и несуществующий pid -> my-proj без номера.
  writeFileSync(join(sessionsDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid,
    sessionId: SID,
    kind: 'interactive',
    name: 'my-proj',
    cwd: work,
    procStart: '1',
  }), 'utf8');
  writeFileSync(join(sessionsDir, '99999999.json'), JSON.stringify({
    pid: 99999999,
    sessionId: SPAWN_ID,
    kind: 'interactive',
    name: 'my-proj',
    cwd: work,
    procStart: '42',
  }), 'utf8');
  r = await agent(['agy'], {}, env, { cwd: work });
  assert.equal(r.code, 0, r.error);
  call = stub.calls().at(-1);
  assert.equal(call.env.CLAUDE_WT_AGENT_NAME, 'my-proj');
  assert.equal(call.env.CCFZF_AGY_NAME, 'my-proj');

  // Живая, но фоновая (kind: 'background') -> не мешает, остаётся my-proj.
  writeFileSync(join(sessionsDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid,
    sessionId: SID,
    kind: 'background',
    name: 'my-proj',
    cwd: work,
    procStart: String(me.started),
  }), 'utf8');
  r = await agent(['agy'], {}, env, { cwd: work });
  assert.equal(r.code, 0, r.error);
  call = stub.calls().at(-1);
  assert.equal(call.env.CLAUDE_WT_AGENT_NAME, 'my-proj');
});
