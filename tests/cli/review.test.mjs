// claude-wt review: разовое ревью ветки через codex exec --sandbox read-only. Настоящего codex нет:
// подставной бинарь в PATH (fixtures/fake-codex.mjs) печатает фикстуру и пишет, что получил.
// Часть 1 из 2: review.test.mjs, review-journal.test.mjs. Общее - review-world.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  HERE, root, repo, gitOnlyBin, git, review, promptOf, CLEAN, BLOCKING, soloRepo, REVIEWS, readLog, headSha, LIMIT_STDERR,
} from './review-world.mjs';
import { parseFindings } from '../../cli/lib/commands/review.mjs';
const MINOR = 'MINOR: docs/x.md:12 - typo in the heading; fix: "Exit codes"\n';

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
