import './bus-guard.mjs';
import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { codexHead, legacyWorld } from './legacy-world.mjs';
import { CLI } from './helpers.mjs';
import { saveKey } from '../../cli/lib/task-status/jev-key.mjs';
import { DEFAULTS } from '../../cli/lib/task-status/statuses.mjs';
import { withLock } from '../../cli/lib/bus/store.mjs';

// claude-wt task status: временный вольт, поддельные claude и Jev.

let server;
let url;
let asked;
let reply;
let requests;
before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      asked++;
      requests.push(JSON.parse(body));
      reply.during?.();
      const { status = 200, choice, p, delay = 0, attention } = reply;
      setTimeout(() => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ answers: { status: { choice, probabilities: { [choice]: p, unsorted: 0.01 } }, attention }, usage: { input_tokens: 10 } }));
      }, delay);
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
  requests = [];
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
    task: { title: 'секретный заголовок задачи', vault: 'vault', vaultPath: join(e.home, 'vault'), status: { name: 'Осталась проверка', turn: 'nobody', color: 'cyan', detail: 'бот до 2026-12-30' } },
    taskWhy: null, detected: null, written: false, canUndo: false, previous: null,
  });
  assert.equal(asked, 0);
});

test('--detect без --write: файл прежний, written:false; потом чтение отдаёт память', async () => {
  const r = await status(['--detect']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.detected, {
    name: 'Решить', turn: 'you', color: 'amber', confidence: 0.93, manual: false,
    top: [{ name: 'Решить', turn: 'you', color: 'amber', p: 0.93 }, { name: 'Не разобрана', turn: 'unclear', color: 'grey', p: 0.01 }],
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
  const memory = readFileSync(memoryPath(), 'utf8');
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

const memoryPath = () => join(e.home, '.claude', 'claude-wt', `${sid}.task-status.json`);
const memory = () => JSON.parse(readFileSync(memoryPath(), 'utf8'));
// Что оставляет stop-хук: последний ответ сессии и, с вопросами, asked.json.
const answered = (at, text = TEXT) => e.write(`.claude/claude-wt/${sid}.answer.json`, { text, at });
const settings = (patch) => e.write('.config/claude-wt-statuses.json', {
  statuses: DEFAULTS.statuses,
  settings: { ...DEFAULTS.settings, ...patch },
});
const auto = (body = {}) => status(['--detect', '--auto'], { text: TEXT, questions: false, ...body });

test('--auto: onlyLinked без задачи - Jev не звали', async () => {
  writeFileSync(join(e.home, 'vault', 'tasks.md'), '- [ ] чужая\n');
  settings({ onlyLinked: true });
  answered(100);
  const r = await auto({ at: 100 });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.skipped, 'not-linked');
  assert.equal(r.json.detected, null);
  assert.equal(asked, 0);
  assert.equal(existsSync(memoryPath()), false);
  // t без --auto работает всегда
  assert.equal((await status(['--detect'])).json.detected.name, 'Решить');
  assert.equal(asked, 1);
});

test('--auto с вопросами: decide, Jev не звали; skipQuestions выключен - зовут; нет decide - пропуск', async () => {
  answered(100);
  const r = await auto({ questions: true });
  assert.deepEqual(r.json.detected, { name: 'Решить', turn: 'you', color: 'amber', confidence: null, manual: false, top: [] });
  assert.equal(asked, 0);

  settings({ skipQuestions: false });
  answered(200, 'ещё вопрос');
  reply = { choice: 'run', p: 0.9 };
  assert.equal((await auto({ text: 'ещё вопрос', questions: true })).json.detected.name, 'Можно запускать');
  assert.equal(asked, 1);

  e.write('.config/claude-wt-statuses.json', { statuses: DEFAULTS.statuses.filter((s) => s.id !== 'decide') });
  answered(300, 'третий');
  const skip = await auto({ text: 'третий', questions: true });
  assert.equal(skip.json.skipped, 'questions');
  assert.equal(skip.json.detected, null);
  assert.equal(asked, 1);
});

test('--auto и autoWrite: пишет от порога; без autoWrite - не пишет', async () => {
  answered(100);
  assert.equal((await auto()).json.written, false);
  assert.equal(file(), TASKS);

  settings({ autoWrite: true, minConfidence: 0.95 });
  answered(200, 'второй');
  assert.equal((await auto({ text: 'второй' })).json.written, false);
  assert.equal(file(), TASKS);

  settings({ autoWrite: true });
  answered(300, 'третий');
  assert.equal((await auto({ text: 'третий' })).json.written, true);
  assert.match(file(), /\t- Статус: Решить - см\. ответ kb-head/);
  // Строку поправили руками - повторный --auto на тот же ответ её не затирает.
  writeFileSync(join(e.home, 'vault', 'tasks.md'), TASKS);
  assert.equal((await auto({ text: 'третий' })).json.written, false);
  assert.equal(file(), TASKS);
});

test('хук определил, потом --auto с другим текстом того же ответа - второго вызова нет', async () => {
  answered(100);
  await auto({ at: 100 });
  assert.equal(memory().answer, 100);
  reply = { choice: 'run', p: 0.9 };
  const r = await auto({ text: 'тот же ответ, собранный пикером' });
  assert.equal(r.json.detected.name, 'Решить');
  assert.equal(asked, 1);
});

test('чтение: кадр с вопросами того же ответа видит статус, прошлый ответ - нет', async () => {
  answered(100, 'Отчёт.\n\n1. Мержить?\n- a) Да');
  e.write(`.claude/claude-wt/${sid}.asked.json`, { id: 'q', questions: [], message: 'Отчёт.' });
  await auto({ text: 'Отчёт.\n\n1. Мержить?\n- a) Да', at: 100, questions: true });
  assert.equal((await status([], { text: 'Отчёт.\n1. Мержить?\na) Да' })).json.detected.name, 'Решить');
  assert.equal((await status([], { text: 'прошлый ответ' })).json.detected, null);
});

test('новый ответ - вызов есть, ручной выбор на прошлый ответ не держит', async () => {
  answered(100);
  await status(['--set'], { text: TEXT, name: 'В работе' });
  assert.equal((await auto({ at: 100 })).json.detected.name, 'В работе');
  assert.equal(asked, 0);
  answered(200, 'новый ответ');
  const r = await auto({ text: 'новый ответ', at: 200 });
  assert.equal(r.json.detected.name, 'Решить');
  assert.equal(r.json.detected.manual, false);
  assert.equal(asked, 1);
});

test('хук опоздал: ответ уже другой - Jev не зовётся, память цела', async () => {
  answered(200, 'новый');
  await auto({ text: 'новый', at: 200 });
  const before = memory();
  for (const at of [100, 150]) assert.equal((await auto({ at })).json.skipped, 'stale');
  assert.deepEqual(memory(), before);
  assert.equal(asked, 1);
});

test('новый ход, пока отвечал Jev: статус остаётся за прошлым ответом', async () => {
  answered(100);
  reply.during = () => answered(200, 'следующий');
  await auto({ at: 100 });
  assert.equal(memory().answer, 100);
});

test('два одновременных --auto - один запрос к серверу', async () => {
  answered(100);
  reply.delay = 500;
  const [a, b] = await Promise.all([auto({ at: 100 }), auto({ text: 'из пикера' })]);
  assert.equal(a.json.detected.name, 'Решить', a.stdout);
  assert.equal(b.json.detected.name, 'Решить', b.stdout);
  assert.equal(asked, 1);
});

test('--auto только с --detect и без --force, --write, --min-confidence', async () => {
  for (const args of [['--auto'], ['--detect', '--auto', '--force'], ['--detect', '--auto', '--write'], ['--detect', '--auto', '--min-confidence', '0.5']]) {
    const r = await status(args);
    assert.equal(r.json.error, 'usage', `${args} ${r.stdout}`);
  }
});

test('тот же текст в новом ответе - спрашивается заново, ручной выбор не держит', async () => {
  answered(100);
  await status(['--set'], { text: TEXT, name: 'В работе' });
  assert.equal((await status()).json.detected.name, 'В работе');
  answered(200);
  assert.equal((await status()).json.detected, null);
  const r = await auto({ at: 200 });
  assert.equal(r.json.detected.name, 'Решить', r.stdout);
  assert.equal(r.json.detected.manual, false);
  assert.equal(asked, 1);
});

test('новый ход, пока отвечал Jev - tasks.md не трогаем', async () => {
  settings({ autoWrite: true });
  answered(100);
  reply.during = () => answered(200, 'следующий');
  const r = await auto({ at: 100 });
  assert.equal(r.json.written, false, r.stdout);
  assert.equal(file(), TASKS);
});

// Метка «что делать человеку»: второй вопрос того же запроса, только с attention: true (stop-хук).
const labelPath = () => join(e.home, '.claude', 'claude-wt', `${sid}.attention.json`);
const label = () => JSON.parse(readFileSync(labelPath(), 'utf8'));
const journal = () => readFileSync(join(e.home, '.ccfzf', 'stats', 'attention.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const nobody = (p) => ({ choice: 'nobody', probabilities: { decide: 0.02, read: 0.01, nobody: p } });
const gate = (body = {}, at = 100, text = TEXT) => {
  answered(at, text);
  return auto({ text, at, attention: true, ...body });
};

test('attention: true - один запрос с обоими вопросами; без флага - только status и без файла', async () => {
  reply.attention = nobody(0.99);
  const r = await gate();
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(asked, 1);
  assert.deepEqual(Object.keys(requests[0].questions), ['status', 'attention']);
  const q = requests[0].questions.attention;
  assert.equal(q.type, 'choice');
  assert.deepEqual(Object.keys(q.criteria), ['decide', 'read', 'nobody']);
  assert.ok(!JSON.stringify(q).includes('{owner}'), JSON.stringify(q));
  assert.deepEqual(label(), { at: 100, choice: 'nobody', p: { decide: 0.02, read: 0.01, nobody: 0.99 }, quiet: true });

  rmSync(labelPath());
  answered(200, 'второй');
  await auto({ text: 'второй', at: 200 });
  assert.deepEqual(Object.keys(requests[1].questions), ['status']);
  assert.equal(existsSync(labelPath()), false);
  assert.equal(journal().length, 1);
});

test('quiet - только nobody от 0.95; в журнале метка, сессия, время и начало ответа без токенов', async () => {
  const long = `token=abcdef ${'я'.repeat(300)}`;
  const cases = [[nobody(0.95), true], [nobody(0.949), false], [{ choice: 'read', probabilities: { read: 0.99 } }, false]];
  for (const [i, [attention, quiet]] of cases.entries()) {
    reply.attention = attention;
    await gate({}, 100 + i, `${i} ${long}`);
    assert.equal(label().quiet, quiet, `${i}`);
    assert.equal(label().at, 100 + i);
  }
  assert.deepEqual(label().p, { decide: 0, read: 0.99, nobody: 0 });
  const rows = journal();
  assert.deepEqual(rows.map((r) => [r.at, r.choice, r.quiet, r.sid]), [[100, 'nobody', true, sid], [101, 'nobody', false, sid], [102, 'read', false, sid]]);
  assert.equal(typeof rows[0].ms, 'number');
  assert.equal(rows[0].head.length, 200);
  assert.ok(rows[0].head.startsWith('0 token=*** я'), rows[0].head);
});

test('ответ без attention: статус записан, в файле why failed', async () => {
  const r = await gate();
  assert.equal(r.json.detected.name, 'Решить', r.stdout);
  assert.deepEqual(label(), { at: 100, why: 'failed' });
});

test('не спросили или сбой - why в файле: limit, no-key, not-linked, known', async () => {
  reply = { status: 429, choice: 'decide', p: 1 };
  assert.equal((await gate()).json.error, 'limit');
  assert.deepEqual(label(), { at: 100, why: 'limit' });

  writeFileSync(join(e.home, '.config', 'claude-wt-jev.env'), '');
  assert.equal((await gate({}, 200)).json.error, 'no-key');
  assert.deepEqual(label(), { at: 200, why: 'no-key' });

  saveKey(e.env, 'test-key-0123456789abcdef');
  writeFileSync(join(e.home, 'vault', 'tasks.md'), '- [ ] чужая\n');
  settings({ onlyLinked: true });
  assert.equal((await gate({}, 300)).json.skipped, 'not-linked');
  assert.deepEqual(label(), { at: 300, why: 'not-linked' });
  assert.equal(asked, 1);

  settings({});
  reply = { choice: 'decide', p: 0.9 };
  answered(400);
  await status(['--detect']);
  await gate({}, 400);
  assert.deepEqual(label(), { at: 400, why: 'known' });
  assert.equal(asked, 2);
});

test('висит прежний вопрос (skipQuestions): статус decide как раньше, метку спрашивают; сбой Jev статус не отнимает', async () => {
  reply = { choice: 'run', p: 0.9, attention: nobody(0.99) };
  const r = await gate({ questions: true });
  assert.deepEqual(r.json.detected, { name: 'Решить', turn: 'you', color: 'amber', confidence: null, manual: false, top: [] }, r.stdout);
  assert.equal(asked, 1);
  assert.equal(label().quiet, true);

  reply = { status: 429, choice: 'run', p: 0.9 };
  const fail = await gate({ questions: true }, 200);
  assert.equal(fail.code, 0, fail.stdout);
  assert.equal(fail.json.detected.name, 'Решить');
  assert.deepEqual(label(), { at: 200, why: 'limit' });
});

test('метка на диске раньше записи tasks.md: замок файла занят, а метка уже есть', async () => {
  settings({ autoWrite: true });
  reply.attention = nobody(0.99);
  let done = false;
  let running;
  await withLock({ dir: join(e.home, '.ccfzf'), env: e.env }, 'task-status', async () => {
    running = gate().then((r) => { done = true; return r; });
    for (let i = 0; i < 200 && !existsSync(labelPath()); i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(label().quiet, true);
    assert.equal(done, false);
    assert.equal(file(), TASKS);
  });
  assert.equal((await running).json.written, true);
});

test('опоздавший и обогнанный вызов чужую метку не трогают', async () => {
  answered(200, 'новый');
  e.write(`.claude/claude-wt/${sid}.attention.json`, { at: 200, why: 'code' });
  assert.equal((await auto({ at: 100, attention: true })).json.skipped, 'stale');
  assert.deepEqual(label(), { at: 200, why: 'code' });
  assert.equal(asked, 0);

  rmSync(labelPath());
  reply.attention = nobody(0.99);
  reply.during = () => answered(400, 'следующий');
  await gate({}, 300);
  assert.equal(existsSync(labelPath()), false);
  assert.equal(journal().length, 1);
});

test('color: из turns файла; неизвестный статус - null', async () => {
  mkdirSync(join(e.home, '.config'), { recursive: true });
  const st = (id, name, turn) => ({ id, name, turn, when: 'x', detail: '', date: null });
  writeFileSync(join(e.home, '.config', 'claude-wt-statuses.json'), JSON.stringify({
    statuses: [st('decide', 'Решить', 'turn-1'), st('done', 'Готово', 'done')],
    turns: [{ id: 'turn-1', name: 'Lawyer', color: 'blue' }],
  }));
  reply = { choice: 'done', p: 0.99 };
  const r = await status(['--detect']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.detected.color, 'green', r.stdout);
  assert.deepEqual([r.json.task.status.turn, r.json.task.status.color], [null, null]);
  reply = { choice: 'decide', p: 0.93 };
  const mine = (await status(['--detect', '--force'])).json.detected;
  assert.deepEqual([mine.turn, mine.color], ['turn-1', 'blue']);
});
