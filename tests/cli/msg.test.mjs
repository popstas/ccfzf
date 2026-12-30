// claude-wt msg: команды через настоящий CLI (подпроцесс). Дерево процессов - подставной корень /proc
// (CCFZF_PROC_DIR): родитель CLI - этот процесс теста, его родитель - подставное окно claude. Реестр сессий
// Claude и шина - во временном каталоге. Доставка push (её адаптера в CLI ещё нет) - в этом же процессе.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, symlinkSync,
} from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tempDir } from './bus-guard.mjs';
import { CLI } from './helpers.mjs';
import * as msg from '../../cli/lib/commands/msg.mjs';
import { set as waitSet } from '../../cli/lib/commands/wait.mjs';
import { openBus } from '../../cli/lib/bus/adapters/index.mjs';
import { put as putLetter } from '../../cli/lib/bus/mailbox.mjs';
import { register } from '../../cli/lib/bus/members.mjs';
import {
  fakeBus, fakeProc, treeOf, journalLines, notRoot,
} from './bus-fake.mjs';

const CA = 4242; // окно Claude A
const CB = 4343; // окно Claude B
const SA = '11111111-1111-4111-8111-111111111111';
const SB = '22222222-2222-4222-8222-222222222222';
const NOBODY = '99999999-9999-4999-8999-999999999999';
const BOOT = 'boot-test';
const ls = (dir) => { try { return readdirSync(dir).sort(); } catch { return []; } };

// stat: 22-е поле - время запуска, в конце перевод строки.
const stat = (pid, comm, ppid, started) => `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${started} 1000 100\n`;

function cliWorld(t) {
  const dir = tempDir('msg-cli-');
  const home = join(dir, 'home');
  const proc = join(dir, 'proc');
  const bus = join(dir, 'bus');
  const sessions = join(home, '.claude', 'sessions');
  mkdirSync(sessions, { recursive: true });
  mkdirSync(join(proc, 'self'), { recursive: true });
  mkdirSync(join(proc, 'sys', 'kernel', 'random'), { recursive: true });
  writeFileSync(join(proc, 'sys', 'kernel', 'random', 'boot_id'), `${BOOT}\n`);
  const setProc = (pid, comm, ppid) => {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    writeFileSync(join(proc, String(pid), 'stat'), stat(pid, comm, ppid, 1000 + pid));
  };
  setProc(1, 'init', 0);
  for (const [pid, id] of [[CA, SA], [CB, SB]]) {
    setProc(pid, 'claude', 1);
    writeFileSync(join(sessions, `${pid}.json`), JSON.stringify({
      pid, sessionId: id, procStart: String(1000 + pid), kind: 'interactive', name: `win-${pid}`, cwd: '/work',
    }));
  }
  // Родитель CLI - этот процесс; кто над ним, меняет parent().
  const parent = (pid) => setProc(process.pid, 'bash', pid);
  parent(CA);
  const env = { HOME: home, CCFZF_BUS_DIR: bus, CCFZF_PROC_DIR: proc };
  const run = (args, { input, extra = {} } = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8', timeout: 20000, input, env: { PATH: process.env.PATH, LANG: 'C.UTF-8', ...env, ...extra },
    });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { /* не JSON */ }
    return {
      code: r.status, out: r.stdout, err: r.stderr, json,
    };
  };
  // Без журнала и блокировок: пустой объект - ни записей, ни ящиков, ни сроков.
  const tree = () => (existsSync(bus) ? treeOf({ dir: bus }) : {});
  return {
    dir, home, proc, bus, env, run, parent, tree,
  };
}

// Та же шина, что у CLI, в этом процессе: положить письмо прямо в ящик, записать участника другого tool.
const busOf = (w) => openBus(w.env);

