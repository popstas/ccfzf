// claude-wt review: разовое ревью ветки через codex exec --sandbox read-only. Настоящего codex нет:
// подставной бинарь в PATH (fixtures/fake-codex.mjs) печатает фикстуру и пишет, что получил.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, symlinkSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_TMP } from './tmp.mjs';
import { CLI } from './helpers.mjs';
import { parseFindings } from '../../cli/lib/commands/review.mjs';
import { writeRollout } from './codex-fixtures.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE = join(HERE, 'fixtures', 'fake-codex.mjs');
const GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

let root; let repo; let fakeBin; let gitOnlyBin; let usageBin; let n = 0;

// git фикстур - без GIT_* вызывающего (тесты из git-хука унаследовали бы GIT_DIR/GIT_INDEX_FILE и писали бы
// в чужой checkout) и со своим HOME.
const gitEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
});
const git = (...args) => execFileSync(GIT, args, { cwd: repo, encoding: 'utf8', env: gitEnv() });

before(() => {
  root = mkdtempSync(join(TEST_TMP, 'claude-wt-review-'));
  repo = join(root, 'repo');
  mkdirSync(repo);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  // Ветка по умолчанию origin: refs/remotes/origin/main и origin/HEAD на неё.
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git('tag', 'base-tag');
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n');
  git('commit', '-q', '-am', 'change');
  // PATH теста: только git (и подставной codex там, где он нужен).
  gitOnlyBin = join(root, 'bin-git');
  mkdirSync(gitOnlyBin);
  symlinkSync(GIT, join(gitOnlyBin, 'git'));
  fakeBin = join(root, 'bin-fake');
  mkdirSync(fakeBin);
  symlinkSync(GIT, join(fakeBin, 'git'));
  writeFileSync(join(fakeBin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(join(fakeBin, 'codex'), 0o755);
  // Подставной llm-usage (квота codex) - первым в PATH любого запуска: настоящий ходит в сеть.
  usageBin = join(root, 'bin-usage');
  mkdirSync(usageBin);
  writeFileSync(join(usageBin, 'llm-usage'), `#!/bin/sh
echo "$*" >> "$FAKE_USAGE_LOG"
[ -n "$FAKE_USAGE_SLEEP" ] && exec /bin/sleep "$FAKE_USAGE_SLEEP"
[ -n "$FAKE_USAGE_STDERR" ] && echo "$FAKE_USAGE_STDERR" >&2
printf '%s\\n' "$FAKE_USAGE_STDOUT"
exit "\${FAKE_USAGE_EXIT:-0}"
`);
  chmodSync(join(usageBin, 'llm-usage'), 0o755);
});
after(() => rmSync(root, { recursive: true, force: true }));

// Запуск CLI из репозитория; stdin CLI остаётся открытым каналом: унаследуй его codex,
// чтение повисло бы до таймаута.
// usage - ответ llm-usage (объект или строка как есть), по умолчанию квоты вдоволь; null - команды нет в PATH.
function review(args, { stdout, stderr, exit, sleep, env = {}, path, cwd = repo, usage = quota(80, 80) } = {}) {
  const k = ++n;
  const log = join(root, `log-${k}.json`);
  const tmp = join(root, `tmp-${k}`);
  mkdirSync(tmp);
  const usageLog = join(root, `usage-${k}.log`);
  const bin = path ?? fakeBin;
  const fenv = {
    PATH: usage === null ? bin : `${usageBin}:${bin}`, HOME: root, LANG: 'C.UTF-8', TMPDIR: tmp, FAKE_CODEX_LOG: log,
    FAKE_USAGE_LOG: usageLog, FAKE_USAGE_STDOUT: typeof usage === 'string' ? usage : JSON.stringify(usage), ...env,
  };
  if (stdout !== undefined) {
    const f = join(root, `out-${k}.txt`);
    writeFileSync(f, stdout);
    fenv.FAKE_CODEX_STDOUT = f;
  }
  if (stderr !== undefined) fenv.FAKE_CODEX_STDERR = stderr;
  if (exit !== undefined) fenv.FAKE_CODEX_EXIT = String(exit);
  if (sleep !== undefined) fenv.FAKE_CODEX_SLEEP = String(sleep);
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, 'review', ...args], { cwd, env: fenv });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const kill = setTimeout(() => p.kill('SIGKILL'), 20000);
    p.on('close', (status) => {
      clearTimeout(kill);
      let json = null;
      try { json = JSON.parse(out); } catch { /* не JSON */ }
      const got = existsSync(log) ? JSON.parse(readFileSync(log, 'utf8')) : null;
      const usageCalls = existsSync(usageLog) ? readFileSync(usageLog, 'utf8').split('\n').filter(Boolean) : [];
      resolve({ status, stdout: out, stderr: err, json, got, usageCalls });
    });
  });
}

const promptOf = (got) => got.argv[got.argv.length - 1];

const CLEAN = 'Looked at the diff and the tests.\n\nNO ISSUES FOUND\n';
const MINOR = 'MINOR: docs/x.md:12 - typo in the heading; fix: "Exit codes"\n';
const BLOCKING = [
  'CRITICAL: cli/lib/commands/deploy.mjs:238 - lock released before ssh; fix: recheck under the lock',
  'MAJOR: cli/claude-wt.mjs:304 - argument errors bypass JSON; fix: emit one JSON line',
  'MINOR: docs/claude-wt.md:508 - says master, pc-virt:ccfzf uses main',
  '',
].join('\n');

// ---- разбор вывода

test('parseFindings: строки SEVERITY: file:line - description', () => {
  const r = parseFindings(BLOCKING);
  assert.deepEqual(r.counts, { critical: 1, major: 1, minor: 1 });
  assert.equal(r.marker, false);
  assert.deepEqual(r.findings[0], {
    severity: 'CRITICAL', file: 'cli/lib/commands/deploy.mjs', line: 238,
    description: 'lock released before ssh; fix: recheck under the lock',
  });
  assert.equal(r.findings[2].file, 'docs/claude-wt.md');
});

test('parseFindings: тег без file:line тоже находка (file и line - null), маркер в прозе - не маркер', () => {
  const r = parseFindings('Summary.\n- **MAJOR**: `cli/a.mjs:10-14` — races with the writer\nMAJOR: the whole design is off\nAll tests passed. NO ISSUES FOUND in docs.\n');
  assert.equal(r.counts.major, 2);
  assert.equal(r.marker, false);
  assert.deepEqual(r.findings[0], { severity: 'MAJOR', file: 'cli/a.mjs', line: 10, description: 'races with the writer' });
  assert.deepEqual(r.findings[1], { severity: 'MAJOR', file: null, line: null, description: 'the whole design is off' });
});

