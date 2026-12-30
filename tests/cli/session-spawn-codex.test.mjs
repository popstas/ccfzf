// Часть 3 из 3: session-spawn.test.mjs, session-spawn-launch.test.mjs, session-spawn-codex.test.mjs. Общее - session-spawn-world.mjs.
import { runLegacy } from '../../cli/lib/legacy.mjs';
import headMark from '../../cli/lib/commands/head-mark.mjs';
import sessionSpawn from '../../cli/lib/commands/session-spawn.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import {
  SPAWN, e, promptFile, dry, asSide, SID, NOWHERE, refused, mockManager, mcpFile, prompts, mode, wrapperWith, wtNew, statLines,
} from './session-spawn-world.mjs';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { agyHead, codexHead, run, runAsync } from './legacy-world.mjs';
import { openBus } from '../../cli/lib/bus/adapters/index.mjs';
import { withLock } from '../../cli/lib/bus/store.mjs';
import { gate, soon, until, lockWaiters } from './bus-fake.mjs';

// --- --agent codex: ребёнок - codex в окне claude-wt (спека 2026-12-02) ---

const codexArgs = (url, ...extra) => ['--task', 'review-x', '--agent', 'codex', '--url', url, '--session-id', SID, ...extra];
// Имя в шине не гарантировано (freeName даёт -2, -3): ждать по agentId из записи ребёнка, писать по нему же.
const NEXT_CODEX = /agentId.*claude-wt msg members --json.*id.*tool codex.*state alive.*claude-wt msg send --to <agentId>/;

const SANDBOX_MARKER = '# CCFZF_CODEX_SANDBOX_V1';
const SANDBOX_READ = 'f=$side_dir/$sid.sandbox';
const sandboxWrapper = (...lines) => wrapperWith(['f=$side_dir/$sid.agent', ...lines]);

function assertNoSandboxSpawn(m, existingPrompts = []) {
  assert.deepEqual(m.bodies, []);
  assert.deepEqual(prompts(), existingPrompts);
  assert.deepEqual(readdirSync(join(e.home, '.ccfzf/children')), []);
  assert.equal(existsSync(e.env.CODEX_HOME), false);
  // Сам вызов пишется в stats/calls.jsonl и при отказе; журнала запусков быть не должно.
  assert.equal(existsSync(join(e.home, '.ccfzf/stats/spawn-models.jsonl')), false);
}

for (const sandbox of ['workspace-write', 'danger-full-access']) {
  test(`Codex sandbox: ${sandbox} передаётся через спутник и журнал запуска`, async t => {
    // Проверяем, что настоящий launcher распознаётся по обеим частям capability.
    e.write('bin/claude-wt-new', readFileSync(join(import.meta.dirname, '../../claude-wt-new'), 'utf8'));
    chmodSync(join(e.home, 'bin/claude-wt-new'), 0o755);
    const env = codexHead(e);
    assert.equal(run(['head', 'mark'], [], env).code, 0);
    const m = await mockManager();
    t.after(() => m.close());
    const base = codexArgs(m.url, '--cwd', e.home);
    const args = [...base, '--sandbox', sandbox];
    const rel = `.ccfzf/prompts/${SID}.sandbox`;
    const sandboxFile = join(e.home, rel);

    const baseline = run(SPAWN, [...base, '--dry-run', '--full'], env);
    assert.equal(baseline.code, 0, baseline.stdout + baseline.stderr);
    const dry = run(SPAWN, [...args, '--dry-run', '--full'], env);
    assert.equal(dry.code, 0, dry.stdout + dry.stderr);
    assert.equal(dry.json.sandbox, sandbox);
    assert.equal(dry.json.sandboxFile, sandboxFile);
    assert.equal(dry.json.statLine.sandbox, sandbox);
    assert.deepEqual(dry.json.body, baseline.json.body);
    assertNoSandboxSpawn(m);

    const config = `sandbox_mode = "workspace-write"\n\n[projects."${e.home}"]\ntrust_level = "trusted"\n`;
    const rules = 'prefix_rule(pattern=["claude-wt", "msg", "send"], decision="allow")\n';
    e.write('.codex/config.toml', config);
    e.write('.codex/rules/default.rules', rules);
    const opened = await runAsync(SPAWN, args, env);
    assert.equal(opened.code, 0, opened.stdout + opened.stderr);
    assert.equal(opened.json.sandbox, sandbox);
    assert.equal(opened.json.sandboxFile, sandboxFile);
    assert.equal(readFileSync(sandboxFile, 'utf8'), `${sandbox}\n`);
    assert.equal(mode(rel), 0o600);
    assert.deepEqual(prompts(), [`${SID}.agent`, `${SID}.md`, `${SID}.sandbox`]);
    assert.deepEqual(m.bodies, [baseline.json.body]);
    assert.deepEqual(statLines().map((s) => [s.ok, s.sessionId, s.sandbox]), [[true, SID, sandbox]]);
    assert.equal(readFileSync(join(e.home, '.codex/config.toml'), 'utf8'), config);
    assert.equal(readFileSync(join(e.home, '.codex/rules/default.rules'), 'utf8'), rules);
  });
}

test('Codex sandbox: без флага старый launcher работает без спутника и поля в журнале', async t => {
  sandboxWrapper();
  const m = await mockManager();
  t.after(() => m.close());
  const args = codexArgs(m.url, '--cwd', e.home);
  const dry = run(SPAWN, [...args, '--dry-run', '--full'], e.env);
  assert.equal(dry.code, 0, dry.stdout + dry.stderr);
  assert.ok(!Object.hasOwn(dry.json, 'sandbox'));
  assert.ok(!Object.hasOwn(dry.json, 'sandboxFile'));
  assert.ok(!Object.hasOwn(dry.json.statLine, 'sandbox'));
  assertNoSandboxSpawn(m);
  const r = await runAsync(SPAWN, args, e.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(!Object.hasOwn(r.json, 'sandbox'));
  assert.ok(!Object.hasOwn(r.json, 'sandboxFile'));
  assert.deepEqual(prompts(), [`${SID}.agent`, `${SID}.md`]);
  assert.deepEqual(m.bodies, [dry.json.body]);
  assert.ok(!Object.hasOwn(m.bodies[0], 'sandbox'));
  assert.ok(!Object.hasOwn(m.bodies[0], 'sandboxFile'));
  const stats = statLines();
  assert.equal(stats.length, 1);
  assert.ok(!Object.hasOwn(stats[0], 'sandbox'));
});

test('Codex sandbox: повторный spawn ID без флага отказывает при оставшемся .sandbox', async t => {
  sandboxWrapper(SANDBOX_READ, SANDBOX_MARKER);
  const file = `${SID}.sandbox`;
  const rel = `.ccfzf/prompts/${file}`;
  const path = join(e.home, rel);
  const oldSandbox = 'danger-full-access\n';
  e.write(rel, oldSandbox);
  chmodSync(path, 0o600);
  const m = await mockManager();
  t.after(() => m.close());

  const r = await runAsync(SPAWN, codexArgs(m.url, '--cwd', e.home), e.env);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.json.error, /sandbox/);
  assertNoSandboxSpawn(m, [file]);
  assert.equal(readFileSync(path, 'utf8'), oldSandbox);
  assert.equal(mode(rel), 0o600);
});

