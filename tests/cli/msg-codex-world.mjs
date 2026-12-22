// Общее для msg-codex.test.mjs, msg-codex-retry.test.mjs, msg-codex-agent.test.mjs (не тест).
import './bus-guard.mjs';
import { spawnSync } from 'node:child_process';
import fs, { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as msg from '../../cli/lib/commands/msg.mjs';
import { codex, FIRST_PROMPT, SPAWN_ENV } from '../../cli/lib/bus/adapters/codex.mjs';
import { claude } from '../../cli/lib/bus/adapters/claude.mjs';
import { openBus } from '../../cli/lib/bus/adapters/index.mjs';
import { register } from '../../cli/lib/bus/members.mjs';
import { put as putLetter } from '../../cli/lib/bus/mailbox.mjs';
import { withLock } from '../../cli/lib/bus/store.mjs';
import {
  tempDir, spawnChild, procStat, hasEnded,
} from './bus-guard.mjs';
import { CLI } from './helpers.mjs';
import { fakeBus, fakeProc, gate, soon, until, journalLines, breakFile, T0, memberPath, ls } from './bus-fake.mjs';

export const A = 'aaaaaa01-0000'; // отправитель fake (процесс 10), push
export const B = 'bbbbbb01-0000'; // отправитель wait (процесс 11): письма ждёт его приёмник
export const X = '11111111-1111-4111-8111-111111111111'; // разговор окна codex
export const Y = '22222222-2222-4222-8222-222222222222'; // прежний разговор того же окна
export const Z = '33333333-3333-4333-8333-333333333333'; // разговор, который не вступал
export const N = '44444444-4444-4444-8444-444444444444'; // новый id после clear (не UUIDv7)
export const U = '55555555-5555-4555-8555-555555555555'; // другое окно codex (процесс 45): его запись ломаем
export const E = '66666666-6666-4666-8666-666666666666'; // тред codex exec
const TM = 5; // tmux
export const CX = 40; // окно codex
export const SH = 41; // оболочка хука под окном: с неё ищем
const LOCK_WAIT = 200; // ожидание members в попытке регистрации, когда members держит проверка
export const WINDOW = ['--no-daemon', FIRST_PROMPT];
export const UNKNOWN = /^cannot tell which session this is/;
export const NOT_MEMBER = 'not a member: ask the user to start this session with claude-wt agent codex';
export const SERVES = (other, id) => `this window is still registered as ${other}. If this doesn't change, ask the user to close this window and run claude-wt agent codex --resume ${id}`;

export const done = (promise) => soon(promise, 30000);
const strip = ({ t, ...rest }) => rest;
export const ev = (bus, kind) => journalLines(bus).filter((l) => l.ev === kind).map(strip);
export const box = (bus, id) => ls(join(bus.dir, 'mail', id)).filter((n) => /^\d+-[^.]+\.json$/.test(n))
  .map((n) => JSON.parse(readFileSync(join(bus.dir, 'mail', id, n), 'utf8')));
export const boxIds = (bus, id) => box(bus, id).map((l) => l.id);
// Все ящики: id -> id писем; пустых нет.
export const boxes = (bus) => Object.fromEntries(ls(join(bus.dir, 'mail')).map((id) => [id, boxIds(bus, id)]).filter(([, l]) => l.length > 0));
export const mid = (n) => `9999999${n}-0000-4000-8000-000000000000`;
export const letter = (id, to, from = { id: A, tool: 'fake', name: 'worker' }) => ({
  id, from, to, ts: 0, body: `текст ${id}`,
});
export const startEv = (id, source, over = {}) => ({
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

export function makeStub() {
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

export const codexProc = (pid, argv = WINDOW, over = {}) => fakeProc(pid, {
  comm: 'codex', argv: ['codex', ...argv], ppid: TM, ...over,
});

export async function hold(bus, name) {
  const release = gate();
  const taken = gate();
  const finished = withLock(bus, name, () => { taken.open(); return release.opened; });
  await soon(taken.opened);
  let freed = false;
  return async () => { if (freed) return; freed = true; release.open(); await finished; };
}

// Шина: fake (push) и wait (приёмник) от fakeBus, настоящие codex и claude. Процессы: 1 - init, 5 - tmux,
// 40 - окно codex, 41 - оболочка хука под ним, 10 и 11 - отправители. Часы: каждый вызов - следующая
// миллисекунда, advance двигает их вперёд. Метка и имя окна - в окружении шины, как у хука окна.
// noBus - каталога шины ещё нет, и отправители не записаны.
// Бюджет bell-mail растянут, как в bell-mail-world.mjs: боевая секунда под нагрузкой не вмещает запуски node.
export const BELL_SCALE = 5;

export async function world(t, { noBus = false } = {}) {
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
    ...bus.env, CLAUDE_WT_BELL_MAIL_BUDGET_MS: String(1000 * BELL_SCALE), HOME: stub.dir, PATH: stub.dir, CODEX_BIN: stub.bin, CLAUDE_WT_AGENT: 'codex', CLAUDE_WT_AGENT_NAME: 'proj-codex',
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

// --- повтор регистрации ---

// Остановка шины на время первой попытки: нечитаемая запись U (record) или members у проверки (lock).
export const STOPS = {
  record: async (w) => {
    w.procs.set(45, codexProc(45, WINDOW, { exe: w.stub.bin }));
    await w.enrol(U, 45, 'startup', 'other-codex');
    let restore = breakFile(memberPath(w.bus, U), 'dir');
    return async () => { restore(); restore = () => {}; };
  },
  lock: async (w) => hold(w.bus, 'members'),
};

// --- claude-wt agent codex ---

// Заголовок окна: OSC 0 с итоговым именем в шине, а собственный заголовок codex выключен (проба 02.12: с
// tui.terminal_title=[] codex 0.172 не пишет OSC 0/1/2 ни при старте, ни при ходе, ни после /clear).
export const TITLE = (name) => `\x1b]0;${name}\x07`;
export const NO_TITLE = ['-c', 'tui.terminal_title=[]'];

export function agentWorld({ bus } = {}) {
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

// --- CLI: подставной корень /proc ---

export const BOOT = 'boot-test';
export const TMR = 4300; // tmux
export const CXR = 4400; // окно codex под тестом
const stat = (pid, comm, ppid, started) => `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${started} 1000 100\n`;

// Родитель CLI - этот процесс теста (sh), его родитель - окно codex CXR (cmdline окна, exe - заглушка).
export function cliWorld(t) {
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

export const SPAWN = '77777777-7777-4777-8777-777777777777'; // spawn-id: sessionId записи ребёнка
export const HEADX = '88888888-8888-4888-8888-888888888888';

// Каталог записей детей с записью spawn, как её пишет claude-wt-new. over дополняет запись, null - записи нет.
export function spawnWorld(t, over = {}) {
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