test('parseFindings: слово тега внутри прозы - не находка', () => {
  const r = parseFindings('There is nothing CRITICAL here.\nNO ISSUES FOUND\n');
  assert.deepEqual(r.counts, { critical: 0, major: 0, minor: 0 });
  assert.equal(r.marker, true);
});

test('parseFindings: настоящий вывод codex по #86 (пустые строки между находками, обратные кавычки)', () => {
  const r = parseFindings(readFileSync(join(HERE, 'fixtures', 'review-pr86.txt'), 'utf8'));
  assert.deepEqual(r.counts, { critical: 2, major: 4, minor: 1 });
  assert.equal(r.marker, false);
  assert.ok(r.findings.every((f) => f.file && Number.isInteger(f.line)), JSON.stringify(r.findings));
  assert.equal(r.findings[5].file, 'cli/claude-wt.mjs');
  assert.match(r.findings[0].description, /Fix: /);
});

test('parseFindings: маркер - отдельной строкой, разметка вокруг и точка в конце допустимы', () => {
  for (const t of ['NO ISSUES FOUND', '  NO ISSUES FOUND.  ', '**NO ISSUES FOUND**', '`NO ISSUES FOUND.`', '**NO ISSUES FOUND**.', '**NO ISSUES FOUND.**']) {
    assert.equal(parseFindings(`Checked.\n${t}\n`).marker, true, t);
  }
  for (const t of ['I could not complete the review or report NO ISSUES FOUND', 'NO ISSUES FOUND yet, the review stopped']) {
    assert.equal(parseFindings(`${t}\n`).marker, false, t);
  }
});

test('parseFindings: путь с пробелом сохраняет file:line, «слово:число» в прозе - не путь', () => {
  const r = parseFindings('MINOR: docs/my notes.md:7 - typo\nMINOR: `My Docs/a b.txt:3` — stale\nMAJOR: the retry at step:3 fails twice\n');
  assert.deepEqual(r.findings[0], { severity: 'MINOR', file: 'docs/my notes.md', line: 7, description: 'typo' });
  assert.deepEqual(r.findings[1], { severity: 'MINOR', file: 'My Docs/a b.txt', line: 3, description: 'stale' });
  assert.deepEqual(r.findings[2], { severity: 'MAJOR', file: null, line: null, description: 'the retry at step:3 fails twice' });
});

// ---- коды выхода

test('чисто: NO ISSUES FOUND - exit 0, находки в stdout как есть', async () => {
  const r = await review([], { stdout: CLEAN });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, CLEAN);
});

test('--json: одна строка verdict/counts/findings/stderrFile/seconds', async () => {
  const r = await review(['--json'], { stdout: CLEAN });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().split('\n').length, 1);
  assert.equal(r.json.verdict, 'clean');
  assert.deepEqual(r.json.counts, { critical: 0, major: 0, minor: 0 });
  assert.deepEqual(r.json.findings, []);
  assert.equal(typeof r.json.seconds, 'number');
  assert.ok(existsSync(r.json.stderrFile), r.json.stderrFile);
});

test('только MINOR - exit 0', async () => {
  const r = await review(['--json'], { stdout: MINOR });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.verdict, 'clean');
  assert.equal(r.json.counts.minor, 1);
  assert.equal(r.json.findings[0].line, 12);
});

test('CRITICAL/MAJOR - exit 1, verdict issues', async () => {
  const r = await review(['--json'], { stdout: BLOCKING });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.json.verdict, 'issues');
  assert.deepEqual(r.json.counts, { critical: 1, major: 1, minor: 1 });
  assert.equal(r.json.findings.length, 3);
});

test('CRITICAL/MAJOR без --json: stdout - вывод codex как есть, exit 1', async () => {
  const r = await review([], { stdout: BLOCKING });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, BLOCKING);
});

test('маркер вместе с MAJOR - exit 1, находки главнее', async () => {
  const r = await review(['--json'], { stdout: `MAJOR: a.txt:2 - wrong line\nNO ISSUES FOUND\n` });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.json.verdict, 'issues');
});

test('пустой stdout - сбой ревьюера, exit 2', async () => {
  const r = await review(['--json'], { stdout: '  \n' });
  assert.equal(r.status, 2);
  assert.equal(r.json.verdict, 'error');
  assert.match(r.json.error, /empty/);
});

test('мусор без тегов и без маркера - exit 2, сырой вывод виден', async () => {
  const r = await review([], { stdout: 'I could not finish the review.\n' });
  assert.equal(r.status, 2);
  assert.match(r.stdout, /could not finish/);
  assert.match(r.stderr, /neither findings nor NO ISSUES FOUND/);
});

test('ненулевой выход codex - exit 2, даже с находками в stdout', async () => {
  const r = await review(['--json'], { stdout: BLOCKING, exit: 3 });
  assert.equal(r.status, 2);
  assert.equal(r.json.verdict, 'error');
  assert.match(r.json.error, /exited with 3/);
});

test('codex нет в PATH - exit 127, verdict not-found', async () => {
  const r = await review(['--json'], { path: gitOnlyBin });
  assert.equal(r.status, 127, r.stderr);
  assert.equal(r.json.verdict, 'not-found');
  assert.match(r.stderr, /codex not found/);
});

test('таймаут - codex убит, exit 2', async () => {
  const t0 = Date.now();
  const r = await review(['--json', '--timeout', '0.05'], { stdout: CLEAN, sleep: 30 });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.json.verdict, 'error');
  assert.match(r.json.error, /timeout/);
  assert.ok(Date.now() - t0 < 15000);
  assert.throws(() => process.kill(r.got.pid, 0), { code: 'ESRCH' }, 'codex ещё жив');
});

// ---- грабли запуска

test('stdin codex - /dev/null, а не унаследованный канал', async () => {
  const r = await review([], { stdout: CLEAN });
  assert.equal(r.status, 0, r.stderr);
  if (process.platform === 'linux') assert.equal(r.got.stdinPath, '/dev/null');
  assert.equal(r.got.stdin, '');
});

test('промпт - одним аргументом после --, $ и обратные кавычки не раскрываются', async () => {
  const p = join(root, 'my-prompt.md');
  const text = '-starts with a dash\n$HOME `id` $(echo pwned) "quotes" \'single\'\n';
  writeFileSync(p, text);
  const r = await review(['--prompt-file', p], { stdout: CLEAN });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(promptOf(r.got), text);
  assert.equal(r.got.argv[r.got.argv.length - 2], '--');
});