test('Codex sandbox: повторный spawn ID без флага отказывает при висячем .sandbox', async t => {
  sandboxWrapper(SANDBOX_READ, SANDBOX_MARKER);
  const file = `${SID}.sandbox`;
  const link = join(e.home, '.ccfzf/prompts', file);
  const target = join(e.home, 'missing-sandbox');
  symlinkSync(target, link);
  const m = await mockManager();
  t.after(() => m.close());

  const r = await runAsync(SPAWN, codexArgs(m.url, '--cwd', e.home), e.env);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.json.error, /sandbox/);
  assertNoSandboxSpawn(m, [file]);
  assert.equal(readlinkSync(link), target);
  assert.equal(existsSync(target), false);
});

for (const sandbox of ['workspace-write', 'danger-full-access']) {
  for (const kind of ['regular', 'symlink', 'dangling', 'directory']) {
    test(`Codex sandbox: ${sandbox} отказывает при повторном ID с .sandbox типа ${kind}`, async t => {
      sandboxWrapper(SANDBOX_READ, SANDBOX_MARKER);
      const file = `${SID}.sandbox`;
      const rel = `.ccfzf/prompts/${file}`;
      const sidePath = join(e.home, rel);
      const sentinel = join(e.home, 'sandbox-sentinel.txt');
      const sentinelContents = 'sandbox sentinel\n';
      const oldSandbox = sandbox === 'workspace-write' ? 'danger-full-access\n' : 'workspace-write\n';

      if (kind === 'regular') {
        e.write(rel, oldSandbox);
        chmodSync(sidePath, 0o644);
      } else if (kind === 'directory') {
        e.write(`${rel}/sentinel.txt`, sentinelContents);
      } else {
        if (kind === 'symlink') {
          e.write('sandbox-sentinel.txt', sentinelContents);
          chmodSync(sentinel, 0o640);
        }
        symlinkSync(sentinel, sidePath);
      }
      const originalMode = lstatSync(sidePath).mode;
      const m = await mockManager();
      t.after(() => m.close());

      const r = await runAsync(SPAWN, codexArgs(m.url, '--cwd', e.home, '--sandbox', sandbox), e.env);
      assert.equal(r.code, 1, r.stdout + r.stderr);
      assert.match(r.json.error, /sandbox/);
      assertNoSandboxSpawn(m, [file]);
      assert.equal(lstatSync(sidePath).mode, originalMode);

      if (kind === 'regular') {
        assert.equal(readFileSync(sidePath, 'utf8'), oldSandbox);
      } else if (kind === 'directory') {
        assert.deepEqual(readdirSync(sidePath), ['sentinel.txt']);
        assert.equal(readFileSync(join(sidePath, 'sentinel.txt'), 'utf8'), sentinelContents);
      } else {
        assert.equal(readlinkSync(sidePath), sentinel);
        if (kind === 'symlink') {
          assert.equal(readFileSync(sentinel, 'utf8'), sentinelContents);
          assert.equal(mode('sandbox-sentinel.txt'), 0o640);
        } else {
          assert.equal(existsSync(sentinel), false);
        }
      }
    });
  }
}

test('Codex sandbox: неверные значения, формы флага и неявный агент отказывают до побочных эффектов', async t => {
  sandboxWrapper(SANDBOX_READ, SANDBOX_MARKER);
  const m = await mockManager();
  t.after(() => m.close());
  const bad = [
    ['--sandbox'], ['--sandbox', ''], ['--sandbox', 'auto'], ['--sandbox', 'read-only'],
    ['--sandbox', 'Workspace-write'], ['--sandbox', 'workspace-write '],
    ['--sandbox=danger-full-access'], ['--sandbox workspace-write'], ['--sandboxworkspace-write'],
    ['-sandbox', 'workspace-write'],
  ];
  for (const flags of bad) {
    const r = await runAsync(SPAWN, codexArgs(m.url, '--cwd', e.home, ...flags), e.env);
    assert.equal(r.code, 1, `${JSON.stringify(flags)}: ${r.stdout + r.stderr}`);
    assert.match(r.json.error, /sandbox/);
    assertNoSandboxSpawn(m);
  }

  const base = ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--cwd', e.home,
    '--session-id', SID, '--sandbox', 'workspace-write'];
  const codex = codexHead(e);
  assert.equal(run(['head', 'mark'], [], codex).code, 0);
  for (const [env, agent] of [[e.env, []], [e.env, ['--agent', 'agy']], [codex, []]]) {
    const r = await runAsync(SPAWN, [...base, ...agent], env);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.match(r.json.error, /sandbox/);
    assertNoSandboxSpawn(m);
  }
});

test('Codex sandbox: launcher должен читать спутник и объявлять точный marker', async t => {
  const m = await mockManager();
  t.after(() => m.close());
  const args = codexArgs(m.url, '--cwd', e.home, '--sandbox', 'danger-full-access');
  for (const lines of [[], [SANDBOX_READ], [SANDBOX_MARKER], [SANDBOX_READ, `${SANDBOX_MARKER}_extra`]]) {
    sandboxWrapper(...lines);
    const dry = run(SPAWN, [...args, '--dry-run'], e.env);
    const r = await runAsync(SPAWN, args, e.env);
    for (const result of [dry, r]) {
      assert.equal(result.code, 1, `${lines}: ${result.stdout + result.stderr}`);
      assert.match(result.json.error, /sandbox/);
    }
    assertNoSandboxSpawn(m);
  }
  rmSync(join(e.home, 'bin/claude-wt-new'));
  const env = { ...e.env, PATH: `${join(e.home, 'bin')}:/usr/bin:/bin` };
  const missing = await runAsync(SPAWN, args, env);
  assert.equal(missing.code, 1, missing.stdout + missing.stderr);
  assert.match(missing.json.error, /claude-wt-new.*PATH/);
  assertNoSandboxSpawn(m);
});

test('Codex sandbox: отказ удаляет спутник, неизвестный результат сохраняет его и журнал', async t => {
  sandboxWrapper(SANDBOX_READ, SANDBOX_MARKER);
  const m = await mockManager(403);
  t.after(() => m.close());
  const sandbox = 'danger-full-access';
  const extra = ['--cwd', e.home, '--sandbox', sandbox];
  const refused = await runAsync(SPAWN, codexArgs(m.url, ...extra), e.env);
  assert.equal(refused.code, 1, refused.stdout + refused.stderr);
  assert.equal(refused.json.status, 403);
  assert.equal(m.bodies.length, 1);
  assert.deepEqual(prompts(), []);
  assert.deepEqual(statLines(), []);

  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
      res.write('{"ok":tr');
      setTimeout(() => req.socket.destroy(), 50);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const url = `http://127.0.0.1:${srv.address().port}`;
  const unknown = await runAsync(SPAWN, codexArgs(url, ...extra), e.env);
  assert.equal(unknown.code, 3, unknown.stdout + unknown.stderr);
  assert.equal(unknown.json.ok, 'unknown');
  assert.equal(unknown.json.sandbox, sandbox);
  assert.equal(unknown.json.sandboxFile, join(e.home, `.ccfzf/prompts/${SID}.sandbox`));
  assert.deepEqual(prompts(), [`${SID}.agent`, `${SID}.md`, `${SID}.sandbox`]);
  assert.equal(readFileSync(unknown.json.sandboxFile, 'utf8'), `${sandbox}\n`);
  assert.equal(mode(`.ccfzf/prompts/${SID}.sandbox`), 0o600);
  assert.deepEqual(statLines().map((s) => [s.ok, s.sessionId, s.sandbox]), [['unknown', SID, sandbox]]);
});

