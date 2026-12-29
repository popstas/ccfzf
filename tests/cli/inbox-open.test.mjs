// claude-wt inbox open: поведение команды (ADR 0004). Всё во временном каталоге: HOME и лог подставные,
// claude - заглушка (пишет argv и cwd в файл, на `agents --json` отдаёт список из файла), настоящего claude и
// живых ~/.ccfzf, ~/log нет.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_TMP } from './tmp.mjs';
import { CLI } from './helpers.mjs';
import inboxOpen, { moveNoReplace } from '../../cli/lib/commands/inbox-open.mjs';

const DIR = 'files/incoming-yesterday';
const FILE = `${DIR}/2026-12-05.md`;
const SPEC = {
  v: 1, inbox: 'yesterday', file: FILE, name: 'yesterday-2026-12-05', skill: 'yesterday-analyze',
  once: true, processedDir: 'processed', duplicatesDir: 'duplicates', canonicalName: 'yesterday-2026-12-05',
  log: '~/log/inbox.log',
};
const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64');

let t; // {root, vault, home, out, agents, env}

beforeEach(() => {
  const root = mkdtempSync(join(TEST_TMP, 'claude-wt-inbox-'));
  const vault = join(root, 'vault');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  for (const d of [vault, home, bin]) mkdirSync(d, { recursive: true });
  mkdirSync(join(vault, DIR), { recursive: true });
  const stub = join(bin, 'claude');
  writeFileSync(stub, `#!/bin/sh
if [ "$1" = agents ]; then
  [ -n "$AGENTS_FAIL" ] && exit 1
  cat "$AGENTS"; exit 0
fi
{ printf '%s\\n' "$PWD"; for a in "$@"; do printf '%s\\n' "$a"; done; } > "$OUT"
[ -n "$STUB_SIGNAL" ] && kill -s "$STUB_SIGNAL" $$
exit \${STUB_EXIT:-0}
`);
  chmodSync(stub, 0o755);
  const agents = join(root, 'agents.json');
  writeFileSync(agents, '[]');
  const out = join(root, 'claude-called.txt');
  t = {
    root, vault, home, out, agents,
    env: { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: home, CLAUDE_BIN: stub, AGENTS: agents, OUT: out },
  };
});
afterEach(() => rmSync(t.root, { recursive: true, force: true }));

const put = (rel, text = 'date: 2026-12-05\n') => {
  mkdirSync(join(t.vault, rel, '..'), { recursive: true });
  writeFileSync(join(t.vault, rel), text);
};
const has = (rel) => existsSync(join(t.vault, rel));
const ls = (rel) => (has(rel) ? readdirSync(join(t.vault, rel)).sort() : []);
const run = (spec, extra = {}) => spawnSync(process.execPath, [CLI, 'inbox', 'open', '--spec', typeof spec === 'string' ? spec : b64(spec)], {
  cwd: t.vault, encoding: 'utf8', timeout: 20000, env: { ...t.env, ...extra }, input: '',
});
const called = () => (existsSync(t.out) ? readFileSync(t.out, 'utf8').split('\n').slice(0, -1) : null);
const logLines = () => (existsSync(join(t.home, 'log', 'inbox.log')) ? readFileSync(join(t.home, 'log', 'inbox.log'), 'utf8').trim().split('\n') : []);
const agents = (list) => writeFileSync(t.agents, JSON.stringify(list));
const tree = (dir = t.root, acc = []) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    acc.push(p.slice(t.root.length));
    if (e.isDirectory()) tree(p, acc);
  }
  return acc.sort();
};

test('пункты 3-4: файл формата yesterday-cron -> processed/, лог, claude -n <name> "/<skill> @<dest>" в cwd вольта', () => {
  put(FILE);
  const r = run(SPEC);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(has(FILE), false);
  assert.equal(readFileSync(join(t.vault, DIR, 'processed', '2026-12-05.md'), 'utf8'), 'date: 2026-12-05\n');
  assert.deepEqual(called(), [t.vault, '-n', 'yesterday-2026-12-05', `/yesterday-analyze @${DIR}/processed/2026-12-05.md`]);
  const log = logLines();
  assert.equal(log.length, 1, log.join('\n'));
  assert.match(log[0], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \[yesterday\] open: files\/incoming-yesterday\/processed\/2026-12-05\.md as yesterday-2026-12-05 \(yesterday-analyze\)$/);
});

