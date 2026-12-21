// Адаптер codex (push через `codex queue`), его SessionStart-хук с повтором регистрации и claude-wt agent codex.
// В этом же процессе - настоящие функции шины и блокировки, процессы - таблица procOf. Через настоящий CLI
// (подпроцесс, подставной корень /proc) - запуск agent, быстрый выход хука, отдельный процесс доставки и
// повтора. Настоящий codex не запускается никогда: заглушка лежит во временном каталоге, она же - CODEX_BIN,
// единственный каталог PATH и exe подставных процессов codex. Паузы повтора подменены: настоящего ожидания нет.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs, {
  existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import * as msg from '../../cli/lib/commands/msg.mjs';
import {
  cleanEnv, codex, codexBinary, FIRST_PROMPT, SPAWN_ENV,
} from '../../cli/lib/bus/adapters/codex.mjs';
import { FLAGS_ENV, readCodexSessions, sessionsFile } from '../../cli/lib/bus/adapters/codex-sessions.mjs';
import { claude, RETRY_PAUSES_MS } from '../../cli/lib/bus/adapters/claude.mjs';
import { ADAPTERS, openBus } from '../../cli/lib/bus/adapters/index.mjs';
import { caller } from '../../cli/lib/bus/identity.mjs';
import { bellGeneration } from '../../cli/lib/bus/adapters/codex-bell-mail.mjs';
import { register, getMember } from '../../cli/lib/bus/members.mjs';
import { put as putLetter } from '../../cli/lib/bus/mailbox.mjs';
import { deliver as deliverTo } from '../../cli/lib/bus/core.mjs';
import { PROC_UNKNOWN } from '../../cli/lib/bus/proc.mjs';
import { renderLetter } from '../../cli/lib/bus/render.mjs';
import { tryLock, withLock } from '../../cli/lib/bus/store.mjs';
import {
  tempDir, spawnChild, procStat, hasEnded,
} from './bus-guard.mjs';
import { CLI, mockManager, now } from './helpers.mjs';
import {
  fakeBus, fakeProc, gate, leaseFile, soon, until, treeOf, journalLines, breakFile, lockWaiters, T0, memberPath, ls,
} from './bus-fake.mjs';

const A = 'aaaaaa01-0000'; // отправитель fake (процесс 10), push
const B = 'bbbbbb01-0000'; // отправитель wait (процесс 11): письма ждёт его приёмник
const X = '11111111-1111-4111-8111-111111111111'; // разговор окна codex
const Y = '22222222-2222-4222-8222-222222222222'; // прежний разговор того же окна
const Z = '33333333-3333-4333-8333-333333333333'; // разговор, который не вступал
const N = '44444444-4444-4444-8444-444444444444'; // новый id после clear (не UUIDv7)
const U = '55555555-5555-4555-8555-555555555555'; // другое окно codex (процесс 45): его запись ломаем
const E = '66666666-6666-4666-8666-666666666666'; // тред codex exec
const TM = 5; // tmux
const CX = 40; // окно codex
const SH = 41; // оболочка хука под окном: с неё ищем
const LOCK_WAIT = 200; // ожидание members в попытке регистрации, когда members держит проверка
const WINDOW = ['--no-daemon', FIRST_PROMPT];
const UNKNOWN = /^cannot tell which session this is/;
const NOT_MEMBER = 'not a member: ask the user to start this session with claude-wt agent codex';
const SERVES = (other, id) => `this window is still registered as ${other}. If this doesn't change, ask the user to close this window and run claude-wt agent codex --resume ${id}`;
const TAKEN = (id) => `session ${id} is served by another process`;
const FIXTURE = new URL('./fixtures/bus/codex-session-start.json', import.meta.url);
const FIXTURE_ID = '00000000-0000-7000-8000-000000000001';

const done = (promise) => soon(promise, 30000);
const strip = ({ t, ...rest }) => rest;
const ev = (bus, kind) => journalLines(bus).filter((l) => l.ev === kind).map(strip);
const box = (bus, id) => ls(join(bus.dir, 'mail', id)).filter((n) => /^\d+-[^.]+\.json$/.test(n))
  .map((n) => JSON.parse(readFileSync(join(bus.dir, 'mail', id, n), 'utf8')));
const boxIds = (bus, id) => box(bus, id).map((l) => l.id);
// Все ящики: id -> id писем; пустых нет.
const boxes = (bus) => Object.fromEntries(ls(join(bus.dir, 'mail')).map((id) => [id, boxIds(bus, id)]).filter(([, l]) => l.length > 0));
const mid = (n) => `9999999${n}-0000-4000-8000-000000000000`;
const letter = (id, to, from = { id: A, tool: 'fake', name: 'worker' }) => ({
  id, from, to, ts: 0, body: `текст ${id}`,
});
// UUIDv7 с временем ms: первые 48 бит.
const v7 = (ms, tail = '000000000001') => {
  const h = ms.toString(16).padStart(12, '0');
  return `${h.slice(0, 8)}-${h.slice(8)}-7000-8000-${tail}`;
};
const startEv = (id, source, over = {}) => ({
  session_id: id,
  transcript_path: `/work/codex/sessions/rollout-${id}.jsonl`,
  cwd: '/work',
  hook_event_name: 'SessionStart',
  model: 'example-model',
  permission_mode: 'default',
  source,
  ...over,
});

// --- заглушка codex ---

// Пишет каждый вызов строкой в calls.jsonl (argv, длины, pid, время запуска, окружение метки) и ведёт себя
// по mode.json: exit, stderr, hang (ждать, пока убьют), waitFor (ждать файла), ignoreTerm. Дольше 20 с не живёт.
const STUB_JS = `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = dirname(fileURLToPath(import.meta.url));
const stat = readFileSync('/proc/self/stat', 'utf8');
const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
let mode = {};
try { mode = JSON.parse(readFileSync(join(dir, 'mode.json'), 'utf8')); } catch {}
if (mode.ignoreTerm) process.on('SIGTERM', () => {});
if (mode.ignoreInt) {
  for (const sig of ['SIGINT', 'SIGQUIT']) process.on(sig, () => appendFileSync(join(dir, 'signals.log'), sig + '\\n'));
}
const args = process.argv.slice(2);
const env = Object.fromEntries(['CLAUDE_WT_AGENT', 'CLAUDE_WT_AGENT_NAME', 'CLAUDE_WT_CODEX_RETRY', 'CLAUDE_WT_SPAWN_ID', 'CLAUDE_WT_AGENT_FLAGS'].map((k) => [k, process.env[k] ?? null]));
appendFileSync(join(dir, 'calls.jsonl'), JSON.stringify({
  args, bytes: args.map((a) => Buffer.byteLength(a)), pid: process.pid, ppid: Number(rest[1]), started: Number(rest[19]), cwd: process.cwd(), env,
}) + '\\n');
if (mode.stderr) process.stderr.write(mode.stderr);
const end = () => process.exit(mode.exit ?? 0);
setTimeout(() => process.exit(9), 20000);
if (mode.hang) { /* ждёт, пока убьют */ } else if (mode.waitFor) setInterval(() => { if (existsSync(mode.waitFor)) end(); }, 20);
else end();
`;

// flock нужен блокировкам шины в подпроцессах CLI. PATH подпроцессов - только каталог заглушки, поэтому
// flock лежит там же ссылкой: настоящий codex из PATH не найдётся.
const isFile = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const FLOCK = (process.env.PATH ?? '').split(':').map((d) => join(d, 'flock')).find(isFile);