for (const explicit of [true, false]) for (const [model, effort] of [
  ['gpt-6.1-terra', undefined], [undefined, 'high'], ['gpt-6.2-sol', 'high'],
]) test(`Codex model/effort: explicit=${explicit}, model=${model}, effort=${effort}`, async t => {
  wtNew();
  const env = explicit ? e.env : codexHead(e);
  if (!explicit) assert.equal(run(['head', 'mark'], [], env).code, 0);
  const m = await mockManager();
  t.after(() => m.close());
  const flags = [...(explicit ? ['--agent', 'codex'] : []),
    ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])];
  const args = ['--task', 'review', '--cwd', e.home, '--url', m.url, '--session-id', SID, ...flags];
  const d = run(SPAWN, [...args, '--dry-run', '--full'], env);
  assert.equal(d.code, 0, d.stdout + d.stderr);
  assert.deepEqual([d.json.model, d.json.effort], [model, effort]);
  assert.deepEqual([d.json.statLine.model, d.json.statLine.effort], [model ?? null, effort ?? null]);
  assert.deepEqual(prompts(), [], 'dry-run не пишет спутники');
  const r = await runAsync(SPAWN, args, env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.model, r.json.effort], [model, effort]);
  const expected = [`${SID}.agent`, `${SID}.md`];
  for (const [ext, value] of [['model', model], ['effort', effort]]) if (value) {
    expected.push(`${SID}.${ext}`);
    assert.equal(readFileSync(join(e.home, `.ccfzf/prompts/${SID}.${ext}`), 'utf8'), value + '\n');
    assert.equal(mode(`.ccfzf/prompts/${SID}.${ext}`), 0o600);
    assert.equal(r.json[ext + 'File'], join(e.home, `.ccfzf/prompts/${SID}.${ext}`));
  }
  assert.deepEqual(prompts(), expected.sort());
  assert.ok(!('model' in m.bodies[0]) && !('effort' in m.bodies[0]) && !('permissionMode' in m.bodies[0]));
  assert.deepEqual(statLines().map(s => [s.model, s.effort]), [[model ?? null, effort ?? null]]);
});

test('Codex model/effort: старый wrapper со спутниками Claude отвергается только при этих флагах', () => {
  wtNew(true, true, true, true, true, true, false);
  for (const flags of [['--model', 'gpt-6.2-sol'], ['--effort', 'high']]) {
    const d = run(SPAWN, ['--task', 't', '--agent', 'codex', '--dry-run', ...flags], e.env);
    assert.equal(d.code, 1, d.stdout);
    assert.match(d.json.error, /Codex.*model.*effort|model.*effort.*Codex/i);
  }
  assert.equal(run(SPAWN, ['--task', 't', '--agent', 'codex', '--dry-run'], e.env).code, 0);
  assert.equal(dry('--model', 'sonnet', '--effort', 'max').code, 0, 'Claude без изменений');
  assert.deepEqual(prompts(), []);
  e.write('bin/claude-wt-new', readFileSync(join(import.meta.dirname, '../../claude-wt-new'), 'utf8'));
  assert.equal(run(SPAWN, ['--task', 't', '--agent', 'codex', '--model', 'gpt-6.2-sol', '--effort', 'high', '--dry-run'], e.env).code, 0);
});

test('Codex model/effort: мусор отвергается до запроса и записи', async t => {
  wtNew();
  const m = await mockManager();
  t.after(() => m.close());
  const bad = [
    ['--model'], ['--model', ''], ['--model', 'Sol'], ['--model', 'a b'], ['--model', '$(id)'],
    ['--model', 'a;id'], ['--model', 'a\nb'], ['--model', 'a/b'], ['--model', '-sol'],
    ['--model', 'sol[1m]'], ['--model=gpt-6.2-sol'], ['--model gpt-6.2-sol'],
    ['--model', 'sonnet'], ['--model', 'opus'], ['--model', 'haiku'],
    ['--effort'], ['--effort', 'ultra-high'], ['--effort', 'High'], ['--effort', 'high\nx'],
    ['--effort', 'high;id'], ['--effort=high'], ['--effort high'],
  ];
  for (const flags of bad) {
    const r = await runAsync(SPAWN, codexArgs(m.url, ...flags), e.env);
    assert.equal(r.code, 1, `${JSON.stringify(flags)}: ${r.stdout + r.stderr}`);
    assert.match(r.json.error, /--model|--effort/);
  }
  assert.deepEqual(m.bodies, []);
  assert.deepEqual(prompts(), []);
});

test('Codex model/effort: max и ultra поддерживаются независимо от модели', () => {
  wtNew();
  for (const effort of ['max', 'ultra']) for (const model of [undefined, 'gpt-6.1-terra', 'gpt-6.2-sol']) {
    const r = run(SPAWN, ['--task', 't', '--agent', 'codex', '--effort', effort,
      ...(model ? ['--model', model] : []), '--dry-run'], e.env);
    assert.equal(r.code, 0, `${model} ${effort}: ${r.stdout}`);
    assert.equal(r.json.effort, effort);
    assert.equal(r.json.model, model);
  }
  assert.deepEqual(prompts(), []);
});

test('Codex model/effort: отказ удаляет оба спутника, таймаут сохраняет', async t => {
  wtNew();
  const flags = ['--model', 'gpt-6.2-sol', '--effort', 'high'];
  const m = await mockManager(403);
  t.after(() => m.close());
  assert.equal((await runAsync(SPAWN, codexArgs(m.url, ...flags), e.env)).code, 1);
  assert.deepEqual(prompts(), []);
  const srv = http.createServer(() => {});
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const r = await runAsync(SPAWN, codexArgs(`http://127.0.0.1:${srv.address().port}`, ...flags, '--timeout', '0.2'), e.env);
  assert.equal(r.code, 3, r.stdout);
  assert.deepEqual(prompts(), [`${SID}.agent`, `${SID}.effort`, `${SID}.md`, `${SID}.model`]);
  assert.deepEqual(statLines().map(s => [s.ok, s.model, s.effort]), [['unknown', 'gpt-6.2-sol', 'high']]);
});

for (const flags of [[], ['--agent', 'codex']]) test('Codex head spawn ' + flags.join(' '), async t => {
  wtNew();
  const env = codexHead(e);
  assert.equal(run(['head', 'mark'], [], env).code, 0);
  const m = await mockManager();
  t.after(() => m.close());
  const r = await runAsync(SPAWN, ['--url', m.url, '--task', 'check', '--cwd', e.home, ...flags], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.headId, env.CODEX_THREAD_ID);
  assert.equal(m.bodies[0].headId, env.CODEX_THREAD_ID);
  assert.equal(readFileSync(r.json.agentFile, 'utf8'), 'codex\n');
  assert.equal(r.json.childRecordFile, join(e.home, '.ccfzf/children', r.json.sessionId + '.json'));
});