test('msg send: первый вызов вступает; read и ack без вступления - отказ', async (t) => {
  const w = cliWorld(t);
  w.parent(CB);
  for (const args of [['msg', 'read'], ['msg', 'read', '--ack'], ['msg', 'ack', NOBODY]]) {
    const r = w.run(args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, /not a member: run claude-wt msg join/);
  }
  assert.deepEqual(w.tree(), {});
  w.parent(CA);
  const r = w.run(['msg', 'send', '--to', SA, 'hi', '--json']); // себе: отказ, но вступление уже было
  assert.equal(r.code, 1);
  assert.deepEqual(r.json.results, [{ to: SA, status: 'rejected', reason: 'self' }]);
  const rec = JSON.parse(readFileSync(join(w.bus, 'members', `${SA}.json`), 'utf8'));
  assert.deepEqual([rec.tool, rec.pid, rec.pidStarted, rec.boot, rec.name], ['claude', CA, 1000 + CA, BOOT, `win-${CA}`]);
  assert.deepEqual(w.run(['msg', 'read', '--json']).json, { letters: [], remaining: 0, code: 0 });
});

test('вне агента: send, read, ack, join, leave - код 1 с причиной', (t) => {
  const w = cliWorld(t);
  w.parent(1);
  for (const args of [['send', '--to', SB, 'x'], ['read'], ['ack', NOBODY], ['join'], ['leave']]) {
    const r = w.run(['msg', ...args]);
    assert.equal(r.code, 1, args[0]);
    assert.match(r.err, /claude-wt: cannot tell which session this is: not run from an agent session/, args[0]);
  }
  assert.deepEqual(w.tree(), {});
});

test('send: --json с results и кодами 0/1/2, две сессии Claude - rejected с SendMessage', (t) => {
  const w = cliWorld(t);
  w.parent(CB);
  assert.equal(w.run(['msg', 'join']).code, 0);
  w.parent(CA);
  const two = w.run(['msg', 'send', '--to', SB, 'привет', '--json']);
  assert.deepEqual([two.code, two.json.results], [1, [{ to: SB, status: 'rejected', reason: 'use SendMessage' }]]);
  const missing = w.run(['msg', 'send', '--to', NOBODY, '--to', 'no-such-name', 'x', '--json']);
  assert.equal(missing.code, 2);
  assert.deepEqual(missing.json.results, [
    { to: NOBODY, status: 'rejected', reason: 'not found' },
    { to: 'no-such-name', status: 'rejected', reason: 'not found' },
  ]);
  assert.equal(w.run(['msg', 'send', '--to', NOBODY, '--to', SA, 'x']).code, 1); // not found + self
  // Получатель не Claude: обычный участник другого tool - письмо сохранено, код 0.
  const bus = busOf(w);
  return register(bus, {
    id: 'fffff001-0000', tool: 'other', name: 'peer', cwd: '/w', reason: 'startup', proc: null,
  }).then(() => {
    const ok = w.run(['msg', 'send', '--to', 'peer', '--reply-within', '5', 'body-text', '--json']);
    assert.equal(ok.code, 0, ok.err);
    assert.deepEqual(ok.json.results, [{ to: 'fffff001-0000', status: 'stored', reason: 'cannot wake' }]);
    assert.equal(ls(join(w.bus, 'expect')).length, 1);
    const text = w.run(['msg', 'send', '--to', 'peer', 'again']);
    assert.match(text.out, /^letter [0-9a-f-]{36}\nfffff001-0000: stored \(cannot wake\)\n$/);
  });
});

test('send: warnings есть в --json и в stderr, текста письма в них нет, статусы и код выхода прежние', async (t) => {
  const w = cliWorld(t);
  w.parent(CB);
  w.run(['msg', 'join']);
  await register(busOf(w), {
    id: 'fffff001-0000', tool: 'other', name: 'peer', cwd: '/w', reason: 'startup', proc: null,
  });
  w.parent(CA);
  mkdirSync(w.bus, { recursive: true });
  writeFileSync(join(w.bus, 'expect'), ''); // срок не записать: на месте каталога файл
  const r = w.run(['msg', 'send', '--to', 'peer', '--reply-within', '5', 'SECRET-BODY-42', '--json']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.json.results, [{ to: 'fffff001-0000', status: 'stored', reason: 'cannot wake' }]);
  assert.equal(r.json.warnings.length, 1);
  assert.match(r.json.warnings[0], /^deadline not set: /);
  assert.match(r.err, /claude-wt: warning: deadline not set: /);
  assert.equal(`${r.err}${JSON.stringify(r.json.warnings)}`.includes('SECRET-BODY-42'), false);
});