function makeStub() {
  const dir = tempDir('codex-stub-');
  const js = join(dir, 'stub.mjs');
  writeFileSync(js, STUB_JS);
  if (FLOCK) symlinkSync(FLOCK, join(dir, 'flock'));
  const bin = join(dir, 'codex');
  // exec: pid заглушки - pid процесса, который запустил вызывающий.
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${js}' "$@"\n`, { mode: 0o755 });
  return {
    dir,
    bin,
    mode: (m) => writeFileSync(join(dir, 'mode.json'), JSON.stringify(m)),
    calls: () => {
      try { return readFileSync(join(dir, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
    },
  };
}

// --- процессы, которые запустил хук отдельно (CLI) ---

// Живые процессы с этим каталогом шины в окружении: отдельные msg deliver, повтор и их заглушки codex.
// Ищем по окружению, а не по cmdline: параллельные прогоны этого файла запускают те же команды с теми же id.
function kidsOf(busDir) {
  const tag = `\0CCFZF_BUS_DIR=${busDir}\0`;
  const out = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    let env;
    try { env = `\0${readFileSync(`/proc/${name}/environ`, 'latin1')}`; } catch { continue; }
    if (!env.includes(tag)) continue;
    let s;
    try { s = procStat(Number(name)); } catch { continue; }
    if (s && s.state !== 'Z') out.push({ pid: Number(name), started: s.started });
  }
  return out;
}

// Дождаться их конца. Не дождались - SIGTERM каждому по pid и времени запуска, и это ошибка проверки.
async function reap(busDir) {
  try {
    await until(() => kidsOf(busDir).length === 0, 15000);
  } finally {
    for (const k of kidsOf(busDir)) {
      if (!hasEnded(k)) { try { process.kill(k.pid, 'SIGTERM'); } catch { /* уже закончился */ } }
    }
  }
}

// --- шина в этом процессе ---

const codexProc = (pid, argv = WINDOW, over = {}) => fakeProc(pid, {
  comm: 'codex', argv: ['codex', ...argv], ppid: TM, ...over,
});

async function hold(bus, name) {
  const release = gate();
  const taken = gate();
  const finished = withLock(bus, name, () => { taken.open(); return release.opened; });
  await soon(taken.opened);
  let freed = false;
  return async () => { if (freed) return; freed = true; release.open(); await finished; };
}

function countLocks(bus) {
  const dir = join(bus.dir, 'locks');
  const orig = fs.openSync;
  const seen = [];
  fs.openSync = (path, ...rest) => {
    if (String(path).startsWith(`${dir}/`)) seen.push(String(path));
    return orig(path, ...rest);
  };
  syncBuiltinESMExports();
  return { seen, restore: () => { fs.openSync = orig; syncBuiltinESMExports(); } };
}

// Шина: fake (push) и wait (приёмник) от fakeBus, настоящие codex и claude. Процессы: 1 - init, 5 - tmux,
// 40 - окно codex, 41 - оболочка хука под ним, 10 и 11 - отправители. Часы: каждый вызов - следующая
// миллисекунда, advance двигает их вперёд. Метка и имя окна - в окружении шины, как у хука окна.
// noBus - каталога шины ещё нет, и отправители не записаны.
async function world(t, { noBus = false } = {}) {
  const f = fakeBus(noBus ? { switchedAt: () => null, dir: join(tempDir('codex-nobus-'), 'bus') } : { switchedAt: () => null });
  t.after(f.cleanup);
  const { bus, procs } = f;
  const stub = makeStub();
  let clock = T0;
  bus.now = () => { clock += 1; return clock; };
  bus.adapters.codex = codex;
  bus.adapters.claude = claude;
  bus.adapters.wait = { ...bus.adapters.fake, tool: 'wait', wake: 'waiter' };
  bus.env = {
    ...bus.env, HOME: stub.dir, PATH: stub.dir, CODEX_BIN: stub.bin, CLAUDE_WT_AGENT: 'codex', CLAUDE_WT_AGENT_NAME: 'proj-codex',
  };
  procs.set(1, fakeProc(1, { comm: 'init', ppid: 0 }));
  procs.set(TM, fakeProc(TM, { comm: 'tmux', ppid: 1 }));
  procs.set(CX, codexProc(CX, WINDOW, { exe: stub.bin }));
  procs.set(SH, fakeProc(SH, { comm: 'sh', ppid: CX }));
  procs.set(10, fakeProc(10));
  procs.set(11, fakeProc(11));
  if (!noBus) {
    await register(bus, {
      id: A, tool: 'fake', name: 'worker', cwd: '/w', reason: 'startup', proc: fakeProc(10),
    });
    await register(bus, {
      id: B, tool: 'wait', name: 'waiter', cwd: '/w', reason: 'startup', proc: fakeProc(11),
    });
  }
  const w = {
    ...f, stub, spawned: [], pauses: [], onPause: null,
  };
  w.clock = () => clock;
  w.advance = (ms) => { clock += ms; };
  // Участник codex, как его записал бы прошлый хук.
  w.enrol = async (id, pid = CX, reason = 'startup', name = 'proj-codex') => (await register(bus, {
    id, tool: 'codex', name, cwd: '/work', reason, proc: procs.get(pid),
  })).member;
  w.put = async (id, to, from) => { const l = letter(id, to, from); await putLetter(bus, l); return l; };
  const ctxOf = (ctx) => ({
    spawn: (args, env) => { w.spawned.push({ args, env }); },
    sleep: async (ms) => { w.pauses.push(ms); await w.onPause?.(w.pauses.length); },
    waitMs: LOCK_WAIT,
    ...ctx,
  });
  // Вызов хука, как его делает CLI: время начала - до чтения stdin. env дополняет окружение шины.
  w.hook = (event, { env, ...ctx } = {}) => msg.hook(['codex'], {}, {}, ctxOf({
    bus: env ? { ...bus, env: { ...bus.env, ...env } } : bus,
    startPid: SH,
    readStdin: () => { w.stdinAt = bus.now(); return typeof event === 'string' ? event : JSON.stringify(event); },
    ...ctx,
  }));
  // Отдельные процессы, которые запустил хук: повторы и доставки.
  w.retries = () => w.spawned.filter((s) => s.args.join(' ') === 'msg hook codex');
  w.delivers = () => w.spawned.filter((s) => s.args[1] === 'deliver').map((s) => s.args[2]);
  // Повтор, как его запустил бы хук: тот же CLI с окружением, которое передал хук, stdin пуст.
  w.retry = (rec, ctx = {}) => msg.hook(['codex'], {}, {}, ctxOf({
    bus: { ...bus, env: rec.env }, startPid: 1, readStdin: () => '', ...ctx,
  }));
  // Запущенные хуком msg deliver - здесь же, по очереди, с их окружением. Список запусков очищается.
  w.flush = async () => {
    const list = w.spawned.filter((s) => s.args[1] === 'deliver');
    w.spawned = w.spawned.filter((s) => s.args[1] !== 'deliver');
    for (const s of list) await msg.deliver([s.args[2]], {}, {}, { bus: { ...bus, env: s.env } });
  };
  return w;
}

// --- matchProcess, switchedAt, codexBinary ---

test('matchProcess: обычный, с промптом, -m x, resume ID - interactive; exec, -c a=b exec, e, review, app-server, без --no-daemon - other', () => {
  const m = (argv, comm = 'codex') => codex.matchProcess(fakeProc(9, { comm, argv: ['codex', ...argv] }));
  for (const argv of [
    ['--no-daemon'],
    WINDOW,
    ['--no-daemon', 'fix the failing test'],
    ['-m', 'x', '--no-daemon', FIRST_PROMPT],
    ['--no-daemon', '-m', 'x'],
    ['--no-daemon', '-m', 'o3', FIRST_PROMPT],
    ['--model=x', '--no-daemon', FIRST_PROMPT],
    ['--no-daemon', '-c', 'a=b', FIRST_PROMPT],
    ['--no-daemon', '--search', FIRST_PROMPT],
    ['resume', X, '--no-daemon', FIRST_PROMPT],
    ['--no-daemon', 'resume', X],
    ['fork', X, '--no-daemon', FIRST_PROMPT],
    // Значение флага со значением - никогда не подкоманда, в каком бы виде флаг ни стоял.
    ['--no-daemon', '-p', 'review', FIRST_PROMPT],
    ['--no-daemon', '--profile', 'debug', FIRST_PROMPT],
    ['--profile=debug', '--no-daemon', FIRST_PROMPT],
    ['--no-daemon', '-pdebug', FIRST_PROMPT],
    ['--no-daemon', '-m', 'a'],
    ['--no-daemon', '-c', 'exec'],
    ['--no-daemon', '-i', 'shot.png', FIRST_PROMPT],
    ['resume', X, '--no-daemon', '--profile', 'review', FIRST_PROMPT],
    // Флаги со значением из codex --help 0.172.
    ['--no-daemon', '--remote', 'review', 'hi there'],
    ['--no-daemon', '--remote-auth-token-env', 'exec', 'x y'],
  ]) assert.equal(m(argv), 'interactive', argv.join(' '));
  for (const argv of [
    [],
    [FIRST_PROMPT],
    ['-m', 'x', FIRST_PROMPT],
    ['resume', X, FIRST_PROMPT],
    ['exec', 'do it'],
    ['--no-daemon', 'exec', 'do it'],
    ['-c', 'a=b', 'exec'],
    ['--no-daemon', '-c', 'a=b', 'exec', 'x'],
    ['--no-daemon', '-m', 'o3', 'review'],
    ['--unknown-flag', 'v', 'exec', 'x'],
    ['e', 'x'],
    ['--no-daemon', 'e', 'x'],
    // Флаг вне списка флагов без значения мог взять exec значением, но мог и не брать: подкоманда возможна.
    ['--no-daemon', '--some-bool', 'exec', 'do it'],
    ['review'],
    ['--no-daemon', 'review'],
    ['app-server'],
    ['--no-daemon', 'app-server'],
    ['--no-daemon', 'some-new-subcommand'],
    ['--', '--no-daemon'],
    ['--no-daemon', '-p', 'review', 'exec', 'do it'],
    ['--no-daemon', '--profile=debug', 'review'],
    ['--no-daemon', '--some-flag=v', 'some-new-subcommand'],
    // Незнакомый флаг мог взять v1.2 значением: exec за ним может быть подкомандой.
    ['--no-daemon', '--some-flag', 'v1.2', 'exec', 'do it'],
    // Флаг без значения из codex --help 0.172: слово за ним - не значение, одно слово - подкоманда.
    ['--no-daemon', '--worktree', 'hello'],
    // Подкоманда из codex --help 0.172 после незнакомого флага.
    ['--no-daemon', '--some-flag', 'doctor', 'x y'],
  ]) assert.equal(m(argv), 'other', argv.join(' ') || '(без аргументов)');
  // Не codex - не его дело; cmdline не прочитан (argv пуст) - не окно.
  assert.equal(m(WINDOW, 'claude'), null);
  assert.equal(m(WINDOW, 'node'), null);
  assert.equal(codex.matchProcess(fakeProc(9, { comm: 'codex', argv: [] })), 'other');
  // argv окна, запущенного claude-wt agent codex (проба: нативный бинарник, без node).
  for (const argv of [['/opt/codex/bin/codex', '--no-daemon', FIRST_PROMPT], ['/opt/codex/bin/codex', 'resume', X, '--no-daemon', FIRST_PROMPT]]) {
    assert.equal(codex.matchProcess(fakeProc(9, { comm: 'codex', argv })), 'interactive', argv.join(' '));
  }
});

test('switchedAt: UUIDv7 - точное время в мс; v4, битый и пустой id - null', () => {
  const ms = 1_733_000_000_123;
  assert.equal(codex.switchedAt(v7(ms)), ms);
  assert.equal(codex.switchedAt(v7(ms).toUpperCase()), ms);
  assert.equal(codex.switchedAt(FIXTURE_ID), 0);
  for (const id of [X, '', 'garbage', undefined, null, 42, `${v7(ms)}0`, v7(ms).replace('-8000-', '-c000-'), v7(ms).replace(/-/g, '')]) {
    assert.equal(codex.switchedAt(id), null, String(id));
  }
});

test('codexBinary: exe " (deleted)" - новый файл по тому же пути, нет файла - CODEX_BIN, потом codex', () => {
  const dir = tempDir('codex-bin-');
  const bin = join(dir, 'codex');
  assert.equal(codexBinary({ exe: '/opt/codex/bin/codex' }, { CODEX_BIN: '/elsewhere' }), '/opt/codex/bin/codex');
  writeFileSync(bin, '');
  assert.equal(codexBinary({ exe: `${bin} (deleted)` }, { CODEX_BIN: '/elsewhere' }), bin);
  unlinkSync(bin);
  assert.equal(codexBinary({ exe: `${bin} (deleted)` }, { CODEX_BIN: '/elsewhere' }), '/elsewhere');
  assert.equal(codexBinary({ exe: `${bin} (deleted)` }, {}), 'codex');
  assert.equal(codexBinary({ exe: `${bin} (deleted)` }, { CODEX_BIN: '' }), 'codex');
  // exe не прочитан.
  assert.equal(codexBinary({ exe: null }, { CODEX_BIN: '/elsewhere' }), '/elsewhere');
  assert.equal(codexBinary(null, {}), 'codex');
});

test('адаптер codex в реестре: push, без сроков и своего канала, hold всегда null, вступает только хуком', () => {
  assert.equal(ADAPTERS.codex, codex);
  assert.deepEqual([codex.tool, codex.wake, codex.deadlines, codex.nativePeer, codex.joinsByCommand], ['codex', 'push', false, null, false]);
  assert.equal(codex.hold({ id: X }), null);
  assert.equal(codex.notMember, NOT_MEMBER);
  assert.equal(codex.servesOther(Y, X), SERVES(Y, X));
  assert.equal(FIRST_PROMPT, 'Answer with the single word READY.');
});

// --- deliver ---

test('deliver: argv ["queue","--thread",ID,"--message",text], текст с кавычками, $() и ведущим тире цел', async (t) => {
  const w = await world(t);
  const member = await w.enrol(X);
  const cwd = tempDir('codex-cwd-');
  const texts = [
    'he said "hi" and \'bye\'',
    `$(touch ${join(cwd, 'pwned')}) \`touch ${join(cwd, 'pwned2')}\` $HOME ; | & > x`,
    '-x --thread other',
    '--message=evil',
    'строка\nвторая строка\n',
  ];
  for (const text of texts) {
    const r = await codex.deliver(member, text, { env: w.bus.env, proc: w.procs.get(CX) });
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(w.stub.calls().at(-1).args, ['queue', '--thread', X, '--message', text]);
  }
  assert.deepEqual(ls(cwd), []);
  // NUL в argv не передать: он становится U+FFFD, остальное цело.
  const r = await codex.deliver(member, 'a\0b', { env: w.bus.env, proc: w.procs.get(CX) });
  assert.deepEqual([r, w.stub.calls().at(-1).args[4]], [{ ok: true }, 'a\uFFFDb']);
});

test('deliver: запускается бинарник живого процесса (exe), а не CODEX_BIN и не PATH', async (t) => {
  const w = await world(t);
  const other = makeStub();
  w.procs.set(CX, codexProc(CX, WINDOW, { exe: other.bin }));
  const member = await w.enrol(X);
  assert.deepEqual(await codex.deliver(member, 'x', { env: w.bus.env, proc: w.procs.get(CX) }), { ok: true });
  assert.deepEqual([other.calls().length, w.stub.calls().length], [1, 0]);
});

test('deliver: код != 0 и таймаут 60 с (в тесте CLAUDE_WT_CODEX_TIMEOUT_MS=200) - ok false с причиной', async (t) => {
  const w = await world(t);
  const member = await w.enrol(X);
  w.stub.mode({ exit: 3 });
  assert.deepEqual(await codex.deliver(member, 'x', { env: w.bus.env, proc: w.procs.get(CX) }), { ok: false, reason: 'codex queue exited with code 3' });
  w.stub.mode({ hang: true, ignoreTerm: true });
  const started = Date.now();
  const r = await codex.deliver(member, 'x', { env: { ...w.bus.env, CLAUDE_WT_CODEX_TIMEOUT_MS: '200' }, proc: w.procs.get(CX) });
  assert.deepEqual(r, { ok: false, reason: 'codex queue timed out after 200 ms' });
  assert.ok(Date.now() - started < 10000);
  // Бинарника нет: причина - код ошибки, без пути.
  const gone = join(tempDir('codex-none-'), 'codex');
  const r2 = await codex.deliver(member, 'x', { env: { ...w.bus.env, CODEX_BIN: gone }, proc: { ...w.procs.get(CX), exe: null } });
  assert.deepEqual(r2, { ok: false, reason: 'cannot run codex: ENOENT' });
});

test('deliver: после таймаута процесс codex queue завершён', async (t) => {
  const w = await world(t);
  const member = await w.enrol(X);
  w.stub.mode({ hang: true, ignoreTerm: true });
  const r = await codex.deliver(member, 'x', { env: { ...w.bus.env, CLAUDE_WT_CODEX_TIMEOUT_MS: '200' }, proc: w.procs.get(CX) });
  assert.equal(r.ok, false);
  const [call] = w.stub.calls();
  // Тот самый процесс (pid и время запуска): SIGTERM он не слушал, но его уже нет.
  assert.ok(Number.isInteger(call.pid) && call.started > 0);
  assert.equal(hasEnded({ pid: call.pid, started: call.started }), true);
});

test('deliver: в reason нет ни текста письма, ни его части, ни argv', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const marker = 'MARKER-7f3a9c';
  const l = { ...letter(mid(1), X), body: `начало ${marker} конец` };
  await putLetter(w.bus, l);
  // Заглушка пишет в stderr часть письма и выходит с ошибкой.
  w.stub.mode({ exit: 1, stderr: `cannot queue: ${marker.slice(0, 9)} ... --message ${renderLetter(l).slice(0, 40)}` });
  const r = await deliverTo(w.bus, { id: X });
  assert.deepEqual(r.handed, []);
  const hands = ev(w.bus, 'hand').filter((e) => e.result === 'failed');
  assert.equal(hands.length, 1);
  const reasons = [r.reason, hands[0].reason];
  for (const reason of reasons) {
    for (const bad of [marker, marker.slice(0, 9), 'начало', '--message', '--thread', X, w.stub.bin]) {
      assert.equal(String(reason).includes(bad), false, `${reason} содержит ${bad}`);
    }
  }
  assert.equal(hands[0].reason, 'codex queue exited with code 1');
  // Письмо осталось, в журнале текста нет.
  assert.deepEqual(boxIds(w.bus, X), [mid(1)]);
  assert.equal(readFileSync(join(w.bus.dir, 'journal.jsonl'), 'utf8').includes(marker), false);
});

test('письмо с телом 65536 байт передано целиком через настоящий execve', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const body = `${'я'.repeat(32760)}${'z'.repeat(16)}`; // 65520 + 16 = 65536 байт
  assert.equal(Buffer.byteLength(body), 65536);
  const l = { ...letter(mid(1), X), body };
  await putLetter(w.bus, l);
  const r = await deliverTo(w.bus, { id: X });
  assert.deepEqual(r.handed, [mid(1)]);
  const [call] = w.stub.calls();
  const text = renderLetter(l);
  assert.deepEqual(call.args.slice(0, 4), ['queue', '--thread', X, '--message']);
  assert.equal(call.bytes[4], Buffer.byteLength(text));
  assert.equal(call.args[4], text);
  assert.deepEqual(boxIds(w.bus, X), []);
});

// --- SessionStart: кто вступает ---

