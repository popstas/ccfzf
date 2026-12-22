// notify-desktop: уведомление на nb через `mqtt` из PATH. mqtt - подставной;
// PATH без системных каталогов, чтобы настоящий ~/bin/mqtt не мог запуститься.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { runCliAsync, world } from './helpers.mjs';
import { codexHead, legacyWorld } from './legacy-world.mjs';

const ME = 'eeeeeeee-0000-4000-8000-000000000001';
const TOPIC = 'home/room/nb/notify/notify';
const PID = 4242;

const TRACKER = {
  host: 'popstas-nb',
  windows: { [ME]: { icon: 'C:\\ico\\window.ico' } },
  projects: [
    { cwd: '/p', name: 'root', icon: 'C:\\ico\\root.ico' },
    { cwd: '/p/web', name: 'webapp', icon: 'C:\\ico\\web.ico' },
    { cwd: '/p/we', name: 'sibling', icon: 'C:\\ico\\sibling.ico' },
  ],
};

// Подставной mqtt: аргументы через NUL в файл, затем заданный код.
function fakeMqtt(dir, { code = 0, stderr = '' } = {}) {
  mkdirSync(join(dir, 'bin'), { recursive: true });
  const p = join(dir, 'bin', 'mqtt');
  writeFileSync(p, `#!/bin/sh\nprintf '%s\\0' "$@" > '${join(dir, 'sent')}'\necho '${stderr}' >&2\nexit ${code}\n`);
  chmodSync(p, 0o755);
}

const sent = (dir) => {
  if (!existsSync(join(dir, 'sent'))) return null;
  const [topic, msg, ...rest] = readFileSync(join(dir, 'sent'), 'utf8').split('\0').slice(0, -1);
  assert.deepEqual(rest, []);
  return { topic, msg: JSON.parse(msg) };
};

function setup(t, { name = 'fix-parser', cwd = '/p/web/src', tracker = TRACKER, mqtt = {} } = {}) {
  const w = world({ trackers: tracker ? { 'popstas-nb': tracker } : {}, caller: ME });
  t.after(w.cleanup);
  if (mqtt) fakeMqtt(w.dir, mqtt);
  mkdirSync(join(w.dir, '.claude', 'sessions'), { recursive: true });
  writeFileSync(join(w.dir, '.claude', 'sessions', `${PID}.json`), JSON.stringify({ sessionId: ME, cwd, ...(name && { name }) }));
  return { dir: w.dir, env: { ...w.env, CLAUDE_PID: String(PID), PATH: join(w.dir, 'bin') } };
}

const run = async (args, env, input) => {
  const r = await runCliAsync(['notify-desktop', ...args, '--json'], env, input);
  return { ...r, o: r.stdout ? JSON.parse(r.stdout) : null };
};

test('JSON в топик nb: проект ближайшего предка, имя сессии, иконка окна', async (t) => {
  const { dir, env } = setup(t);
  const r = await run(['Продолжу', 'после', 'бездействия'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sent(dir), { topic: TOPIC, msg: { title: 'webapp - fix-parser', msg: 'Продолжу после бездействия', app: 'Obsidian', wait: true, icon: 'C:\\ico\\window.ico' } });
  assert.equal(r.o.title, 'webapp - fix-parser');
});

test('--stdin: кавычки и переводы строк доходят как есть; нет окна - иконка проекта', async (t) => {
  const { dir, env } = setup(t, { tracker: { ...TRACKER, windows: {} } });
  const r = await run(['--stdin'], env, 'строка "в кавычках" $HOME\nвторая\n');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sent(dir).msg.msg, 'строка "в кавычках" $HOME\nвторая');
  assert.equal(sent(dir).msg.icon, 'C:\\ico\\web.ico');
});

test('нет ни окна, ни проекта, ни трекера - поля icon нет, проект по имени каталога', async (t) => {
  const { dir, env } = setup(t, { tracker: null, cwd: '/home/x/webapp' });
  const r = await run(['привет'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sent(dir).msg, { title: 'webapp - fix-parser', msg: 'привет', app: 'Obsidian', wait: true });
});

test('сессия без имени и вне агента не роняется: заголовок - проект текущего каталога', async (t) => {
  const { dir, env } = setup(t, { name: null, tracker: null });
  assert.equal((await run(['привет'], env)).status, 0);
  assert.equal(sent(dir).msg.title, basename(process.cwd()));
  const { CLAUDE_CODE_SESSION_ID, CLAUDE_PID, ...bare } = env;
  assert.equal((await run(['снова'], bare)).status, 0);
  assert.equal(sent(dir).msg.title, basename(process.cwd()));
});

test('codex на шине: имя и cwd из участника шины', async (t) => {
  const bus = legacyWorld();
  t.after(bus.cleanup);
  const env = codexHead(bus);
  fakeMqtt(env.HOME);
  env.PATH = join(env.HOME, 'bin');
  const r = await run(['готово'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sent(env.HOME).msg.title, 'demo - home-codex');
});

test('agy не на шине: работает, окно ищется по id строчными', async (t) => {
  const { dir, env } = setup(t);
  const { CLAUDE_CODE_SESSION_ID, CLAUDE_PID, ...e } = env;
  const r = await run(['готово'], { ...e, ANTIGRAVITY_CONVERSATION_ID: ME.toUpperCase() });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(sent(dir).msg.icon, 'C:\\ico\\window.ico');
  assert.equal(sent(dir).msg.title, basename(process.cwd()));
});

test('mqtt нет в PATH, ненулевой код, таймаут (124) - ошибка, а не «отправлено»', async (t) => {
  for (const [mqtt, want] of [
    [null, /mqtt not found in PATH/],
    [{ code: 1, stderr: 'Connection refused' }, /mqtt failed \(exit 1\): Connection refused/],
    [{ code: 124 }, /mqtt timed out/],
  ]) {
    const { env } = setup(t, { mqtt });
    const r = await run(['привет'], env);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.o.error, want);
    assert.equal(r.o.title, undefined);
  }
});

test('пустой текст и текст двумя способами - отказ, mqtt не вызван', async (t) => {
  const { dir, env } = setup(t);
  assert.match((await run([], env)).o.error, /nothing to say/);
  assert.match((await run(['a', '--stdin'], env, 'b')).o.error, /one way/);
  assert.equal(sent(dir), null);
});
