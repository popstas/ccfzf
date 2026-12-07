// История ревью (cli/scripts/reviews-backfill.mjs, cli/lib/review-history.mjs): rollout-файлы codex и каталоги
// /tmp/claude-wt-review-*. Фикстуры синтетические; живые ~/.codex и /tmp не читаются: --sessions и --tmp заданы.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { symlinkSync } from 'node:fs';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_TMP } from './tmp.mjs';
import { BASE_SHA, SHA, idN, planPromptText, reviewPromptText, writeRollout } from './codex-fixtures.mjs';
import { dedupeReviews } from '../../cli/lib/review-log.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli', 'scripts', 'reviews-backfill.mjs');
const OLD = '2026-12-02T10:00:00Z';
const MINOR = 'Checked the diff.\nMINOR: a.js:3 - nit\n';
const CLEAN = 'Looked at it.\n\nNO ISSUES FOUND\n';
const MAJOR = 'MAJOR: a.js:9 - wrong result. Fix: x\nMINOR: b.js:1 - nit\n';

function world() {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-rbf-'));
  const w = { dir, sessions: join(dir, 'sessions'), tmp: join(dir, 'tmp'), file: join(dir, 'reviews.jsonl'), n: 0 };
  mkdirSync(w.tmp);
  w.cleanup = () => rmSync(dir, { recursive: true, force: true });
  w.rollout = (o) => writeRollout(w.sessions, { start: OLD, cwd: '/work/demo', prompts: [reviewPromptText()], ...o });
  // Каталог прогона, как его оставляет claude-wt review.
  w.tmpRun = ({ session, workdir = '/work/demo', stdout, stderrTail = '', at = OLD, head = SHA, plan, echo = '' }) => {
    const d = join(w.tmp, `claude-wt-review-${String(++w.n).padStart(6, '0')}`);
    mkdirSync(d);
    const header = `OpenAI Codex v0.172.0\n--------\nworkdir: ${workdir}\nmodel: gpt-6.2-sol\nprovider: openai\nreasoning effort: high\n${session ? `session id: ${session}\n` : ''}--------\n`;
    writeFileSync(join(d, 'codex.stderr'), `${header}user\n${echo}${stderrTail}`);
    writeFileSync(join(d, 'prompt.md'), plan ? planPromptText({ plan }) : reviewPromptText({ head }));
    if (stdout !== undefined) writeFileSync(join(d, 'codex.stdout'), stdout);
    const t = new Date(at);
    for (const f of ['prompt.md', 'codex.stderr', 'codex.stdout']) { try { utimesSync(join(d, f), t, new Date(t.getTime() + 60000)); } catch {} }
    return d;
  };
  w.live = (rows) => writeFileSync(w.file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  w.rows = () => (existsSync(w.file) ? readFileSync(w.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  w.run = (...extra) => {
    const r = spawnSync(process.execPath, [SCRIPT, '--file', w.file, '--sessions', w.sessions, '--tmp', w.tmp, '--since', '2026-11-25', ...extra],
      { encoding: 'utf8', timeout: 15000, env: { PATH: process.env.PATH, HOME: w.dir, TZ: w.tz ?? 'Europe/Belgrade' } });
    const m = /added (\d+), skipped (\d+)/.exec(r.stdout);
    return { ...r, added: m ? Number(m[1]) : null, skipped: m ? Number(m[2]) : null, json: r.stdout.includes('{') ? JSON.parse(r.stdout.split('\n').find((l) => l.startsWith('{'))) : null };
  };
  return w;
}
const liveRow = (o) => ({ at: OLD, durationMs: 5000, mode: 'branch', sessionId: 's', cwd: '/work/demo', project: 'demo', repo: 'demo/app', branch: 'feat/demo', base: 'origin/main', headSha: SHA, plan: null, model: 'gpt-6.2-sol', effort: 'high', code: 0, reason: null, critical: 0, major: 0, minor: 0, marker: true, codexSession: null, ...o });

test('история из rollout: вердикт по правилам judge() - MINOR, маркер, MAJOR, лимит, ошибка, без вердикта', () => {
  const w = world();
  try {
    w.rollout({ id: idN(1), text: MINOR });
    w.rollout({ id: idN(2), text: CLEAN, start: '2026-12-02T10:10:00Z' });
    w.rollout({ id: idN(3), text: MAJOR, start: '2026-12-02T10:20:00Z' });
    w.rollout({ id: idN(4), error: 'You’ve hit your usage limit. Try later.', errorInfo: 'usage_limit_exceeded', start: '2026-12-02T10:30:00Z' });
    w.rollout({ id: idN(5), text: MAJOR, error: 'stream disconnected', start: '2026-12-02T10:40:00Z' });
    w.rollout({ id: idN(6), text: 'Some prose and no verdict at all.', start: '2026-12-02T10:50:00Z' });
    w.rollout({ id: idN(7), prompts: ['Fix the bug in a.js'], text: 'MAJOR: not a review', start: '2026-12-02T11:00:00Z' });
    w.rollout({ id: idN(8), originator: 'codex-tui', prompts: [], start: '2026-12-02T11:10:00Z' });
    const r = w.run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.added, 6);
    const by = Object.fromEntries(w.rows().map((x) => [x.codexSession, x]));
    assert.deepEqual([by[idN(1)].code, by[idN(1)].reason, by[idN(1)].minor, by[idN(1)].marker], [0, null, 1, false]);
    assert.deepEqual([by[idN(2)].code, by[idN(2)].marker], [0, true]);
    assert.deepEqual([by[idN(3)].code, by[idN(3)].major, by[idN(3)].minor], [1, 1, 1]);
    assert.deepEqual([by[idN(4)].code, by[idN(4)].reason], [2, 'limit']);
    assert.deepEqual([by[idN(5)].code, by[idN(5)].reason, by[idN(5)].major], [2, 'failed', 1]);
    assert.deepEqual([by[idN(6)].code, by[idN(6)].reason], [2, 'failed']);
    assert.ok(w.rows().every((x) => x.backfill === true));
  } finally { w.cleanup(); }
});

test('история из rollout: поля строки - repo, ветка, HEAD из промпта, модель, время, проект, режим plan', () => {
  const w = world();
  try {
    w.rollout({ id: idN(1), text: CLEAN, snaps: [{ p: [1, 1] }, { p: [2, 1] }], branch: 'feat/x', commit: BASE_SHA, repoUrl: 'https://github.com/demo/app.git' });
    w.rollout({ id: idN(2), text: CLEAN, prompts: [planPromptText({ plan: '/work/demo/docs/p.md' })], start: '2026-12-02T11:00:00Z' });
    w.run();
    const [a, p] = w.rows();
    assert.deepEqual([a.mode, a.cwd, a.project, a.repo, a.branch, a.headSha, a.model, a.effort, a.base, a.plan, a.sessionId],
      ['branch', '/work/demo', 'demo', 'demo/app', 'feat/x', SHA, 'gpt-6.2-sol', 'high', null, null, null]);
    assert.equal(a.at, '2026-12-02T10:00:00.000Z');
    assert.ok(a.durationMs > 0);
    assert.deepEqual([p.mode, p.plan], ['plan', '/work/demo/docs/p.md']);
  } finally { w.cleanup(); }
});

test('история: повторный прогон - added 0; --dry-run журнал не трогает', () => {
  const w = world();
  try {
    w.rollout({ id: idN(1), text: CLEAN });
    w.tmpRun({ session: idN(9), stdout: CLEAN, at: '2026-12-03T10:00:00Z' });
    w.tmpRun({ stdout: CLEAN, at: '2026-12-04T10:00:00Z', head: BASE_SHA }); // без id: ключ at+cwd+headSha
    const dry = w.run('--dry-run');
    assert.equal(dry.added, 3);
    assert.equal(existsSync(w.file), false);
    assert.equal(w.run().added, 3);
    const again = w.run();
    assert.equal(again.added, 0);
    assert.equal(w.rows().length, 3);
  } finally { w.cleanup(); }
});

test('история: --since отбрасывает старое; rollout без task_complete - свежий пропускается, старый - сбой', () => {
  const w = world();
  try {
    w.rollout({ id: idN(1), text: CLEAN, start: '2026-11-20T10:00:00Z' });
    w.rollout({ id: idN(2), complete: false, start: '2026-12-02T12:00:00Z' });
    const fresh = new Date(Date.now() - 60000).toISOString();
    w.rollout({ id: idN(3), complete: false, start: fresh });
    const r = w.run();
    assert.equal(r.added, 1);
    assert.deepEqual([w.rows()[0].codexSession, w.rows()[0].code, w.rows()[0].reason], [idN(2), 2, 'failed']);
    assert.equal(r.json.skipped.running, 1);
  } finally { w.cleanup(); }
});

test('история и живой журнал: строка с тем же codexSession, и единственная пара по cwd и времени, не дублируются', () => {
  const w = world();
  try {
    w.rollout({ id: idN(1), text: CLEAN });
    w.rollout({ id: idN(2), text: CLEAN, start: '2026-12-02T11:00:00Z', commit: SHA });
    w.rollout({ id: idN(3), text: CLEAN, start: '2026-12-02T12:00:00Z' });
    w.live([
      liveRow({ codexSession: idN(1) }),
      liveRow({ at: '2026-12-02T10:59:50Z' }), // без codexSession: пара с rollout 2 по cwd и времени
    ]);
    const r = w.run();
    assert.equal(r.added, 1);
    assert.equal(w.rows().at(-1).codexSession, idN(3));
  } finally { w.cleanup(); }
});

test('история: два параллельных ревью в одном cwd - неоднозначную пару с живой строкой не склеивать', () => {
  const w = world();
  try {
    w.rollout({ id: idN(1), text: CLEAN, start: '2026-12-02T10:00:05Z' });
    w.rollout({ id: idN(2), text: MAJOR, start: '2026-12-02T10:00:20Z' });
    w.live([liveRow({ at: '2026-12-02T10:00:00Z' })]);
    assert.equal(w.run().added, 2);
    const mixed = world();
    try {
      mixed.rollout({ id: idN(1), text: CLEAN, start: '2026-12-02T10:00:05Z' });
      mixed.rollout({ id: idN(2), text: MAJOR, start: '2026-12-02T10:00:20Z' });
      mixed.live([liveRow({ at: '2026-12-02T10:00:00Z' }), liveRow({ at: '2026-12-02T10:00:15Z', sessionId: 't' })]);
      assert.equal(mixed.run().added, 2);
    } finally { mixed.cleanup(); }
  } finally { w.cleanup(); }
});

test('/tmp-источник: лимит по stderr - 2/limit; успех не подтверждён - code null, unconfirmed (маркер и ненулевой выход - не чисто)', () => {
  const w = world();
  try {
    w.tmpRun({ stdout: undefined, stderrTail: 'ERROR: You’ve hit your usage limit. Try later.\n', at: '2026-12-03T10:00:00Z' });
    w.tmpRun({ stdout: CLEAN, at: '2026-12-03T11:00:00Z', head: BASE_SHA });
    w.tmpRun({ stdout: MAJOR, at: '2026-12-03T12:00:00Z', head: BASE_SHA.replace('0f', '1f') });
    const r = w.run();
    assert.equal(r.added, 3);
    const [lim, ok, maj] = w.rows();
    assert.deepEqual([lim.code, lim.reason, lim.codexSession], [2, 'limit', null]);
    assert.deepEqual([ok.code, ok.reason, ok.marker, ok.headSha], [null, 'unconfirmed', true, BASE_SHA]);
    assert.deepEqual([maj.code, maj.reason, maj.major], [null, 'unconfirmed', 1]);
    assert.equal(lim.cwd, '/work/demo');
    assert.equal(lim.model, 'gpt-6.2-sol');
  } finally { w.cleanup(); }
});

test('/tmp-источник: id из заголовка stderr; строка session id в эхо тела - не заголовок', () => {
  const w = world();
  try {
    w.tmpRun({ session: idN(40), stdout: CLEAN, at: '2026-12-03T10:00:00Z' });
    w.tmpRun({ stdout: CLEAN, at: '2026-12-03T11:00:00Z', head: BASE_SHA, echo: `session id: ${idN(41)}\n` });
    w.run();
    assert.deepEqual(w.rows().map((x) => x.codexSession), [idN(40), null]);
  } finally { w.cleanup(); }
});

test('/tmp-источник: прогон с rollout (по id или по cwd и времени) и с живой строкой не дублируется', () => {
  const w = world();
  try {
    w.rollout({ id: idN(1), text: CLEAN });
    w.tmpRun({ session: idN(1), stdout: CLEAN }); // тот же прогон по id
    w.tmpRun({ stdout: CLEAN, at: '2026-12-02T10:00:10Z' }); // без id, но rollout рядом по cwd и времени
    w.tmpRun({ session: idN(50), stdout: CLEAN, at: '2026-12-03T10:00:00Z' }); // есть в живом журнале по codexSession
    w.tmpRun({ stdout: CLEAN, at: '2026-12-04T10:00:00Z' }); // пара с живой строкой по cwd и времени
    w.live([liveRow({ codexSession: idN(50), at: '2026-12-03T10:00:00Z' }), liveRow({ at: '2026-12-04T10:00:05Z' })]);
    const r = w.run();
    assert.equal(r.added, 1);
    assert.equal(w.rows().at(-1).codexSession, idN(1));
  } finally { w.cleanup(); }
});

test('/tmp-источник: каталог без prompt.md или без заголовка stderr - не прогон; чужой cwd рядом не склеивается', () => {
  const w = world();
  try {
    mkdirSync(join(w.tmp, 'claude-wt-review-empty'));
    const half = join(w.tmp, 'claude-wt-review-half');
    mkdirSync(half);
    writeFileSync(join(half, 'prompt.md'), 'p');
    mkdirSync(join(w.tmp, 'other-dir'));
    w.rollout({ id: idN(1), text: CLEAN, cwd: '/work/other' });
    w.tmpRun({ stdout: CLEAN, workdir: '/work/demo' });
    assert.equal(w.run().added, 2);
  } finally { w.cleanup(); }
});

test('история: нет каталогов и нет журнала - added 0, ошибок нет; неверные аргументы - отказ', () => {
  const w = world();
  try {
    const r = spawnSync(process.execPath, [SCRIPT, '--file', w.file, '--sessions', join(w.dir, 'нет'), '--tmp', join(w.dir, 'нет2')], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: w.dir } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /added 0, skipped 0/);
    assert.equal(spawnSync(process.execPath, [SCRIPT, '--since', 'вчера'], { encoding: 'utf8' }).status, 1);
    assert.equal(spawnSync(process.execPath, [SCRIPT, '--bogus'], { encoding: 'utf8' }).status, 1);
  } finally { w.cleanup(); }
});

// ---- поправки по ревью codex (круг 1)

test('/tmp читается только как свои обычные файлы: FIFO не вешает скрипт, симлинк на prompt.md - не прогон', () => {
  const w = world();
  try {
    const d = w.tmpRun({ stdout: undefined, at: '2026-12-03T10:00:00Z' });
    assert.equal(spawnSync('mkfifo', [join(d, 'codex.stdout')]).status, 0);
    const l = join(w.tmp, 'claude-wt-review-linked');
    mkdirSync(l);
    writeFileSync(join(w.dir, 'real-prompt.md'), reviewPromptText());
    symlinkSync(join(w.dir, 'real-prompt.md'), join(l, 'prompt.md'));
    writeFileSync(join(l, 'codex.stderr'), `--------\nworkdir: /work/demo\n--------\n`);
    const r = w.run();
    assert.equal(r.status, 0, r.stderr); // не повисло (timeout 15 с у spawnSync)
    assert.equal(r.added, 1);
    assert.equal(w.rows()[0].reason, 'unconfirmed');
  } finally { w.cleanup(); }
});

test('строка /tmp с id не мешает позже найденному rollout: он дописывается и при чтении главнее', () => {
  const w = world();
  try {
    w.tmpRun({ session: idN(60), stdout: CLEAN });
    assert.equal(w.run().added, 1);
    assert.equal(w.rows()[0].reason, 'unconfirmed');
    w.rollout({ id: idN(60), text: MAJOR });
    assert.equal(w.run().added, 1);
    assert.equal(w.run().added, 0);
    const read = dedupeReviews(w.rows());
    assert.equal(read.length, 1);
    assert.deepEqual([read[0].code, read[0].reason], [1, null]);
    // Порядок строк в файле не важен.
    assert.deepEqual(dedupeReviews([...w.rows()].reverse()).map((r) => r.code), [1]);
  } finally { w.cleanup(); }
});

test('живой empty-diff и not-found - не пара rollout-у; режим (plan/branch) должен совпадать', () => {
  const w = world();
  try {
    w.rollout({ id: idN(1), text: CLEAN });
    w.live([liveRow({ at: '2026-12-02T10:00:00Z', code: 2, reason: 'empty-diff', durationMs: 0 }), liveRow({ at: '2026-12-02T10:00:10Z', code: 127, reason: 'not-found', durationMs: 0 })]);
    assert.equal(w.run().added, 1); // rollout не склеен с исходами до запуска codex
    const w2 = world();
    try {
      w2.rollout({ id: idN(2), text: CLEAN });
      w2.live([liveRow({ at: '2026-12-02T10:00:00Z', mode: 'plan', plan: '/work/demo/p.md' })]);
      assert.equal(w2.run().added, 1); // живая строка plan, rollout - branch
    } finally { w2.cleanup(); }
  } finally { w.cleanup(); }
});

test('прогон /tmp без id и его rollout не конкурируют за одну живую строку: всё склеено, ничего не дописано', () => {
  const w = world();
  try {
    w.rollout({ id: idN(1), text: CLEAN, start: '2026-12-02T10:00:05Z' });
    w.tmpRun({ stdout: CLEAN, at: '2026-12-02T10:00:03Z' });
    w.live([liveRow({ at: '2026-12-02T10:00:00Z' })]);
    const r = w.run();
    assert.equal(r.added, 0);
    assert.equal(r.json.skipped.live, 1);
    assert.equal(r.json.skipped['has-rollout'], 1);
  } finally { w.cleanup(); }
});

test('интерактивная сессия с промптом ревью - не ревью: в журнал не попадает', () => {
  const w = world();
  try {
    w.rollout({ id: idN(1), originator: 'codex-tui', text: CLEAN });
    w.rollout({ id: idN(2), text: CLEAN, start: '2026-12-02T11:00:00Z' });
    assert.equal(w.run().added, 1);
    assert.equal(w.rows()[0].codexSession, idN(2));
  } finally { w.cleanup(); }
});

test('ревью плана с пробелами в пути - mode plan и весь путь', () => {
  const w = world();
  try {
    w.rollout({ id: idN(1), text: CLEAN, prompts: [planPromptText({ plan: '/work/my project/docs/the plan.md' })] });
    w.run();
    assert.deepEqual([w.rows()[0].mode, w.rows()[0].plan], ['plan', '/work/my project/docs/the plan.md']);
  } finally { w.cleanup(); }
});

test('--since: день по Белграду, не по зоне процесса (UTC); невозможная дата - отказ', () => {
  const w = world();
  try {
    w.tz = 'UTC';
    w.rollout({ id: idN(1), text: CLEAN, start: '2026-11-24T23:30:00Z' }); // 00:30 25 ноября в Белграде
    w.rollout({ id: idN(2), text: CLEAN, start: '2026-11-24T22:30:00Z' }); // 23:30 24 ноября
    assert.equal(w.run().added, 1);
    assert.equal(w.rows()[0].codexSession, idN(1));
    const bad = spawnSync(process.execPath, [SCRIPT, '--since', '2026-02-30'], { encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--since must be a date/);
  } finally { w.cleanup(); }
});

// ---- поправки по ревью codex (круг 2)

test('строка /tmp - source tmp; лимит по stderr с id не мешает позже найденному rollout того же прогона', () => {
  const w = world();
  try {
    w.tmpRun({ session: idN(70), stdout: undefined, stderrTail: 'ERROR: You’ve hit your usage limit.\n' });
    assert.equal(w.run().added, 1);
    assert.deepEqual([w.rows()[0].reason, w.rows()[0].source], ['limit', 'tmp']);
    w.rollout({ id: idN(70), error: 'You’ve hit your usage limit.', errorInfo: 'usage_limit_exceeded' });
    assert.equal(w.run().added, 1);
    const read = dedupeReviews(w.rows());
    assert.equal(read.length, 1);
    assert.equal(read[0].source, undefined); // победила строка rollout
  } finally { w.cleanup(); }
});

test('/tmp без id: пара с rollout - по SHA и только однозначная; другой SHA рядом - не склеивается, неоднозначное - обе строки', () => {
  const w = world();
  try {
    const A = SHA;
    const B = BASE_SHA;
    const C = 'c'.repeat(40);
    w.rollout({ id: idN(1), text: CLEAN, start: '2026-12-02T10:00:00Z', prompts: [reviewPromptText({ head: A })], commit: A });
    w.rollout({ id: idN(2), text: CLEAN, start: '2026-12-02T10:00:30Z', prompts: [reviewPromptText({ head: B })], commit: B });
    w.tmpRun({ stdout: CLEAN, at: '2026-12-02T10:00:02Z', head: A }); // пара с rollout 1
    w.tmpRun({ stdout: CLEAN, at: '2026-12-02T10:00:40Z', head: C }); // rollout этого прогона нет
    const r = w.run();
    assert.equal(r.added, 3, JSON.stringify(r.json));
    assert.equal(r.json.skipped['has-rollout'], 1);
    assert.deepEqual(w.rows().map((x) => x.headSha), [A, B, C]);
    // Неоднозначно: два прогона /tmp без id на один rollout - обе строки остаются.
    const w2 = world();
    try {
      w2.rollout({ id: idN(1), text: CLEAN, start: '2026-12-02T10:00:00Z', prompts: [reviewPromptText({ head: A })], commit: A });
      w2.tmpRun({ stdout: CLEAN, at: '2026-12-02T10:00:02Z', head: A });
      w2.tmpRun({ stdout: CLEAN, at: '2026-12-02T10:00:20Z', head: A });
      const r2 = w2.run();
      assert.equal(r2.added, 3);
      assert.equal(r2.json.skipped.ambiguous, 2);
    } finally { w2.cleanup(); }
  } finally { w.cleanup(); }
});

test('история: run и rejectedGiven - null (номер считается при чтении), repeats - по тексту', () => {
  const w = world();
  try {
    w.rollout({ id: idN(1), text: CLEAN });
    w.tmpRun({ session: idN(2), stdout: MAJOR, at: '2026-12-03T10:00:00Z' });
    w.run();
    for (const r of w.rows()) assert.deepEqual([r.run, r.rejectedGiven, r.repeats], [null, null, 0]);
  } finally { w.cleanup(); }
});