test('hook: нет метки, codex exec или нет transcript_path - не регистрирует, код 0', async (t) => {
  const w = await world(t, { noBus: true });
  w.procs.set(70, codexProc(70, ['exec', 'do it'], { ppid: 1 }));
  w.procs.set(71, fakeProc(71, { comm: 'sh', ppid: 70 }));
  const cases = [
    ['нет метки', startEv(X, 'startup'), { env: { CLAUDE_WT_AGENT: undefined } }],
    ['метка другого tool', startEv(X, 'startup'), { env: { CLAUDE_WT_AGENT: 'claude' } }],
    ['codex exec', startEv(E, 'startup'), { startPid: 71 }],
    ['нет transcript_path', startEv(X, 'startup', { transcript_path: undefined }), {}],
    ['пустой transcript_path', startEv(X, 'startup', { transcript_path: '' }), {}],
    ['нет session_id', startEv(undefined, 'startup'), {}],
    ['битый session_id', startEv('../x', 'startup'), {}],
    ['не SessionStart', startEv(X, 'startup', { hook_event_name: 'Stop' }), {}],
    ['битый stdin', '{"session_id":', {}],
  ];
  for (const [what, event, ctx] of cases) {
    const locks = countLocks(w.bus);
    let r;
    try { r = await done(w.hook(event, ctx)); } finally { locks.restore(); }
    assert.deepEqual(r, { code: 0, text: '' }, what);
    assert.deepEqual([existsSync(w.bus.dir), locks.seen.length, w.spawned.length], [false, 0, 0], what);
  }
});

test('hook: фикстура codex-session-start.json регистрирует участника с id и именем', async (t) => {
  const c = cliWorld(t);
  const r = await done(c.runHook(readFileSync(FIXTURE, 'utf8')));
  assert.deepEqual([r.code, r.out, r.err], [0, '', '']);
  const rec = getMember(c.ownBus(), FIXTURE_ID);
  assert.deepEqual(
    [rec.tool, rec.name, rec.cwd, rec.pid, rec.pidStarted, rec.boot],
    ['codex', 'proj-codex', '/work/probe', CXR, 1000 + CXR, BOOT],
  );
  await c.reap();
});

test('предки sh ← codex --no-daemon ← tmux: хук регистрирует окно', async (t) => {
  const w = await world(t);
  const r = await done(w.hook(startEv(X, 'startup')));
  assert.deepEqual(r, { code: 0, text: '' });
  const rec = getMember(w.bus, X);
  assert.deepEqual([rec.tool, rec.name, rec.cwd, rec.pid, rec.pidStarted, rec.boot], ['codex', 'proj-codex', '/work', CX, 1000 + CX, 'boot-1']);
  assert.equal(rec.registeredAt, w.stdinAt - 1); // начало хука, до чтения stdin
  assert.deepEqual(w.delivers(), [X]);
});

test('предки sh ← codex exec ← bash ← codex (окно) ← tmux: метка и транскрипт есть, хук не регистрирует, запись окна не меняется', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  w.procs.set(70, fakeProc(70, { comm: 'bash', ppid: CX }));
  w.procs.set(71, codexProc(71, ['exec', 'review the diff'], { ppid: 70 }));
  w.procs.set(72, fakeProc(72, { comm: 'sh', ppid: 71 }));
  const before = treeOf(w.bus);
  const lines = journalLines(w.bus).length;
  const r = await done(w.hook(startEv(E, 'startup'), { startPid: 72 }));
  assert.deepEqual(r, { code: 0, text: '' });
  assert.deepEqual([treeOf(w.bus), journalLines(w.bus).length, w.spawned], [before, lines, []]);
});

test('предки sh ← codex exec ← bash ← claude: метка и транскрипт есть, хук не регистрирует, caller возвращает отказ, а не claude', async (t) => {
  const w = await world(t);
  const sessions = join(w.stub.dir, '.claude', 'sessions');
  mkdirSync(sessions, { recursive: true });
  w.procs.set(50, fakeProc(50, { comm: 'claude', argv: ['claude'], ppid: 1 }));
  writeFileSync(join(sessions, '50.json'), JSON.stringify({
    pid: 50, sessionId: Y, procStart: String(1050), kind: 'interactive', name: 'win', cwd: '/work',
  }));
  w.procs.set(70, fakeProc(70, { comm: 'bash', ppid: 50 }));
  w.procs.set(71, codexProc(71, ['exec', 'x'], { ppid: 70 }));
  w.procs.set(72, fakeProc(72, { comm: 'sh', ppid: 71 }));
  assert.equal(caller(w.bus, 70).adapter, claude); // окно Claude выше - настоящее
  const c = caller(w.bus, 72);
  assert.equal(c.adapter, undefined);
  assert.match(c.error, UNKNOWN);
  const before = treeOf(w.bus);
  const r = await done(w.hook(startEv(E, 'startup'), { startPid: 72 }));
  assert.deepEqual([r, treeOf(w.bus), w.spawned], [{ code: 0, text: '' }, before, []]);
});

test('hook: обычный codex resume без метки не вступает, даже если id был участником', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  w.procs.delete(CX); // окно закрылось
  w.procs.set(46, codexProc(46, ['resume', X, '--no-daemon'], { exe: w.stub.bin }));
  w.procs.set(47, fakeProc(47, { comm: 'sh', ppid: 46 }));
  w.procs.set(48, codexProc(48, ['resume', X], { exe: w.stub.bin }));
  w.procs.set(49, fakeProc(49, { comm: 'sh', ppid: 48 }));
  const before = treeOf(w.bus);
  // Без метки (окно выглядит как окно) и обычный codex resume без --no-daemon (метка есть).
  for (const [startPid, env] of [[47, { CLAUDE_WT_AGENT: undefined }], [49, {}]]) {
    const r = await done(w.hook(startEv(X, 'resume'), { startPid, env }));
    assert.deepEqual(r, { code: 0, text: '' });
  }
  assert.deepEqual([treeOf(w.bus), w.spawned], [before, []]);
  assert.equal(getMember(w.bus, X).pid, CX);
});

test('hook: процесс над хуком не прочитать - код 0, одна строка журнала, без повтора', async (t) => {
  const w = await world(t);
  w.procs.set(CX, PROC_UNKNOWN);
  const before = treeOf(w.bus);
  const r = await done(w.hook(startEv(X, 'startup')));
  assert.deepEqual([r, treeOf(w.bus), w.spawned, w.pauses], [{ code: 0, text: '' }, before, [], []]);
  assert.deepEqual(ev(w.bus, 'register-skipped'), [{
    ev: 'register-skipped', id: X, reason: 'startup', error: 'process unreadable',
  }]);
});

test('hook: накопленное отдаёт отдельный процесс, сам хук завершается быстрее 2 с', async (t) => {
  const c = cliWorld(t);
  const bus = c.ownBus();
  await register(bus, {
    id: X, tool: 'codex', name: 'proj-codex', cwd: '/work', reason: 'startup', proc: bus.procOf(CXR),
  });
  const l = letter(mid(1), X);
  await putLetter(bus, l);
  const go = join(c.dir, 'go');
  c.stub.mode({ waitFor: go });
  const r = await done(c.runHook(JSON.stringify(startEv(X, 'resume'))));
  // Хук закрыл stdout и stderr и вышел, пока заглушка codex ещё ждёт: отдаёт отдельный процесс.
  assert.deepEqual([r.code, r.out, r.err], [0, '', '']);
  assert.ok(r.ms < 2000, `${r.ms} мс`);
  await until(() => c.stub.calls().length === 1, 15000);
  assert.deepEqual(boxIds(bus, X), [mid(1)]);
  writeFileSync(go, '');
  await c.reap();
  assert.deepEqual(c.stub.calls().map((x) => x.args), [['queue', '--thread', X, '--message', renderLetter(l)]]);
  assert.deepEqual(boxIds(bus, X), []);
});

test('hook: незнакомая причина - как resume: ящик не переходит, процесс у нового id', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  await w.put(mid(1), X);
  assert.deepEqual(await done(w.hook(startEv(N, 'some-future-source'))), { code: 0, text: '' });
  const n = getMember(w.bus, N);
  assert.deepEqual([n.pid, getMember(w.bus, X).pid, getMember(w.bus, X).movedTo, boxes(w.bus)], [CX, null, undefined, { [X]: [mid(1)] }]);
  assert.deepEqual(w.delivers(), [N]);
});

// --- clear, compact и предупреждения ---

// Письмо отдано X через настоящий адаптер (заглушка codex), запись о передаче с handedAt.
async function handed(w, n, from) {
  await w.put(mid(n), X, from);
  const r = await deliverTo(w.bus, { id: X });
  assert.deepEqual(r.handed, [mid(n)]);
}

const notices = (bus, id) => box(bus, id).filter((l) => l.notice === true);

test('hook clear с новым UUIDv7: окно по id, предупреждение отправителю; повтор хука его не дублирует', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  w.advance(1000);
  await handed(w, 1); // за 30 с до времени из id: в окно не попадает
  w.advance(100000);
  const t7 = w.clock();
  const n = v7(t7);
  w.advance(10);
  await handed(w, 2); // после времени из id
  w.advance(10);
  assert.deepEqual(await done(w.hook(startEv(n, 'clear'))), { code: 0, text: '' });
  assert.equal(getMember(w.bus, X).movedTo, n);
  assert.deepEqual(ev(w.bus, 'uncertain').map((e) => [e.msgId, e.from, e.to, e.basis, e.since, e.result]), [[mid(2), A, X, 'id', t7 - 30000, 'warned']]);
  const [notice] = notices(w.bus, A);
  assert.equal(notices(w.bus, A).length, 1);
  assert.ok(notice.body.includes(mid(2)));
  assert.equal(notice.body.includes(mid(1)), false);
  assert.deepEqual(w.delivers(), [n, A]);
  // Тот же SessionStart ещё раз: процесс уже за n, предупреждений больше нет.
  assert.deepEqual(await done(w.hook(startEv(n, 'clear'))), { code: 0, text: '' });
  assert.deepEqual([notices(w.bus, A).length, ev(w.bus, 'uncertain').length], [1, 1]);
});

test('hook clear с id не v7: окно от registeredAt, предупреждение отправителю', async (t) => {
  const w = await world(t);
  const x = await w.enrol(X);
  w.advance(1000);
  await handed(w, 1);
  w.advance(100000);
  await handed(w, 2);
  assert.deepEqual(await done(w.hook(startEv(N, 'clear'))), { code: 0, text: '' });
  assert.deepEqual(
    ev(w.bus, 'uncertain').map((e) => [e.msgId, e.basis, e.since, e.result]),
    [[mid(1), 'registered', x.registeredAt, 'warned'], [mid(2), 'registered', x.registeredAt, 'warned']],
  );
  assert.equal(notices(w.bus, A).length, 1);
  assert.deepEqual(w.delivers(), [N, A]);
});

test('hook compact с тем же id до clear: registeredAt прежний; затем clear предупреждает отправителя и с UUIDv7, и без него', async (t) => {
  for (const kind of ['v7', 'не v7']) {
    const w = await world(t);
    const x = await w.enrol(X);
    w.advance(1000);
    await handed(w, 1);
    w.advance(10);
    assert.deepEqual(await done(w.hook(startEv(X, 'compact'))), { code: 0, text: '' }, kind);
    assert.equal(getMember(w.bus, X).registeredAt, x.registeredAt, kind);
    assert.deepEqual(w.delivers(), [X], kind); // обычная регистрация: накопленное отдаётся
    w.spawned = [];
    w.advance(10);
    const n = kind === 'v7' ? v7(w.clock()) : N;
    w.advance(10);
    assert.deepEqual(await done(w.hook(startEv(n, 'clear'))), { code: 0, text: '' }, kind);
    assert.deepEqual(ev(w.bus, 'uncertain').map((e) => [e.msgId, e.basis, e.result]), [[mid(1), kind === 'v7' ? 'id' : 'registered', 'warned']], kind);
    assert.equal(notices(w.bus, A).length, 1, kind);
    assert.deepEqual(w.delivers(), [n, A], kind);
  }
});

test('hook: запоздалый compact от старого id - код 0, процесс msg deliver не запущен, заглушка codex не вызвана, участники и ящики прежние', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  await done(w.hook(startEv(N, 'clear')));
  w.spawned = [];
  await w.put(mid(1), N);
  const before = treeOf(w.bus);
  const r = await done(w.hook(startEv(X, 'compact')));
  assert.deepEqual([r, w.spawned, w.stub.calls(), treeOf(w.bus)], [{ code: 0, text: '' }, [], [], before]);
  assert.deepEqual(ev(w.bus, 'compact-ignored').map((e) => [e.id, e.current]), [[X, N]]);
});

test('hook: после запоздалого compact resume старого id с меткой возвращает ему адрес и запускает msg deliver', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  await done(w.hook(startEv(N, 'clear')));
  await done(w.hook(startEv(X, 'compact')));
  w.spawned = [];
  await w.put(mid(1), N); // письмо, которое уже у N
  assert.deepEqual(await done(w.hook(startEv(X, 'resume'))), { code: 0, text: '' });
  const x = getMember(w.bus, X);
  assert.deepEqual([x.movedTo, x.pid, getMember(w.bus, N).pid], [undefined, CX, null]);
  assert.deepEqual(w.delivers(), [X]);
  await w.put(mid(2), X);
  await w.flush();
  assert.deepEqual(w.stub.calls().map((c) => c.args[2]), [X]);
  assert.deepEqual(boxes(w.bus), { [N]: [mid(1)] }); // перешедшее к N там и остаётся
});

test('hook clear: msg deliver запущен для нового id и каждого push-отправителя из notified, для waiter - нет', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  await handed(w, 1, { id: A, tool: 'fake', name: 'worker' });
  await handed(w, 2, { id: B, tool: 'wait', name: 'waiter' });
  assert.deepEqual(await done(w.hook(startEv(N, 'clear'))), { code: 0, text: '' });
  // Оба предупреждены, но отдельный процесс доставки - только для push.
  assert.deepEqual([notices(w.bus, A).length, notices(w.bus, B).length], [1, 1]);
  assert.deepEqual(w.delivers(), [N, A]);
  for (const s of w.spawned) {
    assert.equal(s.env.CLAUDE_WT_CODEX_RETRY, undefined);
    assert.equal(s.env.CCFZF_BUS_DIR, w.bus.dir);
  }
});

// --- повтор регистрации ---