test('sessionId из spec уходит в claude --session-id', () => {
  const id = '1403f37a-f764-46d0-af7a-9690750d25d2';
  put(FILE);
  const r = run({ ...SPEC, sessionId: id });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(called(), [t.vault, '-n', 'yesterday-2026-12-05', '--session-id', id, `/yesterday-analyze @${DIR}/processed/2026-12-05.md`]);
});

test('код выхода claude пробрасывается', () => {
  put(FILE);
  assert.equal(run(SPEC, { STUB_EXIT: '7' }).status, 7);
});

test('claude закрыт сигналом (вышел с 129/130/143 или убит им) - выход 0, окно закроется', () => {
  put(FILE);
  for (const extra of [
    { STUB_EXIT: '129' }, { STUB_EXIT: '130' }, { STUB_EXIT: '143' },
    { STUB_SIGNAL: 'HUP' }, { STUB_SIGNAL: 'INT' }, { STUB_SIGNAL: 'TERM' },
  ]) {
    rmSync(t.out, { force: true });
    put(FILE);
    const r = run({ ...SPEC, once: false }, extra);
    assert.equal(r.status, 0, `${JSON.stringify(extra)}: ${r.stderr}`);
    assert.ok(called(), 'claude запускался');
  }
});

test('прочий сигнал не гасится: убитый KILL claude даёт 137', () => {
  put(FILE);
  assert.equal(run(SPEC, { STUB_SIGNAL: 'KILL' }).status, 137);
});

test('once: повтор того же файла -> duplicates/, claude не зовётся, выход 0', () => {
  put(FILE);
  assert.equal(run(SPEC).status, 0);
  rmSync(t.out);
  put(FILE, 'again\n');
  const r = run(SPEC);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(called(), null, 'claude не запускался');
  assert.equal(has(FILE), false);
  const dups = ls(`${DIR}/duplicates`);
  assert.equal(dups.length, 1);
  assert.match(dups[0], /^2026-12-05\.\d{8}-\d{6}\.md$/);
  assert.equal(readFileSync(join(t.vault, DIR, 'duplicates', dups[0]), 'utf8'), 'again\n');
  assert.equal(readFileSync(join(t.vault, DIR, 'processed', '2026-12-05.md'), 'utf8'), 'date: 2026-12-05\n', 'processed не тронут');
  assert.match(r.stdout, /duplicate - already processed/);
  assert.match(logLines().at(-1), /\[yesterday\] duplicate: files\/incoming-yesterday\/2026-12-05\.md -> files\/incoming-yesterday\/duplicates\/2026-12-05\.\d{8}-\d{6}\.md, already processed .*no session$/);
});

test('once: живая сессия с name или с каноническим именем -> дубль; мёртвая (pid 0) и чужая - нет', () => {
  const live = (name, pid = 123) => ({ name, pid, sessionId: 's', status: 'idle', kind: 'interactive', cwd: t.vault });
  for (const [list, dup, why] of [
    [[live('yesterday-2026-12-05')], true, /session yesterday-2026-12-05 is live/],
    [[live('yesterday-2026-12-05-2')], true, /session yesterday-2026-12-05-2 is live/],
    [[live('yesterday-2026-12-05', 0)], false],
    [[{ name: 'yesterday-2026-12-05' }], false],
    [[live('other')], false],
  ]) {
    rmSync(join(t.vault, DIR), { recursive: true, force: true });
    rmSync(t.out, { force: true });
    agents(list);
    put(FILE);
    const spec = { ...SPEC, name: 'yesterday-2026-12-05-2' };
    const r = run(spec);
    assert.equal(r.status, 0, r.stderr);
    if (dup) {
      assert.equal(called(), null, JSON.stringify(list));
      assert.equal(ls(`${DIR}/duplicates`).length, 1);
      assert.match(r.stdout, why);
    } else {
      assert.ok(called(), JSON.stringify(list));
      assert.equal(ls(`${DIR}/duplicates`).length, 0);
    }
  }
});

test('once: без canonicalName проверяется только name', () => {
  agents([{ name: 'yesterday-2026-12-05', pid: 5 }]);
  put(FILE);
  const spec = { ...SPEC, name: 'yesterday-2026-12-05-2' };
  delete spec.canonicalName;
  assert.equal(run(spec).status, 0);
  assert.ok(called());
});

