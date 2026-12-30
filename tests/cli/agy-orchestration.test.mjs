// Оркестрация agy -> agy: currentHead, head mark, глубокий lineage (3 уровня),
// session spawn/find/rename/close, claude-wt-new и wait set/clear/show.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { descendants } from '../../cli/lib/lineage.mjs';
import { statLine } from '../../cli/lib/stats.mjs';
import { agyHead, codexHead, legacyWorld, liveProcess, run, runAsync } from './legacy-world.mjs';
import { openBus } from '../../cli/lib/bus/adapters/index.mjs';
import { wakeSocketPath } from '../../cli/lib/bus/adapters/agy.mjs';
import { updateAgyTitle } from '../../cli/lib/agy-sessions.mjs';
import { mockManager } from './helpers.mjs';
import net from 'node:net';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WT_NEW = join(REPO, 'claude-wt-new');

let e;
beforeEach(() => { e = legacyWorld(); });
afterEach(() => e.cleanup());

test('Task 3: head mark в agy пишет tool: agy и находит parent для coord', () => {
  const env = agyHead(e);
  const r = run(['head', 'mark'], [], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.tool, 'agy');
  assert.equal(r.json.sessionId, env.ANTIGRAVITY_CONVERSATION_ID);
  assert.equal(r.json.name, 'home-agy');
  assert.equal(r.json.cwd, '/p/demo');
  assert.equal(r.json.parent, null);

  const saved = e.read(`.ccfzf/heads/${env.ANTIGRAVITY_CONVERSATION_ID}.json`);
  assert.equal(saved.tool, 'agy');

  // Если эта agy-сессия сама является ребёнком (coord у agy head), parent заполняется.
  const spawnId = '22222222-3333-4444-8555-666666666666';
  const topHeadId = '99999999-2222-4333-8444-555555555555';
  e.write(`.ccfzf/children/${spawnId}.json`, {
    sessionId: spawnId,
    agent: 'agy',
    agentId: env.ANTIGRAVITY_CONVERSATION_ID,
    head: 'top-agy',
    headId: topHeadId,
    name: 'home-agy',
    cwd: '/p/demo',
  });
  const r2 = run(['head', 'mark'], [], env);
  assert.equal(r2.code, 0, r2.stdout + r2.stderr);
  assert.equal(r2.json.already, true);
  assert.deepEqual(r2.json.parent, { head: 'top-agy', headId: topHeadId });
});

test('Task 3: currentHead в agy отказывает при конфликте с Claude/Codex и при неживом участнике шины', () => {
  const env = agyHead(e);
  const codexEnv = codexHead(e);
  for (const candidate of [
    { ...env, CLAUDE_CODE_SESSION_ID: e.me.sessionId },
    { ...env, CODEX_THREAD_ID: codexEnv.CODEX_THREAD_ID },
    { ...env, ANTIGRAVITY_CONVERSATION_ID: '00000000-0000-4000-8000-000000000000' },
    agyHead(e, { tool: 'codex' }),
    agyHead(e, { pidStarted: -1 }),
  ]) {
    const r = run(['head', 'mark'], [], candidate);
    assert.equal(r.code, 1, `ожидался отказ: ${r.stdout}`);
  }
});

test('Task 3: descendants() для 3-уровневой цепочки agy head -> agy coord -> agy executor возвращает всех потомков', () => {
  const H = '11111111-0000-4000-8000-000000000001';
  const S1 = '22222222-0000-4000-8000-000000000001';
  const C1 = '22222222-0000-4000-8000-000000000002';
  const S2 = '33333333-0000-4000-8000-000000000001';
  const E1 = '33333333-0000-4000-8000-000000000002';

  const childrenDir = join(e.home, '.ccfzf/children');
  e.write(`.ccfzf/children/${S1}.json`, {
    sessionId: S1, agent: 'agy', agentId: C1, headId: H, name: 'co-task',
  });
  e.write(`.ccfzf/children/${S2}.json`, {
    sessionId: S2, agent: 'agy', agentId: E1, headId: C1, name: 'impl-agy',
  });

  const desc = descendants(H, childrenDir);
  assert.deepEqual([...desc].sort(), [C1, E1, S1, S2].sort());
});

