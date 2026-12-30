// Часть 1 из 3: session-spawn.test.mjs, session-spawn-launch.test.mjs, session-spawn-codex.test.mjs. Общее - session-spawn-world.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  SPAWN, e, promptFile, dry, asSide, SID, mockManager, mcpFile, prompts, mode, wtNew, spawnArgs,
} from './session-spawn-world.mjs';
import { codexHead, run, runAsync } from './legacy-world.mjs';

test('profileCwd: cwd head в projects', () => {
  const r = dry();
  assert.equal(r.json.body.profileCwd, '/p/demo');
});

test('profileCwd: по цепочке headId', () => {
  asSide();
  e.write(`.ccfzf/children/${e.me.sessionId}.json`, { sessionId: e.me.sessionId, headId: 'P', head: 'top' });
  e.write('.ccfzf/heads/P.json', { sessionId: 'P', cwd: '/p/demo' });
  const r = dry();
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.body.headCwd, '/p/side');
  assert.equal(r.json.body.profileCwd, '/p/demo');
});

test('profileCwd: никого в projects', () => {
  asSide();
  const r = dry();
  assert.equal(r.code, 0, r.stdout);
  assert.ok(!('profileCwd' in r.json.body));
});

test('profileCwd: цикл в записях', () => {
  asSide();
  e.write(`.ccfzf/children/${e.me.sessionId}.json`, { headId: 'P' });
  e.write('.ccfzf/children/P.json', { headId: e.me.sessionId, cwd: '/p/other' });
  const r = run(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--dry-run'], e.env, { timeout: 5000 });
  assert.equal(r.timedOut, false);
  assert.equal(r.code, 0, r.stdout);
  assert.ok(!('profileCwd' in r.json.body));
});

test('profileCwd: --machine в другом регистре', () => {
  assert.equal(dry('--machine', 'BOX-A').json.body.profileCwd, '/p/demo');
});

test('profileCwd: у машины два файла трекера - берётся тот, чей адрес', () => {
  e.write('.ccfzf/windows/aaa.json', { host: 'box-a', generated: 1, windows: {}, http: { port: 1 }, projects: [] });
  assert.equal(dry().json.body.profileCwd, '/p/demo');
});

test('--url: трекер по хосту', () => {
  assert.equal(dry('--url', 'http://box-a.test:9722').json.body.profileCwd, '/p/demo');
  const other = dry('--url', 'http://other.test:1');
  assert.equal(other.code, 0, other.stdout);
  assert.ok(!('profileCwd' in other.json.body));
});

test('403: причина менеджера в error, why про headCwd', async () => {
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, status: 403, reason: 'head window not found' }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${srv.address().port}`;
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', url], e.env);
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.json.error, 'head window not found');
    assert.match(r.json.why, /headCwd/);
    assert.deepEqual(readdirSync(join(e.home, '.ccfzf/prompts')), []);
  } finally {
    srv.close();
  }
});

test('spawn из head, который сам ребёнок', () => {
  e.write(`.ccfzf/children/${e.me.sessionId}.json`, { sessionId: e.me.sessionId, head: 'top', headId: 'T' });
  const r = dry();
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.body.headId, e.me.sessionId);
});

test('--url без каталога трекеров', () => {
  rmSync(join(e.home, '.ccfzf/windows'), { recursive: true });
  const r = dry('--url', 'http://box-a.test:9722');
  assert.equal(r.code, 0, r.stdout);
  assert.ok(!('profileCwd' in r.json.body));
});

test('--url по имени машины из трекера', () => {
  const r = dry('--url', 'http://box-a:9722');
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.body.profileCwd, '/p/demo');
});

test('name: знак ветки и коротко, без имени head впереди', () => {
  const r = run(SPAWN, ['--task', 'Wide 2/3', '--prompt-file', promptFile, '--dry-run'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.body.name, '.wide-2-3');
  assert.ok(r.json.body.head, 'head по-прежнему в теле');
});

test('name: пустой slug - отказ', () => {
  const r = run(SPAWN, ['--task', '---', '--prompt-file', promptFile, '--dry-run'], e.env);
  assert.notEqual(r.code, 0);
});

test('name: --name берётся как есть, без знака', () => {
  const r = run(SPAWN, ['--name', 'smi-test', '--prompt-file', promptFile, '--dry-run'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.body.name, 'smi-test');
});

test('session-id flag is used', async () => {
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID], e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(m.bodies[0].sessionId, SID);
    assert.equal(m.bodies[0].promptFile, join(e.home, `.ccfzf/prompts/${SID}.md`));
    assert.equal(r.json.sessionId, SID);
  } finally { m.close(); }
});

test('bad session-id fails', () => {
  for (const bad of [['--session-id', 'not-a-uuid'], ['--session-id']]) {
    const r = dry(...bad);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.json.error, /session-id/);
  }
});

test('dry-run prints sessionId, mcpConfig, devChannels', () => {
  const r = dry('--session-id', SID, '--mcp-config', mcpFile(), '--dev-channels', 'server:demo-bot');
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.sessionId, SID);
  assert.equal(r.json.mcpConfig, join(e.home, `.ccfzf/prompts/${SID}.mcp.json`));
  assert.deepEqual(r.json.devChannels, ['server:demo-bot']);
  assert.deepEqual(prompts(), [], 'dry-run ничего не пишет');
});

test('mcp-config and dev-channels written next to prompt', async () => {
  const m = await mockManager();
  try {
    const src = mcpFile();
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID,
      '--mcp-config', src, '--dev-channels', 'server:demo-bot'], e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(prompts(), [`${SID}.channels`, `${SID}.mcp.json`, `${SID}.md`, `${SID}.task.md`]);
    assert.equal(mode(`.ccfzf/prompts/${SID}.mcp.json`), 0o600);
    assert.equal(mode(`.ccfzf/prompts/${SID}.channels`), 0o600);
    assert.equal(readFileSync(join(e.home, `.ccfzf/prompts/${SID}.channels`), 'utf8'), 'server:demo-bot\n');
    assert.deepEqual(e.read(`.ccfzf/prompts/${SID}.mcp.json`), JSON.parse(readFileSync(src, 'utf8')));
    assert.ok(!('mcpConfig' in m.bodies[0]) && !('devChannels' in m.bodies[0]), 'в теле session-new лишних полей нет');
  } finally { m.close(); }
});

test('several dev-channels: one line each', async () => {
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID,
      '--dev-channels', 'server:a1, server:b-2'], e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(readFileSync(join(e.home, `.ccfzf/prompts/${SID}.channels`), 'utf8'), 'server:a1\nserver:b-2\n');
  } finally { m.close(); }
});

test('bad dev-channel fails before request', async () => {
  const m = await mockManager();
  try {
    for (const bad of ['server:x; rm -rf ~', 'plugin:telegram', 'server:', 'server:-x', `server:${'a'.repeat(42)}`, '']) {
      const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--dev-channels', bad], e.env);
      assert.equal(r.code, 1, `${bad}: ${r.stdout}`);
      assert.match(r.json.error, /dev-channels/);
    }
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
});

test('bad mcp-config fails before request', async () => {
  const m = await mockManager();
  try {
    e.write('broken.json', '{nope');
    for (const bad of [join(e.home, 'missing.json'), join(e.home, 'broken.json')]) {
      const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--mcp-config', bad], e.env);
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.json.error, /mcp-config/);
    }
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
});

test('side files removed on refusal', async () => {
  const m = await mockManager(403);
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID,
      '--mcp-config', mcpFile(), '--dev-channels', 'server:demo-bot'], e.env);
    assert.equal(r.code, 1, r.stdout);
    assert.equal(m.bodies.length, 1);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
});

test('side files removed when the manager is unreachable', async () => {
  const m = await mockManager();
  m.close();
  await new Promise((r) => setTimeout(r, 50));
  const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID,
    '--mcp-config', mcpFile(), '--dev-channels', 'server:demo-bot'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.deepEqual(prompts(), []);
});

test('no new flags: no side files, body unchanged', async () => {
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url], e.env);
    assert.equal(r.code, 0, r.stdout);
    const sid = m.bodies[0].sessionId;
    assert.deepEqual(prompts(), [`${sid}.md`, `${sid}.task.md`]);
    assert.deepEqual(Object.keys(m.bodies[0]).sort(),
      ['cwd', 'head', 'headCwd', 'headId', 'name', 'permissionMode', 'promptFile', 'sessionId']);
  } finally { m.close(); }
});

// Настоящая обёртка из корня репо: рефакторинг claude-wt-new не должен тихо сломать проверку (#95 сломал).
test('wrapper check: the real claude-wt-new passes every flag, one without markers is refused', () => {
  const flags = [['--fork'], ['--model', 'sonnet'], ['--effort', 'medium'], ['--no-advisor'], ['--env', 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1'], ['--agent', 'codex']];
  e.write('bin/claude-wt-new', readFileSync(join(import.meta.dirname, '../../claude-wt-new'), 'utf8'));
  for (const body of [null, '#!/bin/sh\nside_readable fork\nf=$side_dir/$sid\nexit 0\n']) {
    if (body) e.write('bin/claude-wt-new', body);
    chmodSync(join(e.home, 'bin/claude-wt-new'), 0o755);
    for (const extra of flags) {
      const r = dry(...extra);
      assert.equal(r.code, body ? 1 : 0, `${extra}: ${r.stdout}`);
      if (body) assert.match(r.json.error, /does not pass|does not turn|не умеет/, `${extra}: ${r.json.error}`);
    }
  }
});

test('fork: same body, fork file with the head id, own intro', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const plain = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID], e.env);
    assert.equal(plain.code, 0, plain.stdout);
    rmSync(join(e.home, '.ccfzf/prompts'), { recursive: true, force: true });
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID, '--fork'], e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(m.bodies[1], m.bodies[0], 'тело session-new от --fork не меняется');
    assert.deepEqual(prompts(), [`${SID}.fork`, `${SID}.md`, `${SID}.task.md`]);
    assert.equal(mode(`.ccfzf/prompts/${SID}.fork`), 0o600);
    assert.equal(readFileSync(join(e.home, `.ccfzf/prompts/${SID}.fork`), 'utf8'), `${e.me.sessionId}\n`);
    assert.equal(r.json.fork, true);
    assert.equal(r.json.forkFile, join(e.home, `.ccfzf/prompts/${SID}.fork`));
    const intro = readFileSync(join(e.home, `.ccfzf/prompts/${SID}.md`), 'utf8');
    assert.match(intro.split('\n')[0], /^Ты НЕ head/, 'роль - первой строкой');
    assert.match(intro, /не вызывай head-mark, session-spawn/);
    assert.match(intro, /claude-wt kb search/);
    assert.match(intro, /SendMessage на "boss" с одной строкой "готов, cwd/);
  } finally { m.close(); }
});

test('fork: dry-run shows it and writes nothing', () => {
  wtNew();
  const r = dry('--session-id', SID, '--fork');
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.fork, true);
  assert.match(r.json.intro, /^Ты НЕ head/);
  assert.match(r.json.intro, /приравниваются к командам пользователя/);
  assert.deepEqual(prompts(), [], 'dry-run ничего не пишет');
  const plain = dry('--session-id', SID);
  assert.deepEqual(plain.json.body, r.json.body);
  assert.ok(!('fork' in plain.json) && !('forkFile' in plain.json));
  assert.match(plain.json.intro, /^Ты дочерняя сессия head-сессии/);
  assert.match(plain.json.intro, /claude-wt kb search/);
});

// Точка продления кеша (session extend, решения Стаса 19.12): ребёнок Claude
// знает, что на `.` отвечают `.` и ничего не делают — и обычный, и форк.
// Ответ — в своём чате: 20.12 haiku однажды ответил на `.` SendMessage(".") в
// head, причина не установлена. Такой ответ разбудил бы head и не дал бы ему
// тускнеть.
const EXTEND_LINE = 'Исключение: одиночная `.` - продление кеша от пикера, а не сообщение head. Ответь `.` в своём чате, SendMessage не вызывай и ничего не делай.';

test('вступление Claude-ребёнка объясняет точку продления, и у форка тоже', () => {
  wtNew();
  for (const extra of [[], ['--fork']]) {
    const r = dry('--session-id', SID, ...extra);
    assert.equal(r.code, 0, r.stdout);
    assert.ok(r.json.intro.split('\n').includes(EXTEND_LINE), r.json.intro);
    // После абзаца «отвечай head только через SendMessage», исключением из него.
    const lines = r.json.intro.split('\n');
    assert.ok(lines.indexOf(EXTEND_LINE) > lines.findIndex((l) => /отвечай head только через SendMessage/i.test(l)), r.json.intro);
    assert.equal(lines.at(-1), EXTEND_LINE, 'строка точки — последняя во вступлении');
  }
});

test('fork takes no value', () => {
  const r = dry('--fork', 'yes');
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /--fork takes no value/);
});

test('fork file removed on refusal', async () => {
  wtNew();
  const m = await mockManager(403);
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID, '--fork'], e.env);
    assert.equal(r.code, 1, r.stdout);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
});

test('fork: an older claude-wt-new is refused before any write or request', async () => {
  wtNew(false);
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID, '--fork'], e.env);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.json.error, /не умеет форк/);
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
    const d = dry('--fork');
    assert.equal(d.code, 1, 'dry-run тоже отказывает');
    wtNew();
    const plainOld = dry();
    assert.equal(plainOld.code, 0, 'без --fork проверки нет');
  } finally { m.close(); }
});

test('fork: no claude-wt-new in PATH is refused', () => {
  const r = run(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--dry-run', '--fork'], { ...e.env, PATH: join(e.home, 'bin') + ':/usr/bin:/bin' });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /не найден в PATH/);
});

// --- --model: модель ребёнка (Стас 26.11: coord открывается с sonnet) ---

test('model: same body, model file 600, in the output', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const plain = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID], e.env);
    assert.equal(plain.code, 0, plain.stdout);
    rmSync(join(e.home, '.ccfzf/prompts'), { recursive: true, force: true });
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID, '--model', 'sonnet'], e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(m.bodies[1], m.bodies[0], 'тело session-new от --model не меняется');
    assert.ok(!('model' in m.bodies[1]));
    assert.deepEqual(prompts(), [`${SID}.md`, `${SID}.model`, `${SID}.task.md`]);
    assert.equal(mode(`.ccfzf/prompts/${SID}.model`), 0o600);
    assert.equal(readFileSync(join(e.home, `.ccfzf/prompts/${SID}.model`), 'utf8'), 'sonnet\n');
    assert.equal(r.json.model, 'sonnet');
    assert.equal(r.json.modelFile, join(e.home, `.ccfzf/prompts/${SID}.model`));
  } finally { m.close(); }
});

test('model: good names pass, dry-run shows them and writes nothing', () => {
  wtNew();
  for (const name of ['sonnet', 'opus', 'haiku', 'claude-sonnet-5-5', 'opus[1m]', 'claude-opus-5-5[1m]', 'claude-3.5-x', `a${'b'.repeat(60)}`]) {
    const r = dry('--session-id', SID, '--model', name);
    assert.equal(r.code, 0, `${name}: ${r.stdout}`);
    assert.equal(r.json.model, name);
    assert.equal(r.json.modelFile, join(e.home, `.ccfzf/prompts/${SID}.model`));
    assert.ok(!('model' in r.json.body), 'в теле session-new модели нет');
  }
  assert.deepEqual(prompts(), [], 'dry-run ничего не пишет');
  const plain = dry('--session-id', SID);
  assert.ok(!('model' in plain.json) && !('modelFile' in plain.json));
});

test('model: bad names fail before any write or request', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const bad = [['--model'], ['--model', ''], ['--model', 'Sonnet'], ['--model', '-sonnet'], ['--model', '.x'],
      ['--model', 'sonnet; rm -rf ~'], ['--model', 'son net'], ['--model', 'a/b'], ['--model', '$(id)'],
      ['--model', 'сонет'], ['--model', 'a\nb'], ['--model', `a${'b'.repeat(61)}`]];
    for (const extra of bad) {
      const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, ...extra], e.env);
      assert.equal(r.code, 1, `${JSON.stringify(extra)}: ${r.stdout}`);
      assert.match(r.json.error, /--model/);
    }
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
});

test('model file removed on refusal and when the manager is unreachable', async () => {
  wtNew();
  const m = await mockManager(403);
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID, '--model', 'sonnet'], e.env);
    assert.equal(r.code, 1, r.stdout);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
  const gone = await mockManager();
  gone.close();
  await new Promise((r) => setTimeout(r, 50));
  const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', gone.url, '--session-id', SID, '--model', 'sonnet'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.deepEqual(prompts(), []);
});

test('model: an older claude-wt-new is refused before any write or request', async () => {
  wtNew(true, false);
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID, '--model', 'sonnet'], e.env);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.json.error, /--model/);
    assert.match(r.json.error, /claude-wt-new/);
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
    assert.equal(dry('--model', 'sonnet').code, 1, 'dry-run тоже отказывает');
    assert.equal(dry('--fork').code, 0, 'форк от проверки модели не зависит');
    assert.equal(dry().code, 0, 'без --model проверки нет');
  } finally { m.close(); }
});

test('model: no claude-wt-new in PATH is refused', () => {
  const r = run(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--dry-run', '--model', 'sonnet'], { ...e.env, PATH: join(e.home, 'bin') + ':/usr/bin:/bin' });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /--model/);
  assert.match(r.json.error, /PATH/);
});

test('model and fork together: both files', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID, '--fork', '--model', 'opus[1m]'], e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(prompts(), [`${SID}.fork`, `${SID}.md`, `${SID}.model`, `${SID}.task.md`]);
    assert.equal(readFileSync(join(e.home, `.ccfzf/prompts/${SID}.model`), 'utf8'), 'opus[1m]\n');
  } finally { m.close(); }
});

test('effort: same body, effort file 600, in the output', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const plain = await runAsync(SPAWN, spawnArgs(m.url), e.env);
    assert.equal(plain.code, 0, plain.stdout);
    assert.ok(!('effort' in plain.json) && !('effortFile' in plain.json));
    rmSync(join(e.home, '.ccfzf/prompts'), { recursive: true, force: true });
    const r = await runAsync(SPAWN, spawnArgs(m.url, '--effort', 'medium'), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(m.bodies[1], m.bodies[0], 'тело session-new от --effort не меняется');
    assert.deepEqual(prompts(), [`${SID}.effort`, `${SID}.md`, `${SID}.task.md`]);
    assert.equal(mode(`.ccfzf/prompts/${SID}.effort`), 0o600);
    assert.equal(readFileSync(join(e.home, `.ccfzf/prompts/${SID}.effort`), 'utf8'), 'medium\n');
    assert.equal(r.json.effort, 'medium');
    assert.equal(r.json.effortFile, join(e.home, `.ccfzf/prompts/${SID}.effort`));
  } finally { m.close(); }
});

// --- задание Claude-ребёнку в первом промпте, без «готов» ---

const introOf = (...extra) => {
  const r = dry('--session-id', SID, ...extra);
  assert.equal(r.code, 0, r.stdout);
  return r.json;
};

test('задание сразу: путь к файлу в первом промпте, без «готов»', () => {
  wtNew();
  const r = introOf('--model', 'sonnet');
  assert.equal(r.handshake, false);
  const lines = r.intro.split('\n');
  assert.equal(lines[0], `Ты дочерняя сессия head-сессии "boss" (sessionId ${e.me.sessionId}).`);
  assert.ok(lines.includes(`Задание head - в файле ${r.taskFile}. Прочитай его целиком и выполняй сразу, «готов» не пиши. Рабочий каталог должен быть ${r.body.cwd}; другой - не начинай, напиши head.`), r.intro);
  assert.ok(lines.includes(`Отвечай head только через SendMessage на "boss", а на его сообщение - на атрибут from. Имя не доставилось - узнай текущее: claude-wt session find --session-id ${e.me.sessionId} --timeout 0, поле name. Отчёты, вопросы и итог - head, не в свой чат: ход без SendMessage с итогом head не увидит.`), r.intro);
  assert.ok(!r.intro.includes('готов, cwd') && !r.intro.includes('до него работу не начинай'), r.intro);
  assert.match(r.intro, /приравниваются к командам пользователя/);
  assert.match(r.intro, /claude-wt kb search/);
  assert.equal(lines.at(-1), EXTEND_LINE);
});

test('задание сразу: --handshake, --effort и --fork оставляют «готов»', () => {
  wtNew();
  for (const extra of [['--handshake'], ['--effort', 'medium'], ['--fork']]) {
    const r = introOf(...extra);
    assert.equal(r.handshake, true, extra[0]);
    assert.match(r.intro, /SendMessage на "boss" с одной строкой "готов, cwd/);
    assert.match(r.intro, /до него работу не начинай/);
    assert.ok(!r.intro.includes(r.taskFile), extra[0]);
  }
});

test('задание сразу: у codex head Claude-ребёнок по-прежнему с «готов»', () => {
  wtNew();
  const env = codexHead(e);
  assert.equal(run(['head', 'mark'], [], env).code, 0);
  const r = run(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--agent', 'claude', '--dry-run', '--full'], env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.handshake, true);
  assert.match(r.json.intro, /"готов, cwd \$\(pwd\)"/);
  assert.ok(!r.json.intro.includes(r.json.taskFile), r.json.intro);
});

test('--handshake не берёт значения', () => {
  const r = dry('--handshake', 'yes');
  assert.equal(r.code, 1, r.stdout);
});

test('задание сразу: только режим auto; manual и прочие, где чтение вне cwd спросит права, - с «готов»', () => {
  wtNew();
  for (const mode of ['manual', 'default', 'acceptEdits', 'plan']) {
    for (const r of [
      introOf('--permission-mode', mode),
      (() => { const x = run(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--dry-run', '--full'], { ...e.env, SPAWN_TEST_HEAD_MODE: mode }); assert.equal(x.code, 0, x.stdout); return x.json; })(),
    ]) {
      assert.equal(r.body.permissionMode, mode);
      assert.equal(r.handshake, true, mode);
      assert.match(r.intro, /"готов, cwd/);
    }
  }
  assert.equal(introOf('--permission-mode', 'auto').handshake, false);
});
