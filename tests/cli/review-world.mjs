// Общее для review.test.mjs, review-journal.test.mjs (не тест).
import { before, after } from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, symlinkSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_TMP } from './tmp.mjs';
import { CLI } from './helpers.mjs';

export const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE = join(HERE, 'fixtures', 'fake-codex.mjs');
const GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

export let root; export let repo; export let fakeBin; export let gitOnlyBin; let usageBin; let n = 0;

// git фикстур - без GIT_* вызывающего (тесты из git-хука унаследовали бы GIT_DIR/GIT_INDEX_FILE и писали бы
// в чужой checkout) и со своим HOME.
const gitEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
});
export const git = (...args) => execFileSync(GIT, args, { cwd: repo, encoding: 'utf8', env: gitEnv() });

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
export function review(args, { stdout, stderr, exit, sleep, env = {}, path, cwd = repo, usage = quota(80, 80) } = {}) {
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

export const promptOf = (got) => got.argv[got.argv.length - 1];

export const CLEAN = 'Looked at the diff and the tests.\n\nNO ISSUES FOUND\n';
export const BLOCKING = [
  'CRITICAL: cli/lib/commands/deploy.mjs:238 - lock released before ssh; fix: recheck under the lock',
  'MAJOR: cli/claude-wt.mjs:304 - argument errors bypass JSON; fix: emit one JSON line',
  'MINOR: docs/claude-wt.md:508 - says master, pc-virt:ccfzf uses main',
  '',
].join('\n');

// ---- --plan: ревью плана до раздачи задач

// Репозиторий из одного коммита и без origin: ни базы, ни diff - ревью плана они не нужны.
export function soloRepo() {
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

// ---- журнал ревью (~/.ccfzf/stats/reviews.jsonl, cli/lib/review-log.mjs)

export const REVIEWS = (k) => join(root, `reviews-${k}.jsonl`);
export const readLog = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
export const headSha = () => git('rev-parse', 'HEAD').trim();
export const SID = '00000000-0000-7000-8000-0000000000aa'; // id rollout из заголовка stderr фикстур
export const LIMIT_STDERR = `OpenAI Codex v0.172.0\n--------\nworkdir: ${'/x'}\nsession id: ${SID}\n--------\nuser\nthe prompt\nERROR: You’ve hit your usage limit. Try again at 7:36 PM.\nERROR: You’ve hit your usage limit. Try again at 7:36 PM.\n`;

// ---- квота codex перед запуском (llm-usage codex --json, cli/lib/codex-limit.mjs)

// Вывод llm-usage; функция, а не константа: она нужна и умолчанию helper review() выше.
export function quota(five, week, over = {}) {
  return { name: 'codex', fiveHourLeft: five, weeklyLeft: week, fiveHourResetMin: 60, weeklyResetMin: 1440, ageMin: 3, ...over };
}