test('Task 4: session spawn из agy head (dry-run): авто --agent agy, --model/--effort, запрет --fork, agyIntro и нет codex config', () => {
  const env = agyHead(e);
  symlinkSync(WT_NEW, join(e.home, 'bin', 'claude-wt-new'));
  e.tracker('nb', { projects: ['/p/demo'] });
  assert.equal(run(['head', 'mark'], [], env).code, 0);

  // dry-run с базовой --model и --effort (без --agent — подставляется agy автоматически).
  const r = run([
    'session', 'spawn', '--task', 'smoke', '--cwd', '/p/demo',
    '--model', 'gemini-4-neon', '--effort', 'low', '--dry-run', '--full',
  ], [], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.agent, 'agy');
  assert.equal(r.json.body.name, '.smoke');
  assert.equal(r.json.model, 'gemini-4-neon');
  assert.equal(r.json.effort, 'low');
  assert.match(r.json.intro, new RegExp(`claude-wt msg send --to ${env.ANTIGRAVITY_CONVERSATION_ID} READY`));
  assert.ok(!r.json.intro.includes('продление кеша'), 'agy не продлевается');
  assert.match(r.json.intro, /claude-wt kb search/);
  assert.equal(r.json.trustWouldWrite, undefined);
  assert.equal(r.json.busRuleWouldAdd, undefined);

  // Вариант с суффиксом effort без --effort и с совпадающим --effort допускаются.
  const rSuffixed = run([
    'session', 'spawn', '--task', 'smoke', '--cwd', '/p/demo',
    '--model', 'gemini-4-carbon-low', '--dry-run',
  ], [], env);
  assert.equal(rSuffixed.code, 0, rSuffixed.stdout + rSuffixed.stderr);
  assert.equal(rSuffixed.json.model, 'gemini-4-carbon-low');
  assert.equal(rSuffixed.json.effort, undefined);

  const rMatch = run([
    'session', 'spawn', '--task', 'smoke', '--cwd', '/p/demo',
    '--model', 'gemini-4-neon-high', '--effort', 'high', '--dry-run',
  ], [], env);
  assert.equal(rMatch.code, 0, rMatch.stdout + rMatch.stderr);

  // Конфликт суффикса модели и --effort отклоняется с подсказкой базовой модели.
  const rConflict = run([
    'session', 'spawn', '--task', 'smoke', '--cwd', '/p/demo',
    '--model', 'gemini-4-neon-high', '--effort', 'low', '--dry-run',
  ], [], env);
  assert.equal(rConflict.code, 1);
  assert.match(rConflict.json.error, /conflicts with --effort/);
  assert.match(rConflict.json.error, /gemini-4-neon/);

  // Claude-алиасы и склеенный --model=... отклоняются для agy.
  for (const badModel of [
    ['--model', 'sonnet'],
    ['--model', 'opus'],
    ['--model', 'haiku'],
    ['--model', 'opus[1m]'],
    ['--model=gemini-4-neon'],
  ]) {
    const rm = run(['session', 'spawn', '--task', 'bad', '--cwd', '/p/demo', ...badModel, '--dry-run'], [], env);
    assert.equal(rm.code, 1, `ожидался отказ для ${badModel.join(' ')}`);
    assert.match(rm.json.error, /--model/);
  }

  // Запрещённые Claude-only флаги отклоняются.
  for (const bad of [['--fork'], ['--no-advisor'], ['--permission-mode', 'auto']]) {
    const rb = run(['session', 'spawn', '--task', 'bad', '--cwd', '/p/demo', ...bad, '--dry-run'], [], env);
    assert.equal(rb.code, 1, `ожидался отказ для ${bad.join(' ')}`);
  }
});

test('Task 4: session spawn --agent agy с --model/--effort отказывает при старом claude-wt-new без маркера', () => {
  const env = agyHead(e);
  e.tracker('nb', { projects: ['/p/demo'] });
  assert.equal(run(['head', 'mark'], [], env).code, 0);
  const oldWtNew = join(e.home, 'bin', 'claude-wt-new');
  writeFileSync(oldWtNew, '#!/usr/bin/env bash\n# f=$side_dir/$sid.agent f=$side_dir/$sid.model f=$side_dir/$sid.effort\n', 'utf8');
  chmodSync(oldWtNew, 0o755);

  const r = run([
    'session', 'spawn', '--task', 'smoke', '--cwd', '/p/demo',
    '--model', 'gemini-4-neon', '--effort', 'high', '--dry-run',
  ], [], env);
  assert.equal(r.code, 1);
  assert.match(r.json.error, /does not support agy model and effort/);
});

test('Task 4: session spawn из agy head в mock-менеджер пишет .agent/.model/.effort/.md/.task.md и не трогает .codex', async (t) => {
  const env = agyHead(e);
  symlinkSync(WT_NEW, join(e.home, 'bin', 'claude-wt-new'));
  assert.equal(run(['head', 'mark'], [], env).code, 0);
  const taskSrc = join(e.home, 'my-task.md');
  writeFileSync(taskSrc, 'Проверь статус\n', 'utf8');

  const mgr = await mockManager((path, body) => ({
    status: 200,
    body: { ok: true, sessionId: body.sessionId, name: body.name },
  }));
  t.after(() => mgr.close());

  const r = await runAsync([
    'session', 'spawn', '--agent', 'agy', '--name', 'co-smoke', '--cwd', '/p/demo',
    '--model', 'gemini-4-neon', '--effort', 'high', '--prompt-file', taskSrc, '--url', mgr.url,
  ], [], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.agent, 'agy');
  assert.equal(readFileSync(r.json.agentFile, 'utf8').trim(), 'agy');
  assert.equal(readFileSync(r.json.modelFile, 'utf8').trim(), 'gemini-4-neon');
  assert.equal(readFileSync(r.json.effortFile, 'utf8').trim(), 'high');
  assert.match(readFileSync(r.json.promptFile, 'utf8'), /READY/);
  assert.equal(readFileSync(r.json.taskFile, 'utf8'), 'Проверь статус\n');
  assert.equal(existsSync(join(e.home, '.codex')), false);
});

