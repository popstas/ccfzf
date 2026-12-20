import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { agyHead, codexHead, legacyWorld, run, runAsync } from './legacy-world.mjs';
import { openBus } from '../../cli/lib/bus/adapters/index.mjs';
import { withLock } from '../../cli/lib/bus/store.mjs';
import { gate, soon, until, lockWaiters } from './bus-fake.mjs';

// claude-wt session spawn: открыть дочернюю сессию в окне claude-wt (POST /claude-wt/session-new).
// Вывод и коды — как у spawn.mjs скилла session-spawn: 0 — открыта (или dry-run), 1 — отказ, 3 — исход неизвестен.
const SPAWN = ['session', 'spawn'];
let e;
let promptFile;

beforeEach(() => {
  e = legacyWorld();
  e.mark();
  e.tracker('box-a', { projects: ['/p/demo'], httpHost: 'box-a.test' });
  e.write('task.md', 'задание');
  promptFile = join(e.home, 'task.md');
  // Доверие каталога для codex пишется в CODEX_HOME: только временный, живой ~/.codex не трогаем.
  e.env.CODEX_HOME = join(e.home, '.codex');
});
afterEach(() => e.cleanup());

const dry = (...extra) => run(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--dry-run', ...extra], e.env);
const asSide = () => {
  e.write(`.claude/sessions/${e.me.pid}.json`, { pid: e.me.pid, sessionId: e.me.sessionId, name: 'boss', cwd: '/p/side' });
};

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

// --- --session-id, --mcp-config, --dev-channels (бот-делегат регистрирует ребёнка заранее) ---

const SID = '11111111-2222-4333-8444-555555555555';

// Мок менеджера на порту 0: запоминает тела, отвечает данным статусом.
async function mockManager(status = 200) {
  const bodies = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      const body = JSON.parse(b || '{}');
      bodies.push(body);
      const ok = status === 200;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ok ? { ok: true, sessionId: body.sessionId, name: body.name } : { ok: false, reason: 'nope' }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { bodies, url: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() };
}

const mcpFile = () => {
  e.write('mcp.json', { mcpServers: { 'demo-bot': { command: 'node', args: ['x.ts'] } } });
  return join(e.home, 'mcp.json');
};
const prompts = () => readdirSync(join(e.home, '.ccfzf/prompts')).sort();
const mode = (rel) => statSync(join(e.home, rel)).mode & 0o777;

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

// --- --fork: ребёнок стартует копией разговора head (Стас 2026-11-21) ---

// claude-wt-new в подставном PATH раньше настоящего. Для spawn важны строки
// чтения спутников и маркеры возможностей.
function wrapperWith(lines) {
  e.write('bin/claude-wt-new', ['#!/bin/sh', ...lines, 'exit 0', ''].join('\n'));
  chmodSync(join(e.home, 'bin/claude-wt-new'), 0o755);
}

const wtNew = (fork = true, model = true, effort = true, agent = true, noAdvisor = true, envFile = true, codexOptions = true) => {
  const lines = [fork && 'f=$side_dir/$sid.fork', model && 'f=$side_dir/$sid.model',
    effort && 'f=$side_dir/$sid.effort', agent && 'f=$side_dir/$sid.agent',
    noAdvisor && 'f=$side_dir/$sid.no-advisor', envFile && 'f=$side_dir/$sid.env',
    codexOptions && '# CCFZF_CODEX_MODEL_EFFORT_V1'].filter(Boolean);
  wrapperWith(lines);
};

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
});

// Точка продления кеша (session extend, решения Стаса 19.12): ребёнок Claude
// знает, что на `.` отвечают `.` и ничего не делают — и обычный, и форк.
// Ответ — в своём чате: 20.12 haiku по прежней строке слал SendMessage(".") в
// head, и тот, проснувшись, переставал тускнеть — продление шло без конца.
const EXTEND_LINE = 'Исключение: одиночная `.` - продление кеша от пикера, а не сообщение head. Ответь `.` в своём чате, SendMessage не вызывай и ничего не делай.';