test('аргументы codex: exec --sandbox read-only, модель, effort; без stream_idle_timeout_ms (codex 0.172 его не знает)', async () => {
  const r = await review([], { stdout: CLEAN });
  const a = r.got.argv;
  assert.deepEqual(a.slice(0, 3), ['exec', '--sandbox', 'read-only']);
  const pairs = a.map((x, i) => `${x} ${a[i + 1]}`);
  assert.ok(pairs.includes('-m gpt-6.2-sol'), a.join(' '));
  assert.ok(pairs.includes('-c model_reasoning_effort=high'), a.join(' '));
  assert.ok(!a.some((x) => x.includes('stream_idle_timeout_ms')), a.join(' '));
  assert.equal(r.got.cwd, repo);
});

test('модель и effort: env CODEX_MODEL/CODEX_EFFORT, флаг главнее env', async () => {
  const e = await review([], { stdout: CLEAN, env: { CODEX_MODEL: 'env-model', CODEX_EFFORT: 'medium' } });
  assert.ok(e.got.argv.join(' ').includes('-m env-model'));
  assert.ok(e.got.argv.join(' ').includes('model_reasoning_effort=medium'));
  const f = await review(['--model', 'flag-model', '--effort', 'xhigh'], { stdout: CLEAN, env: { CODEX_MODEL: 'env-model', CODEX_EFFORT: 'medium' } });
  assert.ok(f.got.argv.join(' ').includes('-m flag-model'));
  assert.ok(f.got.argv.join(' ').includes('model_reasoning_effort=xhigh'));
});