test('Task 4: claude-wt-new запускает agy-ребёнка с --mode auto, --settings, --model/--effort и чистит ANTIGRAVITY_*', () => {
  const headId = '11111111-2222-4333-8444-555555555555';
  const childSid = '22222222-3333-4444-8555-666666666666';
  const work = join(e.home, 'work');
  const prompts = join(e.home, '.ccfzf', 'prompts');
  mkdirSync(work, { recursive: true });
  mkdirSync(prompts, { recursive: true });

  e.write(`.ccfzf/heads/${headId}.json`, {
    tool: 'agy', sessionId: headId, name: 'boss-agy', cwd: work, createdAt: 1,
  });

  const logFile = join(e.home, 'wt-calls.jsonl');
  const fakeWt = join(e.home, 'bin', 'fake-claude-wt');
  writeFileSync(fakeWt, `#!/usr/bin/env python3
import json, os, sys
if sys.argv[1:4] == ["msg", "members", "--json"]:
    print(json.dumps({"members": [{"id": ${JSON.stringify(headId)}, "tool": "agy", "state": "alive"}]}))
    sys.exit(0)
with open(${JSON.stringify(logFile)}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps({
        "args": sys.argv[1:],
        "cwd": os.getcwd(),
        "spawn_id": os.environ.get("CLAUDE_WT_SPAWN_ID"),
        "agy_conv": os.environ.get("ANTIGRAVITY_CONVERSATION_ID"),
        "agy_app": os.environ.get("ANTIGRAVITY_APP_DATA_DIR"),
    }) + "\\n")
`, 'utf8');
  chmodSync(fakeWt, 0o755);

  const promptFile = join(prompts, `${childSid}.md`);
  writeFileSync(promptFile, 'Вступление\n', 'utf8');
  writeFileSync(join(prompts, `${childSid}.agent`), 'agy\n', 'utf8');
  writeFileSync(join(prompts, `${childSid}.model`), 'gemini-4-neon\n', 'utf8');
  writeFileSync(join(prompts, `${childSid}.effort`), 'xhigh\n', 'utf8');

  // Запускаем без claude в PATH (проверка agy-only) и с унаследованным ANTIGRAVITY_CONVERSATION_ID.
  const wtEnv = {
    HOME: e.home,
    SHELL: '/bin/bash',
    PATH: `/usr/bin:/bin`,
    CCFZF_CLAUDE_WT_COMMAND: fakeWt,
    CCFZF_CHILDREN_DIR: join(e.home, '.ccfzf', 'children'),
    CCFZF_HEADS_DIR: join(e.home, '.ccfzf', 'heads'),
    CCFZF_BUS_DIR: join(e.home, '.ccfzf', 'bus'),
    ANTIGRAVITY_CONVERSATION_ID: headId,
    ANTIGRAVITY_APP_DATA_DIR: '/keep-dir',
  };

  const r = spawnSync(WT_NEW, [work, 'smoke-agy', childSid, promptFile, '-', 'boss-agy', headId], {
    env: wtEnv, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const childRec = e.read(`.ccfzf/children/${childSid}.json`);
  assert.equal(childRec.agent, 'agy');
  assert.equal(childRec.headId, headId);

  const calls = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].spawn_id, childSid);
  assert.equal(calls[0].agy_conv, null);
  assert.equal(calls[0].agy_app, '/keep-dir');
  const args = calls[0].args;
  assert.deepEqual(args.slice(0, 6), ['agent', 'agy', '--name', 'smoke-agy', '--prompt-file', promptFile]);
  const sep = args.indexOf('--');
  assert.ok(sep > 0);
  const tail = args.slice(sep + 1);
  assert.ok(tail.includes('--mode') && tail[tail.indexOf('--mode') + 1] === 'auto');
  assert.ok(tail.includes('--model') && tail[tail.indexOf('--model') + 1] === 'gemini-4-neon');
  assert.ok(tail.includes('--effort') && tail[tail.indexOf('--effort') + 1] === 'xhigh');
  const settingsIdx = tail.indexOf('--settings');
  assert.ok(settingsIdx >= 0);
  const settings = JSON.parse(tail[settingsIdx + 1]);
  assert.ok(settings.trustedWorkspaces.includes(work));

  // agy head может запустить и Claude-ребёнка (без .agent), записав children/<sid>.json без поля agent.
  const claudeSid = '33333333-4444-4555-8666-777777777777';
  const claudePrompt = join(prompts, `${claudeSid}.md`);
  writeFileSync(claudePrompt, 'hi\n', 'utf8');
  const fakeClaudeLog = join(e.home, 'claude-calls.jsonl');
  const fakeClaude = join(e.home, 'bin', 'fake-claude');
  writeFileSync(fakeClaude, `#!/usr/bin/env python3
import json, sys
if sys.argv[1:3] == ["agents", "--json"]:
    print("[]")
    sys.exit(0)
with open(${JSON.stringify(fakeClaudeLog)}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(sys.argv[1:]) + "\\n")
`, 'utf8');
  chmodSync(fakeClaude, 0o755);
  const rCrossClaude = spawnSync(WT_NEW, [work, 'consult', claudeSid, claudePrompt, 'auto', 'boss-agy', headId], {
    env: { ...wtEnv, CCFZF_CLAUDE_COMMAND: fakeClaude }, encoding: 'utf8',
  });
  assert.equal(rCrossClaude.status, 0, rCrossClaude.stderr);
  const claudeRec = e.read(`.ccfzf/children/${claudeSid}.json`);
  assert.equal(claudeRec.headId, headId);
  assert.equal(claudeRec.agent, undefined);
  assert.equal(existsSync(fakeClaudeLog), true);

  // Отказ при конфликте суффикса .model и .effort для agy.
  const conflictSid = '44444444-5555-4666-8777-888888888888';
  const conflictPrompt = join(prompts, `${conflictSid}.md`);
  writeFileSync(conflictPrompt, 'hi\n', 'utf8');
  writeFileSync(join(prompts, `${conflictSid}.agent`), 'agy\n', 'utf8');
  writeFileSync(join(prompts, `${conflictSid}.model`), 'gemini-4-neon-high\n', 'utf8');
  writeFileSync(join(prompts, `${conflictSid}.effort`), 'low\n', 'utf8');
  const rConflict = spawnSync(WT_NEW, [work, 'bad-conflict', conflictSid, conflictPrompt, '-', 'boss-agy', headId], {
    env: wtEnv, encoding: 'utf8',
  });
  assert.equal(rConflict.status, 2, rConflict.stderr);
  assert.match(rConflict.stderr, /conflicts with effort/);

  // Отказ при Claude-алиасе или невалидном .model для agy.
  writeFileSync(join(prompts, `${conflictSid}.model`), 'sonnet\n', 'utf8');
  const rAlias = spawnSync(WT_NEW, [work, 'bad-alias', conflictSid, conflictPrompt, '-', 'boss-agy', headId], {
    env: wtEnv, encoding: 'utf8',
  });
  assert.equal(rAlias.status, 2, rAlias.stderr);
  assert.match(rAlias.stderr, /Claude alias/);

  writeFileSync(join(prompts, `${conflictSid}.model`), 'bad model!\n', 'utf8');
  const rBadModel = spawnSync(WT_NEW, [work, 'bad-model', conflictSid, conflictPrompt, '-', 'boss-agy', headId], {
    env: wtEnv, encoding: 'utf8',
  });
  assert.equal(rBadModel.status, 2, rBadModel.stderr);

  // Отказ при Claude-only side-файле (.fork) рядом с .agent = agy.
  writeFileSync(join(prompts, `${childSid}.fork`), `${headId}\n`, 'utf8');
  const rBadSide = spawnSync(WT_NEW, [work, 'smoke-agy', childSid, promptFile, '-', 'boss-agy', headId], {
    env: wtEnv, encoding: 'utf8',
  });
  assert.equal(rBadSide.status, 2, rBadSide.stderr);
});