test('вступление Claude-ребёнка объясняет точку продления, и у форка тоже', () => {
  wtNew();
  for (const extra of [[], ['--fork']]) {
    const r = dry('--session-id', SID, ...extra);
    assert.equal(r.code, 0, r.stdout);
    assert.ok(r.json.intro.split('\n').includes(EXTEND_LINE), r.json.intro);
    assert.match(EXTEND_LINE, /а не сообщение head/, 'точка — от пикера, отвечать на неё head не нужно');
    assert.match(EXTEND_LINE, /в своём чате, SendMessage не вызывай/, 'ответ на точку — в своём чате, не сообщением head');
    // После абзаца «отвечай head только через SendMessage», исключением из него:
    // стоя до него, «ответь `.`» читалась как SendMessage(".") в head (haiku 20.12).
    const lines = r.json.intro.split('\n');
    assert.ok(lines.indexOf(EXTEND_LINE) > lines.findIndex((l) => l.startsWith('Дальше отвечай head')), r.json.intro);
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

// --- --effort: effort ребёнка; это условие запуска, а не пожелание, как модель ---

const spawnArgs = (url, ...extra) => ['--task', 't', '--prompt-file', promptFile, '--url', url, '--session-id', SID, ...extra];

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

test('effort: every level passes, dry-run shows it and writes nothing', () => {
  wtNew();
  for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
    const r = dry('--session-id', SID, '--effort', level);
    assert.equal(r.code, 0, `${level}: ${r.stdout}`);
    assert.equal(r.json.effort, level);
    assert.equal(r.json.effortFile, join(e.home, `.ccfzf/prompts/${SID}.effort`));
    assert.ok(!('effort' in r.json.body));
  }
  assert.deepEqual(prompts(), []);
  const plain = dry('--session-id', SID);
  assert.ok(!('effort' in plain.json) && !('effortFile' in plain.json));
});

test('effort: bad or missing value fails before any write or request', async () => {
  wtNew();
  const m = await mockManager();
  try {
    for (const extra of [['--effort'], ['--effort', ''], ['--effort', '--model', 'sonnet'], ['--effort', 'Medium'],
      ['--effort', ' medium'], ['--effort', 'ultra'], ['--effort', 'medium\n'], ['--effort', 'medium; id'],
      ['--effort=medium'], ['--effort:medium'], ['-effort', 'medium'],
      // zsh не делит $X без кавычек: флаг и уровень приходят одним словом.
      ['--effort medium'], [' --effort medium'], ['--model sonnet --effort medium']]) {
      const r = await runAsync(SPAWN, spawnArgs(m.url, ...extra), e.env);
      assert.equal(r.code, 1, `${JSON.stringify(extra)}: ${r.stdout}`);
      assert.match(r.json.error, /--effort/);
    }
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
});

test('effort: the text of another flag may mention --effort', () => {
  wtNew();
  const r = run(SPAWN, ['--name', 'add --effort medium', '--prompt-file', promptFile, '--dry-run'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.body.name, 'add --effort medium');
  assert.ok(!('effort' in r.json));
});

test('effort: an older or missing claude-wt-new is refused before any write or request', async () => {
  wtNew(true, true, false);
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, spawnArgs(m.url, '--effort', 'medium'), e.env);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.json.error, /--effort.*claude-wt-new/);
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
    assert.equal(dry('--effort', 'medium').code, 1, 'dry-run тоже отказывает');
    assert.equal(dry('--model', 'sonnet').code, 0, 'модель от проверки effort не зависит');
    assert.equal(dry().code, 0, 'без --effort проверки нет');
  } finally { m.close(); }
  rmSync(join(e.home, 'bin/claude-wt-new'));
  const r = run(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--dry-run', '--effort', 'medium'],
    { ...e.env, PATH: join(e.home, 'bin') + ':/usr/bin:/bin' });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /--effort.*PATH/);
});