test('stderr codex - в отдельный файл и не в разбор', async () => {
  const r = await review(['--json'], { stdout: CLEAN, stderr: 'user\nCRITICAL: echo of the prompt:1 - x\nMAJOR: y\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.json.counts, { critical: 0, major: 0, minor: 0 });
  assert.match(readFileSync(r.json.stderrFile, 'utf8'), /CRITICAL: echo of the prompt/);
});

test('метки шины не уходят в codex exec: ревьюер не встаёт в шину под чужим именем', async () => {
  const r = await review([], {
    stdout: CLEAN,
    env: { CLAUDE_WT_AGENT: 'codex', CLAUDE_WT_AGENT_NAME: 'x-codex', CLAUDE_WT_SPAWN_ID: 'id', CLAUDE_WT_AGENT_FLAGS: '[]' },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.got.env, { CLAUDE_WT_AGENT: null, CLAUDE_WT_AGENT_NAME: null, CLAUDE_WT_SPAWN_ID: null, CLAUDE_WT_AGENT_FLAGS: null });
});

// ---- промпт по умолчанию и база

test('промпт по умолчанию: AGENTS.md и docs/adr/, diff от ветки по умолчанию origin, формат и маркер', async () => {
  const r = await review([], { stdout: CLEAN });
  const p = promptOf(r.got);
  assert.match(p, /AGENTS\.md/);
  assert.match(p, /docs\/adr\//);
  assert.ok(p.includes(`git diff ${git('rev-parse', 'origin/main').trim()}...${git('rev-parse', 'HEAD').trim()}`), p);
  assert.match(p, /SEVERITY: file:line - description/);
  assert.match(p, /NO ISSUES FOUND/);
  assert.match(p, /fix/i);
  assert.match(p, /tests/i);
});

test('--base: diff от неё; несуществующая база - exit 2 до запуска codex', async () => {
  const r = await review(['--base', 'base-tag'], { stdout: CLEAN });
  assert.ok(promptOf(r.got).includes(`git diff ${git('rev-parse', 'base-tag').trim()}...${git('rev-parse', 'HEAD').trim()}`));
  const bad = await review(['--json', '--base', 'no-such-ref'], { stdout: CLEAN });
  assert.equal(bad.status, 2);
  assert.equal(bad.got, null, 'codex не запускался');
  assert.match(bad.json.error, /no-such-ref/);
});

test('--context-file: абсолютный путь в промпте с просьбой прочитать до оценки', async () => {
  writeFileSync(join(repo, 'intent.md'), 'PR description');
  let r;
  try { r = await review(['--context-file', 'intent.md'], { stdout: CLEAN }); } finally { rmSync(join(repo, 'intent.md')); }
  assert.equal(r.status, 0, r.stderr);
  assert.ok(promptOf(r.got).includes(join(repo, 'intent.md')));
  const missing = await review(['--context-file', 'nope.md'], { stdout: CLEAN });
  assert.equal(missing.status, 2);
  assert.equal(missing.got, null);
});

test('ошибки аргументов - exit 2 (1 значит «есть находки»), с --json одной строкой', async () => {
  for (const args of [['--json', '--bogus'], ['--json', '--timeout', '0'], ['--json', '--model'], ['--json', 'extra']]) {
    const r = await review(args, { stdout: CLEAN });
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.equal(r.json?.verdict, 'error', args.join(' '));
    assert.equal(r.got, null);
  }
});

test('вне git-репозитория - exit 2, codex не запускался', async () => {
  const r = await review(['--json'], { stdout: CLEAN, cwd: root });
  assert.equal(r.status, 2);
  assert.equal(r.got, null);
});

test('review --help - справка, exit 0', async () => {
  const r = await review(['--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /review \[--base <ref>\]/);
});

test('нет изменений между базой и HEAD - exit 2, codex не запускался', async () => {
  const r = await review(['--json', '--base', 'HEAD'], { stdout: CLEAN });
  assert.equal(r.status, 2);
  assert.equal(r.got, null);
  assert.match(r.json.error, /nothing to review/);
});

test('--prompt-file вместе с --context-file - exit 2: путь к намерению - в своём промпте', async () => {
  const p = join(root, 'p2.md');
  writeFileSync(p, 'review it');
  writeFileSync(join(root, 'ctx.md'), 'intent');
  const r = await review(['--json', '--prompt-file', p, '--context-file', join(root, 'ctx.md')], { stdout: CLEAN });
  assert.equal(r.status, 2);
  assert.equal(r.got, null);
});

test('маркер в прозе без тегов - сбой ревьюера, exit 2, а не «чисто»', async () => {
  const r = await review(['--json'], { stdout: 'I could not complete the review or report NO ISSUES FOUND\n' });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.json.verdict, 'error');
});

test('база в промпте - полным SHA: `$` и скобки в имени ref не попадают в шелл-команду codex', async () => {
  const name = 'b$(id)`id`$HOME';
  git('branch', name, 'base-tag');
  const r = await review(['--json', '--base', name], { stdout: CLEAN });
  assert.equal(r.status, 0, r.stderr);
  const p = promptOf(r.got);
  assert.ok(!p.includes('$(id)') && !p.includes('$HOME'), p);
  assert.ok(p.includes(`git diff ${git('rev-parse', 'base-tag').trim()}...${git('rev-parse', 'HEAD').trim()}`), p);
  assert.equal(r.json.base, name);
  assert.equal(r.json.baseSha, git('rev-parse', 'base-tag').trim());
});

test('git diff не смог (нет merge base) - exit 2 с диагностикой git, codex не запускался', async () => {
  const tree = git('rev-parse', 'HEAD^{tree}').trim();
  const orphan = git('commit-tree', tree, '-m', 'unrelated').trim();
  git('tag', 'orphan-tag', orphan);
  const r = await review(['--json', '--base', 'orphan-tag'], { stdout: CLEAN });
  assert.equal(r.status, 2);
  assert.equal(r.got, null);
  assert.match(r.json.error, /git diff orphan-tag\.\.\.HEAD failed \(128\): .*merge base/);
});

test('незакоммиченные правки - строка в промпте и предупреждение', async () => {
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\ndirty\n');
  try {
    const r = await review([], { stdout: CLEAN });
    assert.equal(r.status, 0, r.stderr);
    assert.match(promptOf(r.got), /uncommitted changes or untracked files: they are not part of the change under review/);
    assert.match(r.stderr, /uncommitted changes and untracked files are not reviewed/);
  } finally { git('checkout', '--', 'a.txt'); }
  const clean = await review([], { stdout: CLEAN });
  assert.doesNotMatch(promptOf(clean.got), /uncommitted/);
});

test('неотслеживаемый файл - тоже грязное дерево: строка в промпте', async () => {
  writeFileSync(join(repo, 'new-module.mjs'), 'export default 1;\n');
  try {
    const r = await review([], { stdout: CLEAN });
    assert.match(promptOf(r.got), /uncommitted changes or untracked files/);
  } finally { rmSync(join(repo, 'new-module.mjs')); }
});

test('HEAD в промпте и JSON - SHA, снятый до запуска', async () => {
  const head = git('rev-parse', 'HEAD').trim();
  const r = await review(['--json'], { stdout: CLEAN });
  assert.equal(r.json.headSha, head);
  const p = promptOf(r.got);
  assert.ok(p.includes(`...${head}\``), p);
  assert.ok(p.includes(`git show ${head}:<file>`), p);
  assert.ok(!p.includes('...HEAD'), p);
});

test('--timeout выше предела таймера Node - exit 2, codex не запускался', async () => {
  const r = await review(['--json', '--timeout', '36000'], { stdout: CLEAN });
  assert.equal(r.status, 2);
  assert.equal(r.got, null);
  assert.match(r.json.error, /at most 35791 minutes/);
});

// ---- --plan: ревью плана до раздачи задач

// Репозиторий из одного коммита и без origin: ни базы, ни diff - ревью плана они не нужны.
function soloRepo() {
  const dir = join(root, `solo-${++n}`);
  mkdirSync(dir);
  const g = (...args) => execFileSync(GIT, args, { cwd: dir, encoding: 'utf8', env: gitEnv() });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  writeFileSync(join(dir, 'a.txt'), 'one\n');
  g('add', '.');
  g('commit', '-q', '-m', 'only');
  return { dir, g };
}

const PLAN = '# Plan\n\n1. Change readState() in cli/lib/state.mjs\n2. Ship it\n';

test('--plan: без origin и diff проходит, план - абсолютным путём, пункты проверки, неотслеживаемый план не грязь', async () => {
  const { dir, g } = soloRepo();
  writeFileSync(join(dir, 'plan.md'), PLAN);
  const r = await review(['--json', '--plan', 'plan.md'], { stdout: CLEAN, cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.verdict, 'clean');
  assert.equal(r.json.plan, join(dir, 'plan.md'));
  assert.equal(r.json.headSha, g('rev-parse', 'HEAD').trim());
  assert.ok(!('base' in r.json) && !('baseSha' in r.json), JSON.stringify(r.json));
  assert.deepEqual(r.json.warnings, []);
  assert.doesNotMatch(r.stderr, /uncommitted/);
  const p = promptOf(r.got);
  assert.ok(p.includes(`implementation plan at ${join(dir, 'plan.md')}`), p);
  for (const re of [/AGENTS\.md/, /docs\/adr\//, /wrong assumptions about the code/, /missing steps and dependencies/,
    /data and race risks/, /no verification/, /contradictions with AGENTS\.md/, /SEVERITY: file:line - description/,
    /NO ISSUES FOUND/, /Fix: /, /do not print NO ISSUES FOUND/]) assert.match(p, re);
  assert.doesNotMatch(p, /git diff/);
  assert.equal(r.got.cwd, dir);
  assert.deepEqual(r.got.argv.slice(0, 3), ['exec', '--sandbox', 'read-only']);
});

test('--plan: пустой diff с базой по умолчанию - не ошибка', async () => {
  const head = git('rev-parse', 'HEAD').trim();
  git('update-ref', 'refs/remotes/origin/main', head);
  const plan = join(root, 'plan-empty-diff.md');
  writeFileSync(plan, PLAN);
  try {
    const r = await review(['--json', '--plan', plan], { stdout: CLEAN });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.plan, plan);
  } finally { git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'base-tag').trim()); }
});

test('--plan: коды выхода как у ревью кода - 0 чисто или MINOR, 1 CRITICAL/MAJOR, 2 сбой ревьюера', async () => {
  const plan = join(root, 'plan-codes.md');
  writeFileSync(plan, PLAN);
  const minor = await review(['--json', '--plan', plan], { stdout: `MINOR: ${plan}:3 - vague step. Fix: name the file\n` });
  assert.equal(minor.status, 0, minor.stderr);
  assert.deepEqual(minor.json.findings[0], { severity: 'MINOR', file: plan, line: 3, description: 'vague step. Fix: name the file' });
  const blocking = await review(['--json', '--plan', plan], { stdout: BLOCKING });
  assert.equal(blocking.status, 1, blocking.stderr);
  assert.equal(blocking.json.verdict, 'issues');
  assert.deepEqual(blocking.json.counts, { critical: 1, major: 1, minor: 1 });
  const junk = await review(['--json', '--plan', plan], { stdout: 'I could not read the plan file.\n' });
  assert.equal(junk.status, 2);
  assert.equal(junk.json.verdict, 'error');
  const failed = await review(['--json', '--plan', plan], { stdout: CLEAN, exit: 3 });
  assert.equal(failed.status, 2);
});

test('--plan: нет файла, каталог, пустой план - exit 2 с ошибкой, codex не запускался', async () => {
  const empty = join(root, 'plan-blank.md');
  writeFileSync(empty, ' \n\n');
  for (const [arg, re] of [['nope-plan.md', /--plan: ENOENT/], [root, /--plan is not a file/], [empty, /--plan is empty/]]) {
    const r = await review(['--json', '--plan', arg], { stdout: CLEAN });
    assert.equal(r.status, 2, arg);
    assert.equal(r.got, null, arg);
    assert.match(r.json.error, re, arg);
  }
  if (process.getuid?.() !== 0) {
    const locked = join(root, 'plan-locked.md');
    writeFileSync(locked, PLAN);
    chmodSync(locked, 0o000);
    const r = await review(['--json', '--plan', locked], { stdout: CLEAN });
    assert.equal(r.status, 2);
    assert.equal(r.got, null);
    assert.match(r.json.error, /--plan: EACCES/);
  }
  const bare = await review(['--plan'], { stdout: CLEAN });
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /--plan needs a value/);
});

test('--plan вместе с --context-file: оба пути в промпте; нет файла намерения - exit 2', async () => {
  const plan = join(root, 'plan-ctx.md');
  const ctx = join(root, 'task-ctx.md');
  writeFileSync(plan, PLAN);
  writeFileSync(ctx, 'The task');
  const r = await review(['--plan', plan, '--context-file', ctx], { stdout: CLEAN });
  assert.equal(r.status, 0, r.stderr);
  const p = promptOf(r.got);
  assert.ok(p.includes(plan) && p.includes(`intent at ${ctx}`), p);
  const missing = await review(['--json', '--plan', plan, '--context-file', join(root, 'no-ctx.md')], { stdout: CLEAN });
  assert.equal(missing.status, 2);
  assert.equal(missing.got, null);
});

test('--plan с --prompt-file или --base - exit 2, codex не запускался', async () => {
  const plan = join(root, 'plan-flags.md');
  const own = join(root, 'own-prompt.md');
  writeFileSync(plan, PLAN);
  writeFileSync(own, 'review it');
  for (const args of [['--prompt-file', own], ['--base', 'base-tag']]) {
    const r = await review(['--json', '--plan', plan, ...args], { stdout: CLEAN });
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.got, null, args.join(' '));
    assert.match(r.json.error, /with --plan|--plan uses/, args.join(' '));
  }
});

// ---- журнал ревью (~/.ccfzf/stats/reviews.jsonl, cli/lib/review-log.mjs)

const REVIEWS = (k) => join(root, `reviews-${k}.jsonl`);
const readLog = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const headSha = () => git('rev-parse', 'HEAD').trim();
const SID = '00000000-0000-7000-8000-0000000000aa'; // id rollout из заголовка stderr фикстур
const LIMIT_STDERR = `OpenAI Codex v0.172.0\n--------\nworkdir: ${'/x'}\nsession id: ${SID}\n--------\nuser\nthe prompt\nERROR: You’ve hit your usage limit. Try again at 7:36 PM.\nERROR: You’ve hit your usage limit. Try again at 7:36 PM.\n`;
const HEADER_STDERR = (id) => `OpenAI Codex v0.172.0\n--------\nworkdir: /x\nmodel: gpt-6.2-sol\nsession id: ${id}\n--------\nuser\nthe prompt\n`;

test('журнал: чистое ревью - одна строка code 0, marker true, поля прогона', async () => {
  const file = REVIEWS('clean');
  const r = await review(['--json'], { stdout: CLEAN, env: { CCFZF_REVIEWS_LOG: file, CLAUDE_CODE_SESSION_ID: 'sess-1' } });
  assert.equal(r.status, 0);
  const rows = readLog(file);
  assert.equal(rows.length, 1);
  const l = rows[0];
  assert.equal(l.code, 0);
  assert.equal(l.reason, null);
  assert.equal(l.marker, true);
  assert.deepEqual([l.critical, l.major, l.minor], [0, 0, 0]);
  assert.equal(l.mode, 'branch');
  assert.equal(l.sessionId, 'sess-1');
  assert.equal(l.cwd, repo);
  assert.equal(l.project, 'repo');
  assert.equal(l.branch, 'main');
  assert.equal(l.base, 'origin/main');
  assert.equal(l.headSha, headSha());
  assert.equal(l.model, 'gpt-6.2-sol');
  assert.equal(l.effort, 'high');
  assert.equal(l.plan, null);
  assert.equal(l.codexSession, null);
  assert.ok(Number.isFinite(Date.parse(l.at)));
  assert.ok(l.durationMs >= 0);
  assert.equal(l.backfill, undefined);
  assert.ok(!existsSync(`${file}.tmp`));
});

test('журнал: repo - owner/repo из origin корня репо', async () => {
  const file = REVIEWS('repo');
  git('config', 'remote.origin.url', 'git@github.com:demo/app.git');
  try {
    await review(['--json'], { stdout: CLEAN, env: { CCFZF_REVIEWS_LOG: file } });
  } finally { git('config', '--unset', 'remote.origin.url'); }
  assert.equal(readLog(file)[0].repo, 'demo/app');
});

test('журнал: MAJOR - code 1 со счётчиками; только MINOR - code 0', async () => {
  const file = REVIEWS('issues');
  await review(['--json'], { stdout: BLOCKING, env: { CCFZF_REVIEWS_LOG: file } });
  await review(['--json'], { stdout: MINOR, env: { CCFZF_REVIEWS_LOG: file } });
  const [a, b] = readLog(file);
  assert.deepEqual([a.code, a.critical, a.major, a.minor, a.marker], [1, 1, 1, 1, false]);
  assert.deepEqual([b.code, b.minor, b.marker], [0, 1, false]);
});

test('журнал: лимит codex (ERROR: You’ve hit your usage limit, ненулевой выход) - code 2, reason limit', async () => {
  const file = REVIEWS('limit');
  const r = await review(['--json'], { stdout: '', stderr: LIMIT_STDERR, exit: 1, env: { CCFZF_REVIEWS_LOG: file } });
  assert.equal(r.status, 2);
  assert.equal(r.json.reason, 'limit');
  assert.match(r.json.error, /usage limit/);
  const l = readLog(file)[0];
  assert.deepEqual([l.code, l.reason, l.marker], [2, 'limit', false]);
  // Апостроф ASCII - тот же признак.
  const file2 = REVIEWS('limit2');
  await review(['--json'], { stdout: '', stderr: "ERROR: You've hit your usage limit.\n", exit: 1, env: { CCFZF_REVIEWS_LOG: file2 } });
  assert.equal(readLog(file2)[0].reason, 'limit');
});

test('журнал: лимит и при нулевом выходе с пустым stdout; без лимита в stderr - failed', async () => {
  const file = REVIEWS('limit0');
  await review(['--json'], { stdout: '', stderr: LIMIT_STDERR, exit: 0, env: { CCFZF_REVIEWS_LOG: file } });
  await review(['--json'], { stdout: '', stderr: 'boom\n', exit: 3, env: { CCFZF_REVIEWS_LOG: file } });
  await review(['--json'], { stdout: 'just prose, no findings, no marker\n', env: { CCFZF_REVIEWS_LOG: file } });
  assert.deepEqual(readLog(file).map((l) => [l.code, l.reason]), [[2, 'limit'], [2, 'failed'], [2, 'failed']]);
});

test('журнал: строка про лимит не делает лимитом ни вердикт, ни сбой, если она не в хвосте stderr', async () => {
  const file = REVIEWS('nolimit');
  // Вердикт 0 при ERROR-строке в stderr: лимит - только путь сбоя.
  await review(['--json'], { stdout: CLEAN, stderr: LIMIT_STDERR, env: { CCFZF_REVIEWS_LOG: file } });
  // Эхо промпта с такой строкой далеко от конца stderr и ненулевой выход - сбой, не лимит.
  const far = `ERROR: You’ve hit your usage limit\n${'x'.repeat(6000)}\nsomething else\n`;
  await review(['--json'], { stdout: '', stderr: far, exit: 1, env: { CCFZF_REVIEWS_LOG: file } });
  // Строка не с начала строки - не признак.
  await review(['--json'], { stdout: '', stderr: 'log: ERROR: You’ve hit your usage limit\n', exit: 1, env: { CCFZF_REVIEWS_LOG: file } });
  assert.deepEqual(readLog(file).map((l) => [l.code, l.reason]), [[0, null], [2, 'failed'], [2, 'failed']]);
});

test('журнал: таймаут - code 2, reason timeout', async () => {
  const file = REVIEWS('timeout');
  const r = await review(['--json', '--timeout', '0.05'], { stdout: CLEAN, sleep: 30, env: { CCFZF_REVIEWS_LOG: file } });
  assert.equal(r.status, 2);
  assert.equal(r.json.reason, 'timeout');
  const l = readLog(file)[0];
  assert.deepEqual([l.code, l.reason], [2, 'timeout']);
  assert.ok(l.durationMs >= 1000, `${l.durationMs}`);
});

test('журнал: пустой diff - code 2, reason empty-diff, codex не запускался', async () => {
  const file = REVIEWS('empty');
  const r = await review(['--json', '--base', 'HEAD'], { stdout: CLEAN, env: { CCFZF_REVIEWS_LOG: file } });
  assert.equal(r.status, 2);
  assert.equal(r.got, null);
  assert.equal(r.json.reason, 'empty-diff');
  const l = readLog(file)[0];
  assert.deepEqual([l.code, l.reason, l.durationMs, l.marker], [2, 'empty-diff', 0, false]);
  assert.equal(l.headSha, headSha());
  assert.equal(l.base, 'HEAD');
});

test('журнал: нет codex - code 127, reason not-found', async () => {
  const file = REVIEWS('nf');
  const r = await review(['--json'], { path: gitOnlyBin, env: { CCFZF_REVIEWS_LOG: file } });
  assert.equal(r.status, 127);
  const l = readLog(file)[0];
  assert.deepEqual([l.code, l.reason], [127, 'not-found']);
});

test('журнал: ошибка аргументов и сбои до запуска codex - строки нет', async () => {
  const file = REVIEWS('noargs');
  for (const args of [['--json', '--timeout', '0'], ['--json', '--bogus'], ['--json', '--base', 'нет-такой-ветки'], ['--json', '--plan', join(root, 'нет.md')]]) {
    const r = await review(args, { stdout: CLEAN, env: { CCFZF_REVIEWS_LOG: file } });
    assert.equal(r.status, 2, args.join(' '));
  }
  const elsewhere = mkdtempSync(join(root, 'nogit-'));
  const r = await review(['--json'], { stdout: CLEAN, cwd: elsewhere, env: { CCFZF_REVIEWS_LOG: file } });
  assert.equal(r.status, 2);
  assert.equal(existsSync(file), false);
});

test('журнал: --plan - mode plan, plan - путь, base null', async () => {
  const file = REVIEWS('plan');
  const plan = join(root, 'plan-for-log.md');
  writeFileSync(plan, '# Plan\n\n1. Ship it\n');
  const r = await review(['--json', '--plan', plan], { stdout: CLEAN, env: { CCFZF_REVIEWS_LOG: file } });
  assert.equal(r.status, 0);
  const l = readLog(file)[0];
  assert.deepEqual([l.mode, l.plan, l.base, l.code], ['plan', plan, null, 0]);
});

test('журнал: codexSession - из session id заголовка stderr, если rollout с таким session_meta.id есть', async () => {
  const file = REVIEWS('session');
  const home = mkdtempSync(join(root, 'home-'));
  writeRollout(join(home, '.codex', 'sessions'), { id: SID, start: new Date().toISOString(), cwd: repo });
  await review(['--json'], { stdout: CLEAN, stderr: HEADER_STDERR(SID), env: { CCFZF_REVIEWS_LOG: file, HOME: home } });
  assert.equal(readLog(file)[0].codexSession, SID);
});

test('журнал: codexSession null - rollout ревью ещё нет, а чужой codex exec в том же репо не связывается', async () => {
  const file = REVIEWS('session-null');
  const home = mkdtempSync(join(root, 'home-'));
  // Единственный чужой rollout в окне прогона, тот же cwd - по cwd и времени он нашёлся бы; по session id - нет.
  writeRollout(join(home, '.codex', 'sessions'), { id: '00000000-0000-7000-8000-0000000000bb', start: new Date().toISOString(), cwd: repo });
  await review(['--json'], { stdout: CLEAN, stderr: HEADER_STDERR(SID), env: { CCFZF_REVIEWS_LOG: file, HOME: home } });
  await review(['--json'], { stdout: CLEAN, env: { CCFZF_REVIEWS_LOG: file, HOME: home } });
  assert.deepEqual(readLog(file).map((l) => l.codexSession), [null, null]);
});

test('журнал: session id только в теле stderr (эхо файла), не в заголовке - не берётся', async () => {
  const file = REVIEWS('session-echo');
  const home = mkdtempSync(join(root, 'home-'));
  writeRollout(join(home, '.codex', 'sessions'), { id: SID, start: new Date().toISOString(), cwd: repo });
  await review(['--json'], { stdout: CLEAN, stderr: `no header here\nuser\nsession id: ${SID}\n`, env: { CCFZF_REVIEWS_LOG: file, HOME: home } });
  assert.equal(readLog(file)[0].codexSession, null);
});

test('журнал: CODEX_HOME переопределяет каталог rollout', async () => {
  const file = REVIEWS('codex-home');
  const ch = mkdtempSync(join(root, 'codex-home-'));
  writeRollout(join(ch, 'sessions'), { id: SID, start: new Date().toISOString(), cwd: repo });
  await review(['--json'], { stdout: CLEAN, stderr: HEADER_STDERR(SID), env: { CCFZF_REVIEWS_LOG: file, CODEX_HOME: ch } });
  assert.equal(readLog(file)[0].codexSession, SID);
});

test('журнал: нельзя записать - код ревью тот же, в выводе предупреждение', async () => {
  const blocker = join(root, 'not-a-dir');
  writeFileSync(blocker, 'x');
  const r = await review(['--json'], { stdout: BLOCKING, env: { CCFZF_REVIEWS_LOG: join(blocker, 'reviews.jsonl') } });
  assert.equal(r.status, 1);
  assert.equal(r.json.verdict, 'issues');
  assert.match(r.json.warnings.join('\n'), /reviews journal: journal not written/);
});

test('журнал: пустой CCFZF_REVIEWS_LOG - журнал выключен, без предупреждения', async () => {
  const r = await review(['--json'], { stdout: CLEAN, env: { CCFZF_REVIEWS_LOG: '' } });
  assert.equal(r.status, 0);
  assert.deepEqual(r.json.warnings ?? [], []);
});

test('review --json: reason и marker в ответе', async () => {
  const a = await review(['--json'], { stdout: CLEAN, env: { CCFZF_REVIEWS_LOG: '' } });
  assert.equal(a.json.marker, true);
  assert.equal(a.json.reason, null);
  const b = await review(['--json'], { stdout: '', exit: 5, env: { CCFZF_REVIEWS_LOG: '' } });
  assert.equal(b.json.reason, 'failed');
});

// ---- --rejected, [REPEAT], run/rejectedGiven/repeats в журнале

const REJECTED = '# Rejected\n\n- cli/a.mjs:10 - "race in X": single writer, see ADR 0003\n- docs/b.md:3 - wording: intended\n1. third item\n';
const rejectedFile = (name, text = REJECTED) => { const f = join(root, name); writeFileSync(f, text); return f; };

test('parseFindings: [REPEAT] помечает находку и считается в repeats только у CRITICAL/MAJOR; на вердикт не влияет', () => {
  const r = parseFindings('MAJOR: a.js:1 - [REPEAT] same race, the code changed in b.js\nMINOR: b.js:2 - [REPEAT] nit again\nCRITICAL: c.js:3 - fresh one\nMAJOR: d.js:4 - [REPEAT] and another\n');
  assert.equal(r.repeats, 2);
  assert.deepEqual(r.counts, { critical: 1, major: 2, minor: 1 });
  assert.equal(r.findings[0].repeat, true);
  assert.equal(r.findings[1].repeat, true);
  assert.equal('repeat' in r.findings[2], false);
  assert.equal(parseFindings(CLEAN).repeats, 0);
});

test('--rejected: блок с файлом и тегом [REPEAT] в промпте ветки и плана; без флага блока нет', async () => {
  const f = rejectedFile('rej-1.md');
  const a = await review(['--json', '--rejected', f], { stdout: CLEAN, env: { CCFZF_REVIEWS_LOG: '' } });
  assert.equal(a.status, 0);
  assert.ok(promptOf(a.got).includes(`read ${f}`), promptOf(a.got));
  assert.match(promptOf(a.got), /already rejected some earlier findings/);
  assert.match(promptOf(a.got), /\[REPEAT\]/);
  const plan = join(root, 'plan-rej.md');
  writeFileSync(plan, '# Plan\n\n1. Ship it\n');
  const p = await review(['--json', '--plan', plan, '--rejected', f], { stdout: CLEAN, env: { CCFZF_REVIEWS_LOG: '' } });
  assert.equal(p.status, 0);
  assert.ok(promptOf(p.got).includes(`read ${f}`));
  const none = await review(['--json'], { stdout: CLEAN, env: { CCFZF_REVIEWS_LOG: '' } });
  assert.doesNotMatch(promptOf(none.got), /rejected some earlier/);
});

test('--rejected: нет файла, каталог, пустой файл, вместе с --prompt-file - exit 2, codex не запускался, строки журнала нет', async () => {
  const log = REVIEWS('rej-bad');
  const empty = rejectedFile('rej-empty.md', ' \n\n');
  const own = join(root, 'own-prompt.md');
  writeFileSync(own, 'my prompt');
  const cases = [['--rejected', join(root, 'нет.md')], ['--rejected', root], ['--rejected', empty], ['--rejected', rejectedFile('rej-2.md'), '--prompt-file', own]];
  for (const args of cases) {
    const r = await review(['--json', ...args], { stdout: CLEAN, env: { CCFZF_REVIEWS_LOG: log } });
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.got, null);
    assert.match(r.json.error, /--rejected|prompt-file/);
  }
  assert.equal(existsSync(log), false);
});