test('once: claude agents не ответил - сессий нет, файл открывается (потерять входящее хуже)', () => {
  put(FILE);
  const r = run(SPEC, { AGENTS_FAIL: '1' });
  assert.equal(r.status, 0);
  assert.ok(called());
  assert.match(r.stderr, /cannot list live sessions/);
});

test('once: false не смотрит живые сессии и дубли: тот же файл открывается снова', () => {
  agents([{ name: 'tg-a', pid: 5 }]);
  put(`${DIR}/a.md`);
  const spec = { ...SPEC, once: false, file: `${DIR}/a.md`, name: 'tg-a', skill: 's' };
  assert.equal(run(spec).status, 0);
  assert.equal(ls(`${DIR}/duplicates`).length, 0);
  put(`${DIR}/a.md`, 'new\n'); // тот же файл пришёл снова: processed/ перезаписан
  assert.equal(run(spec).status, 0);
  assert.equal(ls(`${DIR}/duplicates`).length, 0);
  assert.equal(readFileSync(join(t.vault, DIR, 'processed', 'a.md'), 'utf8'), 'new\n');
});

test('пункт 3: файла нет в корне, есть в processed/: once false открывает оттуда, once true - выход без сессии', () => {
  put(`${DIR}/processed/2026-12-05.md`);
  const open = run({ ...SPEC, once: false });
  assert.equal(open.status, 0, open.stderr);
  assert.deepEqual(called().slice(1), ['-n', 'yesterday-2026-12-05', `/yesterday-analyze @${DIR}/processed/2026-12-05.md`]);
  assert.deepEqual(ls(`${DIR}/processed`), ['2026-12-05.md']);
  rmSync(t.out);
  const skip = run(SPEC);
  assert.equal(skip.status, 0);
  assert.equal(called(), null);
  assert.match(skip.stdout, /already processed/);
  assert.match(logLines().at(-1), /\[yesterday\] skip: .* already processed, no new session$/);
});

test('пункт 3: файла нет нигде -> код 2, причина, строка missing, claude не зовётся', () => {
  for (const once of [true, false]) {
    rmSync(t.out, { force: true });
    const r = run({ ...SPEC, once });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /file not found: files\/incoming-yesterday\/2026-12-05\.md/);
    assert.equal(called(), null);
  }
  assert.match(logLines()[0], /\[yesterday\] missing: files\/incoming-yesterday\/2026-12-05\.md$/);
});

test('кривой spec: отказ с кодом 1 и причиной, на диске ничего не тронуто, лог не создан', () => {
  put(FILE);
  put('outside.md');
  // Вызов и при отказе пишется в ~/.ccfzf/stats/calls.jsonl - это не часть проверяемого диска.
  const disk = () => tree().filter((p) => !p.startsWith('/home/.ccfzf'));
  const before = disk();
  const bad = {
    'путь с ..': { ...SPEC, file: 'files/../../etc/x.md' },
    'абсолютный путь': { ...SPEC, file: join(t.vault, FILE) },
    'UNSAFE_NAME в name': { ...SPEC, name: 'a$(touch x)' },
    'UNSAFE_NAME в skill': { ...SPEC, skill: 'a;b' },
    'не .md': { ...SPEC, file: `${DIR}/a.txt` },
    'processedDir с ..': { ...SPEC, processedDir: '..' },
    'неизвестная версия': { ...SPEC, v: 2 },
    'sessionId не UUID': { ...SPEC, sessionId: 'abc' },
    'log относительный': { ...SPEC, log: 'inbox.log' },
  };
  const extra = { 'битый base64': '%%%not-base64%%%', 'битый JSON': Buffer.from('{oops').toString('base64') };
  for (const [what, spec] of [...Object.entries(bad), ...Object.entries(extra)]) {
    const r = run(spec);
    assert.equal(r.status, 1, what);
    assert.match(r.stderr, /claude-wt: inbox open: /, what);
    assert.equal(r.stdout, '', what);
    assert.equal(called(), null, what);
    assert.deepEqual(disk(), before, `${what}: диск не тронут`);
  }
  assert.equal(readFileSync(join(t.vault, FILE), 'utf8'), 'date: 2026-12-05\n');
});