test('msg send: текст, --stdin и --file - ровно один; --file не обычный файл или > 65536 - отказ', (t) => {
  const w = cliWorld(t);
  const big = join(w.dir, 'big.txt');
  writeFileSync(big, 'x'.repeat(65537));
  const fine = join(w.dir, 'fine.txt');
  writeFileSync(fine, 'y'.repeat(65536));
  const ff = join(w.dir, 'ff.bin');
  writeFileSync(ff, Buffer.alloc(65536, 0xff)); // 65536 байт, но после разбора UTF-8 - втрое больше
  const link = join(w.dir, 'link');
  symlinkSync('/dev/null', link);
  for (const [args, input, why] of [
    [['--to', SB], undefined, /exactly one way/],
    [['--to', SB, 'a', '--stdin'], 'b', /exactly one way/],
    [['--to', SB, 'a', '--file', fine], undefined, /exactly one way/],
    [['--to', SB, '--stdin', '--file', fine], 'b', /exactly one way/],
    [['--to', SB, 'a', 'b'], undefined, /one argument/],
    [['--to', SB, '--file', w.dir], undefined, /not a regular file/],
    [['--to', SB, '--file', link], undefined, /not a regular file/],
    [['--to', SB, '--file', big], undefined, /over 65536 bytes/],
    [['--to', SB, '--file', ff], undefined, /over 65536 bytes/],
    [['--to', SB, '--file', join(w.dir, 'none')], undefined, /cannot read --file: ENOENT/],
    [['--to', SB, '--stdin'], 'z'.repeat(65537), /over 65536 bytes/],
    [['--to', SB, '--stdin'], '', /empty/],
    [['--to', SB, ''], undefined, /empty/],
    [['x'], undefined, /needs --to/],
  ]) {
    const r = w.run(['msg', 'send', ...args], { input });
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, why, args.join(' '));
  }
  assert.deepEqual(w.tree(), {}); // никто не вступил
  // Ровно 65536 байт - можно, и из файла, и из stdin.
  w.parent(CB);
  w.run(['msg', 'join']);
  w.parent(CA);
  for (const [args, input] of [[['--file', fine]], [['--stdin'], 'q'.repeat(65536)]]) {
    const r = w.run(['msg', 'send', '--to', SB, ...args, '--json'], { input });
    assert.deepEqual(r.json.results, [{ to: SB, status: 'rejected', reason: 'use SendMessage' }], args[0]);
  }
});

const waitOf = (home, id) => {
  try { return JSON.parse(readFileSync(join(home, '.claude', 'claude-wt', `${id}.wait.json`), 'utf8')); } catch { return null; }
};

// Отправитель - Claude A (CLAUDE_CODE_SESSION_ID), получатель не Claude: письмо сохраняется (stored).
async function waitWorld(t) {
  const w = cliWorld(t);
  w.parent(CB);
  assert.equal(w.run(['msg', 'join']).code, 0);
  await register(busOf(w), {
    id: 'fffff001-0000', tool: 'other', name: 'peer', cwd: '/w', reason: 'startup', proc: null,
  });
  w.parent(CA);
  w.send = (args) => w.run(['msg', 'send', ...args], { extra: { CLAUDE_CODE_SESSION_ID: SA } });
  return w;
}