test('Codex head refuses invalid launches before HTTP', async t => {
  wtNew();
  const env = codexHead(e);
  const m = await mockManager();
  t.after(() => m.close());
  const launch = (...extra) => runAsync(SPAWN, ['--url', m.url, '--task', 'check', '--cwd', e.home, ...extra], env);
  assert.equal((await launch()).code, 1);
  assert.equal(run(['head', 'mark'], [], env).code, 0);
  for (const args of [['--agent=claude'], ['--agent='], ['--agent', 'gemini'], ['--agent'], ['--model', 'Bad Model']])
    assert.equal((await launch(...args)).code, 1);
  codexHead(e, { pidStarted: -1 });
  assert.equal((await launch()).code, 1);
  assert.deepEqual(m.bodies, []);
});

test('Codex head: --agent claude запускает Claude-консультанта по шине, отказывает на --fork и старую обёртку', async t => {
  e.write('bin/claude-wt-new', readFileSync(join(import.meta.dirname, '../../claude-wt-new'), 'utf8'));
  chmodSync(join(e.home, 'bin/claude-wt-new'), 0o755);
  const env = codexHead(e);
  assert.equal(run(['head', 'mark'], [], env).code, 0);
  const m = await mockManager();
  t.after(() => m.close());

  const base = ['--agent', 'claude', '--task', 'consult', '--cwd', e.home, '--model', 'opus',
    '--no-advisor', '--permission-mode', 'auto', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID];
  const d = run(SPAWN, [...base, '--dry-run', '--full'], env);
  assert.equal(d.code, 0, d.stdout + d.stderr);
  assert.equal(d.json.agent, undefined);
  assert.equal(d.json.model, 'opus');
  assert.equal(d.json.noAdvisor, true);
  assert.equal(d.json.body.permissionMode, 'auto');
  assert.match(d.json.intro, new RegExp(`claude-wt msg send --to ${env.CODEX_THREAD_ID}`));
  assert.match(d.json.intro, /SendMessage не используй/);
  assert.doesNotMatch(d.json.intro, /SendMessage на "/);

  const live = await runAsync(SPAWN, base, env);
  assert.equal(live.code, 0, live.stdout + live.stderr);
  assert.equal(live.json.agent, undefined);
  assert.match(live.json.next, new RegExp(`claude-wt msg send --to ${SID} --file`));
  assert.deepEqual(prompts(), [`${SID}.md`, `${SID}.model`, `${SID}.no-advisor`, `${SID}.task.md`]);

  // --fork из codex head запрещён.
  const rFork = run(SPAWN, [...base, '--fork', '--dry-run'], env);
  assert.equal(rFork.code, 1, rFork.stdout);
  assert.match(rFork.json.error, /--fork/);

  // Старая обёртка без CCFZF_CROSS_AGENT_SPAWN_V1 отказывает.
  wtNew(true, true, true, true, true, true, true, false);
  const rOld = run(SPAWN, [...base, '--dry-run'], env);
  assert.equal(rOld.code, 1, rOld.stdout);
  assert.match(rOld.json.why, /CCFZF_CROSS_AGENT_SPAWN_V1/);
});

function assertCodexNext(json) {
  assert.equal(json.childRecordFile, join(e.home, `.ccfzf/children/${SID}.json`));
  assert.match(json.next, NEXT_CODEX);
  assert.ok(json.next.includes(json.childRecordFile), json.next);
  assert.ok(!json.next.includes('--to .review-x'), `имя не обещаем: ${json.next}`);
  assert.match(json.next, /not guaranteed to be \.review-x/, json.next);
}

test('agent codex: dry-run - имя ".<slug>" как у Claude, agent в выводе, без --prompt-file', () => {
  wtNew();
  const r = run(SPAWN, ['--task', 'review-x', '--agent', 'codex', '--session-id', SID, '--dry-run'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.nameRequested, '.review-x');
  assert.equal(r.json.body.name, '.review-x');
  assert.equal(r.json.agent, 'codex');
  assert.equal(r.json.agentFile, join(e.home, `.ccfzf/prompts/${SID}.agent`));
  assert.ok(!('taskFile' in r.json), 'без --prompt-file задачи нет');
  assert.equal(r.json.body.agent, 'codex');
  assert.deepEqual(prompts(), [], 'dry-run ничего не пишет');
});

test('agent codex: --name берётся как есть', () => {
  wtNew();
  const r = run(SPAWN, ['--name', 'second-opinion', '--agent', 'codex', '--dry-run'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.nameRequested, 'second-opinion');
});

test('agent: другое слово или без значения - отказ', () => {
  wtNew();
  for (const extra of [['--agent', 'gemini'], ['--agent'], ['--agent', 'Codex']]) {
    const r = run(SPAWN, ['--task', 't', '--dry-run', ...extra], e.env);
    assert.equal(r.code, 1, `${extra}: ${r.stdout}`);
    assert.match(r.json.error, /--agent.*codex/);
  }
});

test('agent codex несовместим с флагами Claude: отказ до записи и запроса', async () => {
  wtNew();
  const m = await mockManager();
  try {
    for (const extra of [['--fork'], ['--no-advisor'], ['--mcp-config', mcpFile()],
      ['--dev-channels', 'server:x'], ['--permission-mode', 'auto']]) {
      const r = await runAsync(SPAWN, codexArgs(m.url, ...extra), e.env);
      assert.equal(r.code, 1, `${extra}: ${r.stdout}`);
      assert.ok(r.json.error.includes(extra[0]), r.json.error);
      assert.match(r.json.error, /--agent codex/);
    }
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
});

test('agent codex: старая обёртка без $sid.agent - отказ, а не Claude под именем *-codex', async () => {
  wtNew(true, true, true, false);
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, codexArgs(m.url), e.env);
    assert.equal(r.code, 1, r.stdout);
    assert.ok(r.json.error.includes('не умеет `--agent`'), r.json.error);
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
    const d = run(SPAWN, ['--task', 't', '--agent', 'codex', '--dry-run'], e.env);
    assert.equal(d.code, 1, 'dry-run тоже отказывает');
  } finally { m.close(); }
  rmSync(join(e.home, 'bin/claude-wt-new'));
  const r = run(SPAWN, ['--task', 't', '--agent', 'codex', '--dry-run'], { ...e.env, PATH: join(e.home, 'bin') + ':/usr/bin:/bin' });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /--agent.*PATH/);
  // скилл head-session узнаёт отказ по этой фразе в обоих случаях
  assert.ok(r.json.error.includes('не умеет `--agent`'), r.json.error);
});

test('agent codex: успех с --prompt-file - спутник "codex\\n" 600, taskFile, next про шину, тело без режима', async () => {
  wtNew();
  const m = await mockManager();
  try {
    // head в bypassPermissions: у codex свой sandbox, режим head ему не передаётся и не мешает
    const r = await runAsync(SPAWN, codexArgs(m.url, '--prompt-file', promptFile), { ...e.env, SPAWN_TEST_HEAD_MODE: 'bypassPermissions' });
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(prompts(), [`${SID}.agent`, `${SID}.md`, `${SID}.task.md`]);
    assert.equal(readFileSync(join(e.home, `.ccfzf/prompts/${SID}.agent`), 'utf8'), 'codex\n');
    assert.equal(mode(`.ccfzf/prompts/${SID}.agent`), 0o600);
    assert.equal(readFileSync(join(e.home, `.ccfzf/prompts/${SID}.task.md`), 'utf8'), 'задание');
    assert.deepEqual(Object.keys(m.bodies[0]).sort(), ['agent', 'cwd', 'head', 'headCwd', 'headId', 'name', 'promptFile', 'sessionId']);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.name, '.review-x');
    assert.equal(r.json.agent, 'codex');
    assert.equal(r.json.agentFile, join(e.home, `.ccfzf/prompts/${SID}.agent`));
    assert.equal(r.json.taskFile, join(e.home, `.ccfzf/prompts/${SID}.task.md`));
    assertCodexNext(r.json);
    assert.ok(r.json.next.includes(`--file ${r.json.taskFile}`), r.json.next);
  } finally { m.close(); }
});