test('вызов без --spec, лишние аргументы, незнакомые действие и флаг - код 1', () => {
  const go = (...a) => spawnSync(process.execPath, [CLI, ...a], { cwd: t.vault, encoding: 'utf8', env: t.env, input: '' });
  for (const a of [['inbox'], ['inbox', 'open'], ['inbox', 'open', '--spec'], ['inbox', 'close'], ['inbox', 'open', '--spec', b64(SPEC), 'x'],
    ['inbox', 'open', '--bogus'], ['inbox', 'open', '--spec', b64(SPEC), '--spec', b64(SPEC)]]) {
    const r = go(...a);
    assert.equal(r.status, 1, a.join(' '));
    assert.match(r.stderr, /inbox/);
  }
  const eq = go('inbox', 'open', `--spec=${b64({ ...SPEC, v: 9 })}`);
  assert.equal(eq.status, 1);
  assert.match(eq.stderr, /unsupported spec version/);
  const help = go('inbox', 'open', '--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /inbox open --spec/);
});

test('лог: CCFZF_INBOX_LOG перекрывает spec.log, абсолютный spec.log, умолчание ~/log/inbox.log', () => {
  const own = join(t.root, 'own', 'x.log');
  put(FILE);
  assert.equal(run(SPEC, { CCFZF_INBOX_LOG: own }).status, 0);
  assert.match(readFileSync(own, 'utf8'), /\[yesterday\] open:/);
  assert.equal(existsSync(join(t.home, 'log')), false, 'HOME/log не создан');

  const abs = join(t.root, 'abs.log');
  rmSync(join(t.vault, DIR), { recursive: true });
  put(FILE);
  assert.equal(run({ ...SPEC, once: false, log: abs }).status, 0);
  assert.match(readFileSync(abs, 'utf8'), /\[yesterday\] open:/);

  rmSync(join(t.vault, DIR), { recursive: true });
  put(FILE);
  const spec = { ...SPEC, once: false };
  delete spec.log;
  assert.equal(run(spec).status, 0);
  assert.equal(logLines().length, 1);
});

test('лог не пишется - сессия всё равно открывается, предупреждение на stderr', () => {
  put(FILE);
  writeFileSync(join(t.root, 'file'), 'x');
  const r = run(SPEC, { CCFZF_INBOX_LOG: join(t.root, 'file', 'x.log') });
  assert.equal(r.status, 0);
  assert.ok(called());
  assert.match(r.stderr, /cannot write the log/);
});

test('claude не запускается - код 1, файл уже в processed/ (повтор откроет оттуда при once false)', () => {
  put(FILE);
  const r = run({ ...SPEC, once: false }, { CLAUDE_BIN: join(t.root, 'no-such-claude') });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cannot start/);
  assert.equal(has(`${DIR}/processed/2026-12-05.md`), true);
});

test('имя файла с кириллицей и пробелом, свои каталоги processedDir/duplicatesDir', () => {
  const file = `${DIR}/Письмо 1.md`;
  put(file);
  const spec = { ...SPEC, file, once: true, processedDir: 'done', duplicatesDir: 'dups', name: 'почта-1', canonicalName: null };
  assert.equal(run(spec).status, 0);
  assert.deepEqual(ls(`${DIR}/done`), ['Письмо 1.md']);
  assert.deepEqual(called().slice(1), ['-n', 'почта-1', `/yesterday-analyze @${DIR}/done/Письмо 1.md`]);
  put(file);
  assert.equal(run(spec).status, 0);
  assert.equal(ls(`${DIR}/dups`).length, 1);
});

// ---- Enter в терминале и коллизия имени дубля: через вызов функции с подставными зависимостями

async function inVault(argv, deps) {
  const cwd = process.cwd();
  process.chdir(t.vault);
  try {
    return await inboxOpen(argv, t.env, { usage: 'USAGE', deps });
  } finally { process.chdir(cwd); }
}
const argvOf = (spec) => ['open', '--spec', b64(spec)];