test('Task 5: session find в agy ищет по --list, --name, spawnId и agentId, и возвращает placement окна', () => {
  e.agents([]);
  const env = agyHead(e);
  const headId = env.ANTIGRAVITY_CONVERSATION_ID;
  const spawnId = '22222222-3333-4444-8555-666666666666';
  const childAgentId = '33333333-4444-4555-8666-777777777777';
  const proc = openBus(env).procOf(process.pid);
  e.write(`.ccfzf/bus/members/${childAgentId}.json`, {
    id: childAgentId, name: 'co-work', tool: 'agy', cwd: '/p/sub',
    pid: process.pid, boot: proc.boot, pidStarted: proc.started,
  });
  e.write(`.ccfzf/children/${spawnId}.json`, {
    sessionId: spawnId, agent: 'agy', agentId: childAgentId, name: 'co-work', head: 'home-agy', headId, cwd: '/p/sub',
  });
  e.write('.ccfzf/windows/nb.json', {
    host: 'nb', generated: Math.floor(Date.now() / 1000),
    windows: { [childAgentId]: { monitor: 1, zone: 2, slot: 1 } },
  });

  const rList = run(['session', 'find', '--list'], [], env);
  assert.equal(rList.code, 0, rList.stdout + rList.stderr);
  assert.equal(rList.json.length, 2);

  const rName = run(['session', 'find', '--name', 'co-work'], [], env);
  assert.equal(rName.code, 0, rName.stdout + rName.stderr);
  assert.equal(rName.json.sessionId, spawnId);
  assert.equal(rName.json.agentId, childAgentId);
  assert.equal(rName.json.windowHost, 'nb');
  assert.equal(rName.json.zone, 2);

  const rSpawn = run(['session', 'find', '--session-id', spawnId, '--timeout', '0'], [], env);
  assert.equal(rSpawn.code, 0);
  assert.equal(rSpawn.json.agentId, childAgentId);

  const rAgent = run(['session', 'find', '--session-id', childAgentId, '--timeout', '0'], [], env);
  assert.equal(rAgent.code, 0);
  assert.equal(rAgent.json.sessionId, spawnId);
});