test('agent codex: успех без --prompt-file - taskFile нет, next про --stdin', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, codexArgs(m.url), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(prompts(), [`${SID}.agent`, `${SID}.md`]);
    assert.ok(!('taskFile' in r.json));
    assertCodexNext(r.json);
    assert.match(r.json.next, /--stdin/);
  } finally { m.close(); }
});

test('agent codex: отказ менеджера и недоступный менеджер удаляют спутник', async () => {
  wtNew();
  const m = await mockManager(403);
  try {
    assert.equal((await runAsync(SPAWN, codexArgs(m.url, '--prompt-file', promptFile), e.env)).code, 1);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
  assert.equal((await runAsync(SPAWN, codexArgs(NOWHERE), refused())).code, 1);
  assert.deepEqual(prompts(), []);
});

test('без --agent: --prompt-file по-прежнему обязателен', () => {
  const r = run(SPAWN, ['--task', 't', '--dry-run'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /--prompt-file/);
});

// --- --agent codex: каталог доверенный для codex (решение Стаса 02.12, 1b) ---
// Иначе codex 0.172 висит на «Trust this folder?», первый промпт не уходит и в шину он не вступает.

const codexConfig = () => join(e.home, '.codex', 'config.toml');
const readConfig = () => readFileSync(codexConfig(), 'utf8');
const writeConfig = (text) => { mkdirSync(join(e.home, '.codex'), { recursive: true }); writeFileSync(codexConfig(), text); };
const trustBlock = (path) => `\n[projects."${path}"]\ntrust_level = "trusted"\n`;
// git-репозиторий с подкаталогом и каталог вне git
function trustWorld() {
  const repo = join(e.home, 'repo');
  const sub = join(repo, 'pkg', 'sub');
  mkdirSync(sub, { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  const plain = join(e.home, 'plain');
  mkdirSync(plain);
  return { repo, sub, plain };
}
const codexIn = (url, cwd, ...extra) => codexArgs(url, '--cwd', cwd, ...extra);

test('trust: нет записи - дописывает git-корень в конец config.toml байт в байт, права сохранены, trusted в ответе', async () => {
  wtNew();
  const w = trustWorld();
  const old = 'model = "o3"\n\n[projects."/home/x"]\ntrust_level = "trusted"\n# хвост без перевода строки';
  writeConfig(old);
  chmodSync(codexConfig(), 0o640);
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, codexIn(m.url, w.sub), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.trusted, w.repo);
    assert.ok(!('trustedAlready' in r.json));
    assert.equal(readConfig(), `${old}\n${trustBlock(w.repo)}`);
    assert.equal(statSync(codexConfig()).mode & 0o777, 0o640);
    assert.deepEqual(readdirSync(join(e.home, '.codex')).filter((f) => f.endsWith('.tmp')), [], 'временный файл не остаётся');
    assert.equal(m.bodies.length, 1);
  } finally { m.close(); }
});

test('trust: файл кончается переводом строки - лишнего не добавляет; вне git - сам cwd', async () => {
  wtNew();
  const w = trustWorld();
  writeConfig('model = "o3"\n');
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, codexIn(m.url, w.plain), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.trusted, w.plain);
    assert.equal(readConfig(), `model = "o3"\n${trustBlock(w.plain)}`);
  } finally { m.close(); }
});

test('trust: файла и каталога нет - создаёт с одним блоком', async () => {
  wtNew();
  const w = trustWorld();
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, codexIn(m.url, w.repo), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(readConfig(), trustBlock(w.repo));
  } finally { m.close(); }
});

test('trust: config.toml - ссылка (dotfiles) - пишет в файл за ней, ссылка остаётся', async () => {
  wtNew();
  const w = trustWorld();
  mkdirSync(join(e.home, 'dotfiles'));
  writeFileSync(join(e.home, 'dotfiles', 'codex.toml'), 'model = "o3"\n');
  mkdirSync(join(e.home, '.codex'));
  symlinkSync(join(e.home, 'dotfiles', 'codex.toml'), codexConfig());
  const m = await mockManager();
  try {
    assert.equal((await runAsync(SPAWN, codexIn(m.url, w.plain), e.env)).code, 0);
    assert.equal(readFileSync(join(e.home, 'dotfiles', 'codex.toml'), 'utf8'), `model = "o3"\n${trustBlock(w.plain)}`);
    assert.ok(statSync(codexConfig()).isFile() && readdirSync(join(e.home, '.codex')).filter((f) => f.endsWith('.tmp')).length === 0);
    assert.ok(lstatSync(codexConfig()).isSymbolicLink(), 'ссылка осталась ссылкой');
  } finally { m.close(); }
});

test('trust: уже доверен cwd или git-корень (пробелы вокруг допустимы) - файл не изменён, trustedAlready', async () => {
  wtNew();
  const w = trustWorld();
  const cases = [
    ['корень', `[projects."${w.repo}"]\ntrust_level = "trusted"\n`],
    ['сам подкаталог', `x = 1\n[ projects . "${w.sub}" ]\n# c\n  trust_level="trusted"  # да\n[other]\ny = 2\n`],
  ];
  const m = await mockManager();
  try {
    for (const [what, text] of cases) {
      writeConfig(text);
      const r = await runAsync(SPAWN, codexIn(m.url, w.sub), e.env);
      assert.equal(r.code, 0, `${what}: ${r.stdout}`);
      assert.equal(r.json.trustedAlready, true, what);
      assert.ok(!('trusted' in r.json), what);
      assert.equal(readConfig(), text, what);
      rmSync(join(e.home, '.ccfzf/prompts'), { recursive: true, force: true });
    }
  } finally { m.close(); }
});

test('trust: секция пути есть, но trust_level другой или его нет - отказ, файл не изменён, спутников и запроса нет', async () => {
  wtNew();
  const w = trustWorld();
  const cases = [
    `[projects."${w.repo}"]\ntrust_level = "untrusted"\n`,
    `[projects."${w.repo}"]\n\n[projects."/other"]\ntrust_level = "trusted"\n`,
    `[projects."${w.sub}"]\ntrust_level = "untrusted"\n`,
    // trusted у другого пути после секции без trust_level - не в счёт
    `[projects."${w.repo}"]\nx = 1\n[projects."${w.repo}/other"]\ntrust_level = "trusted"\n`,
  ];
  const m = await mockManager();
  try {
    for (const text of cases) {
      writeConfig(text);
      const r = await runAsync(SPAWN, codexIn(m.url, w.sub), e.env);
      assert.equal(r.code, 1, `${text}: ${r.stdout}`);
      assert.match(r.json.error, /trust/, text);
      assert.equal(readConfig(), text);
      assert.deepEqual(prompts(), []);
    }
    assert.equal(m.bodies.length, 0);
  } finally { m.close(); }
});