test('журнал: run, rejectedGiven, repeats - номер прогона ветки по журналу, пункты файла, повторы CRITICAL/MAJOR', async () => {
  const log = REVIEWS('run');
  const env = { CCFZF_REVIEWS_LOG: log };
  await review(['--json'], { stdout: BLOCKING, env }); // run 1, code 1
  await review(['--json'], { stdout: '', stderr: LIMIT_STDERR, exit: 1, env }); // лимит: ревью не дал, номер не двигает
  const f = rejectedFile('rej-3.md');
  await review(['--json', '--rejected', f], { stdout: 'MAJOR: a.js:1 - [REPEAT] code changed\nMAJOR: b.js:2 - new\n', env }); // run 2
  await review(['--json', '--rejected', f], { stdout: CLEAN, env }); // run 3
  const rows = readLog(log);
  assert.deepEqual(rows.map((l) => [l.code, l.run, l.rejectedGiven, l.repeats]), [[1, 1, 0, 0], [2, 2, 0, 0], [1, 2, 3, 1], [0, 3, 3, 0]]);
});

test('журнал: run для --plan - по пути плана, независимо от ветки', async () => {
  const log = REVIEWS('run-plan');
  const env = { CCFZF_REVIEWS_LOG: log };
  const p1 = join(root, 'plan-run-1.md');
  const p2 = join(root, 'plan-run-2.md');
  writeFileSync(p1, '# P1\n\n1. a\n');
  writeFileSync(p2, '# P2\n\n1. b\n');
  await review(['--json', '--plan', p1], { stdout: BLOCKING, env });
  await review(['--json', '--plan', p1], { stdout: CLEAN, env });
  await review(['--json', '--plan', p2], { stdout: CLEAN, env });
  await review(['--json'], { stdout: CLEAN, env }); // ветка main - свой счёт
  assert.deepEqual(readLog(log).map((l) => [l.mode, l.run]), [['plan', 1], ['plan', 2], ['plan', 1], ['branch', 1]]);
});