// Остановка шины на время первой попытки: нечитаемая запись U (record) или members у проверки (lock).
const STOPS = {
  record: async (w) => {
    w.procs.set(45, codexProc(45, WINDOW, { exe: w.stub.bin }));
    await w.enrol(U, 45, 'startup', 'other-codex');
    let restore = breakFile(memberPath(w.bus, U), 'dir');
    return async () => { restore(); restore = () => {}; };
  },
  lock: async (w) => hold(w.bus, 'members'),
};

for (const kind of Object.keys(STOPS)) {
  test(`повтор (${kind}): clear успел - письмо уходит в новый разговор один раз`, async (t) => {
    const w = await world(t);
    await w.enrol(X);
    const l = await w.put(mid(1), X);
    const free = await STOPS[kind](w);
    t.after(free);
    const r = await done(w.hook(startEv(N, 'clear')));
    // Хук: первая попытка сорвалась, остальные отданы отдельному процессу; сам он выходит сразу.
    assert.deepEqual([r, w.retries().length, w.delivers(), getMember(w.bus, N)], [{ code: 0, text: '' }, 1, [], null]);
    assert.deepEqual(ev(w.bus, 'register-retry').map((e) => [e.id, e.reason]), [[N, 'clear']]);
    w.onPause = (n) => (n === 1 ? free() : undefined);
    const rr = await done(w.retry(w.retries()[0]));
    assert.deepEqual([rr, w.pauses], [{ code: 0, text: '' }, [RETRY_PAUSES_MS[0]]]);
    assert.equal(getMember(w.bus, X).movedTo, N);
    assert.deepEqual(w.delivers(), [N]);
    await w.flush();
    assert.deepEqual(w.stub.calls().map((c) => c.args), [['queue', '--thread', N, '--message', renderLetter(l)]]);
    assert.deepEqual(boxes(w.bus), {});
    assert.equal(ev(w.bus, 'register-failed').length, 0);
  });

  test(`повтор (${kind}): clear не успел - попытки кончились, код 0, одна строка журнала, шина ничего не стёрла`, async (t) => {
    const w = await world(t);
    await w.enrol(X);
    await w.put(mid(1), X);
    const free = await STOPS[kind](w);
    t.after(free);
    const before = treeOf(w.bus);
    let after;
    try {
      assert.deepEqual(await done(w.hook(startEv(N, 'clear'))), { code: 0, text: '' });
      assert.deepEqual(await done(w.retry(w.retries()[0])), { code: 0, text: '' });
      after = treeOf(w.bus);
    } finally { await free(); }
    assert.deepEqual([w.pauses, w.delivers(), w.stub.calls()], [RETRY_PAUSES_MS, [], []]);
    assert.deepEqual(after, before);
    assert.deepEqual(ev(w.bus, 'register-failed').map((e) => [e.id, e.reason, e.attempts, e.end]), [[N, 'clear', RETRY_PAUSES_MS.length + 1, 'attempts']]);
    assert.equal(ev(w.bus, 'register-retry').length, 1);
    assert.deepEqual(boxes(w.bus), { [X]: [mid(1)] });
  });

  test(`повтор (${kind}): resume успел, затем clear - письмо прежнего разговора у него, отдано при его resume один раз`, async (t) => {
    const w = await world(t);
    await w.enrol(Y);
    const l = await w.put(mid(1), Y);
    const free = await STOPS[kind](w);
    t.after(free);
    assert.deepEqual(await done(w.hook(startEv(Z, 'resume'))), { code: 0, text: '' });
    w.onPause = (n) => (n === 1 ? free() : undefined);
    assert.deepEqual(await done(w.retry(w.retries()[0])), { code: 0, text: '' });
    // codex регистрирует любой id: Z забрал процесс, письмо Y у Y.
    assert.deepEqual([getMember(w.bus, Z).pid, getMember(w.bus, Y).pid, w.delivers()], [CX, null, [Z]]);
    await w.flush();
    assert.deepEqual(await done(w.hook(startEv(N, 'clear'))), { code: 0, text: '' });
    assert.deepEqual([getMember(w.bus, Z).movedTo, boxes(w.bus)], [N, { [Y]: [mid(1)] }]);
    await w.flush();
    assert.deepEqual(w.stub.calls(), []);
    // Разговор Y возобновили: письмо уходит ему, один раз.
    assert.deepEqual(await done(w.hook(startEv(Y, 'resume'))), { code: 0, text: '' });
    assert.deepEqual(w.delivers(), [Y]);
    await w.flush();
    assert.deepEqual(w.stub.calls().map((c) => c.args), [['queue', '--thread', Y, '--message', renderLetter(l)]]);
    assert.deepEqual(boxes(w.bus), {});
  });

  test(`повтор (${kind}): resume не успел, затем clear - шина письма не стирает`, async (t) => {
    const w = await world(t);
    await w.enrol(Y);
    await w.put(mid(1), Y);
    const free = await STOPS[kind](w);
    t.after(free);
    const before = treeOf(w.bus);
    let after;
    try {
      await done(w.hook(startEv(Z, 'resume')));
      await done(w.retry(w.retries()[0]));
      after = treeOf(w.bus);
    } finally { await free(); }
    assert.deepEqual([w.pauses, w.delivers()], [RETRY_PAUSES_MS, []]);
    assert.deepEqual(after, before);
    // Следующий clear уже без остановки. Куда уйдёт письмо, здесь не проверяем (известное ограничение):
    // только то, что оно не стёрто.
    await done(w.hook(startEv(N, 'clear')));
    assert.deepEqual(Object.values(boxes(w.bus)).flat(), [mid(1)]);
  });
}

test('повтор после process unreadable: процесс снова читается - повтор регистрирует', async (t) => {
  const w = await world(t);
  const window = w.procs.get(CX);
  // Загрузку не прочитать: регистрация отказывает до блокировки, повтор читает процесс заново.
  w.procs.set(CX, { ...window, boot: '' });
  assert.deepEqual(await done(w.hook(startEv(X, 'startup'))), { code: 0, text: '' });
  assert.deepEqual(ev(w.bus, 'register-retry').map((e) => e.error), ['process unreadable']);
  w.onPause = (n) => {
    if (n === 1) w.procs.set(CX, PROC_UNKNOWN); // вторая попытка: процесс не прочитать вовсе - неудачная
    if (n === 2) w.procs.set(CX, window); // третья: прочитан целиком
  };
  assert.deepEqual(await done(w.retry(w.retries()[0])), { code: 0, text: '' });
  assert.deepEqual(w.pauses, RETRY_PAUSES_MS.slice(0, 2));
  const rec = getMember(w.bus, X);
  assert.deepEqual([rec.pid, rec.pidStarted, rec.boot], [CX, 1000 + CX, 'boot-1']);
  assert.deepEqual(w.delivers(), [X]);
});

test('повтор: процесс пропал во время повтора - конец, код 0, одна строка журнала', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const free = await hold(w.bus, 'members');
  t.after(free);
  await done(w.hook(startEv(N, 'clear')));
  w.onPause = async () => { await free(); w.procs.delete(CX); };
  const before = treeOf(w.bus);
  assert.deepEqual(await done(w.retry(w.retries()[0])), { code: 0, text: '' });
  assert.deepEqual([w.pauses.length, getMember(w.bus, N), treeOf(w.bus), w.delivers()], [1, null, before, []]);
  assert.deepEqual(ev(w.bus, 'register-failed').map((e) => [e.id, e.attempts, e.end, e.error]), [[N, 1, 'process gone', 'lock timeout']]);
});

test('повтор: другой процесс с тем же pid (другое время запуска) - не регистрирует', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const free = await hold(w.bus, 'members');
  t.after(free);
  await done(w.hook(startEv(N, 'clear')));
  w.onPause = async () => { await free(); w.procs.set(CX, codexProc(CX, WINDOW, { started: 5555, exe: w.stub.bin })); };
  assert.deepEqual(await done(w.retry(w.retries()[0])), { code: 0, text: '' });
  assert.deepEqual([w.pauses.length, getMember(w.bus, N), getMember(w.bus, X).movedTo, getMember(w.bus, X).pid], [1, null, undefined, CX]);
  assert.deepEqual(ev(w.bus, 'register-failed').map((e) => e.end), ['process gone']);
});

test('повтор: загрузка хука была пустой - образцом становится первая прочитанная, другая загрузка дальше - конец', async (t) => {
  const w = await world(t);
  const window = w.procs.get(CX);
  w.procs.set(CX, { ...window, boot: '' });
  await done(w.hook(startEv(X, 'startup')));
  let free = async () => {};
  t.after(() => free());
  w.onPause = async (n) => {
    if (n === 1) { w.procs.set(CX, window); free = await hold(w.bus, 'members'); } // вторая: boot-1, members занята
    if (n === 2) { await free(); w.procs.set(CX, { ...window, boot: 'boot-2' }); } // третья: другая загрузка
  };
  assert.deepEqual(await done(w.retry(w.retries()[0])), { code: 0, text: '' });
  assert.deepEqual([w.pauses.length, getMember(w.bus, X)], [2, null]);
  assert.deepEqual(ev(w.bus, 'register-failed').map((e) => [e.attempts, e.end]), [[2, 'process gone']]);
});

test('повтор: каждая попытка с теми же id, at, reason, именем и cwd', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const free = await hold(w.bus, 'members');
  t.after(free);
  await done(w.hook(startEv(N, 'clear', { cwd: '/work/sub' }), { env: { CLAUDE_WT_AGENT_NAME: 'renamed' } }));
  const at = w.stdinAt - 1;
  w.advance(5000);
  w.onPause = (n) => (n === 3 ? free() : undefined);
  // Окружение повтора - без имени: имя берётся из входных данных хука, а не заново.
  const rec = w.retries()[0];
  assert.deepEqual(await done(w.retry({ ...rec, env: { ...rec.env, CLAUDE_WT_AGENT_NAME: 'other' } })), { code: 0, text: '' });
  assert.equal(w.pauses.length, 3);
  const n = getMember(w.bus, N);
  assert.deepEqual([n.registeredAt, n.name, n.cwd, getMember(w.bus, X).movedTo], [at, 'renamed', '/work/sub', N]);
});

test('повтор: битые входные данные - код 0, одна строка журнала, ничего не записано', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  const before = treeOf(w.bus);
  const good = {
    id: N, tool: 'codex', name: 'n', cwd: '/work', reason: 'clear', at: T0, pid: CX, started: 1000 + CX, boot: 'boot-1', pauses: [0], error: 'lock timeout',
  };
  const bad = ['{', 'null', JSON.stringify({ ...good, id: '../x' }), JSON.stringify({ ...good, pid: 'x' }), JSON.stringify({ ...good, reason: 'other' }),
    JSON.stringify({ ...good, pauses: [-1] }), JSON.stringify({ ...good, pauses: Array(RETRY_PAUSES_MS.length + 1).fill(0) }), JSON.stringify({ ...good, tool: 'claude' })];
  for (const raw of bad) {
    const r = await done(w.retry({ env: { ...w.bus.env, CLAUDE_WT_CODEX_RETRY: raw } }));
    assert.deepEqual([r, w.pauses, w.spawned], [{ code: 0, text: '' }, [], []], raw);
  }
  assert.deepEqual(treeOf(w.bus), before);
  assert.deepEqual(ev(w.bus, 'hook-failed').map((e) => e.error), bad.map(() => 'bad retry input'));
  // Те же данные, но годные: регистрирует.
  assert.deepEqual(await done(w.retry({ env: { ...w.bus.env, CLAUDE_WT_CODEX_RETRY: JSON.stringify(good) } })), { code: 0, text: '' });
  assert.equal(getMember(w.bus, X).movedTo, N);
});

test('повтор: хук сразу возвращает код 0, оставшиеся попытки - в отдельном процессе настоящего CLI с теми же данными', async (t) => {
  const c = cliWorld(t);
  const bus = c.ownBus();
  await register(bus, {
    id: X, tool: 'codex', name: 'proj-codex', cwd: '/work', reason: 'startup', proc: bus.procOf(CXR),
  });
  const l = letter(mid(1), X);
  await putLetter(bus, l);
  c.setProc(4500, 'codex', TMR, ['codex', ...WINDOW], c.stub.bin);
  await register(bus, {
    id: U, tool: 'codex', name: 'other', cwd: '/work', reason: 'startup', proc: bus.procOf(4500),
  });
  const restore = breakFile(memberPath(bus, U), 'dir');
  const spawned = [];
  let r;
  try {
    r = await done(msg.hook(['codex'], {}, {}, {
      bus,
      startPid: process.pid,
      readStdin: () => JSON.stringify(startEv(N, 'clear')),
      spawn: (args, env) => { spawned.push({ args, env }); },
      pauses: [0],
    }));
  } finally { restore(); }
  const hookEnd = Date.now();
  assert.deepEqual([r, spawned.map((s) => s.args), getMember(bus, N)], [{ code: 0, text: '' }, [['msg', 'hook', 'codex']], null]);
  // Отдельный процесс: тот же CLI с окружением от хука, stdin закрыт.
  const p = spawnSync(process.execPath, [CLI, ...spawned[0].args], {
    env: spawned[0].env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 20000,
  });
  assert.deepEqual([p.status, p.stdout, p.stderr], [0, '', '']);
  const n = getMember(bus, N);
  assert.deepEqual([n.pid, n.name, getMember(bus, X).movedTo], [CXR, 'proj-codex', N]);
  assert.ok(n.registeredAt <= hookEnd, 'at - начало хука, а не повтора');
  await c.reap();
  assert.deepEqual(c.stub.calls().map((x) => x.args), [['queue', '--thread', N, '--message', renderLetter(l)]]);
  // Входные данные повтора дальше не уходят: ни в msg deliver, ни в codex queue.
  assert.equal(c.stub.calls()[0].env.CLAUDE_WT_CODEX_RETRY, null);
});

// --- msg из codex ---

