// Адаптер codex (push через `codex queue`), его SessionStart-хук с повтором регистрации и claude-wt agent codex.
// В этом же процессе - настоящие функции шины и блокировки, процессы - таблица procOf. Через настоящий CLI
// (подпроцесс, подставной корень /proc) - запуск agent, быстрый выход хука, отдельный процесс доставки и
// повтора. Настоящий codex не запускается никогда: заглушка лежит во временном каталоге, она же - CODEX_BIN,
// единственный каталог PATH и exe подставных процессов codex. Паузы повтора подменены: настоящего ожидания нет.
// Часть 1 из 3: msg-codex.test.mjs, msg-codex-retry.test.mjs, msg-codex-agent.test.mjs. Общее - msg-codex-world.mjs.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import {
  A, B, X, Y, Z, N, E, CX, WINDOW, UNKNOWN, NOT_MEMBER, SERVES, done, ev, box, boxIds, boxes, mid, letter, startEv, makeStub, codexProc, world, STOPS, BOOT, CXR, cliWorld,
} from './msg-codex-world.mjs';
import { codex, codexBinary, FIRST_PROMPT } from '../../cli/lib/bus/adapters/codex.mjs';
import { claude, RETRY_PAUSES_MS } from '../../cli/lib/bus/adapters/claude.mjs';
import { ADAPTERS } from '../../cli/lib/bus/adapters/index.mjs';
import { caller } from '../../cli/lib/bus/identity.mjs';
import { register, getMember } from '../../cli/lib/bus/members.mjs';
import { put as putLetter } from '../../cli/lib/bus/mailbox.mjs';
import { deliver as deliverTo } from '../../cli/lib/bus/core.mjs';
import { PROC_UNKNOWN } from '../../cli/lib/bus/proc.mjs';
import { renderLetter } from '../../cli/lib/bus/render.mjs';
import { tempDir, hasEnded } from './bus-guard.mjs';
import { fakeProc, until, treeOf, journalLines, ls } from './bus-fake.mjs';
import { AUTO_ENV } from '../../cli/lib/calls.mjs';
const FIXTURE = new URL('./fixtures/bus/codex-session-start.json', import.meta.url);
const FIXTURE_ID = '00000000-0000-7000-8000-000000000001';
// UUIDv7 с временем ms: первые 48 бит.
const v7 = (ms, tail = '000000000001') => {
  const h = ms.toString(16).padStart(12, '0');
  return `${h.slice(0, 8)}-${h.slice(8)}-7000-8000-${tail}`;
};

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
  // Заглушка - node: под нагрузкой стартует сотни мс и должна успеть записать свой pid до SIGKILL.
  const r = await codex.deliver(member, 'x', { env: { ...w.bus.env, CLAUDE_WT_CODEX_TIMEOUT_MS: '3000' }, proc: w.procs.get(CX) });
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

test('msg deliver от хука помечен как автоматический вызов, окружение хука - нет', async (t) => {
  const w = await world(t);
  await done(w.hook(startEv(X, 'startup')));
  assert.deepEqual(w.spawned.map((s) => [s.args[1], s.env[AUTO_ENV]]), [['deliver', '1']]);
  assert.equal(AUTO_ENV in w.bus.env, false);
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