test('review --json: repeats в ответе', async () => {
  const r = await review(['--json'], { stdout: 'MAJOR: a.js:1 - [REPEAT] x\n', env: { CCFZF_REVIEWS_LOG: '' } });
  assert.equal(r.json.repeats, 1);
  assert.equal(r.json.code, 1);
});

// ---- квота codex перед запуском (llm-usage codex --json, cli/lib/codex-limit.mjs)

// Вывод llm-usage; функция, а не константа: она нужна и умолчанию helper review() выше.
function quota(five, week, over = {}) {
  return { name: 'codex', fiveHourLeft: five, weeklyLeft: week, fiveHourResetMin: 60, weeklyResetMin: 1440, ageMin: 3, ...over };
}

test('лимит: мало квоты - exit 2, codex не запускался, строка журнала reason limit', async () => {
  const file = REVIEWS('quota');
  const r = await review(['--json'], { stdout: CLEAN, usage: quota(12, 40), env: { CCFZF_REVIEWS_LOG: file } });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.got, null);
  assert.deepEqual(r.usageCalls, ['codex --json']);
  assert.equal(r.json.verdict, 'error');
  assert.equal(r.json.reason, 'limit');
  assert.equal(r.json.stderrFile, null);
  assert.equal(r.json.error, 'codex limit: осталось 5h 12%, неделя 40%; сброс 5h через 1ч00м - ревью не запущено (--ignore-limit, чтобы обойти)');
  assert.match(r.stderr, /^claude-wt review: codex limit: осталось 5h 12%/m);
  assert.deepEqual(readLog(file).map((l) => [l.code, l.reason, l.durationMs, l.marker, l.mode, l.base, l.headSha]),
    [[2, 'limit', 0, false, 'branch', 'origin/main', headSha()]]);
});