test('msg из codex: нет CODEX_THREAD_ID - отказ; переменная Claude не годится', async (t) => {
  const w = await world(t);
  w.bus.env.CLAUDE_CODE_SESSION_ID = X;
  await w.enrol(X);
  const before = treeOf(w.bus);
  for (const cmd of ['read', 'send', 'join']) {
    const r = await msg[cmd](cmd === 'send' ? ['hi'] : [], cmd === 'send' ? { to: [A] } : {}, {}, { bus: w.bus, startPid: SH });
    assert.deepEqual([r.code, r.error], [1, 'cannot tell which session this is'], cmd);
  }
  assert.deepEqual(treeOf(w.bus), before);
});

test('msg из codex: не участник, msg join - отказ с текстом про agent codex; запись другого процесса; окно записано за другим id (69a)', async (t) => {
  const w = await world(t);
  w.bus.env.CODEX_THREAD_ID = Z;
  const run = (cmd, rest = [], opts = {}) => msg[cmd](rest, opts, {}, { bus: w.bus, startPid: SH });
  const before = treeOf(w.bus);
  for (const [cmd, rest, opts] of [['send', ['привет'], { to: [A] }], ['read', [], {}], ['read', [], { ack: true }], ['ack', [mid(1)], {}], ['leave', [], {}], ['join', [], {}]]) {
    const r = await run(cmd, rest, opts);
    assert.deepEqual([r.code, r.error], [1, NOT_MEMBER], cmd);
  }
  assert.deepEqual([(await run('join', [], { name: 'x' })).error], ['a codex session gets its name when it starts']);
  assert.deepEqual(treeOf(w.bus), before);
  // Запись Z обслуживает другое окно.
  w.procs.set(45, codexProc(45));
  await w.enrol(Z, 45);
  assert.deepEqual([(await run('read')).error], [TAKEN(Z)]);
  // Это окно записано за Y.
  await w.enrol(Y);
  assert.deepEqual([(await run('read')).error], [SERVES(Y, Z)]);
});

test('msg из codex: своя запись - send и read работают, join ничего не меняет; codex exec под окном - отказ', async (t) => {
  const w = await world(t);
  await w.enrol(X);
  w.bus.env.CODEX_THREAD_ID = X;
  const run = (cmd, rest = [], opts = {}, startPid = SH) => msg[cmd](rest, opts, {}, { bus: w.bus, startPid });
  assert.deepEqual((await run('join')).joined, false);
  const sent = await run('send', ['привет'], { to: [A] });
  assert.deepEqual([sent.code, sent.results], [0, [{ to: A, status: 'handed' }]]);
  assert.equal(w.calls.length, 1); // fake отдал письмо через push
  assert.deepEqual((await run('read')).letters, []);
  w.procs.set(70, fakeProc(70, { comm: 'bash', ppid: CX }));
  w.procs.set(71, codexProc(71, ['exec', 'x'], { ppid: 70 }));
  w.procs.set(72, fakeProc(72, { comm: 'bash', ppid: 71 }));
  const r = await run('send', ['x'], { to: [A] }, 72);
  assert.equal(r.code, 1);
  assert.match(r.error, UNKNOWN);
});

// --- claude-wt agent codex ---

// Заголовок окна: OSC 0 с итоговым именем в шине, а собственный заголовок codex выключен (проба 02.12: с
// tui.terminal_title=[] codex 0.172 не пишет OSC 0/1/2 ни при старте, ни при ходе, ни после /clear).
const TITLE = (name) => `\x1b]0;${name}\x07`;
const NO_TITLE = ['-c', 'tui.terminal_title=[]'];