test('Task 5: session rename в agy обновляет шину и .pbtxt (сохраняя поля), отказывает на чужое и --cancel', () => {
  const env = { ...agyHead(e), CCFZF_AGY_DIR: join(e.home, '.gemini', 'antigravity-cli') };
  const headId = env.ANTIGRAVITY_CONVERSATION_ID;
  const spawnId = '22222222-3333-4444-8555-666666666666';
  const childAgentId = '33333333-4444-4555-8666-777777777777';
  const foreignAgentId = '44444444-5555-4666-8777-888888888888';
  const proc = openBus(env).procOf(process.pid);
  e.write(`.ccfzf/bus/members/${childAgentId}.json`, {
    id: childAgentId, name: 'co-old', tool: 'agy', cwd: '/p/sub',
    pid: process.pid, boot: proc.boot, pidStarted: proc.started,
  });
  e.write(`.ccfzf/bus/members/${foreignAgentId}.json`, {
    id: foreignAgentId, name: 'foreign-agy', tool: 'agy', cwd: '/p/other',
    pid: process.pid, boot: proc.boot, pidStarted: proc.started,
  });
  e.write(`.ccfzf/children/${spawnId}.json`, {
    sessionId: spawnId, agent: 'agy', agentId: childAgentId, name: 'co-old', head: 'home-agy', headId, cwd: '/p/sub',
  });
  e.write(`.gemini/antigravity-cli/annotations/${childAgentId}.pbtxt`, 'plan_execute: true\ntitle: "co-old"\n');

  // --cancel запрещён.
  const rCancel = run(['session', 'rename', '--session-id', spawnId, '--cancel'], [], env);
  assert.equal(rCancel.code, 1);

  // Переименование своего ребёнка (по spawnId).
  const rChild = run(['session', 'rename', '--session-id', spawnId, '--to', 'co-new'], [], env);
  assert.equal(rChild.code, 0, rChild.stdout + rChild.stderr);
  assert.equal(rChild.json.ok, true);
  assert.equal(rChild.json.name, 'co-new');
  assert.equal(rChild.json.scope, 'bus');
  assert.equal(rChild.json.persisted, true);
  assert.equal(e.read(`.ccfzf/bus/members/${childAgentId}.json`).name, 'co-new');
  const pb = readFileSync(join(e.home, `.gemini/antigravity-cli/annotations/${childAgentId}.pbtxt`), 'utf8');
  assert.match(pb, /plan_execute: true/);
  assert.match(pb, /title: "co-new"/);

  // Переименование себя.
  const rSelf = run(['session', 'rename', '--session-id', headId, '--to', 'boss-renamed'], [], env);
  assert.equal(rSelf.code, 0, rSelf.stdout + rSelf.stderr);
  assert.equal(e.read(`.ccfzf/bus/members/${headId}.json`).name, 'boss-renamed');

  // Чужая сессия -> отказ.
  const rForeign = run(['session', 'rename', '--session-id', foreignAgentId, '--to', 'hijack'], [], env);
  assert.equal(rForeign.code, 1);
});