test('Enter: в терминале на отказе (1) и на отсутствии файла (2) окно ждёт, на успехе и дубле - нет', async () => {
  let held = 0;
  const base = { tty: true, hold: async () => { held++; }, spawn: () => ({ code: 0 }), liveNames: () => new Set() };
  assert.equal(await inVault(argvOf({ ...SPEC, v: 3 }), base), 1);
  assert.equal(held, 1);
  assert.equal(await inVault(argvOf(SPEC), base), 2);
  assert.equal(held, 2);
  put(FILE);
  assert.equal(await inVault(argvOf(SPEC), base), 0);
  put(FILE);
  assert.equal(await inVault(argvOf(SPEC), base), 0, 'дубль');
  assert.equal(held, 2);
  held = 0;
  assert.equal(await inVault(argvOf({ ...SPEC, v: 3 }), { ...base, tty: false }), 1);
  assert.equal(await inVault(argvOf(SPEC), { ...base, tty: false, liveNames: () => new Set() }), 0);
  assert.equal(held, 0, 'без терминала не ждёт');
});

test('живая сессия: подставная проверка liveNames решает дубль', async () => {
  put(FILE);
  let spawned = false;
  const deps = { tty: false, spawn: () => { spawned = true; return { code: 0 }; }, liveNames: () => new Set(['yesterday-2026-12-05']) };
  assert.equal(await inVault(argvOf(SPEC), deps), 0);
  assert.equal(spawned, false);
  assert.equal(ls(`${DIR}/duplicates`).length, 1);
});

test('два дубля в одну секунду не затирают друг друга', async () => {
  const fixed = new Date(2026, 11, 6, 7, 0, 0);
  const deps = { tty: false, spawn: () => ({ code: 0 }), liveNames: () => new Set(), now: () => fixed };
  put(`${DIR}/processed/2026-12-05.md`);
  for (const text of ['one\n', 'two\n']) {
    put(FILE, text);
    assert.equal(await inVault(argvOf(SPEC), deps), 0);
  }
  assert.deepEqual(ls(`${DIR}/duplicates`), ['2026-12-05.20261206-070000-2.md', '2026-12-05.20261206-070000.md']);
  assert.equal(readFileSync(join(t.vault, DIR, 'duplicates', '2026-12-05.20261206-070000.md'), 'utf8'), 'one\n');
  assert.match(readFileSync(join(t.home, 'log', 'inbox.log'), 'utf8'), /^2026-12-06 07:00:00 \[yesterday\] duplicate/);
});

// ---- ревью codex: гонки, симлинки, ошибки доступа, claude из ~/.local/bin

test('moveNoReplace: назначение занято - exists и источник цел; источника нет - gone; иначе moved', () => {
  put('a/src.md', 'new\n');
  put('a/dest.md', 'old\n');
  assert.equal(moveNoReplace(join(t.vault, 'a/src.md'), join(t.vault, 'a/dest.md')), 'exists');
  assert.equal(readFileSync(join(t.vault, 'a/dest.md'), 'utf8'), 'old\n', 'архив не затёрт');
  assert.equal(has('a/src.md'), true);
  assert.equal(moveNoReplace(join(t.vault, 'a/nope.md'), join(t.vault, 'a/other.md')), 'gone');
  assert.equal(moveNoReplace(join(t.vault, 'a/src.md'), join(t.vault, 'a/free.md')), 'moved');
  assert.equal(has('a/src.md'), false);
  assert.equal(readFileSync(join(t.vault, 'a/free.md'), 'utf8'), 'new\n');
});

test('once: processed/<name> появился между проверкой и переносом - дубль, архив цел', async () => {
  put(FILE, 'second\n');
  // Проверка dest видит пусто; перед переносом «параллельный запуск» кладёт архив: имитируем в liveNames,
  // который вызывается между проверкой и переносом.
  const deps = {
    tty: false, spawn: () => { throw new Error('claude не должен запускаться'); },
    liveNames: () => { put(`${DIR}/processed/2026-12-05.md`, 'first\n'); return new Set(); },
  };
  assert.equal(await inVault(argvOf(SPEC), deps), 0);
  assert.equal(readFileSync(join(t.vault, DIR, 'processed', '2026-12-05.md'), 'utf8'), 'first\n');
  assert.equal(ls(`${DIR}/duplicates`).length, 1);
  assert.equal(has(FILE), false);
});

test('once: файл взял параллельный запуск - skip, выход 0, сессии нет', async () => {
  put(FILE);
  const deps = {
    tty: false, spawn: () => { throw new Error('claude не должен запускаться'); },
    liveNames: () => { rmSync(join(t.vault, FILE)); put(`${DIR}/processed/2026-12-05.md`); return new Set(); },
  };
  assert.equal(await inVault(argvOf(SPEC), deps), 0);
  assert.match(logLines().at(-1), /skip: .* was taken by a parallel run/);
});