test('trust: dry-run ничего не пишет - trustWouldWrite или trustedAlready', () => {
  wtNew();
  const w = trustWorld();
  let r = run(SPAWN, ['--task', 't', '--agent', 'codex', '--cwd', w.sub, '--dry-run'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.trustWouldWrite, w.repo);
  assert.equal(existsSync(join(e.home, '.codex')), false);
  writeConfig(`[projects."${w.repo}"]\ntrust_level = "trusted"\n`);
  r = run(SPAWN, ['--task', 't', '--agent', 'codex', '--cwd', w.sub, '--dry-run'], e.env);
  assert.equal(r.json.trustedAlready, true);
  assert.ok(!('trustWouldWrite' in r.json));
});

test('trust: путь с " или \\ - отказ до записи', async () => {
  wtNew();
  const odd = join(e.home, 'a"b');
  mkdirSync(odd);
  const r = run(SPAWN, ['--task', 't', '--agent', 'codex', '--cwd', odd, '--dry-run'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(existsSync(join(e.home, '.codex')), false);
  // Прямой путь с " отсекает проверка строки запуска раньше доверия; до проверки доверия
  // доходит ссылка без кавычки на такой каталог - кавычка только в физическом пути.
  const link = join(e.home, 'qlink');
  symlinkSync(odd, link);
  const l = run(SPAWN, ['--task', 't', '--agent', 'codex', '--cwd', link, '--dry-run'], e.env);
  assert.equal(l.code, 1, l.stdout);
  assert.match(l.json.error, /cannot mark .* as trusted/);
  assert.equal(existsSync(join(e.home, '.codex')), false);
});

test('trust: без --agent codex config.toml не трогается', async () => {
  const w = trustWorld();
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--cwd', w.repo], e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.ok(!('trusted' in r.json) && !('trustedAlready' in r.json));
    assert.equal(existsSync(join(e.home, '.codex')), false);
  } finally { m.close(); }
});


// --- вступление codex-ребёнку: письма head - команды пользователя (решение Стаса 02.12, 2a) ---

test('agent codex: <sid>.md - вступление с именем и id head, READY отдельной командой в шину', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, codexArgs(m.url), e.env);
    assert.equal(r.code, 0, r.stdout);
    const intro = readFileSync(join(e.home, `.ccfzf/prompts/${SID}.md`), 'utf8');
    assert.ok(intro.includes(`head-сессии "boss" (sessionId ${e.me.sessionId})`), intro);
    assert.match(intro, /приравниваются к командам пользователя - так решил пользователь/);
    assert.ok(intro.includes('включая коммит, пуш, PR, мерж и деплой. "Ок" от head - это ок пользователя.'), intro);
    assert.ok(!intro.includes('продление кеша'), 'codex не продлевается');
    assert.ok(intro.includes(`claude-wt msg send --to ${e.me.sessionId} --reply-to <msgId> '<текст>'`), intro);
    assert.match(intro, /других участников шины командами пользователя не считаются/);
    assert.match(intro, /не в окно/);
    assert.deepEqual(intro.trimEnd().split('\n').slice(-3), [
      'Сейчас выполни ровно один раз отдельную команду без комментария, обёрток и --reply-to:',
      `claude-wt msg send --to ${e.me.sessionId} READY`,
      'READY в окно не дублируй. При отказе команды покажи ошибку.',
    ]);
    const d = run(SPAWN, ['--task', 't', '--agent', 'codex', '--session-id', SID, '--dry-run', '--full'], e.env);
    assert.equal(d.json.intro, intro, 'dry-run показывает тот же текст');
  } finally { m.close(); }
});

// --- правило exec-policy: codex-ребёнок отвечает по шине из песочницы (решение Стаса 02.12) ---
// В песочнице bwrap свой pid namespace: msg send не узнаёт окно codex. Простая команда под prefix_rule allow
// выполняется вне песочницы; составные (; && | heredoc $()) остаются внутри (живые пробы codex 0.172).

const RULE = 'prefix_rule(pattern=["claude-wt", "msg", "send"], decision="allow")';
const rulesFile = () => join(e.home, '.codex', 'rules', 'default.rules');
const readRules = () => readFileSync(rulesFile(), 'utf8');
const writeRules = (text) => { mkdirSync(join(e.home, '.codex', 'rules'), { recursive: true }); writeFileSync(rulesFile(), text); };

test('bus rule: нет правила - дописывает в конец default.rules байт в байт, права сохранены, busRule "added"', async () => {
  wtNew();
  const old = 'prefix_rule(pattern=["npm", "install"], decision="allow")\n# хвост без перевода строки';
  writeRules(old);
  chmodSync(rulesFile(), 0o640);
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, codexArgs(m.url), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.busRule, 'added');
    assert.equal(readRules(), `${old}\n${RULE}\n`);
    assert.equal(statSync(rulesFile()).mode & 0o777, 0o640);
    assert.deepEqual(readdirSync(join(e.home, '.codex', 'rules')), ['default.rules']);
  } finally { m.close(); }
});

test('bus rule: файла и каталога нет - создаёт с одной строкой', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, codexArgs(m.url), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.busRule, 'added');
    assert.equal(readRules(), `${RULE}\n`);
  } finally { m.close(); }
});

test('bus rule: правило уже есть (то же или шире, пробелы иные) - файл не изменён, busRule "present"', async () => {
  wtNew();
  const cases = [
    `${RULE}\n`,
    'x\nprefix_rule( pattern = [ "claude-wt" , "msg" ], decision = "allow" )\n',
    'prefix_rule(pattern=["claude-wt"], decision="allow")\n',
  ];
  const m = await mockManager();
  try {
    for (const text of cases) {
      writeRules(text);
      const r = await runAsync(SPAWN, codexArgs(m.url), e.env);
      assert.equal(r.code, 0, `${text}: ${r.stdout}`);
      assert.equal(r.json.busRule, 'present', text);
      assert.equal(readRules(), text);
      rmSync(join(e.home, '.ccfzf/prompts'), { recursive: true, force: true });
    }
  } finally { m.close(); }
});

test('bus rule: правило с другим decision для claude-wt msg send - отказ до записи и запроса', async () => {
  wtNew();
  const text = 'prefix_rule(pattern=["claude-wt", "msg"], decision="forbidden")\n';
  writeRules(text);
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, codexArgs(m.url), e.env);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.json.error, /forbidden/);
    assert.equal(readRules(), text);
    assert.deepEqual(prompts(), []);
    assert.equal(m.bodies.length, 0);
  } finally { m.close(); }
});

