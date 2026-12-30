// Часть 2 из 3: session-spawn.test.mjs, session-spawn-launch.test.mjs, session-spawn-codex.test.mjs. Общее - session-spawn-world.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  SPAWN, e, promptFile, dry, SID, NOWHERE, refused, fetchThrows, mockManager, prompts, mode, wtNew, spawnArgs, statLines,
} from './session-spawn-world.mjs';
import { run, runAsync } from './legacy-world.mjs';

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
  assert.equal((await runAsync(SPAWN, spawnArgs(NOWHERE, '--effort', 'medium'), refused())).code, 1);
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
  assert.equal((await runAsync(SPAWN, spawnArgs(NOWHERE, '--no-advisor'), refused())).code, 1);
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
  assert.deepEqual(r.json, { ok: false, error: 'no tracker for ghost', machine: 'ghost' });
});

// Трекер мака (macos-windows-manager #19) тоже с http, но сессий не открывает: session-new там 404.
const macTracker = () => e.write('.ccfzf/windows/macbook.json', {
  host: 'macbook', generated: Math.floor(Date.now() / 1000) + 5, windows: {}, openSession: false,
  http: { port: 9722, host: 'mac.test' },
});

test('мак свежее всех, но openSession: false — без --machine он не выбирается', () => {
  macTracker();
  const r = dry();
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.url, 'http://box-a.test:9722/claude-wt/session-new');
});

test('--machine и --url на мак — отказ до записи и запроса', () => {
  macTracker();
  for (const flag of [['--machine', 'macbook'], ['--machine', 'mac.test'], ['--url', 'http://mac.test:9722']]) {
    const r = dry(...flag);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.json.error, /does not open sessions|no tracker for mac\.test/, flag.join(' '));
  }
  assert.deepEqual(prompts(), []);
});

test('свежий только мак — отказ называет причину', () => {
  rmSync(join(e.home, '.ccfzf/windows/box-a.json'));
  macTracker();
  const r = dry();
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /no tracker opens sessions: macbook/);
});

test('кривой --url — отказ до записи и запроса', () => {
  const r = run(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', 'nonsense'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.error, /bad --url/);
  assert.deepEqual(prompts(), []);
});

test('dry-run без --full: без вступления и строки журнала, для claude и codex', () => {
  for (const r of [
    run(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--session-id', SID, '--dry-run'], e.env),
    run(SPAWN, ['--task', 't', '--agent', 'codex', '--session-id', SID, '--dry-run'], e.env),
  ]) {
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.sessionId, SID);
    assert.equal(r.json.body.name, '.t');
    assert.ok(!('intro' in r.json), r.stdout);
    assert.ok(!('statLine' in r.json), r.stdout);
  }
});

test('dry-run --full целиком: тело, вступление, taskFile', () => {
  const r = dry('--session-id', SID, '--full');
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(Object.keys(r.json), ['dryRun', 'url', 'urlSource', 'nameRequested', 'sessionId', 'body', 'intro', 'handshake', 'taskFile', 'taskBytes', 'statLine']);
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
      handshake: false,
      next: 'the child already has the task; SendMessage to its name with notify_when_idle: true and no message, then wait for its report',
    });
    assert.ok(readFileSync(r.json.promptFile, 'utf8').includes(r.json.taskFile), 'во вступлении - путь к заданию');
  } finally { m.close(); }
});

test('успех с --handshake: прежний next про «готов»', async () => {
  const m = await mockManager();
  try {
    const r = await runAsync(SPAWN, spawnArgs(m.url, '--handshake'), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.handshake, true);
    assert.equal(r.json.next, 'session-find --session-id, wait for the child\'s "готов" message, then SendMessage the taskFile text to its from, notify_when_idle: true');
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

for (const code of ['UND_ERR_CONNECT_TIMEOUT', 'ENETUNREACH', 'ERR_INVALID_URL', undefined]) {
  test(`соединения не было (${code ?? 'без кода'}): код 1, копии удалены`, async () => {
    const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', 'http://127.0.0.1:9', '--session-id', SID], fetchThrows(code ? { code } : {}));
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.error, code ?? 'TypeError');
    assert.match(r.json.hint, /safe to fix the address and spawn again/);
    assert.deepEqual(prompts(), []);
  });
}

test('обрыв после соединения: код 3, копии остаются', async () => {
  const r = await runAsync(SPAWN, ['--task', 't', '--prompt-file', promptFile, '--url', 'http://127.0.0.1:9', '--session-id', SID], fetchThrows({ code: 'UND_ERR_SOCKET' }));
  assert.equal(r.code, 3, r.stdout);
  assert.deepEqual(prompts(), [`${SID}.md`, `${SID}.task.md`]);
});

// --- spawn дожидается окна и возвращает ответ session find ---

const childAgent = () => ({ pid: 4321, cwd: '/p/demo', kind: 'interactive', sessionId: SID, name: '.t-child', status: 'idle' });

test('find: окно появилось - в ответе session find; по умолчанию spawn ждёт', async () => {
  const m = await mockManager();
  e.agents([e.meAgent, childAgent()]);
  const env = { ...e.env };
  delete env.SPAWN_TEST_FIND_TIMEOUT;
  try {
    const r = await runAsync(SPAWN, spawnArgs(m.url), env);
    assert.equal(r.code, 0, r.stdout);
    assert.deepEqual([r.json.find.found, r.json.find.name, r.json.find.status], [true, '.t-child', 'idle']);
  } finally { m.close(); }
});

test('find: окно не появилось за срок - ok, found false с hint, код 0, один запрос менеджеру', async () => {
  const m = await mockManager();
  try {
    const started = Date.now();
    const r = await runAsync(SPAWN, spawnArgs(m.url, '--find-timeout', '1'), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.ok(Date.now() - started >= 1000);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.find.found, false);
    assert.equal(r.json.find.sessionId, SID);
    assert.ok(r.json.find.hint, r.stdout);
    assert.equal(m.bodies.length, 1);
  } finally { m.close(); }
});

test('find: --find-timeout 0 - не ждать и не искать', async () => {
  const m = await mockManager();
  e.agents([e.meAgent, childAgent()]);
  try {
    const r = await runAsync(SPAWN, spawnArgs(m.url, '--find-timeout', '0'), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.ok(!('find' in r.json), r.stdout);
  } finally { m.close(); }
});

test('find: поиск бросил ошибку - запуск остаётся успешным', async () => {
  // Список агентов ломается уже после запроса менеджеру.
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      e.write('agents.json', 'not json');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const r = await runAsync(SPAWN, spawnArgs(`http://127.0.0.1:${srv.address().port}`, '--find-timeout', '5'), e.env);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.find.found, false);
    assert.ok(r.json.find.error, r.stdout);
  } finally { srv.close(); }
});

test('find: плохой --find-timeout - отказ до записи и запроса', async () => {
  const m = await mockManager();
  try {
    for (const extra of [['--find-timeout'], ['--find-timeout', 'x'], ['--find-timeout', '-1'], ['--find-timeout', 'Infinity']]) {
      const r = await runAsync(SPAWN, spawnArgs(m.url, ...extra), e.env);
      assert.equal(r.code, 1, `${extra}: ${r.stdout}`);
      assert.match(r.json.error, /--find-timeout/);
    }
    assert.equal(m.bodies.length, 0);
    assert.deepEqual(prompts(), []);
  } finally { m.close(); }
});