test('effort file removed on refusal and when the manager is unreachable', async () => {
  wtNew();
  const m = await mockManager(403);
  try {
    assert.equal((await runAsync(SPAWN, spawnArgs(m.url, '--effort', 'medium'), e.env)).code, 1);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
  const gone = await mockManager();
  gone.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await runAsync(SPAWN, spawnArgs(gone.url, '--effort', 'medium'), e.env)).code, 1);
  assert.deepEqual(prompts(), []);
});

test('effort with model and fork: all three files', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, spawnArgs(m.url, '--fork', '--model', 'sonnet', '--effort', 'medium'), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(prompts(), [`${SID}.effort`, `${SID}.fork`, `${SID}.md`, `${SID}.model`, `${SID}.task.md`]);
  } finally { m.close(); }
});

// --- --env KEY=VAL: переменная окружения ребёнка, только из белого списка ---

const CM = 'CLAUDE_CODE_EXPERIMENTAL_CODE_MODE';
const ENV_FILE = () => join(e.home, `.ccfzf/prompts/${SID}.env`);

test('env: same body, file 600, in the output and in the journal', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const plain = await runAsync(SPAWN, spawnArgs(m.url), e.env);
    assert.equal(plain.code, 0, plain.stdout);
    assert.ok(!('env' in plain.json) && !('envFile' in plain.json));
    rmSync(join(e.home, '.ccfzf/prompts'), { recursive: true, force: true });
    const r = await runAsync(SPAWN, spawnArgs(m.url, '--env', `${CM}=1`), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(m.bodies[1], m.bodies[0], 'тело session-new от --env не меняется');
    assert.deepEqual(prompts(), [`${SID}.env`, `${SID}.md`, `${SID}.task.md`]);
    assert.equal(mode(`.ccfzf/prompts/${SID}.env`), 0o600);
    assert.equal(readFileSync(ENV_FILE(), 'utf8'), `${CM}=1\n`);
    assert.deepEqual(r.json.env, { [CM]: '1' });
    assert.equal(r.json.envFile, ENV_FILE());
    assert.deepEqual(statLines().map((l) => l.env), [null, { [CM]: '1' }]);
  } finally { m.close(); }
});

test('env: dry-run shows it and writes nothing', () => {
  wtNew();
  const r = dry('--session-id', SID, '--env', `${CM}=1`);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json.env, { [CM]: '1' });
  assert.equal(r.json.envFile, ENV_FILE());
  assert.deepEqual(r.json.statLine.env, { [CM]: '1' });
  assert.ok(!('env' in r.json.body));
  assert.deepEqual(prompts(), []);
});

test('env: a bad name, value, repeat or spelling fails before any write or request', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const ok = `${CM}=1`;
    for (const extra of [['--env'], ['--env', CM], ['--env', `${CM}=`], ['--env', 'PATH=/tmp'], ['--env', `${CM}=a b`],
      ['--env', `${CM}=1;id`], ['--env', `${CM}=1\nLD_PRELOAD=x`], ['--env', `${CM}=${'x'.repeat(65)}`], ['--env', `${CM}_X=1`],
      ['--env', 'constructor=1'], [`--env=${ok}`], ['-env', ok], [`--env ${ok}`],
      // повтор не затирает первое значение вторым: кривое первое видно, одно имя дважды - отказ
      ['--env', 'FOO=1', '--env', ok], ['--env', ok, '--env', 'FOO=1'], ['--env', ok, '--env', `${CM}=0`], ['--env', ok, '--env']]) {
      const r = await runAsync(SPAWN, spawnArgs(m.url, ...extra), e.env);
      assert.equal(r.code, 1, `${JSON.stringify(extra)}: ${r.stdout}`);
      assert.match(r.json.error, /--env/, JSON.stringify(extra));
    }
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
});