test('Task 5: session close в agy проверяет busy (.state.json), убивает своего ребёнка, чистит спутники и шину', async (t) => {
  const stateDir = join(e.home, '.claude', 'claude-wt');
  const env = { ...agyHead(e), CLAUDE_WT_STATE_DIR: stateDir };
  const headId = env.ANTIGRAVITY_CONVERSATION_ID;
  assert.equal(run(['head', 'mark'], [], env).code, 0);

  const childProc = liveProcess();
  t.after(() => childProc.kill());

  const spawnId = '22222222-3333-4444-8555-666666666666';
  const childAgentId = '33333333-4444-4555-8666-777777777777';
  const foreignSpawnId = '55555555-6666-4777-8888-999999999999';
  const proc = openBus(env).procOf(childProc.pid);
  e.write(`.ccfzf/bus/members/${childAgentId}.json`, {
    id: childAgentId, name: 'co-close', tool: 'agy', cwd: '/p/sub',
    pid: childProc.pid, boot: proc.boot, pidStarted: proc.started,
  });
  e.write(`.ccfzf/children/${spawnId}.json`, {
    sessionId: spawnId, agent: 'agy', agentId: childAgentId, name: 'co-close', head: 'home-agy', headId, cwd: '/p/sub',
  });
  e.write(`.ccfzf/children/${foreignSpawnId}.json`, {
    sessionId: foreignSpawnId, agent: 'agy', agentId: childAgentId, name: 'foreign', head: 'other', headId: '99999999-0000-4000-8000-000000000000', cwd: '/p/sub',
  });
  e.write(`.ccfzf/prompts/${spawnId}.md`, 'intro');
  e.write(`.ccfzf/prompts/${spawnId}.agent`, 'agy\n');
  e.write(`.claude/claude-wt/${childAgentId}.state.json`, { sessionId: childAgentId, state: 'active' });

  // Себя закрыть нельзя.
  assert.equal((await runAsync(['session', 'close', '--session-id', headId], [], env)).code, 1);

  // Чужого ребёнка закрыть нельзя.
  assert.equal((await runAsync(['session', 'close', '--session-id', foreignSpawnId], [], env)).code, 1);

  // Занятый ребёнок (state: active) без --force -> отказ.
  const rBusy = await runAsync(['session', 'close', '--session-id', spawnId], [], env);
  assert.equal(rBusy.code, 1);
  assert.match(rBusy.json.why, /busy/i);

  // С --force закрывает процесс, чистит спутники, пишет .closed.json и удаляет из шины.
  const rOk = await runAsync(['session', 'close', '--session-id', spawnId, '--force', '--wait', '5'], [], env);
  assert.equal(rOk.code, 0, rOk.stdout + rOk.stderr);
  assert.equal(rOk.json.ok, true);
  assert.equal(rOk.json.closed, true);
  assert.equal(rOk.json.agent, 'agy');
  assert.equal(rOk.json.agentId, childAgentId);
  assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.md`), false);
  assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.agent`), false);
  assert.equal(e.exists(`.claude/claude-wt/${childAgentId}.closed.json`), true);
  assert.equal(e.exists(`.ccfzf/bus/members/${childAgentId}.json`), false);
});

test('Task 6: claude-wt wait set|show|clear работает по ANTIGRAVITY_CONVERSATION_ID для себя и для agy-потомка', () => {
  const stateDir = join(e.home, '.claude', 'claude-wt');
  const headId = '11111111-2222-4333-8444-555555555555';
  const spawnId = '22222222-3333-4444-8555-666666666666';
  const coordId = '33333333-4444-4555-8666-777777777777';
  const fakeCcfzf = join(e.home, 'bin', 'fake-ccfzf');
  const stateFile = join(e.home, 'fake-state.json');
  writeFileSync(stateFile, JSON.stringify({
    sessions: [
      { id: headId, title: 'boss-agy', live: true, vendor: 'agy' },
      { id: coordId, title: 'co-task', live: true, vendor: 'agy', headId },
    ],
    snapshots: [],
  }));
  writeFileSync(fakeCcfzf, `#!/bin/sh\ncat '${stateFile}'\n`, 'utf8');
  chmodSync(fakeCcfzf, 0o755);

  e.write(`.ccfzf/children/${spawnId}.json`, {
    sessionId: spawnId, agent: 'agy', agentId: coordId, name: 'co-task', headId,
  });

  const env = {
    ...agyHead(e),
    CLAUDE_WT_STATE_DIR: stateDir,
    CCFZF_BIN: fakeCcfzf,
  };

  // wait set / show / clear на себя.
  const rSet = run(['wait', 'set', '--kind', 'external', '--ask', 'жду отчёт co-task', '--json'], [], env);
  assert.equal(rSet.code, 0, rSet.stdout + rSet.stderr);
  assert.equal(rSet.json.id, headId);
  const rawWait = e.read(`.claude/claude-wt/${headId}.wait.json`);
  assert.equal(rawWait.kind, 'external');
  assert.equal(rawWait.setBy, headId);

  const rShow = run(['wait', 'show', '--json'], [], env);
  assert.equal(rShow.code, 0, rShow.stdout + rShow.stderr);
  assert.equal(rShow.json.wait.kind, 'external');
  assert.equal(rShow.json.wait.ask, 'жду отчёт co-task');

  const rClear = run(['wait', 'clear', '--json'], [], env);
  assert.equal(rClear.code, 0, rClear.stdout + rClear.stderr);
  assert.equal(rClear.json.cleared, true);
  assert.equal(e.exists(`.claude/claude-wt/${headId}.wait.json`), false);

  // wait set на своего agy-потомка (через ownTarget и обновлённый lineage).
  const rChild = run(['wait', 'set', '--kind', 'external', '--ask', 'ждёт исполнителя', coordId, '--json'], [], env);
  assert.equal(rChild.code, 0, rChild.stdout + rChild.stderr);
  assert.equal(rChild.json.id, coordId);
  assert.equal(e.read(`.claude/claude-wt/${coordId}.wait.json`).setBy, headId);

  // wait set по имени (не UUID) в agy-only без бинарника claude.
  const rByName = run(
    ['wait', 'set', '--kind', 'external', '--ask', 'по имени', 'co-task', '--json'],
    [],
    { ...env, CLAUDE_BIN: '/nonexistent/claude' },
  );
  assert.equal(rByName.code, 0, rByName.stdout + rByName.stderr);
  assert.equal(rByName.json.id, coordId);
});