test('once: файл исчез, а в processed/ не появился - это потеря: код 2, а не параллельный запуск', async () => {
  put(FILE);
  const deps = {
    tty: false, spawn: () => { throw new Error('claude не должен запускаться'); },
    liveNames: () => { rmSync(join(t.vault, FILE)); return new Set(); },
  };
  assert.equal(await inVault(argvOf(SPEC), deps), 2);
  assert.match(logLines().at(-1), /missing: /);
});

test('симлинк на месте файла или архива, каталог вместо файла - отказ 1, ничего не перенесено', () => {
  mkdirSync(join(t.vault, 'elsewhere'));
  writeFileSync(join(t.vault, 'elsewhere', 'real.md'), 'x\n');
  symlinkSync('../../elsewhere/real.md', join(t.vault, FILE));
  const r = run(SPEC);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not a regular file/);
  assert.equal(called(), null);
  assert.equal(has(`${DIR}/processed`), false, 'ничего не создано');
  rmSync(join(t.vault, FILE));
  mkdirSync(join(t.vault, DIR, 'processed'));
  symlinkSync('../../../elsewhere/real.md', join(t.vault, DIR, 'processed', '2026-12-05.md'));
  const r2 = run({ ...SPEC, once: false });
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /not a regular file/);
});

test('ошибка доступа - не «файла нет»: код 1, а не 2', { skip: process.getuid?.() === 0 }, () => {
  put(FILE);
  chmodSync(join(t.vault, DIR), 0o000);
  try {
    const r = run(SPEC);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /cannot look at/);
    assert.equal(called(), null);
  } finally { chmodSync(join(t.vault, DIR), 0o755); }
});

test('без CLAUDE_BIN claude берётся из ~/.local/bin, и им же ищутся живые сессии', () => {
  mkdirSync(join(t.home, '.local', 'bin'), { recursive: true });
  const own = join(t.home, '.local', 'bin', 'claude');
  writeFileSync(own, readFileSync(t.env.CLAUDE_BIN));
  chmodSync(own, 0o755);
  const env = { ...t.env };
  delete env.CLAUDE_BIN;
  agents([{ name: 'yesterday-2026-12-05', pid: 9 }]);
  put(FILE);
  const go = () => spawnSync(process.execPath, [CLI, 'inbox', 'open', '--spec', b64(SPEC)], { cwd: t.vault, encoding: 'utf8', env, input: '' });
  assert.equal(go().status, 0);
  assert.equal(called(), null, 'живую сессию нашёл тем же claude');
  assert.equal(ls(`${DIR}/duplicates`).length, 1);
  agents([]);
  rmSync(join(t.vault, DIR, 'processed'), { recursive: true, force: true });
  put(FILE);
  assert.equal(go().status, 0);
  assert.deepEqual(called().slice(1, 3), ['-n', 'yesterday-2026-12-05']);
});

test('moveNoReplace: нет каталога назначения - ошибка, а не gone; родитель файла - не каталог - код 1', () => {
  put('b/src.md');
  assert.throws(() => moveNoReplace(join(t.vault, 'b/src.md'), join(t.vault, 'b/nodir/dest.md')), { code: 'ENOENT' });
  assert.equal(has('b/src.md'), true, 'источник цел');
  rmSync(join(t.vault, DIR), { recursive: true });
  writeFileSync(join(t.vault, DIR), 'not a directory');
  const r = run(SPEC);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /cannot look at/);
});

test('retry: файла нет в корне, есть в processed/ - выход 0 без сессии даже при once false; файл в корне - обычный запуск; нигде - 2', () => {
  put(`${DIR}/processed/2026-12-05.md`);
  const skip = run({ ...SPEC, once: false, retry: true });
  assert.equal(skip.status, 0, skip.stderr);
  assert.equal(called(), null);
  assert.match(skip.stdout, /retry: no new session/);
  assert.match(logLines().at(-1), /\[yesterday\] retry skipped: .* already processed .*no new session$/);
  rmSync(join(t.vault, DIR, 'processed'), { recursive: true });
  assert.equal(run({ ...SPEC, once: false, retry: true }).status, 2);
  put(FILE);
  assert.equal(run({ ...SPEC, once: false, retry: true }).status, 0);
  assert.ok(called(), 'файл в корне открывается как обычно');
});