test('env: an old claude-wt-new is refused before any write, dry-run too', async () => {
  wtNew(true, true, true, true, true, false);
  const m = await mockManager();
  try {
    for (const r of [await runAsync(SPAWN, spawnArgs(m.url, '--env', `${CM}=1`), e.env), dry('--env', `${CM}=1`)]) {
      assert.equal(r.code, 1, r.stdout);
      assert.match(r.json.error, /--env: this claude-wt-new does not pass/);
    }
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
});

test('env: not with --agent codex', () => {
  wtNew();
  const r = dry('--agent', 'codex', '--env', `${CM}=1`);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /--env is a Claude Code flag/);
});

// --- --no-advisor: ребёнок без инструмента advisor; условие запуска, как effort ---

const NA_FILE = () => join(e.home, `.ccfzf/prompts/${SID}.no-advisor`);

test('no-advisor: same body, file 600, in the output', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const plain = await runAsync(SPAWN, spawnArgs(m.url), e.env);
    assert.equal(plain.code, 0, plain.stdout);
    assert.ok(!('noAdvisor' in plain.json) && !('noAdvisorFile' in plain.json));
    rmSync(join(e.home, '.ccfzf/prompts'), { recursive: true, force: true });
    const r = await runAsync(SPAWN, spawnArgs(m.url, '--no-advisor'), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(m.bodies[1], m.bodies[0], 'тело session-new от --no-advisor не меняется');
    assert.deepEqual(prompts(), [`${SID}.md`, `${SID}.no-advisor`, `${SID}.task.md`]);
    assert.equal(mode(`.ccfzf/prompts/${SID}.no-advisor`), 0o600);
    assert.equal(readFileSync(NA_FILE(), 'utf8'), 'CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1\n');
    assert.equal(r.json.noAdvisor, true);
    assert.equal(r.json.noAdvisorFile, NA_FILE());
  } finally { m.close(); }
});

test('no-advisor: dry-run shows it and writes nothing', () => {
  wtNew();
  const r = dry('--session-id', SID, '--no-advisor');
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.noAdvisor, true);
  assert.equal(r.json.noAdvisorFile, NA_FILE());
  assert.ok(!('noAdvisor' in r.json.body));
  assert.deepEqual(prompts(), []);
});

test('no-advisor: a value or a glued spelling fails before any write or request', async () => {
  wtNew();
  const m = await mockManager();
  try {
    for (const extra of [['--no-advisor', 'yes'], ['--no-advisor', '1'], ['--no-advisor=1'], ['--no-advisor=true'],
      ['-no-advisor'], ['--no-advisor --model sonnet'], [' --no-advisor'], ['--model sonnet --no-advisor']]) {
      const r = await runAsync(SPAWN, spawnArgs(m.url, ...extra), e.env);
      assert.equal(r.code, 1, `${JSON.stringify(extra)}: ${r.stdout}`);
      assert.match(r.json.error, /--no-advisor/);
    }
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
});

test('no-advisor: the text of another flag may mention --no-advisor', () => {
  wtNew();
  const r = run(SPAWN, ['--name', 'try --no-advisor', '--prompt-file', promptFile, '--dry-run'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.body.name, 'try --no-advisor');
  assert.ok(!('noAdvisor' in r.json));
});

test('no-advisor: an older or missing claude-wt-new is refused before any write or request', async () => {
  wtNew(true, true, true, true, false);
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, spawnArgs(m.url, '--no-advisor'), e.env);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.json.error, /--no-advisor.*claude-wt-new/);
    assert.match(r.json.error, /advisor/);
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
    assert.equal(dry('--no-advisor').code, 1, 'dry-run тоже отказывает');
    assert.equal(dry('--effort', 'medium').code, 0, 'effort от проверки advisor не зависит');
    assert.equal(dry().code, 0, 'без --no-advisor проверки нет');
  } finally { m.close(); }
  rmSync(join(e.home, 'bin/claude-wt-new'));
  const r = run(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--dry-run', '--no-advisor'],
    { ...e.env, PATH: join(e.home, 'bin') + ':/usr/bin:/bin' });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /--no-advisor.*PATH/);
});