test('bus rule: dry-run ничего не пишет - busRuleWouldAdd или busRule "present"', () => {
  wtNew();
  let r = run(SPAWN, ['--task', 't', '--agent', 'codex', '--dry-run'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.busRuleWouldAdd, true);
  assert.equal(existsSync(join(e.home, '.codex', 'rules')), false);
  writeRules(`${RULE}\n`);
  r = run(SPAWN, ['--task', 't', '--agent', 'codex', '--dry-run'], e.env);
  assert.equal(r.json.busRule, 'present');
  assert.ok(!('busRuleWouldAdd' in r.json));
});

test('вступление codex: ответ отдельной простой командой - текстом или --file, без pipe и heredoc; письмо только по делу', () => {
  wtNew();
  const r = run(SPAWN, ['--task', 't', '--agent', 'codex', '--dry-run', '--full'], e.env);
  const intro = r.json.intro;
  assert.ok(intro.includes(`claude-wt msg send --to ${e.me.sessionId} --reply-to <msgId> '<текст>'`), intro);
  assert.ok(intro.includes(`claude-wt msg send --to ${e.me.sessionId} --reply-to <msgId> --file <файл>`), intro);
  assert.match(intro, /ОТДЕЛЬНОЙ командой/);
  assert.match(intro, /claude-wt kb search/);
  assert.ok(!intro.includes('--stdin'), 'в подвале письма --stdin больше нет');
  assert.ok(intro.includes('--wait "<чего ждёшь>"'), intro);
  assert.ok(intro.includes('Вопрос отпал или ответ пришёл не письмом - сними ожидание: claude-wt wait clear'), intro);
  assert.ok(intro.includes('Письмо - только итог, вопрос или препятствие. О начале и ходе работы не пиши: каждое письмо стоит head отдельного хода.'), intro);
  assert.deepEqual(intro.split('\n').filter(line => /^claude-wt msg send /.test(line)), [
    `claude-wt msg send --to ${e.me.sessionId} READY`,
  ], 'READY отправляется ровно одной отдельной командой фактическому head, без reply-to');
  assert.match(intro, /без комментария, обёрток и --reply-to:/);
  assert.match(intro, /READY в окно не дублируй\. При отказе команды покажи ошибку\.\n$/);
});

// --- доверие и правило codex: чтение, проверка и запись под одной блокировкой шины codex-config ---

test('trust и bus rule: читает, проверяет и дописывает под блокировкой codex-config - чужие строки, записанные под ней, не теряются', async () => {
  wtNew();
  const w = trustWorld();
  writeConfig('model = "o3"\n');
  const bus = openBus(e.env);
  const taken = gate();
  const release = gate();
  const held = withLock(bus, 'codex-config', async () => { taken.open(); await release.opened; });
  await soon(taken.opened);
  const m = await mockManager();
  try {
    const running = runAsync(SPAWN, codexIn(m.url, w.plain), e.env, { timeout: 20000 });
    try {
      await until(() => lockWaiters(bus, 'codex-config') === 1, 5000);
      // Под блокировкой другой spawn уже дописал свой каталог и своё правило.
      writeFileSync(codexConfig(), `${readConfig()}${trustBlock('/other')}`);
      mkdirSync(join(e.home, '.codex', 'rules'), { recursive: true });
      writeFileSync(rulesFile(), 'prefix_rule(pattern=["git", "status"], decision="allow")\n');
    } finally { release.open(); await held; }
    const r = await running;
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.trusted, w.plain);
    assert.equal(r.json.busRule, 'added');
    assert.equal(readConfig(), `model = "o3"\n${trustBlock('/other')}${trustBlock(w.plain)}`);
    assert.equal(readFileSync(rulesFile(), 'utf8'), 'prefix_rule(pattern=["git", "status"], decision="allow")\nprefix_rule(pattern=["claude-wt", "msg", "send"], decision="allow")\n');
  } finally { m.close(); }
});

test('trust и bus rule: блокировку codex-config не взять - код 1, config.toml и default.rules не тронуты, спутников и запроса нет', async () => {
  wtNew();
  const w = trustWorld();
  writeConfig('model = "o3"\n');
  const env = { ...e.env, CCFZF_BUS_LOCK_WAIT_MS: '200' };
  const bus = openBus(env);
  const taken = gate();
  const release = gate();
  const held = withLock(bus, 'codex-config', async () => { taken.open(); await release.opened; });
  await soon(taken.opened);
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, codexIn(m.url, w.plain), env, { timeout: 20000 });
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.json.error, /cannot lock the codex config/);
    assert.equal(readConfig(), 'model = "o3"\n');
    assert.equal(existsSync(rulesFile()), false);
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); release.open(); await held; }
});
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

test('stats: успех с --model sonnet --no-advisor - строка журнала', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID,
      '--model', 'sonnet', '--no-advisor', '--cwd', e.home], e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.ok(!('statWarning' in r.json));
    const [l, ...rest] = statLines();
    assert.deepEqual(rest, []);
    assert.match(l.at, ISO);
    const { at, project, ...fields } = l;
    assert.deepEqual(fields, { ok: true, sessionId: SID, name: '.t', headId: e.me.sessionId, cwd: e.home,
      role: 'executor', model: 'sonnet', noAdvisor: true, effort: null, fork: false, env: null });
    assert.equal(typeof project, 'string');
    assert.equal(mode('.ccfzf/stats'), 0o700);
  } finally { m.close(); }
});

test('stats: без флагов - model null, effort и fork по флагам', async () => {
  wtNew();
  const m = await mockManager();
  try {
    let r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url], e.env);
    assert.equal(r.code, 0, r.stdout);
    r = await runAsync(SPAWN, ['--task', 'u', '--prompt-file', promptFile, '--url', m.url, '--effort', 'low', '--fork'], e.env);
    assert.equal(r.code, 0, r.stdout);
    const [a, b] = statLines();
    assert.equal(a.model, null);
    assert.equal(a.noAdvisor, false);
    assert.equal(a.effort, null);
    assert.equal(a.fork, false);
    assert.equal(b.effort, 'low');
    assert.equal(b.fork, true);
  } finally { m.close(); }
});

test('stats: co-* - coord, worktree - проект основного репо', async () => {
  const main = join(e.home, 'demo');
  const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...a],
    { cwd, stdio: 'ignore' });
  mkdirSync(main);
  g(main, 'init', '-q');
  writeFileSync(join(main, 'f'), 'x');
  g(main, 'add', '.');
  g(main, 'commit', '-qm', 'i');
  g(main, 'worktree', 'add', '-q', '-b', 'feat', join(e.home, 'demo-feat'));
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, ['--name', 'co-demo', '--prompt-file', promptFile, '--url', m.url, '--cwd', join(e.home, 'demo-feat')], e.env);
    assert.equal(r.code, 0, r.stdout);
    const [l] = statLines();
    assert.equal(l.role, 'coord');
    assert.equal(l.project, 'demo');
    assert.equal(l.cwd, join(e.home, 'demo-feat'));
  } finally { m.close(); }
});

test('stats: отказ менеджера и «не дошло» строку не пишут', async () => {
  const m = await mockManager(403);
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url], e.env);
    assert.equal(r.code, 1, r.stdout);
  } finally { m.close(); }
  const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', NOWHERE], refused());
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.error, 'ECONNREFUSED');
  assert.deepEqual(statLines(), []);
});