test('лимит без --json: в stdout пусто, отказ в stderr', async () => {
  const r = await review([], { stdout: CLEAN, usage: quota(80, 1), env: { CCFZF_REVIEWS_LOG: '' } });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.equal(r.got, null);
  assert.match(r.stderr, /неделя 1%; сброс недели через 1д0ч/);
});

test('лимит: --plan проверяется так же', async () => {
  const file = REVIEWS('quota-plan');
  const plan = join(root, 'plan-quota.md');
  writeFileSync(plan, '# Plan\n\n1. Ship it\n');
  const r = await review(['--json', '--plan', plan], { stdout: CLEAN, usage: quota(80, 9), env: { CCFZF_REVIEWS_LOG: file } });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.got, null);
  assert.equal(r.json.reason, 'limit');
  assert.deepEqual(readLog(file).map((l) => [l.mode, l.plan, l.reason]), [['plan', plan, 'limit']]);
});

test('лимит: квоты хватает - ревью идёт без предупреждений', async () => {
  const r = await review(['--json'], { stdout: CLEAN, usage: quota(15, 10), env: { CCFZF_REVIEWS_LOG: '' } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.got);
  assert.deepEqual(r.json.warnings, []);
  assert.deepEqual(r.usageCalls, ['codex --json']);
});

test('лимит: --ignore-limit - ревью идёт, llm-usage не запускается', async () => {
  const r = await review(['--json', '--ignore-limit'], { stdout: CLEAN, usage: quota(1, 1), env: { CCFZF_REVIEWS_LOG: '' } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.got);
  assert.deepEqual(r.usageCalls, []);
});

test('лимит: ошибки аргументов и empty-diff - как раньше, llm-usage не запускается', async () => {
  const env = { CCFZF_REVIEWS_LOG: '' };
  const a = await review(['--json', '--base', 'HEAD'], { stdout: CLEAN, usage: quota(1, 1), env });
  assert.equal(a.json.reason, 'empty-diff');
  const b = await review(['--json', '--bogus'], { stdout: CLEAN, usage: quota(1, 1), env });
  assert.match(b.json.error, /unknown option/);
  assert.deepEqual([...a.usageCalls, ...b.usageCalls], []);
});

// Сбой проверки ревью не останавливает: codex запущен, причина - в предупреждении.
async function runsWithWarning(why, opts) {
  const r = await review(['--json'], { stdout: CLEAN, ...opts, env: { CCFZF_REVIEWS_LOG: '', ...opts.env } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.got);
  assert.match(r.json.warnings.join('\n'), why);
  assert.match(r.json.warnings.join('\n'), /^codex limit: .*без проверки/);
  assert.match(r.stderr, /warning: codex limit: /);
}

test('лимит: данные старше 60 мин - предупреждение, ревью идёт', () => runsWithWarning(/старше 60 мин/, { usage: quota(1, 1, { ageMin: 120 }) }));

test('лимит: llm-usage вышел с кодом 2 - предупреждение, ревью идёт', () => runsWithWarning(/код 2.*HTTP 500/, {
  usage: quota(1, 1), env: { FAKE_USAGE_EXIT: '2', FAKE_USAGE_STDERR: 'llm-usage codex: нет данных (HTTP 500)' },
}));

test('лимит: вывод не разобрать - предупреждение, ревью идёт', () => runsWithWarning(/не разобрать/, { usage: 'not json' }));

test('лимит: llm-usage нет в PATH - предупреждение, ревью идёт', () => runsWithWarning(/нет команды llm-usage в PATH/, { usage: null }));

test('лимит: llm-usage не запускается - предупреждение, ревью идёт', () => {
  const broken = join(root, 'bin-broken');
  mkdirSync(broken);
  writeFileSync(join(broken, 'llm-usage'), '#!/bin/sh\n'); // без права на запуск
  return runsWithWarning(/EACCES/, { usage: null, path: `${broken}:${fakeBin}` });
});

test('лимит: llm-usage завис - убит по таймауту, ревью идёт', async () => {
  const t0 = Date.now();
  await runsWithWarning(/не ответил за 5 с/, { usage: quota(1, 1), env: { FAKE_USAGE_SLEEP: '60' } });
  assert.ok(Date.now() - t0 < 15000);
});