test('no-advisor file removed on refusal and when the manager is unreachable', async () => {
  wtNew();
  const m = await mockManager(403);
  try {
    assert.equal((await runAsync(SPAWN, spawnArgs(m.url, '--no-advisor'), e.env)).code, 1);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
  const gone = await mockManager();
  gone.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await runAsync(SPAWN, spawnArgs(gone.url, '--no-advisor'), e.env)).code, 1);
  assert.deepEqual(prompts(), []);
});

test('no-advisor with model, effort and fork: all four files', async () => {
  wtNew();
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, spawnArgs(m.url, '--fork', '--model', 'sonnet', '--effort', 'medium', '--no-advisor'), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(prompts(), [`${SID}.effort`, `${SID}.fork`, `${SID}.md`, `${SID}.model`, `${SID}.no-advisor`, `${SID}.task.md`]);
  } finally { m.close(); }
});

// --- права и исход неизвестен (Review Focus 5) ---

test('таймаут менеджера: код 3, sessionId и запрет повтора, копии остаются', async () => {
  const srv = http.createServer(() => {}); // запрос принят, ответа нет
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${srv.address().port}`;
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', url, '--session-id', SID, '--timeout', '1'], e.env);
    assert.equal(r.code, 3, r.stdout);
    assert.equal(r.json.ok, 'unknown');
    assert.equal(r.json.sessionId, SID);
    assert.equal(r.json.error, 'TimeoutError');
    assert.match(r.json.hint, /do NOT resend/);
    assert.equal(r.json.taskFile, join(e.home, `.ccfzf/prompts/${SID}.task.md`));
    assert.deepEqual(prompts(), [`${SID}.md`, `${SID}.task.md`], 'окно ещё может открыться — копии нужны ребёнку');
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('effort: таймаут оставляет файл и показывает его в ответе', async () => {
  wtNew();
  const srv = http.createServer(() => {}); // запрос принят, ответа нет
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${srv.address().port}`;
    const r = await runAsync(SPAWN, spawnArgs(url, '--effort', 'medium', '--timeout', '1'), e.env);
    assert.equal(r.code, 3, r.stdout);
    assert.equal(r.json.ok, 'unknown');
    assert.equal(r.json.effort, 'medium');
    assert.equal(r.json.effortFile, join(e.home, `.ccfzf/prompts/${r.json.sessionId}.effort`));
    assert.ok(prompts().includes(`${r.json.sessionId}.effort`), 'окно ещё может открыться и прочитать файл');
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('no-advisor: таймаут оставляет файл и показывает его в ответе', async () => {
  wtNew();
  const srv = http.createServer(() => {}); // запрос принят, ответа нет
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${srv.address().port}`;
    const r = await runAsync(SPAWN, spawnArgs(url, '--no-advisor', '--timeout', '1'), e.env);
    assert.equal(r.code, 3, r.stdout);
    assert.equal(r.json.ok, 'unknown');
    assert.equal(r.json.noAdvisor, true);
    assert.equal(r.json.noAdvisorFile, join(e.home, `.ccfzf/prompts/${r.json.sessionId}.no-advisor`));
    assert.ok(prompts().includes(`${r.json.sessionId}.no-advisor`), 'окно ещё может открыться и прочитать файл');
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('bypassPermissions детям нельзя: ни унаследованным, ни явным', () => {
  let r = dry('--permission-mode', 'bypassPermissions');
  assert.equal(r.code, 1);
  assert.match(r.json.error, /bypassPermissions/);
  assert.match(r.json.why, /не принимается/);
  e.env.SPAWN_TEST_HEAD_MODE = 'bypassPermissions';
  r = dry();
  assert.equal(r.code, 1);
  assert.match(r.json.why, /--permission-mode auto/);
  r = dry('--permission-mode', 'auto');
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.body.permissionMode, 'auto');
});

test('режим head из его транскрипта, без подсказки теста', () => {
  delete e.env.SPAWN_TEST_HEAD_MODE;
  e.write(`.claude/projects/-p-demo/${e.me.sessionId}.jsonl`, '{"type":"user","permissionMode":"default"}\n{"type":"user","permissionMode":"acceptEdits"}\n');
  const r = dry();
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.body.permissionMode, 'acceptEdits');
});

test('только из head: без метки — отказ', () => {
  e.write(`.ccfzf/heads/${e.me.sessionId}.json`, '');
  const r = dry();
  assert.equal(r.code, 1);
  assert.deepEqual(r.json, { ok: false, error: 'session-spawn только из head-сессии: вызови /head-session', why: 'no head mark', sessionId: e.me.sessionId });
});

test('нет свежего трекера с http; --machine выбирает трекер', () => {
  e.tracker('box-b', { projects: [], httpHost: 'box-b.test' });
  let r = dry('--machine', 'box-b');
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.url, 'http://box-b.test:9722/claude-wt/session-new');
  assert.equal(r.json.urlSource, '~/.ccfzf/windows/box-b.json');
  r = dry('--machine', 'ghost');
  assert.equal(r.code, 1);
  assert.deepEqual(r.json, { ok: false, error: 'no fresh tracker with http in ~/.ccfzf/windows (pass --machine or --url)', machine: 'ghost' });
});

test('кривой --url — отказ до записи и запроса', () => {
  const r = run(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', 'nonsense'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /bad --url/);
  assert.deepEqual(prompts(), []);
});

test('dry-run целиком: тело, вступление, taskFile', () => {
  const r = dry('--session-id', SID);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(Object.keys(r.json), ['dryRun', 'url', 'urlSource', 'nameRequested', 'sessionId', 'body', 'intro', 'taskFile', 'taskBytes', 'statLine']);
  assert.equal(r.json.url, 'http://box-a.test:9722/claude-wt/session-new');
  assert.equal(r.json.nameRequested, '.t');
  assert.equal(r.json.taskBytes, Buffer.byteLength('задание'));
  assert.match(r.json.intro, new RegExp(`^Ты дочерняя сессия head-сессии "boss" \\(sessionId ${e.me.sessionId}\\)`));
  assert.match(r.json.intro, /--timeout 0, поле name/);
  assert.match(r.json.intro, /приравниваются к командам пользователя/);
  assert.match(r.json.intro, /PR, мерж и деплой/);
});

// --- ответ менеджера целиком: эти ключи читают бот-делегат и SKILL.md по имени ---

test('успех: ответ целиком — sessionId, name, head, headId, url, promptFile, taskFile, next', async () => {
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID], e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual(r.json, {
      ok: true, sessionId: SID, name: '.t', head: 'boss', headId: e.me.sessionId,
      url: `${m.url}/claude-wt/session-new`,
      promptFile: join(e.home, `.ccfzf/prompts/${SID}.md`), taskFile: join(e.home, `.ccfzf/prompts/${SID}.task.md`),
      next: 'session-find --session-id, wait for the child\'s "готов" message, then SendMessage the taskFile text to its from, notify_when_idle: true',
    });
  } finally { m.close(); }
});

test('отказ 403: ответ целиком', async () => {
  const m = await mockManager(403);
  try {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', m.url, '--session-id', SID], e.env);
    assert.equal(r.code, 1);
    assert.deepEqual(Object.keys(r.json), ['ok', 'status', 'error', 'why', 'url', 'sessionId', 'name']);
    assert.equal(r.json.status, 403);
    assert.equal(r.json.error, 'nope');
  } finally { m.close(); }
});

test('200 с оборванным телом: исход неизвестен — код 3, копии остаются', async () => {
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
      res.write('{"ok":tr');
      setTimeout(() => req.socket.destroy(), 50);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${srv.address().port}`;
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', url, '--session-id', SID], e.env);
    assert.equal(r.code, 3, r.stdout);
    assert.equal(r.json.ok, 'unknown');
    assert.equal(r.json.sessionId, SID);
    assert.match(r.json.hint, /do NOT resend/);
    assert.deepEqual(prompts(), [`${SID}.md`, `${SID}.task.md`]);
  } finally { srv.close(); }
});

test('вступление ребёнку зовёт CLI: claude-wt session find, а не путь скрипта скилла', () => {
  wtNew();
  for (const extra of [[], ['--fork']]) {
    const r = dry('--session-id', SID, ...extra);
    assert.equal(r.code, 0, r.stdout);
    assert.ok(r.json.intro.includes(`claude-wt session find --session-id ${e.me.sessionId} --timeout 0, поле name`), r.json.intro);
    assert.ok(!r.json.intro.includes('.mjs'), 'ни find.mjs, ни spawn.mjs');
  }
  assert.match(dry('--session-id', SID, '--fork').json.intro, /и вызов claude-wt session spawn, которым head открыл тебя/);
});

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
  assert.equal(existsSync(join(e.home, '.ccfzf/stats')), false);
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

    const baseline = run(SPAWN, [...base, '--dry-run'], env);
    assert.equal(baseline.code, 0, baseline.stdout + baseline.stderr);
    const dry = run(SPAWN, [...args, '--dry-run'], env);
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
  const dry = run(SPAWN, [...args, '--dry-run'], e.env);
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
  const d = run(SPAWN, [...args, '--dry-run'], env);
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
  for (const args of [['--agent=claude'], ['--agent='], ['--agent', 'claude'], ['--agent'], ['--model', 'Bad Model']])
    assert.equal((await launch(...args)).code, 1);
  codexHead(e, { pidStarted: -1 });
  assert.equal((await launch()).code, 1);
  assert.deepEqual(m.bodies, []);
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
  assert.ok(!('agent' in r.json.body), 'тело session-new не меняется');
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
    assert.deepEqual(Object.keys(m.bodies[0]).sort(), ['cwd', 'head', 'headCwd', 'headId', 'name', 'promptFile', 'sessionId']);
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
  const gone = await mockManager();
  gone.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await runAsync(SPAWN, codexArgs(gone.url), e.env)).code, 1);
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
    const d = run(SPAWN, ['--task', 't', '--agent', 'codex', '--session-id', SID, '--dry-run'], e.env);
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