test('stats: исход неизвестен - строка с ok "unknown"', async () => {
  const srv = http.createServer(() => {});
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${srv.address().port}`;
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', url, '--session-id', SID, '--timeout', '1'], e.env);
    assert.equal(r.code, 3, r.stdout);
    const [l] = statLines();
    assert.equal(l.ok, 'unknown');
    assert.equal(l.sessionId, SID);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('stats: сбой записи журнала - запуск ok, предупреждение', async () => {
  e.write('.ccfzf/stats', 'not a directory');
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID], e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.sessionId, SID);
    assert.match(r.json.statWarning, /spawn-models/);
    assert.match(r.stderr, /spawn-models/);
  } finally { m.close(); }
});

test('stats: dry-run не пишет, но отдаёт statLine', () => {
  wtNew();
  const r = dry('--session-id', SID, '--model', 'sonnet', '--effort', 'high');
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(statLines(), []);
  assert.ok(!existsSync(join(e.home, '.ccfzf/stats/spawn-models.jsonl')));
  const { at, project, cwd, ...fields } = r.json.statLine;
  assert.match(at, ISO);
  assert.deepEqual(fields, { ok: true, sessionId: SID, name: '.t', headId: e.me.sessionId,
    role: 'executor', model: 'sonnet', noAdvisor: false, effort: 'high', fork: false, env: null });
  const codex = run(SPAWN, ['--task', 'review-x', '--agent', 'codex', '--session-id', SID, '--dry-run', '--full'], e.env);
  assert.equal(codex.code, 0, codex.stdout);
  assert.equal(codex.json.statLine.role, 'codex');
});

test('Codex coord finds its parent by thread and launches under its own ID', async t => {
  wtNew();
  const env = codexHead(e);
  const parent = { head: 'boss', headId: '11111111-1111-4111-8111-111111111111' };
  const sessionId = '22222222-2222-4222-8222-222222222222';
  e.write(`.ccfzf/children/${sessionId}.json`, { ...parent, sessionId, agent: 'codex', agentId: env.CODEX_THREAD_ID });
  assert.deepEqual(run(['head', 'mark'], [], env).json.parent, parent);
  const m = await mockManager();
  t.after(() => m.close());
  const r = await runAsync(SPAWN, ['--url', m.url, '--task', 'worker', '--cwd', e.home], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(m.bodies[0].headId, env.CODEX_THREAD_ID);
});

test('takenNames: Claude head учитывает живых участников шины (codex/agy) -> -2 и игнорирует мёртвых', () => {
  wtNew();
  const proc = openBus(e.env).procOf(process.pid);
  const codexId = '019abb00-2000-7000-8000-123456789001';
  const agyId = '33333333-4444-4555-8666-777777777771';
  e.write(`.ccfzf/bus/members/${codexId}.json`, {
    id: codexId, name: '.worker', tool: 'codex', cwd: '/p/demo',
    pid: process.pid, boot: proc.boot, pidStarted: proc.started,
  });
  e.write(`.ccfzf/bus/members/${agyId}.json`, {
    id: agyId, name: '.worker-2', tool: 'agy', cwd: '/p/demo',
    pid: process.pid, boot: proc.boot, pidStarted: proc.started,
  });

  const r1 = run(SPAWN, ['--task', 'worker', '--agent', 'codex', '--dry-run'], e.env);
  assert.equal(r1.code, 0, r1.stdout + r1.stderr);
  assert.equal(r1.json.body.name, '.worker-3');

  // Мёртвые участники шины (неверный pidStarted) не занимают имя.
  e.write(`.ccfzf/bus/members/${codexId}.json`, {
    id: codexId, name: '.worker', tool: 'codex', cwd: '/p/demo',
    pid: process.pid, boot: proc.boot, pidStarted: 1,
  });
  const r2 = run(SPAWN, ['--task', 'worker', '--agent', 'codex', '--dry-run'], e.env);
  assert.equal(r2.code, 0, r2.stdout + r2.stderr);
  assert.equal(r2.json.body.name, '.worker');
});

test('takenNames: codex и agy head учитывают живую Claude-сессию и шину без бинарника claude', () => {
  wtNew();
  const proc = openBus(e.env).procOf(process.pid);
  const claudeSid = '44444444-5555-4666-8777-888888888881';
  const otherBusId = '55555555-6666-4777-8888-999999999991';
  e.write(`.claude/sessions/${process.pid}.json`, {
    pid: process.pid, sessionId: claudeSid, kind: 'interactive', name: '.worker',
    cwd: '/p/demo', procStart: String(proc.started),
  });
  e.write(`.ccfzf/bus/members/${otherBusId}.json`, {
    id: otherBusId, name: '.worker-2', tool: 'codex', cwd: '/p/demo',
    pid: process.pid, boot: proc.boot, pidStarted: proc.started,
  });

  for (const makeEnv of [codexHead, agyHead]) {
    const env = { ...makeEnv(e), CLAUDE_BIN: '/nonexistent/claude' };
    assert.equal(run(['head', 'mark'], [], env).code, 0);
    const r = run(SPAWN, ['--task', 'worker', '--cwd', '/p/demo', '--dry-run'], env);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.body.name, '.worker-3');
  }

  // Мёртвая Claude-сессия (чужой procStart) не мешает.
  e.write(`.claude/sessions/${process.pid}.json`, {
    pid: process.pid, sessionId: claudeSid, kind: 'interactive', name: '.worker',
    cwd: '/p/demo', procStart: '1',
  });
  const env = { ...agyHead(e), CLAUDE_BIN: '/nonexistent/claude' };
  const rFree = run(SPAWN, ['--task', 'worker', '--cwd', '/p/demo', '--dry-run'], env);
  assert.equal(rFree.code, 0, rFree.stdout + rFree.stderr);
  assert.equal(rFree.json.body.name, '.worker');
});

test('profileCwd: codex head под Claude head - cwd предка-Claude', () => {
  const env = codexHead(e, { cwd: '/p/side' });
  const parent = '11111111-1111-4111-8111-111111111111';
  const spawnId = '22222222-2222-4222-8222-222222222222';
  e.write(`.ccfzf/children/${spawnId}.json`, { sessionId: spawnId, agent: 'codex', agentId: env.CODEX_THREAD_ID, headId: parent, head: 'boss' });
  e.write(`.ccfzf/heads/${parent}.json`, { sessionId: parent, cwd: '/p/demo' });
  assert.equal(run(['head', 'mark'], [], env).code, 0);
  const r = run(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--dry-run'], env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.body.profileCwd, '/p/demo');
});

test('profileCwd: head Claude под codex head - cwd из участника шины', () => {
  asSide();
  const env = codexHead(e);
  e.write(`.ccfzf/children/${e.me.sessionId}.json`, { sessionId: e.me.sessionId, headId: env.CODEX_THREAD_ID });
  const r = dry();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.body.profileCwd, '/p/demo');
});

test('session-new agent: Claude без поля', () => {
  wtNew();
  const r = dry();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.ok(!Object.hasOwn(r.json.body, 'agent'));
});

test('session-new agent: явный выбор важнее унаследованного для codex и agy', async () => {
  wtNew();
  for (const [agent, makeEnv, other] of [['codex', codexHead, 'agy'], ['agy', agyHead, 'codex']]) {
    const env = makeEnv(e);
    assert.equal((await runLegacy(headMark, [], env)).code, 0);
    for (const flags of [[], ['--agent', other]]) {
      const r = await runLegacy(sessionSpawn, ['--task', 'worker', '--dry-run', ...flags], env);
      assert.equal(r.code, 0, r.out.error);
      assert.equal(r.out.body.agent, flags[1] ?? agent);
    }
  }
});