test('Review fix: stats.statLine помечает agy-запуск ролью agy (не codex)', () => {
  const line = statLine({
    at: '2026-12-13T18:00:00Z', ok: true, sessionId: 's1', name: 'co-task',
    headId: 'h1', cwd: '/p/demo', agent: 'agy', model: 'gemini-4-neon', effort: 'high',
  });
  assert.equal(line.role, 'agy');
});

test('Review fix: window layout и window icons работают для agy head и agy-потомков', async (t) => {
  const headId = '11111111-2222-4333-8444-555555555555';
  const spawnId = '22222222-3333-4444-8555-666666666666';
  const childAgentId = '33333333-4444-4555-8666-777777777777';
  const fakeCcfzf = join(e.home, 'bin', 'fake-ccfzf');
  const stateFile = join(e.home, 'fake-state.json');
  writeFileSync(stateFile, JSON.stringify({
    sessions: [
      { id: headId, title: 'boss-agy', live: true, vendor: 'agy', window: { host: 'nb', title: 'boss-agy' } },
      { id: childAgentId, title: 'co-task', live: true, vendor: 'agy', headId, window: { host: 'nb', title: 'co-task' } },
    ],
    snapshots: [],
  }));
  writeFileSync(fakeCcfzf, `#!/bin/sh\ncat '${stateFile}'\n`, 'utf8');
  chmodSync(fakeCcfzf, 0o755);

  e.write(`.ccfzf/children/${spawnId}.json`, {
    sessionId: spawnId, agent: 'agy', agentId: childAgentId, name: 'co-task', headId, createdAt: 10,
  });

  const mgr = await mockManager((path) => {
    if (path === '/claude-wt/place') return { status: 200, body: { ok: true, placed: 2 } };
    if (path === '/claude-wt/window-icons') return { status: 200, body: { ok: true, dir: 'C:\\icons', names: ['agy'] } };
    return { status: 404, body: { ok: false } };
  });
  t.after(() => mgr.close());

  e.tracker('nb', { httpHost: '127.0.0.1', port: mgr.port });
  const env = {
    ...agyHead(e),
    CCFZF_BIN: fakeCcfzf,
    CLAUDE_BIN: '/nonexistent/claude',
  };

  const rLayout = await runAsync(['window', 'layout', headId, '--json'], [], env);
  assert.equal(rLayout.code, 0, rLayout.stdout + rLayout.stderr);
  assert.deepEqual(rLayout.json.group, [headId, childAgentId]);
  assert.deepEqual(rLayout.json.skipped, []);

  const rIcons = await runAsync(['window', 'icons', '--json'], [], env);
  assert.equal(rIcons.code, 0, rIcons.stdout + rIcons.stderr);
  assert.deepEqual(rIcons.json.names, ['agy']);
});

test('Stage B fix: updateAgyTitle обновляет OSC 0 заголовок через Unix-сокет agy-pty.py', async (t) => {
  const env = agyHead(e);
  const bus = openBus(env);
  const fakePid = process.pid;
  const fakeStarted = 424242;
  const fakeBoot = 'boot-test-1';
  const sockPath = wakeSocketPath(bus, fakePid, fakeStarted);
  mkdirSync(dirname(sockPath), { recursive: true });

  const received = [];
  const srv = net.createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.includes('\n')) {
        received.push(JSON.parse(buf.split('\n')[0]));
        conn.end('{"ok":true}\n');
      }
    });
  });
  await new Promise((resolve) => srv.listen(sockPath, resolve));
  t.after(() => srv.close());

  const member = {
    id: env.ANTIGRAVITY_CONVERSATION_ID,
    tool: 'agy',
    pid: fakePid,
    pidStarted: fakeStarted,
    boot: fakeBoot,
  };
  const fakeProcOf = () => ({
    pid: fakePid,
    comm: 'agy',
    argv: ['agy'],
    started: fakeStarted,
    boot: fakeBoot,
  });

  const updated = await updateAgyTitle(member, 'co-cifra-done', { bus, procOf: fakeProcOf });
  assert.equal(updated, true);
  assert.deepEqual(received, [{ action: 'title', name: 'co-cifra-done' }]);
});

