// claude-wt review: разовое ревью ветки через codex exec --sandbox read-only. Настоящего codex нет:
// подставной бинарь в PATH (fixtures/fake-codex.mjs) печатает фикстуру и пишет, что получил.
// Часть 2 из 2: review.test.mjs, review-journal.test.mjs. Общее - review-world.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  root, repo, fakeBin, gitOnlyBin, review, promptOf, CLEAN, BLOCKING, REVIEWS, readLog, headSha, SID, LIMIT_STDERR, quota,
} from './review-world.mjs';
import { parseFindings } from '../../cli/lib/commands/review.mjs';
import { writeRollout } from './codex-fixtures.mjs';
const HEADER_STDERR = (id) => `OpenAI Codex v0.172.0\n--------\nworkdir: /x\nmodel: gpt-6.2-sol\nsession id: ${id}\n--------\nuser\nthe prompt\n`;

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