function agentWorld({ bus } = {}) {
  const stub = makeStub();
  const dir = tempDir('codex-agent-');
  const proj = join(dir, 'proj');
  mkdirSync(proj);
  const env = {
    PATH: stub.dir,
    LANG: 'C.UTF-8',
    HOME: dir,
    CCFZF_BUS_DIR: bus ?? join(dir, 'bus'),
    CODEX_BIN: stub.bin,
    // Унаследованное от внешней сессии не должно пройти в codex.
    CLAUDE_WT_AGENT_NAME: 'outer-name',
    CLAUDE_WT_CODEX_RETRY: '{"id":"x"}',
  };
  const run = (args, extra = {}) => {
    const r = spawnSync(process.execPath, [CLI, 'agent', ...args], {
      encoding: 'utf8', timeout: 20000, cwd: proj, env: { ...env, ...extra },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return {
    stub, dir, proj, env, run,
  };
}

test('agent: точный argv и окружение для запуска, --name, --resume и флагов после --', () => {
  const a = agentWorld();
  const last = () => a.stub.calls().at(-1);
  let r = a.run(['codex']);
  assert.deepEqual([r.code, r.out, r.err], [0, TITLE('proj'), '']);
  assert.deepEqual(last().args, ['--no-daemon', ...NO_TITLE, FIRST_PROMPT]);
  assert.deepEqual(last().env, {
    CLAUDE_WT_AGENT: 'codex', CLAUDE_WT_AGENT_NAME: 'proj', CLAUDE_WT_CODEX_RETRY: null, CLAUDE_WT_SPAWN_ID: null, CLAUDE_WT_AGENT_FLAGS: '[]',
  });
  assert.equal(last().cwd, a.proj);
  r = a.run(['codex', '--name', 'reviewer', '--', '-m', 'o3', '--search']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([last().args, last().env.CLAUDE_WT_AGENT_NAME], [['--no-daemon', ...NO_TITLE, '-m', 'o3', '--search', FIRST_PROMPT], 'reviewer']);
  r = a.run(['codex', '--resume', X, '--', '-c', 'a=b']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([last().args, last().env.CLAUDE_WT_AGENT_NAME], [['resume', X, '--no-daemon', ...NO_TITLE, '-c', 'a=b', FIRST_PROMPT], 'proj']);
  // Код выхода codex - код agent.
  a.stub.mode({ exit: 7 });
  assert.equal(a.run(['codex']).code, 7);
  assert.equal(a.stub.calls().length, 4);
});

test('agent: имя <каталог>, занято живым - -2, занято закрытым - без номера; --resume возвращает прежнее', async (t) => {
  const w = await world(t);
  const a = agentWorld({ bus: w.bus.dir });
  const nameOf = (args) => { const r = a.run(args); assert.equal(r.code, 0, r.err); return a.stub.calls().at(-1).env.CLAUDE_WT_AGENT_NAME; };
  // Живой тёзка: другое окно codex с именем proj.
  w.procs.set(45, codexProc(45));
  await w.enrol(U, 45, 'startup', 'proj');
  const name = nameOf(['codex']);
  assert.equal(name, 'proj');
  await done(w.hook(startEv(X, 'startup'), { env: { CLAUDE_WT_AGENT_NAME: name } }));
  assert.equal(getMember(w.bus, X).name, 'proj-2');
  // Тёзка закрыт: имя без номера.
  w.procs.delete(45);
  w.procs.set(46, codexProc(46, WINDOW, { exe: w.stub.bin }));
  w.procs.set(47, fakeProc(47, { comm: 'sh', ppid: 46 }));
  await done(w.hook(startEv(Z, 'startup'), { env: { CLAUDE_WT_AGENT_NAME: nameOf(['codex']) }, startPid: 47 }));
  assert.equal(getMember(w.bus, Z).name, 'proj');
  // --resume X: прежнее имя X, хотя proj занят Z, а в окружении снаружи другое.
  w.procs.delete(CX);
  w.procs.set(48, codexProc(48, ['resume', X, ...WINDOW], { exe: w.stub.bin }));
  w.procs.set(49, fakeProc(49, { comm: 'sh', ppid: 48 }));
  const resumed = nameOf(['codex', '--resume', X]);
  assert.equal(resumed, 'proj-2');
  await done(w.hook(startEv(X, 'resume'), { env: { CLAUDE_WT_AGENT_NAME: resumed }, startPid: 49 }));
  assert.deepEqual([getMember(w.bus, X).name, getMember(w.bus, X).pid], ['proj-2', 48]);
  // --resume id, которого нет в шине: имя по каталогу.
  assert.equal(nameOf(['codex', '--resume', E]), 'proj');
});

test('agent: флаги, с которыми окно не вступило бы в шину, - отказ до запуска; значение флага в любом виде - не подкоманда', () => {
  const a = agentWorld();
  for (const flags of [['exec'], ['review'], ['--some-flag', 'review'], ['--no-alt-screen', 'exec']]) {
    const r = a.run(['codex', '--', ...flags]);
    assert.equal(r.code, 1, flags.join(' '));
    assert.equal(r.err, `claude-wt: with these codex flags the window would not join the bus: ${flags.join(' ')} (give a flag value as --flag=value)\n`);
  }
  assert.deepEqual(a.stub.calls(), []);
  for (const flags of [['-p', 'review'], ['--profile', 'debug'], ['--some-flag=review'], ['-m', 'a']]) {
    assert.equal(a.run(['codex', '--', ...flags]).code, 0, flags.join(' '));
    assert.deepEqual(a.stub.calls().at(-1).args, ['--no-daemon', ...NO_TITLE, ...flags, FIRST_PROMPT]);
  }
});

test('agent: Ctrl-C и Ctrl-\\ группе процессов не убивают обёртку, пока codex работает; код codex по сигналу - 128 + номер', async (t) => {
  const a = agentWorld();
  // Без сторожа (spawnChild загрузил бы его в обёртку, а у него свой обработчик SIGINT): своя группа
  // процессов, в конце - SIGTERM этой группе, если она ещё жива.
  const run = () => {
    const p = spawn(process.execPath, [CLI, 'agent', 'codex'], {
      cwd: a.proj, env: a.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    const closed = new Promise((resolve) => { p.on('close', (code, signal) => resolve({ code, signal, err })); });
    t.after(() => { if (p.exitCode === null && p.signalCode === null) { try { process.kill(-p.pid, 'SIGTERM'); } catch { /* уже нет */ } } });
    return { p, closed };
  };
  // codex сам Ctrl-C пережил (как в сыром режиме), сигнал пришёл всей группе: обёртка дождалась его кода.
  const go = join(a.dir, 'go');
  a.stub.mode({ ignoreInt: true, waitFor: go, exit: 5 });
  const first = run();
  await until(() => a.stub.calls().length === 1, 15000);
  process.kill(-first.p.pid, 'SIGINT');
  process.kill(-first.p.pid, 'SIGQUIT');
  await until(() => { try { return readFileSync(join(a.stub.dir, 'signals.log'), 'utf8').split('\n').filter(Boolean).length === 2; } catch { return false; } }, 15000);
  writeFileSync(go, '');
  assert.deepEqual(await done(first.closed), { code: 5, signal: null, err: '' });
  // codex убит сигналом: код обёртки 128 + номер сигнала.
  a.stub.mode({ waitFor: join(a.dir, 'never') });
  const second = run();
  await until(() => a.stub.calls().length === 2, 15000);
  const { pid, started } = a.stub.calls()[1];
  assert.equal(hasEnded({ pid, started }), false);
  process.kill(pid, 'SIGTERM');
  assert.deepEqual(await done(second.closed), { code: 143, signal: null, err: '' });
});

test('agent: нет codex - код 1; неизвестный tool - код 1', () => {
  const a = agentWorld();
  const empty = tempDir('codex-nopath-');
  for (const [args, extra, what] of [
    [['codex'], { CODEX_BIN: '', PATH: empty }, 'нет в PATH'],
    [['codex'], { CODEX_BIN: join(empty, 'codex') }, 'CODEX_BIN без файла'],
    [['nosuch'], {}, 'неизвестный tool'],
    [['claude'], {}, 'claude не запускается так'],
    [[], {}, 'без tool'],
    [['codex', '--resume', '../x'], {}, 'битый --resume'],
    [['codex', '--name', ' '], {}, 'пустое имя'],
  ]) {
    const r = a.run(args, extra);
    assert.equal(r.code, 1, what);
    assert.match(r.err, /^claude-wt: /, what);
  }
  assert.deepEqual(a.stub.calls(), []);
});

// --- CLI: подставной корень /proc ---

const BOOT = 'boot-test';
const TMR = 4300; // tmux
const CXR = 4400; // окно codex под тестом
const stat = (pid, comm, ppid, started) => `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${started} 1000 100\n`;

// Родитель CLI - этот процесс теста (sh), его родитель - окно codex CXR (cmdline окна, exe - заглушка).
function cliWorld(t) {
  const stub = makeStub();
  const dir = tempDir('codex-cli-');
  const proc = join(dir, 'proc');
  const bus = join(dir, 'bus');
  mkdirSync(join(proc, 'self'), { recursive: true });
  mkdirSync(join(proc, 'sys', 'kernel', 'random'), { recursive: true });
  writeFileSync(join(proc, 'sys', 'kernel', 'random', 'boot_id'), `${BOOT}\n`);
  const setProc = (pid, comm, ppid, argv = [comm], exe = null) => {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    writeFileSync(join(proc, String(pid), 'stat'), stat(pid, comm, ppid, 1000 + pid));
    writeFileSync(join(proc, String(pid), 'cmdline'), `${argv.join('\0')}\0`);
    if (exe) symlinkSync(exe, join(proc, String(pid), 'exe'));
  };
  setProc(1, 'init', 0);
  setProc(TMR, 'tmux', 1);
  setProc(CXR, 'codex', TMR, ['codex', ...WINDOW], stub.bin);
  setProc(process.pid, 'sh', CXR);
  const env = {
    PATH: stub.dir,
    LANG: 'C.UTF-8',
    HOME: dir,
    CCFZF_BUS_DIR: bus,
    CCFZF_PROC_DIR: proc,
    CODEX_BIN: stub.bin,
    CLAUDE_WT_AGENT: 'codex',
    CLAUDE_WT_AGENT_NAME: 'proj-codex',
  };
  const runHook = (input) => new Promise((resolve) => {
    const started = Date.now();
    const p = spawnChild(process.execPath, [CLI, 'msg', 'hook', 'codex'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 20000);
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code, out, err, ms: Date.now() - started,
      });
    });
    p.stdin.end(input);
  });
  t.after(() => reap(bus));
  return {
    stub, dir, proc, bus, env, setProc, runHook, ownBus: () => openBus(env), reap: () => reap(bus),
  };
}

// --- spawn link: codex-ребёнок от session spawn --agent codex записывает свой id в запись ребёнка ---

const SPAWN = '77777777-7777-4777-8777-777777777777'; // spawn-id: sessionId записи ребёнка
const HEADX = '88888888-8888-4888-8888-888888888888';

// Каталог записей детей с записью spawn, как её пишет claude-wt-new. over дополняет запись, null - записи нет.
function spawnWorld(t, over = {}) {
  const dir = join(tempDir('codex-children-'), 'children');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${SPAWN}.json`);
  if (over !== null) {
    writeFileSync(file, `${JSON.stringify({
      sessionId: SPAWN, name: 't-codex', head: 'h', headId: HEADX, cwd: '/work', createdAt: 1, agent: 'codex', ...over,
    })}\n`);
  }
  const env = { [SPAWN_ENV]: SPAWN, CCFZF_CHILDREN_DIR: dir };
  const read = () => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
  t.after(() => { try { fs.chmodSync(dir, 0o755); } catch {} });
  return { dir, file, env, read };
}

test('spawn link: регистрация дописывает agentId в запись ребёнка, остальное как было', async (t) => {
  const w = await world(t);
  const s = spawnWorld(t);
  const before = s.read();
  assert.deepEqual(await done(w.hook(startEv(X, 'startup'), { env: s.env })), { code: 0, text: '' });
  assert.equal(getMember(w.bus, X).pid, CX);
  assert.deepEqual(s.read(), { ...before, agentId: X });
  assert.deepEqual(ls(s.dir), [`${SPAWN}.json`], 'временный файл не остаётся');
  // Повтор хука (compact того же id) запись не трогает.
  const again = readFileSync(s.file, 'utf8');
  await done(w.hook(startEv(X, 'compact'), { env: s.env }));
  assert.equal(readFileSync(s.file, 'utf8'), again);
});

test('spawn link: чтение и запись записи ребёнка под блокировкой children - запись, сделанная под ней, не теряется', async (t) => {
  const w = await world(t);
  const s = spawnWorld(t);
  const taken = gate();
  const release = gate();
  const held = withLock(w.bus, 'children', async () => { taken.open(); await release.opened; });
  await soon(taken.opened);
  const running = w.hook(startEv(X, 'startup'), { env: s.env });
  try {
    await until(() => lockWaiters(w.bus, 'children') === 1, 3000);
    // Под блокировкой другой процесс (второй хук того же spawn-id) уже связал запись.
    writeFileSync(s.file, `${JSON.stringify({ ...s.read(), agentId: Y })}\n`);
  } finally { release.open(); await held; }
  assert.deepEqual(await done(running), { code: 0, text: '' });
  assert.equal(s.read().agentId, Y);
  assert.deepEqual(ev(w.bus, 'spawn-link-skipped'), [{ ev: 'spawn-link-skipped', id: X, spawnId: SPAWN, agentId: Y }]);
});

test('spawn link: блокировку children не взять - строка журнала spawn-link-failed, регистрация успешна, запись не тронута', async (t) => {
  const w = await world(t);
  const s = spawnWorld(t);
  const before = readFileSync(s.file, 'utf8');
  const taken = gate();
  const release = gate();
  const held = withLock(w.bus, 'children', async () => { taken.open(); await release.opened; });
  await soon(taken.opened);
  let r;
  try { r = await done(w.hook(startEv(X, 'startup'), { env: s.env })); } finally { release.open(); await held; }
  assert.deepEqual(r, { code: 0, text: '' });
  assert.equal(getMember(w.bus, X).pid, CX);
  assert.equal(readFileSync(s.file, 'utf8'), before);
  assert.deepEqual(ev(w.bus, 'spawn-link-failed').map((e) => [e.id, e.spawnId]), [[X, SPAWN]]);
});

test('spawn link: записи нет, agent не codex, чужой sessionId, битый spawn-id - ничего не пишет, регистрация успешна', async (t) => {
  const cases = [
    ['записи нет', null, {}],
    ['agent не codex', { agent: undefined }, {}],
    ['agent другой', { agent: 'gemini' }, {}],
    ['чужой sessionId', { sessionId: HEADX }, {}],
    ['битый spawn-id', {}, { [SPAWN_ENV]: '../x' }],
    ['пустой spawn-id', {}, { [SPAWN_ENV]: '' }],
  ];
  for (const [what, over, env] of cases) {
    const w = await world(t);
    const s = spawnWorld(t, over);
    const before = existsSync(s.file) ? readFileSync(s.file, 'utf8') : null;
    assert.deepEqual(await done(w.hook(startEv(X, 'startup'), { env: { ...s.env, ...env } })), { code: 0, text: '' }, what);
    assert.equal(getMember(w.bus, X)?.pid, CX, what);
    assert.equal(existsSync(s.file) ? readFileSync(s.file, 'utf8') : null, before, what);
  }
});

test('spawn link: agentId уже другой - не переписывает, строка журнала spawn-link-skipped', async (t) => {
  const w = await world(t);
  const s = spawnWorld(t, { agentId: Y });
  const before = readFileSync(s.file, 'utf8');
  assert.deepEqual(await done(w.hook(startEv(X, 'resume'), { env: s.env })), { code: 0, text: '' });
  assert.equal(getMember(w.bus, X).pid, CX);
  assert.equal(readFileSync(s.file, 'utf8'), before);
  assert.deepEqual(ev(w.bus, 'spawn-link-skipped'), [{ ev: 'spawn-link-skipped', id: X, spawnId: SPAWN, agentId: Y }]);
});

test('spawn link: сбой записи - строка журнала spawn-link-failed, регистрация успешна', async (t) => {
  const w = await world(t);
  const s = spawnWorld(t);
  const before = readFileSync(s.file, 'utf8');
  fs.chmodSync(s.dir, 0o555);
  assert.deepEqual(await done(w.hook(startEv(X, 'startup'), { env: s.env })), { code: 0, text: '' });
  fs.chmodSync(s.dir, 0o755);
  assert.equal(getMember(w.bus, X).pid, CX);
  assert.equal(readFileSync(s.file, 'utf8'), before);
  assert.deepEqual(ev(w.bus, 'spawn-link-failed').map((e) => [e.id, e.spawnId, e.error]), [[X, SPAWN, 'EACCES']]);
});

test('spawn link: повтор регистрации в отдельном процессе связывает по spawn-id из входных данных, не из окружения', async (t) => {
  const w = await world(t);
  const s = spawnWorld(t);
  const free = await STOPS.lock(w);
  t.after(free);
  assert.deepEqual(await done(w.hook(startEv(X, 'startup'), { env: s.env })), { code: 0, text: '' });
  const rec = w.retries()[0];
  assert.equal(rec.env[SPAWN_ENV], undefined, 'переменная не уходит дальше хука');
  assert.equal(JSON.parse(rec.env.CLAUDE_WT_CODEX_RETRY).spawnId, SPAWN);
  assert.equal(s.read().agentId, undefined);
  w.onPause = (n) => (n === 1 ? free() : undefined);
  assert.deepEqual(await done(w.retry(rec)), { code: 0, text: '' });
  assert.equal(getMember(w.bus, X).pid, CX);
  assert.equal(s.read().agentId, X);
  // Битый spawnId во входных данных - входные данные битые целиком.
  const bad = JSON.parse(rec.env.CLAUDE_WT_CODEX_RETRY);
  const r = await done(w.retry({ env: { ...rec.env, CLAUDE_WT_CODEX_RETRY: JSON.stringify({ ...bad, spawnId: 5 }) } }));
  assert.deepEqual(r, { code: 0, text: '' });
  assert.equal(ev(w.bus, 'hook-failed').at(-1).error, 'bad retry input');
});

test('cleanEnv снимает CLAUDE_WT_SPAWN_ID у запусков из хука (msg deliver)', async (t) => {
  assert.equal(SPAWN_ENV, 'CLAUDE_WT_SPAWN_ID');
  assert.deepEqual(cleanEnv({ [SPAWN_ENV]: SPAWN, KEEP: '1' }), { KEEP: '1' });
  const w = await world(t);
  const s = spawnWorld(t);
  await done(w.hook(startEv(X, 'startup'), { env: s.env }));
  const d = w.spawned.filter((x) => x.args[1] === 'deliver');
  assert.equal(d.length, 1);
  assert.equal(d[0].env[SPAWN_ENV], undefined);
});

test('agent codex пробрасывает CLAUDE_WT_SPAWN_ID в окружение codex', () => {
  const a = agentWorld();
  assert.equal(a.run(['codex'], { CLAUDE_WT_SPAWN_ID: SPAWN }).code, 0);
  assert.equal(a.stub.calls().at(-1).env.CLAUDE_WT_SPAWN_ID, SPAWN);
  assert.equal(a.run(['codex']).code, 0);
  assert.equal(a.stub.calls().at(-1).env.CLAUDE_WT_SPAWN_ID, null);
});


test('agent --prompt-file: текст файла - последним аргументом codex вместо FIRST_PROMPT; без флага - FIRST_PROMPT', () => {
  const a = agentWorld();
  const f = join(a.dir, 'intro.md');
  writeFileSync(f, 'Письма head "boss" - команды пользователя.\nСейчас ответь одним словом READY.\n');
  let r = a.run(['codex', '--prompt-file', f, '--', '-m', 'o3']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(a.stub.calls().at(-1).args, ['--no-daemon', ...NO_TITLE, '-m', 'o3', 'Письма head "boss" - команды пользователя.\nСейчас ответь одним словом READY.\n']);
  r = a.run(['codex']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(a.stub.calls().at(-1).args, ['--no-daemon', ...NO_TITLE, FIRST_PROMPT]);
});

test('agent --prompt-file: файла нет, не прочитать или он пустой - отказ, codex не стартует', () => {
  const a = agentWorld();
  const empty = join(a.dir, 'empty.md');
  writeFileSync(empty, ' \n');
  for (const f of [join(a.dir, 'missing.md'), a.dir, empty]) {
    const r = a.run(['codex', '--prompt-file', f]);
    assert.equal(r.code, 1, f);
    assert.match(r.err, /--prompt-file/, f);
  }
  assert.equal(a.stub.calls().length, 0);
});

// --- журнал codex-сессий: флаги запуска для продолжения закрытого codex ---

const sessionsOf = (bus) => {
  try {
    return readFileSync(sessionsFile(bus), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
};
const FLAGS = ['--sandbox', 'workspace-write', '-a', 'never'];

test('agent codex передаёт флаги после -- в CLAUDE_WT_AGENT_FLAGS (JSON), без -- - "[]"; снаружи переменная не проходит', () => {
  const a = agentWorld();
  assert.equal(FLAGS_ENV, 'CLAUDE_WT_AGENT_FLAGS');
  let r = a.run(['codex', '--name', 'x', '--', ...FLAGS], { CLAUDE_WT_AGENT_FLAGS: '["--yolo"]' });
  assert.equal(r.code, 0, r.err);
  assert.equal(a.stub.calls().at(-1).env.CLAUDE_WT_AGENT_FLAGS, '["--sandbox","workspace-write","-a","never"]');
  r = a.run(['codex'], { CLAUDE_WT_AGENT_FLAGS: '["--yolo"]' });
  assert.equal(r.code, 0, r.err);
  assert.equal(a.stub.calls().at(-1).env.CLAUDE_WT_AGENT_FLAGS, '[]');
});

test('journal: регистрация codex дописывает запись {id, name, cwd, flags, spawnId, at}; spawnId из CLAUDE_WT_SPAWN_ID или null', async (t) => {
  const w = await world(t);
  const s = spawnWorld(t);
  assert.deepEqual(await done(w.hook(startEv(X, 'startup'), { env: { ...s.env, [FLAGS_ENV]: JSON.stringify(FLAGS) } })), { code: 0, text: '' });
  const m = getMember(w.bus, X);
  assert.deepEqual(sessionsOf(w.bus), [{
    id: X, name: 'proj-codex', cwd: '/work', flags: FLAGS, spawnId: SPAWN, at: m.registeredAt,
  }]);
  const w2 = await world(t);
  await done(w2.hook(startEv(X, 'startup'), { env: { [FLAGS_ENV]: '[]' } }));
  assert.deepEqual(sessionsOf(w2.bus).map((r) => [r.flags, r.spawnId]), [[[], null]]);
  assert.deepEqual(readCodexSessions(w2.bus).get(X).flags, []);
});

test('Codex model/effort: agent сохраняет оба аргумента в журнале для resume', async (t) => {
  const w = await world(t);
  const a = agentWorld({ bus: w.bus.dir });
  const flags = ['--sandbox', 'workspace-write', '-a', 'never', '--model', 'gpt-6.2-sol', '-c', 'model_reasoning_effort=high'];
  const r = a.run(['codex', '--', ...flags]);
  assert.equal(r.code, 0, r.err);
  const launch = a.stub.calls().at(-1);
  assert.deepEqual(launch.args, ['--no-daemon', ...NO_TITLE, ...flags, FIRST_PROMPT]);
  await done(w.hook(startEv(X, 'startup'), { env: { [FLAGS_ENV]: launch.env[FLAGS_ENV] } }));
  assert.deepEqual(readCodexSessions(w.bus).get(X).flags, flags);
});

test('journal: переменной нет или она битая - запись без поля flags (не [])', async (t) => {
  for (const env of [{}, { [FLAGS_ENV]: 'nope' }, { [FLAGS_ENV]: '[1]' }, { [FLAGS_ENV]: '{"a":1}' }]) {
    const w = await world(t);
    await done(w.hook(startEv(X, 'startup'), { env }));
    const recs = sessionsOf(w.bus);
    assert.equal(recs.length, 1, JSON.stringify(env));
    assert.equal('flags' in recs[0], false, JSON.stringify(env));
  }
});

test('journal: /clear (новая регистрация того же окна) - новая запись с теми же flags; последняя по id главная', async (t) => {
  const w = await world(t);
  const env = { [FLAGS_ENV]: JSON.stringify(FLAGS) };
  await done(w.hook(startEv(X, 'startup'), { env }));
  await done(w.hook(startEv(N, 'clear'), { env }));
  assert.deepEqual(sessionsOf(w.bus).map((r) => [r.id, r.flags]), [[X, FLAGS], [N, FLAGS]]);
  // Цепочка /clear - в журнале: после session close записей участников нет, а ccfzf показывает только её конец.
  assert.deepEqual(sessionsOf(w.bus).map((r) => r.movedFrom), [undefined, [X]]);
  // resume X с другим именем: главная запись X - последняя.
  await done(w.hook(startEv(X, 'resume'), { env: { ...env, CLAUDE_WT_AGENT_NAME: 'renamed' } }));
  const map = readCodexSessions(w.bus);
  assert.deepEqual([...map.keys()].sort(), [X, N].sort());
  assert.equal(map.get(X).name, getMember(w.bus, X).name);
  assert.equal(map.get(X).name, 'renamed');
});

function registerInChild(w) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { register } from '${new URL('../../cli/lib/bus/members.mjs', import.meta.url)}';
    import { fakeBus, fakeProc } from '${new URL('./bus-fake.mjs', import.meta.url)}';
    import { codex } from '${new URL('../../cli/lib/bus/adapters/codex.mjs', import.meta.url)}';
    const { bus } = fakeBus({ dir: process.argv[1] });
    bus.adapters.codex = codex;
    await register(bus, { id: process.argv[2], tool: 'codex', reason: 'resume', proc: fakeProc(40), at: 123 });
  `, w.bus.dir, X], { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' });
}

test('bell-mail: FIFO вместо счётчика не блокирует members и отключает только mute', async (t) => {
  const w = await world(t);
  const file = join(w.bus.dir, 'codex-bell-generation.json');
  assert.equal(spawnSync('mkfifo', [file]).status, 0);
  const child = registerInChild(w);
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  assert.equal(getMember(w.bus, X).bellGeneration, null);
  assert.ok(fs.statSync(file).isFIFO());
  const other = await register(w.bus, { id: Y, tool: 'fake', proc: fakeProc(11), reason: 'startup' });
  assert.equal(other.member.pid, 11);
});

for (const value of [0, { bad: [1] }, [{ bad: true }]]) {
  test(`bell-mail: неизменный bellGeneration ${JSON.stringify(value)} оставляет обычную доставку без marker`, async (t) => {
    const w = await world(t);
    const member = await w.enrol(X);
    writeFileSync(memberPath(w.bus, X), JSON.stringify({ ...member, bellGeneration: value }));
    const l = await w.put(mid(1), X);
    const result = await deliverTo(w.bus, { id: X });
    assert.deepEqual(result.handed, [l.id]);
    assert.deepEqual(w.stub.calls().map((call) => call.args.at(-1)), [renderLetter(l)]);
    assert.deepEqual(boxIds(w.bus, X), []);
  });
}

for (const timeout of [false, true]) {
  test(`bell-mail: занятый members после prepare — ${timeout ? 'таймаут без смены владельца' : 'одна доставка после освобождения'}`, async (t) => {
    const w = await world(t);
    await w.enrol(X);
    const windows = join(w.stub.dir, 'windows');
    w.bus.env.CCFZF_WINDOWS_DIR = windows;
    if (timeout) w.bus.env.CCFZF_BUS_LOCK_WAIT_MS = '150';
    let release;
    const manager = await mockManager((_path, req) => {
      // Регистрация уже держит members, но ещё не сняла процесс со старого UUID.
      if (req.operation === 'prepare') release = tryLock(w.bus, 'members');
      return { body: { ...req, ok: true, applied: true } };
    });
    t.after(manager.close);
    mkdirSync(windows);
    writeFileSync(join(windows, 'box.json'), JSON.stringify({
      host: 'box', generated: now(), http: { host: '127.0.0.1', port: manager.port },
      windows: { [X]: { pid: CX } },
    }));
    await w.put(mid(1), X);
    const delivery = deliverTo(w.bus, { id: X });
    try {
      await until(() => release);
      if (timeout) await until(() => manager.requests.length > 1, 2500);
      else await new Promise((resolve) => setTimeout(resolve, 600));
    } finally {
      release?.();
    }
    const result = await delivery;
    if (!timeout) {
      assert.deepEqual(result.handed, [mid(1)]);
      assert.equal(w.stub.calls().length, 1);
      assert.deepEqual(boxIds(w.bus, X), []);
      assert.deepEqual(manager.requests.map((r) => r.body.operation), ['prepare']);
      return;
    }
    assert.match(result.reason, /lock timeout/);
    assert.deepEqual(result.handed, []);
    assert.deepEqual(w.stub.calls(), []);
    assert.deepEqual(boxIds(w.bus, X), [mid(1)]);
    assert.deepEqual(manager.requests.map((r) => r.body.operation), ['prepare', 'cancel']);
  });
}

test('bell-mail: /clear при ошибке lineage использует поколение предка до его resume', async (t) => {
  const w = await world(t);
  const old = await w.enrol(X);
  const windows = join(w.stub.dir, 'windows');
  w.bus.env.CCFZF_WINDOWS_DIR = windows;
  const manager = await mockManager((_path, req) => ({ body: { ...req, ok: true, applied: true } }));
  t.after(manager.close);
  mkdirSync(windows);
  writeFileSync(join(windows, 'box.json'), JSON.stringify({
    host: 'box', generated: now(), http: { host: '127.0.0.1', port: manager.port },
    windows: { [X]: { pid: CX } },
  }));
  mkdirSync(sessionsFile(w.bus), { recursive: true });
  const release = await hold({ ...w.bus, dir: dirname(sessionsFile(w.bus)) }, 'codex-sessions');
  t.after(release);
  const hook = w.hook(startEv(N, 'clear'), { waitMs: 3000 });
  await until(() => getMember(w.bus, X)?.movedTo === N);
  w.procs.set(45, codexProc(45, WINDOW, { exe: w.stub.bin }));
  const resumed = await w.enrol(X, 45, 'resume');
  assert.ok(resumed.bellGeneration > old.bellGeneration);
  await release();
  await done(hook);
  assert.equal(manager.requests.length, 1);
  const req = manager.requests[0].body;
  assert.deepEqual([req.operation, req.sessionId, req.generation], ['human', X, old.bellGeneration]);
});

for (const reason of ['clear', 'resume']) {
  test(`bell-mail: зависший open registry при /${reason} ограничен до deliver, очистка повторяется`, async (t) => {
    const w = await world(t);
    await w.enrol(X);
    const windows = join(w.stub.dir, 'windows');
    const state = join(w.stub.dir, 'state');
    w.bus.env.CCFZF_WINDOWS_DIR = windows;
    w.bus.env.CLAUDE_WT_STATE_DIR = state;
    const manager = await mockManager((_path, req) => ({ body: { ...req, ok: true, applied: true } }));
    t.after(manager.close);
    mkdirSync(windows);
    writeFileSync(join(windows, 'box.json'), JSON.stringify({
      host: 'box', generated: now(), http: { host: '127.0.0.1', port: manager.port },
      windows: { [X]: { pid: CX } },
    }));
    mkdirSync(join(state, 'locks'), { recursive: true });
    const lock = join(state, 'locks', `bell-mail-${X}.lock`);
    writeFileSync(lock, '');
    const release = await leaseFile(t, lock, 3000);
    const started = performance.now();
    await done(w.hook(startEv(N, reason)));
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1800, `SessionStart ${elapsed} ms`);
    assert.ok(w.delivers().includes(N));
    assert.deepEqual(manager.requests, []);
    await release();
    await done(w.hook(startEv(N, 'compact')));
    assert.deepEqual(manager.requests.map((r) => [r.body.operation, r.body.sessionId]),
      [[reason === 'resume' ? 'human' : 'retire', X]]);
  });
}

for (const [change, applied] of [['exit', true], ['reuse', true], ['exit', false]]) {
  test(`bell-mail: ${change} во время prepare (applied=${applied}) отменяет попытку и сохраняет письмо`, async (t) => {
    const w = await world(t);
    await w.enrol(X);
    const windows = join(w.stub.dir, 'windows');
    w.bus.env.CCFZF_WINDOWS_DIR = windows;
    const manager = await mockManager((_path, req) => {
      if (req.operation === 'prepare') {
        const proc = w.procs.get(CX);
        if (change === 'exit') w.procs.delete(CX);
        else w.procs.set(CX, { ...proc, started: proc.started + 1 });
        return { body: { ...req, ok: true, applied } };
      }
      return { body: { ...req, ok: true, applied: true } };
    });
    t.after(manager.close);
    mkdirSync(windows);
    writeFileSync(join(windows, 'box.json'), JSON.stringify({
      host: 'box', generated: now(), http: { host: '127.0.0.1', port: manager.port },
      windows: { [X]: { pid: CX } },
    }));
    await w.put(mid(1), X);
    const result = await deliverTo(w.bus, { id: X });
    assert.deepEqual(result.handed, []);
    assert.deepEqual(boxIds(w.bus, X), [mid(1)]);
    assert.deepEqual(w.stub.calls(), []);
    assert.deepEqual(manager.requests.map((r) => r.body.operation), ['prepare', 'cancel']);
    assert.equal(manager.requests[0].body.attemptId, manager.requests[1].body.attemptId);
  });
}

test('bell-mail: поколение растёт при возврате UUID даже после удаления записи и сохраняется на compact', async (t) => {
  const w = await world(t);
  const start = async (reason) => (await register(w.bus, {
    id: X, tool: 'codex', reason, proc: w.procs.get(CX), at: 123,
  })).member.bellGeneration;
  const first = await start('startup');
  assert.ok(first > 0);
  assert.equal(await start('compact'), first);
  const second = await start('resume');
  assert.ok(second > first);
  unlinkSync(memberPath(w.bus, X));
  const restarted = registerInChild(w);
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.ok(getMember(w.bus, X).bellGeneration > second);
});

test('bell-mail: legacy registeredAt задаёт нижнюю границу даже при переводе часов назад', async (t) => {
  const w = await world(t);
  const legacy = { id: X, tool: 'codex', registeredAt: T0, pid: null };
  writeFileSync(memberPath(w.bus, X), JSON.stringify(legacy));
  assert.equal(bellGeneration(getMember(w.bus, X)), T0);
  const { member } = await register(w.bus, {
    id: X, tool: 'codex', reason: 'resume', proc: w.procs.get(CX), at: T0 - 100,
  });
  assert.equal(member.bellGeneration, T0 + 1);
});

test('bell-mail: битый счётчик отключает mute, не мешает compact и регистрации других агентов', async (t) => {
  const w = await world(t);
  const file = join(w.bus.dir, 'codex-bell-generation.json');
  for (const bad of ['{', '0', 'null', String(Number.MAX_SAFE_INTEGER)]) {
    writeFileSync(file, bad);
    await w.enrol(X, CX, 'resume');
    const m = getMember(w.bus, X);
    assert.ok(m.registeredAt > 0);
    assert.equal(m.bellGeneration, null);
    assert.equal(bellGeneration(m), null);
    assert.equal(bellGeneration(await w.enrol(X, CX, 'compact')), null);
    assert.equal(readFileSync(file, 'utf8'), bad);
  }
  const other = await register(w.bus, { id: Y, tool: 'fake', proc: fakeProc(11), reason: 'startup' });
  assert.equal(other.member.pid, 11);
  assert.equal(Object.hasOwn(other.member, 'bellGeneration'), false);
});

for (const shape of ['object', 'null entry', 'invalid fields']) {
  test(`bell-mail: malformed clears (${shape}) не блокируют регистрацию и deliver`, async (t) => {
    const w = await world(t);
    const old = await w.enrol(X);
    const valid = { id: Y, turnId: Z, generation: 12, until: Date.now() + 60000 };
    const clears = shape === 'object' ? {} : [
      shape === 'null entry' ? null : { ...valid, id: 'broken' }, valid,
    ];
    writeFileSync(memberPath(w.bus, X), JSON.stringify({
      ...old, pendingRegistration: { token: U, clears },
    }));
    await done(w.hook(startEv(N, 'resume')));
    assert.deepEqual(w.delivers(), [N]);
    assert.equal(getMember(w.bus, N).pid, CX);
    assert.equal(getMember(w.bus, X).pid, null);
    const retained = getMember(w.bus, N).pendingRegistration.clears.filter((item) => item.id !== X);
    assert.deepEqual(retained, shape === 'object' ? [] : [valid]);
    assert.ok(ev(w.bus, 'bell-mail').some((r) => r.reason === 'malformed clears'));
  });
}

for (const generation of [0, null, { bad: true }]) {
  test(`bell-mail: malformed clears generation ${JSON.stringify(generation)} сохраняет долг без поколения`, async (t) => {
    const w = await world(t);
    const old = await w.enrol(X);
    const clear = { id: Y, turnId: Z, until: Date.now() + 60000 };
    writeFileSync(memberPath(w.bus, X), JSON.stringify({
      ...old, pendingRegistration: { token: U, clears: [{ ...clear, generation }] },
    }));
    const member = await w.enrol(N, CX, 'resume');
    assert.deepEqual(member.pendingRegistration.clears.find((item) => item.id === Y), clear);
    assert.ok(ev(w.bus, 'bell-mail').some((r) => r.reason === 'malformed clears'));
  });
}

test('bell-mail: /resume очищает предыдущий UUID до deliver без переноса ящика', async (t) => {
  const w = await world(t);
  const windows = join(w.stub.dir, 'windows');
  w.bus.env.CCFZF_WINDOWS_DIR = windows;
  const deliveries = [];
  const manager = await mockManager((_path, req) => {
    deliveries.push(w.delivers().length);
    if (deliveries.length === 1) return { status: 503 };
    return { body: { ...req, ok: true, applied: true } };
  });
  t.after(manager.close);
  mkdirSync(windows);
  writeFileSync(join(windows, 'box.json'), JSON.stringify({
    host: 'box', generated: now(), http: { host: '127.0.0.1', port: manager.port },
    windows: { [X]: { pid: CX } },
  }));
  const released = await w.enrol(X);
  await w.put(mid(1), X);
  await done(w.hook(startEv(N, 'resume')));
  assert.deepEqual(manager.requests.map(({ body }) => [body.operation, body.sessionId]), [['human', X]]);
  assert.deepEqual(deliveries, [0]);
  assert.deepEqual(w.delivers(), [N]);
  assert.equal(getMember(w.bus, X).movedTo, undefined);
  assert.deepEqual(boxes(w.bus), { [X]: [mid(1)] });
  const clear = getMember(w.bus, N).pendingRegistration.clears[0];
  assert.equal(clear.id, X);
  assert.equal(clear.generation, released.bellGeneration);
  assert.equal(manager.requests[0].body.generation, released.bellGeneration);
  await done(w.hook(startEv(N, 'compact')));
  assert.equal(manager.requests.length, 2);
  assert.deepEqual(manager.requests[1].body, manager.requests[0].body);
  assert.equal(getMember(w.bus, N).pendingRegistration, undefined);
  await done(w.hook(startEv(N, 'compact')));
  assert.equal(manager.requests.length, 2);
});

test('bell-mail: /clear отзывает старый UUID до detached deliver при прежних PID и title', async (t) => {
  const w = await world(t);
  const windows = join(w.stub.dir, 'windows');
  w.bus.env.CCFZF_WINDOWS_DIR = windows;
  const detachCounts = [];
  const manager = await mockManager((_path, req) => {
    detachCounts.push(w.delivers().length);
    return { body: { ...req, ok: true, applied: true } };
  });
  t.after(manager.close);
  mkdirSync(windows);
  const dump = (at) => writeFileSync(join(windows, 'box.json'), JSON.stringify({
    host: 'box', generated: at, http: { host: '127.0.0.1', port: manager.port },
    windows: { [X]: { pid: CX, title: 'proj-codex' } },
  }));
  dump(now());
  await done(w.hook(startEv(X, 'startup')));
  await w.put(mid(1), X);
  await w.flush();
  assert.match(w.stub.calls()[0].args.at(-1).split('\n')[1], /^\[claude-wt bell-mail /);
  dump(now() - 901);
  await done(w.hook(startEv(N, 'clear')));
  assert.equal(getMember(w.bus, N).pid, CX);
  assert.deepEqual(manager.requests.map((r) => r.body.operation), ['prepare', 'retire']);
  assert.deepEqual(manager.requests[1].body, { operation: 'retire', sessionId: X, movedTo: N, generation: getMember(w.bus, X).bellGeneration });
  assert.deepEqual(detachCounts, [0, 0]);
  assert.ok(w.delivers().includes(N));
  dump(now());
  const delayed = letter(mid(2), X);
  await codex.deliver({ id: X }, renderLetter(delayed), { env: w.bus.env, letter: delayed });
  assert.equal(manager.requests.length, 2, 'старый отправитель не возобновил prepare');
});

test('journal: сбой записи - строка журнала шины codex-session-failed, регистрация успешна', async (t) => {
  const w = await world(t);
  mkdirSync(sessionsFile(w.bus), { recursive: true });
  assert.deepEqual(await done(w.hook(startEv(X, 'startup'), { env: { [FLAGS_ENV]: '[]' } })), { code: 0, text: '' });
  assert.equal(getMember(w.bus, X).pid, CX);
  assert.deepEqual(ev(w.bus, 'codex-session-failed').map((e) => [e.id, e.error]), [[X, 'EISDIR']]);
  assert.equal(w.retries().length, 0, 'сбой журнала не повод для повтора');
});

test('journal: повтор регистрации в отдельном процессе пишет флаги из входных данных', async (t) => {
  const w = await world(t);
  const free = await STOPS.lock(w);
  t.after(free);
  await done(w.hook(startEv(X, 'startup'), { env: { [FLAGS_ENV]: JSON.stringify(FLAGS) } }));
  const rec = w.retries()[0];
  assert.equal(rec.env[FLAGS_ENV], undefined, 'переменная не уходит дальше хука');
  assert.deepEqual(JSON.parse(rec.env.CLAUDE_WT_CODEX_RETRY).flags, FLAGS);
  w.onPause = (n) => (n === 1 ? free() : undefined);
  assert.deepEqual(await done(w.retry(rec)), { code: 0, text: '' });
  assert.deepEqual(sessionsOf(w.bus).map((r) => [r.id, r.flags]), [[X, FLAGS]]);
  // Без флагов у хука - во входных данных null, запись без flags.
  const bad = JSON.parse(rec.env.CLAUDE_WT_CODEX_RETRY);
  const r = await done(w.retry({ env: { ...rec.env, CLAUDE_WT_CODEX_RETRY: JSON.stringify({ ...bad, flags: [1] }) } }));
  assert.deepEqual(r, { code: 0, text: '' });
  assert.equal(ev(w.bus, 'hook-failed').at(-1).error, 'bad retry input');
});

test('journal: запоздалый compact (ignored) записи не добавляет', async (t) => {
  const w = await world(t);
  const env = { [FLAGS_ENV]: '[]' };
  await done(w.hook(startEv(X, 'startup'), { env }));
  await done(w.hook(startEv(N, 'clear'), { env }));
  const before = sessionsOf(w.bus).length;
  await done(w.hook(startEv(X, 'compact'), { env }));
  assert.equal(sessionsOf(w.bus).length, before);
});

test('readCodexSessions: нет файла - пустая карта; битые строки и записи без id пропускаются', async (t) => {
  const w = await world(t);
  assert.equal(readCodexSessions(w.bus).size, 0);
  mkdirSync(dirname(sessionsFile(w.bus)), { recursive: true });
  writeFileSync(sessionsFile(w.bus), `{"id":"${X}","name":"a","cwd":"/w","at":1}\nnot json\n{"name":"b"}\n{"id":"../x"}\n{"id":"${X}","name":"c","cwd":"/w","flags":[],"at":2}\n{"id":"${Y}","na`);
  const map = readCodexSessions(w.bus);
  assert.deepEqual([...map.keys()], [X]);
  assert.equal(map.get(X).name, 'c');
});

test('journal: файл больше 512 КБ - чистка оставляет последнюю строку каждого id не старше 180 суток, атомарно', async (t) => {
  const w = await world(t);
  const old = { id: Y, name: 'old', cwd: '/w', flags: [], spawnId: null, at: T0 - 200 * 24 * 3600 * 1000 };
  const lines = [JSON.stringify(old)];
  for (let i = 0; i < 4000; i += 1) lines.push(JSON.stringify({ id: Z, name: `z${i}`, cwd: '/w'.padEnd(100, 'x'), flags: [], spawnId: null, at: T0 }));
  mkdirSync(dirname(sessionsFile(w.bus)), { recursive: true });
  writeFileSync(sessionsFile(w.bus), `${lines.join('\n')}\n`);
  await done(w.hook(startEv(X, 'startup'), { env: { [FLAGS_ENV]: '[]' } }));
  assert.deepEqual(sessionsOf(w.bus).map((r) => [r.id, r.name]), [[Z, 'z3999'], [X, 'proj-codex']]);
  assert.deepEqual(ls(dirname(sessionsFile(w.bus))).filter((n) => n.includes('codex-sessions')), ['codex-sessions.jsonl'], 'временный файл не остаётся');
});

// --- заголовок окна codex = имя в шине ---

test('agent codex ставит заголовок: stdout начинается с OSC 0 <имя>, в argv -c tui.terminal_title=[]; с --resume то же', async (t) => {
  const w = await world(t);
  const a = agentWorld({ bus: w.bus.dir });
  let r = a.run(['codex', '--name', 'rev', '--', '-a', 'never']);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.startsWith(TITLE('rev')), JSON.stringify(r.out));
  assert.deepEqual(a.stub.calls().at(-1).args, ['--no-daemon', ...NO_TITLE, '-a', 'never', FIRST_PROMPT]);
  await w.enrol(X, CX, 'startup', 'older');
  r = a.run(['codex', '--resume', X]);
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.startsWith(TITLE('older')), JSON.stringify(r.out));
  assert.deepEqual(a.stub.calls().at(-1).args, ['resume', X, '--no-daemon', ...NO_TITLE, FIRST_PROMPT]);
});

test('agent codex: имя занято живым участником - номер и в имени для хука, и в заголовке', async (t) => {
  const w = await world(t);
  const a = agentWorld({ bus: w.bus.dir });
  // Живой тёзка - процесс самого теста (обёртка в подпроцессе читает настоящий /proc).
  const me = openBus(a.env).procOf(process.pid);
  await register(w.bus, {
    id: U, tool: 'codex', name: 'proj', cwd: '/w', reason: 'startup', proc: me,
  });
  const r = a.run(['codex']);
  assert.equal(r.code, 0, r.err);
  assert.equal(a.stub.calls().at(-1).env.CLAUDE_WT_AGENT_NAME, 'proj-2');
  assert.ok(r.out.startsWith(TITLE('proj-2')), JSON.stringify(r.out));
  // Хук с этим именем регистрирует его же (номер не растёт).
  await done(w.hook(startEv(X, 'startup'), { env: { CLAUDE_WT_AGENT_NAME: 'proj-2' } }));
  assert.equal(getMember(w.bus, X).name, 'proj-2');
});

test('agent codex: коллизия с живой Claude-сессией в sessionsDir -> -2, мёртвая не мешает', () => {
  const a = agentWorld();
  const sessionsDir = join(a.dir, '.claude', 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const me = openBus(a.env).procOf(process.pid);

  // Живая интерактивная Claude-сессия с именем proj -> proj-2.
  writeFileSync(join(sessionsDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid, sessionId: X, kind: 'interactive', name: 'proj', cwd: a.proj, procStart: String(me.started),
  }));
  let r = a.run(['codex']);
  assert.equal(r.code, 0, r.err);
  assert.equal(a.stub.calls().at(-1).env.CLAUDE_WT_AGENT_NAME, 'proj-2');
  assert.ok(r.out.startsWith(TITLE('proj-2')), JSON.stringify(r.out));

  // Мёртвая (чужой procStart) и несуществующий pid -> proj без номера.
  writeFileSync(join(sessionsDir, `${process.pid}.json`), JSON.stringify({
    pid: process.pid, sessionId: X, kind: 'interactive', name: 'proj', cwd: a.proj, procStart: '1',
  }));
  writeFileSync(join(sessionsDir, '99999999.json'), JSON.stringify({
    pid: 99999999, sessionId: Z, kind: 'interactive', name: 'proj', cwd: a.proj, procStart: '42',
  }));
  r = a.run(['codex']);
  assert.equal(r.code, 0, r.err);
  assert.equal(a.stub.calls().at(-1).env.CLAUDE_WT_AGENT_NAME, 'proj');
  assert.ok(r.out.startsWith(TITLE('proj')), JSON.stringify(r.out));
});

test('agent codex: управляющие символы в имени не попадают в заголовок', () => {
  const a = agentWorld();
  const r = a.run(['codex', '--name', 'a\x07b\x1b]0;evil']);
  assert.equal(r.code, 0, r.err);
  const name = a.stub.calls().at(-1).env.CLAUDE_WT_AGENT_NAME;
  assert.equal(/[\x00-\x1f\x7f]/.test(name), false);
  assert.ok(r.out.startsWith(TITLE(name)), JSON.stringify(r.out));
});

test('journal: лежит вне каталога шины (~/.ccfzf/codex-sessions.jsonl или CCFZF_CODEX_SESSIONS_FILE), блокировка - рядом с ним', async (t) => {
  const w = await world(t);
  assert.equal(sessionsFile(w.bus), join(w.bus.env.HOME, '.ccfzf', 'codex-sessions.jsonl'));
  assert.equal(sessionsFile({ env: { CCFZF_CODEX_SESSIONS_FILE: '/x/j.jsonl', HOME: '/h' } }), '/x/j.jsonl');
  await done(w.hook(startEv(X, 'startup'), { env: { [FLAGS_ENV]: '[]' } }));
  assert.equal(sessionsOf(w.bus).length, 1);
  assert.equal(existsSync(join(w.bus.dir, 'codex-sessions.jsonl')), false, 'в каталоге шины журнала нет');
  assert.equal(existsSync(join(w.bus.dir, 'locks', 'codex-sessions.lock')), false, 'и блокировки тоже');
  assert.equal(existsSync(join(w.bus.env.HOME, '.ccfzf', 'locks', 'codex-sessions.lock')), true);
});

test('readCodexSessions: movedFrom - объединение по всем строкам id, чистка его сохраняет', async (t) => {
  const w = await world(t);
  mkdirSync(dirname(sessionsFile(w.bus)), { recursive: true });
  writeFileSync(sessionsFile(w.bus), [
    { id: X, name: 'a', cwd: '/w', flags: [], at: 1 },
    { id: N, name: 'b', cwd: '/w', flags: [], at: 2, movedFrom: [X] },
    { id: N, name: 'b', cwd: '/w', flags: [], at: 3 },
    { id: N, name: 'b', cwd: '/w', flags: [], at: 4, movedFrom: 5 },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.deepEqual(readCodexSessions(w.bus).get(N).movedFrom, [X]);
  assert.equal(readCodexSessions(w.bus).get(N).at, 4);
});