test('Stage B fix: session close после session rename возвращает актуальное имя из шины', async (t) => {
  const stateDir = join(e.home, '.claude', 'claude-wt');
  const env = {
    ...agyHead(e),
    CLAUDE_WT_STATE_DIR: stateDir,
    CCFZF_AGY_DIR: join(e.home, '.gemini', 'antigravity-cli'),
  };
  const headId = env.ANTIGRAVITY_CONVERSATION_ID;
  assert.equal(run(['head', 'mark'], [], env).code, 0);

  const childProc = liveProcess();
  t.after(() => childProc.kill());

  const spawnId = '22222222-3333-4444-8555-666666666666';
  const childAgentId = '33333333-4444-4555-8666-777777777777';
  const proc = openBus(env).procOf(childProc.pid);
  e.write(`.ccfzf/bus/members/${childAgentId}.json`, {
    id: childAgentId, name: 'co-cifra-reply', tool: 'agy', cwd: '/p/sub',
    pid: childProc.pid, boot: proc.boot, pidStarted: proc.started,
  });
  e.write(`.ccfzf/children/${spawnId}.json`, {
    sessionId: spawnId, agent: 'agy', agentId: childAgentId, name: 'co-cifra-reply', head: 'home-agy', headId, cwd: '/p/sub',
  });
  e.write(`.claude/claude-wt/${childAgentId}.state.json`, { sessionId: childAgentId, state: 'review' });

  const rRename = run(['session', 'rename', '--session-id', spawnId, '--to', 'co-cifra-done'], [], env);
  assert.equal(rRename.code, 0, rRename.stdout + rRename.stderr);

  const rClose = await runAsync(['session', 'close', '--session-id', spawnId, '--wait', '5'], [], env);
  assert.equal(rClose.code, 0, rClose.stdout + rClose.stderr);
  assert.equal(rClose.json.ok, true);
  assert.equal(rClose.json.closed, true);
  assert.equal(rClose.json.name, 'co-cifra-done');
});

test('Cross-vendor: agy head запускает Claude-ребёнка (--agent claude) по шине, отказывает на --fork и старую обёртку', async (t) => {
  const env = agyHead(e);
  symlinkSync(WT_NEW, join(e.home, 'bin', 'claude-wt-new'));
  e.tracker('nb', { projects: ['/p/demo'] });
  assert.equal(run(['head', 'mark'], [], env).code, 0);
  const taskSrc = join(e.home, 'consult.md');
  writeFileSync(taskSrc, 'Задача консультанту\n', 'utf8');

  const d = run([
    'session', 'spawn', '--agent', 'claude', '--task', 'consult', '--cwd', '/p/demo',
    '--model', 'opus', '--no-advisor', '--permission-mode', 'auto', '--prompt-file', taskSrc,
    '--dry-run', '--full',
  ], [], env);
  assert.equal(d.code, 0, d.stdout + d.stderr);
  assert.equal(d.json.agent, undefined);
  assert.equal(d.json.agentFile, undefined);
  assert.equal(d.json.model, 'opus');
  assert.equal(d.json.noAdvisor, true);
  assert.equal(d.json.body.permissionMode, 'auto');
  assert.match(d.json.intro, new RegExp(`claude-wt msg send --to ${env.ANTIGRAVITY_CONVERSATION_ID}`));
  assert.match(d.json.intro, /SendMessage не используй/);
  assert.doesNotMatch(d.json.intro, /SendMessage на "/);

  // Живой запуск через mock-менеджер возвращает bus handshake в next и не пишет .agent.
  const mgr = await mockManager((_path, body) => ({
    status: 200,
    body: { ok: true, sessionId: body.sessionId, name: body.name },
  }));
  t.after(() => mgr.close());
  const live = await runAsync([
    'session', 'spawn', '--agent', 'claude', '--task', 'consult', '--cwd', '/p/demo',
    '--model', 'opus', '--no-advisor', '--permission-mode', 'auto', '--prompt-file', taskSrc,
    '--url', mgr.url,
  ], [], env);
  assert.equal(live.code, 0, live.stdout + live.stderr);
  assert.equal(live.json.agent, undefined);
  assert.match(live.json.next, new RegExp(`claude-wt msg send --to ${live.json.sessionId} --file`));
  assert.doesNotMatch(live.json.next, /SendMessage/);

  // --fork из agy head отказывает даже с --agent claude.
  const rFork = run([
    'session', 'spawn', '--agent', 'claude', '--task', 'consult', '--cwd', '/p/demo',
    '--fork', '--prompt-file', taskSrc, '--dry-run',
  ], [], env);
  assert.equal(rFork.code, 1, rFork.stdout);
  assert.match(rFork.json.error, /--fork/);

  // Без маркера CCFZF_CROSS_AGENT_SPAWN_V1 в claude-wt-new — отказ до запуска.
  const oldBin = join(e.home, 'old-bin');
  mkdirSync(oldBin, { recursive: true });
  const oldWt = join(oldBin, 'claude-wt-new');
  writeFileSync(oldWt, '#!/bin/sh\n# f=$side_dir/$sid.model f=$side_dir/$sid.no-advisor\n', 'utf8');
  chmodSync(oldWt, 0o755);
  const rOld = run([
    'session', 'spawn', '--agent', 'claude', '--task', 'consult', '--cwd', '/p/demo',
    '--model', 'opus', '--no-advisor', '--prompt-file', taskSrc, '--dry-run',
  ], [], { ...env, PATH: `${oldBin}:/usr/bin:/bin` });
  assert.equal(rOld.code, 1, rOld.stdout);
  assert.match(rOld.json.why, /CCFZF_CROSS_AGENT_SPAWN_V1/);
});