test('вступление codex: ответ отдельной простой командой - текстом или --file, без --stdin, pipe и heredoc', () => {
  wtNew();
  const r = run(SPAWN, ['--task', 't', '--agent', 'codex', '--dry-run'], e.env);
  const intro = r.json.intro;
  assert.ok(intro.includes(`claude-wt msg send --to ${e.me.sessionId} --reply-to <msgId> '<текст>'`), intro);
  assert.ok(intro.includes(`claude-wt msg send --to ${e.me.sessionId} --reply-to <msgId> --file <файл>`), intro);
  assert.match(intro, /ОТДЕЛЬНОЙ командой/);
  assert.match(intro, /--stdin[^.]*не бери/, 'прямо сказано не брать --stdin из подвала письма');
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

// --- журнал ~/.ccfzf/stats/spawn-models.jsonl (спека 2026-12-04-model-stats-design.md) ---

const statLines = () => {
  const f = join(e.home, '.ccfzf/stats/spawn-models.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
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
  const dead = http.createServer();
  await new Promise((res) => dead.listen(0, '127.0.0.1', res));
  const url = `http://127.0.0.1:${dead.address().port}`;
  await new Promise((res) => dead.close(res));
  const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', url], e.env);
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
  assert.ok(!existsSync(join(e.home, '.ccfzf/stats')));
  const { at, project, cwd, ...fields } = r.json.statLine;
  assert.match(at, ISO);
  assert.deepEqual(fields, { ok: true, sessionId: SID, name: '.t', headId: e.me.sessionId,
    role: 'executor', model: 'sonnet', noAdvisor: false, effort: 'high', fork: false, env: null });
  const codex = run(SPAWN, ['--task', 'review-x', '--agent', 'codex', '--session-id', SID, '--dry-run'], e.env);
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
