import './bus-guard.mjs';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { codexHead, legacyWorld } from './legacy-world.mjs';
import { CLI } from './helpers.mjs';
import { saveKey } from '../../cli/lib/task-status/jev-key.mjs';

// claude-wt task status: временный вольт, поддельные claude и Jev.

let server;
let url;
let asked;
let reply;
before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      asked++;
      reply.during?.();
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ answers: { status: { choice: reply.choice, probabilities: { [reply.choice]: reply.p, unsorted: 0.01 } } }, usage: { input_tokens: 10 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}/`;
});
after(() => { server.closeAllConnections(); server.close(); });

const TASKS = [
  '# Week:', '- [ ] секретный заголовок задачи', '\t- Сессия kb-head', '\t- Статус: Осталась проверка - бот до 2026-12-30',
  '- [ ] кодексу', '\t- Сессия home-codex', '',
].join('\n');

let e;
let sid;
beforeEach(() => {
  sid = randomUUID();
  e = legacyWorld({ name: 'kb-head', sessionId: sid });
  mkdirSync(join(e.home, 'vault'));
  writeFileSync(join(e.home, 'vault', 'tasks.md'), TASKS);
  Object.assign(e.env, { CCFZF_VAULT_DIR: join(e.home, 'vault'), CLAUDE_WT_JEV_URL: url });
  saveKey(e.env, 'test-key-0123456789abcdef');
  asked = 0;
  reply = { choice: 'decide', p: 0.93 };
});
afterEach(() => e.cleanup());

const file = () => readFileSync(join(e.home, 'vault', 'tasks.md'), 'utf8');
const TEXT = 'Приватный ответ агента: что выбрать?';

function status(args = [], body = { text: TEXT }, { env = e.env, id = sid } = {}) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, 'task', 'status', '--session-id', id, ...args], { env });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    c.stdin.end(typeof body === 'string' ? body : JSON.stringify(body));
    c.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* не JSON */ }
      resolve({ code, stdout, stderr, json });
    });
  });
}

test('без флага - задача из файла, Jev не зовётся', async () => {
  const r = await status();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, {
    ok: true, session: 'kb-head',
    task: { title: 'секретный заголовок задачи', vault: 'vault', status: { name: 'Осталась проверка', turn: 'nobody', detail: 'бот до 2026-12-30' } },
    taskWhy: null, detected: null, written: false, canUndo: false, previous: null,
  });
  assert.equal(asked, 0);
});

test('--detect без --write: файл прежний, written:false; потом чтение отдаёт память', async () => {
  const r = await status(['--detect']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.detected, {
    name: 'Решить', turn: 'you', confidence: 0.93, manual: false,
    top: [{ name: 'Решить', turn: 'you', p: 0.93 }, { name: 'Не разобрана', turn: 'unclear', p: 0.01 }],
  });
  assert.equal(r.json.written, false);
  assert.equal(file(), TASKS);
  assert.equal((await status()).json.detected.name, 'Решить');
  assert.equal((await status([], { text: 'другое' })).json.detected, null);
  assert.equal(asked, 1);
});

test('--detect --write: 0.93 пишет', async () => {
  const r = await status(['--detect', '--write']);
  assert.equal(r.json.written, true, r.stdout + r.stderr);
  assert.equal(r.json.canUndo, true);
  assert.equal(r.json.previous, 'Осталась проверка');
  assert.deepEqual(r.json.task.status.name, 'Решить');
  assert.match(file(), /\t- Статус: Решить - см\. ответ kb-head \d\d\.\d\d \d\d:\d\d\n/);
});

test('--write: 0.59 - нет, done - нет, тот же статус - строка не тронута; --min-confidence двигает порог', async () => {
  for (const [choice, p] of [['decide', 0.59], ['done', 0.99], ['check', 0.99]]) {
    reply = { choice, p };
    const r = await status(['--detect', '--write'], { text: `${choice}${p}` });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.written, false, choice);
    assert.equal(r.json.canUndo, false, choice);
    assert.equal(file(), TASKS, choice);
  }
  reply = { choice: 'decide', p: 0.59 };
  assert.equal((await status(['--detect', '--write', '--min-confidence', '0.5'])).json.written, true);
});

test('второй --detect на тот же текст не ходит в Jev; --force ходит', async () => {
  await status(['--detect']);
  reply = { choice: 'run', p: 0.9 };
  assert.equal((await status(['--detect'])).json.detected.name, 'Решить');
  assert.equal(asked, 1);
  assert.equal((await status(['--detect', '--force'])).json.detected.name, 'Можно запускать');
  assert.equal(asked, 2);
});

test('--set, потом --detect --force --write на тот же текст: выбор остаётся; новый текст - пишет', async () => {
  const set = await status(['--set'], { text: TEXT, name: 'в работе' });
  assert.equal(set.code, 0, set.stdout + set.stderr);
  assert.equal(set.json.written, true);
  assert.equal(set.json.detected.manual, true);
  assert.equal(set.json.detected.name, 'В работе');
  assert.match(file(), /\t- Статус: В работе - kb-head\n/);
  const again = await status(['--detect', '--force', '--write']);
  assert.equal(again.json.detected.manual, true);
  assert.equal(again.json.detected.name, 'В работе');
  assert.equal(again.json.written, false);
  assert.equal(asked, 0);
  assert.match(file(), /В работе - kb-head/);
  const next = await status(['--detect', '--write'], { text: 'следующий ответ' });
  assert.equal(next.json.written, true);
});

test('--set done и незнакомое название - usage, файл цел', async () => {
  for (const name of ['Готово', 'нет такого', undefined]) {
    const r = await status(['--set'], { text: TEXT, name });
    assert.equal(r.code, 1);
    assert.equal(r.json.error, 'usage', r.stdout);
  }
  assert.equal(file(), TASKS);
});

test('--undo возвращает строку байт в байт, и тот же текст не перепишет её снова', async () => {
  await status(['--detect', '--write']);
  const r = await status(['--undo']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(file(), TASKS);
  assert.equal(r.json.canUndo, false);
  assert.equal((await status(['--detect', '--write'])).json.written, false);
  assert.equal(file(), TASKS);
  assert.equal((await status(['--undo'])).json.error, 'changed');
});

test('--undo: строку правили после нас - changed, файл цел; строку мы вставляли - удаляет', async () => {
  await status(['--detect', '--write']);
  const edited = file().replace(/Статус: Решить - [^\n]*/, 'Статус: Решить - уже руками');
  writeFileSync(join(e.home, 'vault', 'tasks.md'), edited);
  const r = await status(['--undo']);
  assert.equal(r.code, 1);
  assert.equal(r.json.error, 'changed', r.stdout);
  assert.equal(file(), edited);

  const bare = '- [ ] a\n\t- Сессия kb-head\n';
  writeFileSync(join(e.home, 'vault', 'tasks.md'), bare);
  await status(['--detect', '--write'], { text: 'новый' });
  assert.notEqual(file(), bare);
  await status(['--undo'], { text: 'новый' });
  assert.equal(file(), bare);
});

test('нет ключа: error no-key, task заполнен', async () => {
  writeFileSync(join(e.home, '.config', 'claude-wt-jev.env'), '');
  const r = await status(['--detect', '--write']);
  assert.equal(r.code, 1);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.error, 'no-key');
  assert.equal(r.json.task.title, 'секретный заголовок задачи');
  assert.equal(r.json.taskWhy, null);
  assert.equal(file(), TASKS);
});

test('Jev отказал - следующий --detect спрашивает снова, память не пишется', async () => {
  reply = { status: 429, choice: 'decide', p: 1 };
  const no = await status(['--detect']);
  assert.equal(no.json.error, 'limit', no.stdout);
  assert.ok(!existsSync(join(e.home, '.ccfzf', 'task-status', `${sid}.json`)));
  reply = { choice: 'decide', p: 0.9 };
  assert.equal((await status(['--detect'])).json.detected.name, 'Решить');
  assert.equal(asked, 2);
});

test('журнал не содержит text и title; память - только хеш', async () => {
  await status(['--detect', '--write']);
  await status(['--set'], { text: TEXT, name: 'В работе' });
  await status(['--undo']);
  const log = readFileSync(join(e.home, '.ccfzf', 'stats', 'task-status.jsonl'), 'utf8');
  const rows = log.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => [r.mode, r.id, r.written, r.manual, r.was]), [
    ['detect', 'decide', true, false, 'check'], ['set', 'working', true, true, 'decide'], ['undo', 'working', true, true, 'working'],
  ]);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['at', 'confidence', 'id', 'manual', 'mode', 'sid', 'top', 'was', 'written']);
  const memory = readFileSync(join(e.home, '.ccfzf', 'task-status', `${sid}.json`), 'utf8');
  for (const s of [log, memory]) {
    assert.ok(!s.includes('Приватный'), s);
    assert.ok(!s.includes('секретный заголовок'), s);
  }
});

test('задачи нет или их две - статус есть, не пишется', async () => {
  for (const [tasks, why] of [['- [ ] a\n', 'none'], ['- [ ] a\n\t- Сессия kb-head\n- [ ] b\n\t- Сессия kb-head\n', 'many']]) {
    writeFileSync(join(e.home, 'vault', 'tasks.md'), tasks);
    const r = await status(['--detect', '--write'], { text: why });
    assert.equal(r.json.task, null);
    assert.equal(r.json.taskWhy, why);
    assert.equal(r.json.detected.name, 'Решить');
    assert.equal(r.json.written, false);
    assert.equal(file(), tasks);
  }
});

test('сессия Codex с настоящим id: задача находится по текущему имени', async () => {
  const env = codexHead(e);
  const r = await status(['--detect', '--write'], { text: TEXT }, { env, id: env.CODEX_THREAD_ID });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.session, 'home-codex');
  assert.equal(r.json.task.title, 'кодексу');
  assert.equal(r.json.written, true);
});

test('unknown-session и usage', async () => {
  const unknown = await status([], { text: TEXT }, { id: randomUUID() });
  assert.equal(unknown.json.error, 'unknown-session', unknown.stdout);
  for (const [args, body, id] of [
    [[], 'не json'], [[], {}], [['--write'], { text: 'x' }], [['--detect', '--set'], { text: 'x' }],
    [['--detect', '--min-confidence', '2'], { text: 'x' }], [[], { text: 'x' }, 'abc'],
  ]) {
    const r = await status(args, body, id ? { id } : {});
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(r.json.error, 'usage', `${args} ${r.stdout}`);
  }
  assert.equal(asked, 0);
});

test('статус правили, пока спрашивали Jev - changed, правка цела', async () => {
  const edited = TASKS.replace('Осталась проверка - бот до 2026-12-30', 'Ждём ответа - руками');
  reply = { choice: 'decide', p: 0.9, during: () => writeFileSync(join(e.home, 'vault', 'tasks.md'), edited) };
  const r = await status(['--detect', '--write']);
  assert.equal(r.json.error, 'changed', r.stdout);
  assert.equal(r.json.task.status.name, 'Ждём ответа');
  assert.equal(r.json.detected.name, 'Решить');
  assert.equal(file(), edited);
});