test('send --wait: при stored объявляет внешнее ожидание отправителя; без --wait прежнее не тронуто', async (t) => {
  const w = await waitWorld(t);
  const r = w.send(['--to', 'peer', '--wait', 'ответ  peer\nпо ревью', 'x', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(r.json.results, [{ to: 'fffff001-0000', status: 'stored', reason: 'cannot wake' }]);
  const { setAt, ...rest } = waitOf(w.home, SA);
  assert.deepEqual(rest, {
    sessionId: SA, kind: 'external', ask: 'ответ peer по ревью', replyFrom: ['fffff001-0000'], setBy: SA,
  });
  assert.ok(setAt > 0);
  assert.equal(w.send(['--to', 'peer', 'again']).code, 0);
  assert.equal(waitOf(w.home, SA).ask, 'ответ peer по ревью');
});

test('send --wait: все получатели rejected - ожидания нет, код выхода как без --wait', async (t) => {
  const w = await waitWorld(t);
  for (const to of [SB, NOBODY]) {
    const plain = w.send(['--to', to, 'x']);
    const r = w.send(['--to', to, '--wait', 'ответ', 'x']);
    assert.equal(r.code, plain.code, to);
    assert.equal(waitOf(w.home, SA), null, to);
  }
});

test('send --wait: пустой или длинный текст - отказ до отправки, письма нет', async (t) => {
  const w = await waitWorld(t);
  const before = w.tree();
  for (const [ask, why] of [['', /--ask "<what you wait for>" is required|--wait/], ['  \n ', /required/], ['z'.repeat(501), /longer than 500/]]) {
    const r = w.send(['--to', 'peer', '--wait', ask, 'x']);
    assert.equal(r.code, 1, JSON.stringify(ask));
    assert.match(r.err, why);
  }
  assert.deepEqual(w.tree(), before);
  assert.equal(waitOf(w.home, SA), null);
});

test('send --wait: ожидание не записалось - письмо ушло, код 0, предупреждение в stderr', async (t) => {
  const w = await waitWorld(t);
  mkdirSync(join(w.home, '.claude'), { recursive: true });
  writeFileSync(join(w.home, '.claude', 'claude-wt'), ''); // на месте каталога состояний файл
  const r = w.send(['--to', 'peer', '--wait', 'ответ', 'x', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.json.results[0].status, 'stored');
  assert.match(r.err, /claude-wt: warning: wait not set: cannot write /);
  assert.equal(ls(join(w.bus, 'mail', 'fffff001-0000')).length, 1);
});

test('send --wait: при handed ожидание объявлено', async (t) => {
  const w = await pushWorld(t);
  const me = 'aaaaaa01-1111-4111-8111-111111111111';
  await w.add(me, 10);
  await w.add(B, 20);
  w.bus.adapters.fake.session = () => ({ id: me, name: 'me', cwd: '/w' });
  const env = { HOME: w.bus.dir, CLAUDE_CODE_SESSION_ID: me };
  const r = await msg.send(['x'], { to: [B], wait: 'ответ B' }, env, { bus: w.bus, startPid: 10, waitMs: 5000 });
  assert.equal(r.code, 0, r.error);
  assert.deepEqual(r.results.map((x) => x.status), ['handed']);
  assert.equal(waitOf(w.bus.dir, me).ask, 'ответ B');
});

// --wait снимает ответ адресата. Участники - fake с push, id сессии команды берут из адаптера и окружения.
const ME = 'aaaaaa11-1111-4111-8111-111111111111';
const PEER = 'bbbbbb22-2222-4222-8222-222222222222';
const OTHER = 'cccccc33-3333-4333-8333-333333333333';

async function replyWorld(t) {
  const w = await pushWorld(t);
  const pids = new Map();
  w.member = async (id, pid, over = {}) => { pids.set(id, pid); await w.add(id, pid, over); };
  w.bus.adapters.fake.session = ({ proc }) => ({ id: [...pids].findLast(([, p]) => p === proc.pid)[0], name: null, cwd: '/w' });
  await w.member(ME, 10);
  await w.member(PEER, 20);
  await w.member(OTHER, 30);
  w.env = { HOME: w.bus.dir };
  w.from = (from, to, opts = {}) => msg.send(['x'], { to: [to], ...opts }, { ...w.env, CLAUDE_CODE_SESSION_ID: from },
    { bus: w.bus, startPid: pids.get(from), waitMs: 5000 });
  w.wait = () => waitOf(w.bus.dir, ME);
  return w;
}

test('send --wait: ожидание помнит адресатов, ответ адресата его снимает, письмо другого - нет', async (t) => {
  const w = await replyWorld(t);
  assert.equal((await w.from(ME, PEER, { wait: 'ответ peer' })).code, 0);
  assert.deepEqual(w.wait().replyFrom, [PEER]);
  assert.equal((await w.from(OTHER, ME)).code, 0);
  assert.equal(w.wait().ask, 'ответ peer');
  assert.equal((await w.from(PEER, OTHER)).code, 0); // адресат пишет не нам
  assert.equal(w.wait().ask, 'ответ peer');
  const r = await w.from(PEER, ME);
  assert.deepEqual([r.code, r.warnings], [0, undefined]);
  assert.equal(w.wait(), null);
});

test('send --wait: обычный wait set письмо не снимает', async (t) => {
  const w = await replyWorld(t);
  assert.equal((await waitSet([], { kind: 'external', ask: 'сборку' }, { ...w.env, CLAUDE_CODE_SESSION_ID: ME })).code, 0);
  assert.equal((await w.from(PEER, ME)).code, 0);
  assert.equal(w.wait().ask, 'сборку');
});

test('send --wait: ожидание, объявленное заново уже после отправки ответа, не снимается', async (t) => {
  const w = await replyWorld(t);
  await w.from(ME, PEER, { wait: 'первый ответ' });
  // Пока письмо доставляют, получатель объявляет новое ожидание того же адресата.
  w.bus.adapters.fake.deliver = async () => {
    const file = join(w.bus.dir, '.claude', 'claude-wt', `${ME}.wait.json`);
    writeFileSync(file, JSON.stringify({ ...w.wait(), ask: 'второй ответ', setAt: w.wait().setAt + 1 }));
    return { ok: true };
  };
  await w.from(PEER, ME);
  assert.equal(w.wait().ask, 'второй ответ');
  // Объявленное в ту же секунду отличается только текстом.
  w.bus.adapters.fake.deliver = async () => {
    const file = join(w.bus.dir, '.claude', 'claude-wt', `${ME}.wait.json`);
    writeFileSync(file, JSON.stringify({ ...w.wait(), ask: 'третий ответ' }));
    return { ok: true };
  };
  await w.from(PEER, ME);
  assert.equal(w.wait().ask, 'третий ответ');
});

test('send --wait: ответ снимает ожидание и после смены id любой стороны', async (t) => {
  const PEER2 = 'dddddd44-4444-4444-8444-444444444444';
  const ME2 = 'eeeeee55-5555-4555-8555-555555555555';
  const w = await replyWorld(t);
  await w.from(ME, PEER, { wait: 'ответ' });
  await w.member(PEER2, 20, { reason: 'clear' }); // адресат сменил id
  await w.from(PEER2, ME);
  assert.equal(w.wait(), null);
  await w.from(ME, PEER2, { wait: 'ещё ответ' });
  await w.member(ME2, 10, { reason: 'clear' }); // ждущий сменил id, запись осталась под старым
  await w.from(PEER2, ME2);
  assert.equal(w.wait(), null);
});

test('send --wait: запись не удалилась - письмо ушло, код 0, предупреждение', async (t) => {
  if (!notRoot(t)) return;
  const w = await replyWorld(t);
  await w.from(ME, PEER, { wait: 'ответ' });
  const dir = join(w.bus.dir, '.claude', 'claude-wt');
  chmodSync(dir, 0o500);
  let r;
  try { r = await w.from(PEER, ME); } finally { chmodSync(dir, 0o700); }
  assert.equal(r.code, 0);
  assert.equal(r.results[0].status, 'handed');
  assert.match(r.warnings.join(), /^wait not cleared: /);
});

test('--reply-to не UUID, --reply-within 0, -1, x - отказ до записи', (t) => {
  const w = cliWorld(t);
  for (const [flag, v, why] of [
    ['--reply-to', 'abc', /--reply-to must be a letter id/],
    ['--reply-to', '11111111-1111-4111-8111-11111111111Z', /--reply-to must be a letter id/],
    ['--reply-within', '0', /positive number of minutes/],
    ['--reply-within', '-1', /positive number of minutes/],
    ['--reply-within', 'x', /positive number of minutes/],
    ['--reply-within', 'Infinity', /positive number of minutes/],
    ['--reply-within', '1e305', /positive number of minutes/], // в миллисекундах уже не конечное
  ]) {
    const r = w.run(['msg', 'send', '--to', SB, `${flag}=${v}`, 'text']);
    assert.equal(r.code, 1, `${flag} ${v}`);
    assert.match(r.err, why);
  }
  assert.deepEqual(w.tree(), {});
});

test('read: повтор одинаков; --ack забирает; --wait --timeout 1 - пустой список, код 0', async (t) => {
  const w = cliWorld(t);
  assert.equal(w.run(['msg', 'join']).code, 0);
  const id = '55555555-5555-4555-8555-555555555555';
  await putLetter(busOf(w), {
    id, from: { id: SB, tool: 'other', name: 'peer' }, to: SA, ts: 0, body: 'тело письма',
  });
  const first = w.run(['msg', 'read']);
  assert.equal(first.code, 0);
  assert.match(first.out, new RegExp(`^\\[claude-wt mail ${id}\\] from peer`));
  assert.match(first.out, /тело письма/);
  assert.equal(w.run(['msg', 'read']).out, first.out);
  const taken = w.run(['msg', 'read', '--ack', '--json']);
  assert.deepEqual(taken.json.letters.map((l) => l.id), [id]);
  assert.deepEqual(w.run(['msg', 'read', '--json']).json.letters, []);
  const start = Date.now();
  const waited = w.run(['msg', 'read', '--wait', '--timeout', '1', '--json']);
  assert.deepEqual([waited.code, waited.json.letters], [0, []]);
  assert.ok(Date.now() - start >= 1000);
  assert.match(w.run(['msg', 'read', '--timeout', '1']).err, /only with --wait/);
  assert.match(w.run(['msg', 'read', '--wait', '--timeout', '0']).err, /positive number of seconds/);
});

test('read: письмо head помечено your head', async (t) => {
  const w = cliWorld(t);
  assert.equal(w.run(['msg', 'join']).code, 0);
  await putLetter(busOf(w), {
    id: '55555555-5555-4555-8555-555555555555', from: { id: SB, tool: 'other', name: 'boss' }, to: SA, ts: 0, body: 'тело',
  });
  mkdirSync(join(w.home, '.ccfzf', 'children'), { recursive: true });
  writeFileSync(join(w.home, '.ccfzf', 'children', `${SA}.json`), JSON.stringify({ sessionId: SA, headId: SB }));
  assert.match(w.run(['msg', 'read']).out, /^\[claude-wt mail [^\]]+\] from boss \(other 22222222\), your head\n/);
});

test('read --wait без --ack забирает письмо под одной блокировкой', async (t) => {
  const w = cliWorld(t);
  w.run(['msg', 'join']);
  const id = '66666666-6666-4666-8666-666666666666';
  await putLetter(busOf(w), {
    id, from: { id: SB, tool: 'other', name: 'peer' }, to: SA, ts: 0, body: 'b',
  });
  const r = w.run(['msg', 'read', '--wait', '--json']);
  assert.deepEqual([r.code, r.json.letters.map((l) => l.id)], [0, [id]]);
  assert.deepEqual(ls(join(w.bus, 'mail', SA)), []);
  assert.ok(journalLines({ dir: w.bus }).some((l) => l.ev === 'ack' && l.msgId === id));
});

test('read и read --json: предупреждение с from === null и notice показано, ack его удаляет', async (t) => {
  const w = cliWorld(t);
  w.run(['msg', 'join']);
  const id = '77777777-7777-4777-8777-777777777777';
  const body = '[claude-wt bus notice] delivery uncertain\nDo not resend.';
  await putLetter(busOf(w), {
    id, from: null, to: SA, ts: 0, notice: true, body,
  });
  assert.equal(w.run(['msg', 'read']).out, `${body}\n`);
  const j = w.run(['msg', 'read', '--json']).json;
  assert.deepEqual([j.letters[0].from, j.letters[0].notice, j.letters[0].body], [null, true, body]);
  const acked = w.run(['msg', 'ack', id, '--json']);
  assert.deepEqual([acked.code, acked.json.acked, acked.json.missing], [0, [id], []]);
  assert.deepEqual(ls(join(w.bus, 'mail', SA)), []);
  assert.deepEqual(w.run(['msg', 'ack', id, '--json']).json.missing, [id]);
  assert.match(w.run(['msg', 'ack', '../x']).err, /bad letter id/);
});

test('msg не показывает два файла одного письма (копии из разных адресов) двумя письмами', async (t) => {
  const w = cliWorld(t);
  w.run(['msg', 'join']);
  const id = '88888888-8888-4888-8888-888888888888';
  const copy = (to) => ({
    id, from: { id: SB, tool: 'other', name: 'peer' }, to, ts: 0, body: 'b',
  });
  await putLetter(busOf(w), copy(SA));
  // Копия для прежнего id того же участника - после переноса ящика она лежит рядом.
  const old = JSON.parse(readFileSync(join(w.bus, 'mail', SA, ls(join(w.bus, 'mail', SA))[0]), 'utf8'));
  writeFileSync(join(w.bus, 'mail', SA, `${old.ts + 1}-${id}.json`), JSON.stringify({ ...old, to: 'old-id-0000', ts: old.ts + 1 }));
  assert.deepEqual(w.run(['msg', 'read', '--json']).json.letters.map((l) => l.id), [id]);
  assert.deepEqual(w.run(['msg', 'ack', id, '--json']).json.acked, [id]);
  assert.deepEqual(ls(join(w.bus, 'mail', SA)), []);
});

test('msg leave и msg members через CLI', (t) => {
  const w = cliWorld(t);
  w.run(['msg', 'join', '--name', 'alpha']);
  const m = w.run(['msg', 'members', '--json']);
  assert.deepEqual([m.code, m.json.members.map((x) => [x.id, x.tool, x.state])], [0, [[SA, 'claude', 'alive']]]);
  assert.match(w.run(['msg', 'members']).out, new RegExp(`^win-${CA}  ${SA}  claude  alive\\n$`));
  const left = w.run(['msg', 'leave', '--json']);
  assert.deepEqual([left.code, left.json.left], [0, SA]);
  assert.equal(existsSync(join(w.bus, 'members', `${SA}.json`)), false);
  w.parent(1);
  assert.equal(w.run(['msg', 'members', '--json']).code, 0); // вызывающий не нужен
});

test('новые флаги msg, agent и worktree у остальных команд по-прежнему дают unknown option', (t) => {
  const w = cliWorld(t);
  for (const flag of ['--to', '--name', '--file', '--reply-to', '--reply-within', '--timeout', '--resume', '--cwd', '--stdin', '--wait', '--ack']) {
    const r = w.run(['tree', flag, 'v']);
    assert.equal(r.code, 1, `tree ${flag}`);
    assert.match(r.err, new RegExp(`^claude-wt: unknown option: ${flag}\\n`), `tree ${flag}`);
  }
  // Внутри msg флаг чужой команды - тоже отказ.
  assert.match(w.run(['msg', 'read', '--to', SB]).err, /unknown option for msg read: --to/);
  assert.match(w.run(['msg', 'members', '--resume', 'x']).err, /unknown option: --resume/);
  assert.match(w.run(['msg', 'send', '--to']).err, /--to needs a value/);
});

test('справка: msg умеет писать любому участнику шины, ссылка на docs/agent-review.md', (t) => {
  const w = cliWorld(t);
  const r = w.run(['--help']);
  assert.equal(r.code, 0);
  for (const s of ['msg join', 'msg leave', 'msg members', 'msg send --to <member>', 'msg read [--ack] [--wait [--timeout <s>]]', 'msg ack <msgId>', 'msg deliver [<member>]', 'docs/agent-review.md']) {
    assert.ok(r.out.includes(s), s);
  }
  assert.match(r.out, /any member of the bus, not only your own sessions/);
  assert.match(r.out, /on\s+"ambiguous", send again with the full id from "candidates"/);
  assert.match(r.out, /Exception: msg send writes to any\s+member of the bus/);
});

// --- msg deliver: push-участники в этом же процессе (fake) ---

const B = 'bbbbbb02-0000';
const C = 'cccccc03-0000';
const D = 'dddddd04-0000';
const W = 'eeeeee05-0000';

async function pushWorld(t) {
  const f = fakeBus({ switchedAt: () => null });
  t.after(f.cleanup);
  const { bus, procs } = f;
  bus.adapters.wait = { ...bus.adapters.fake, tool: 'wait', wake: 'waiter' };
  let now = 1_700_000_000_000;
  bus.now = () => now;
  const tick = () => { now += 10; };
  const add = async (id, pid, over = {}) => {
    procs.set(pid, fakeProc(pid));
    await register(bus, {
      id, tool: 'fake', name: `n-${id.slice(0, 4)}`, cwd: '/w', reason: 'startup', proc: fakeProc(pid), ...over,
    });
  };
  const put = async (msgId, to) => {
    tick();
    await putLetter(bus, {
      id: msgId, from: { id: 'aaaaaa01-0000', tool: 'fake', name: 'a' }, to, ts: 0, body: `b ${msgId}`,
    });
  };
  const run = (cmd, rest = [], opts = {}) => msg[cmd](rest, opts, {}, { bus, startPid: 1, waitMs: 5000 });
  const called = () => f.calls.map((c) => [c.member.id, /^\[claude-wt mail (\S+)\]/.exec(c.text)?.[1]]);
  return {
    ...f, add, put, run, called,
  };
}
const L1 = 'a0000001-0000-4000-8000-000000000000';
const L2 = 'a0000002-0000-4000-8000-000000000000';
const L3 = 'a0000003-0000-4000-8000-000000000000';

test('deliver без участника обходит все push-ящики; members не показывает число писем', async (t) => {
  const w = await pushWorld(t);
  await w.add(B, 20);
  await w.add(D, 40);
  await w.add(W, 50, { tool: 'wait' });
  await w.put(L1, B);
  await w.put(L2, D);
  await w.put(L3, W);
  const r = await w.run('deliver');
  assert.deepEqual([r.code, r.handed.sort(), r.stopped], [0, [L1, L2], []]);
  assert.deepEqual(w.called(), [[B, L1], [D, L2]]);
  assert.deepEqual([ls(join(w.bus.dir, 'mail', B)), ls(join(w.bus.dir, 'mail', D)), ls(join(w.bus.dir, 'mail', W)).length], [[], [], 1]);
  const m = await w.run('members');
  for (const x of m.members) assert.deepEqual(Object.keys(x).sort(), ['cwd', 'id', 'name', 'state', 'tool']);
  assert.equal(/\d+ letters?/.test(m.text), false);
  // С участником: только его ящик; нет такого - код 2.
  await w.put(L3, B);
  assert.deepEqual((await w.run('deliver', [B])).handed, [L3]);
  assert.equal((await w.run('deliver', ['nobody-here'])).code, 2);
});

test('deliver без участника обходит и ящики с movedTo, где остались письма', async (t) => {
  const w = await pushWorld(t);
  await w.add(C, 20);
  await w.add(B, 20, { reason: 'clear' }); // C ушёл в B того же процесса
  await w.put(L1, C); // письмо пришло на старый адрес и осталось в его ящике
  const r = await w.run('deliver');
  assert.deepEqual([r.code, r.handed], [0, [L1]]);
  assert.deepEqual(w.called(), [[B, L1]]);
  assert.deepEqual([ls(join(w.bus.dir, 'mail', C)), ls(join(w.bus.dir, 'mail', B))], [[], []]);
});

test('msg deliver не показывает один id из deliver().handed как два письма', async (t) => {
  const w = await pushWorld(t);
  await w.add(C, 20);
  await w.add(B, 20, { reason: 'clear' });
  await w.put(L1, B);
  await w.put(L2, C);
  // Первое удаление в ящике B не удаётся: письмо L1 отдано, но осталось, и проход по C отдаёт его ещё раз.
  const orig = fs.unlinkSync;
  let failed = 0;
  fs.unlinkSync = (p, ...rest) => {
    if (failed === 0 && String(p).startsWith(join(w.bus.dir, 'mail', B))) {
      failed += 1;
      throw Object.assign(new Error('EIO: внесённая ошибка удаления'), { code: 'EIO' });
    }
    return orig(p, ...rest);
  };
  syncBuiltinESMExports();
  let r;
  try { r = await w.run('deliver'); } finally { fs.unlinkSync = orig; syncBuiltinESMExports(); }
  assert.equal(failed, 1);
  assert.deepEqual(w.called(), [[B, L1], [B, L1], [B, L2]]); // как минимум один раз: L1 ушёл дважды
  assert.deepEqual(r.handed, [L1, L2]);
  assert.deepEqual(r.stopped, [{ id: B, reason: 'ack failed' }]);
});

test('deliver: шина стоит - members unreadable, код 1, ничего не отдано', async (t) => {
  const w = await pushWorld(t);
  await w.add(B, 20);
  await w.put(L1, B);
  mkdirSync(join(w.bus.dir, 'members', 'ffffff09-0000.json'));
  const before = treeOf(w.bus);
  const r = await w.run('deliver');
  assert.deepEqual([r.code, r.error, w.calls.length], [1, 'members unreadable', 0]);
  assert.deepEqual(treeOf(w.bus), before);
});
