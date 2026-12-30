// claude-wt stats outcomes (cli/lib/outcomes.mjs) и строка fix-PR в stats review: журналы, записи детей,
// транскрипты и кеш gh - в каталоге теста; gh - подставной runner (и один прогон через gh в PATH), Loki -
// подставной fetchImpl. Живые ~/.ccfzf, GitHub и Loki не трогаются.
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEST_TMP } from './tmp.mjs';
import { fakeLoki } from './loki-fake.mjs';
import { modelKey, escalationOf, findFix, isMainCheckout, roundsByWindow, chosenFamily, apiErrorTimes, outcomesReport, reviewWorstOf } from '../../cli/lib/outcomes.mjs';
import { ghPr as ghPrFetch, ghRunner } from '../../cli/lib/gh-pr.mjs';
import { review } from '../../cli/lib/commands/stats.mjs';
import { EXIT } from '../../cli/lib/out.mjs';

const T = (s) => Date.parse(s);
const H = 'bbbbbbbb-0000-4000-8000-000000000001';
const E1 = 'bbbbbbbb-0000-4000-8000-000000000011';
const D1 = 'bbbbbbbb-0000-4000-8000-000000000012';
const E2 = 'bbbbbbbb-0000-4000-8000-000000000021';
const E3 = 'bbbbbbbb-0000-4000-8000-000000000031';
const E4 = 'bbbbbbbb-0000-4000-8000-000000000041';
const X = 'bbbbbbbb-0000-4000-8000-0000000000ff';
const NOW = T('2026-12-20T12:00:00Z');

// --- круги ---

const up = (at, o = {}) => ({ at, dir: 'up', fromId: 'E', toId: 'H', questions: false, ...o });
const down = (at) => ({ at, dir: 'down', fromId: 'H', toId: 'E' });
const win = (o) => ({ startMs: T('2026-12-03T09:00:00Z'), openedMs: T('2026-12-03T10:00:00Z'), endMs: T('2026-12-03T20:00:00Z'), commits: [], ...o });

test('круги, приёмка по выборке: возвращённый PR - отчёт → down → коммит; одобрения без коммита - не круги', () => {
  // Как #99: готовность, задание, контракт до PR (не в счёт), отчёт после PR → возврат → коммит.
  const returned = [up('2026-12-03T09:01:00Z'), down('2026-12-03T09:02:00Z'), up('2026-12-03T09:30:00Z'), down('2026-12-03T09:31:00Z'),
    up('2026-12-03T10:05:00Z'), down('2026-12-03T10:10:00Z')];
  assert.deepEqual(roundsByWindow(returned, 'E', [win({ commits: [T('2026-12-03T10:30:00Z')] })]), [1]);
  // Как #108: два возврата, каждый с коммитом.
  const twice = [up('2026-12-03T10:05:00Z'), down('2026-12-03T10:10:00Z'), up('2026-12-03T11:00:00Z'), down('2026-12-03T11:05:00Z')];
  assert.deepEqual(roundsByWindow(twice, 'E', [win({ commits: [T('2026-12-03T10:40:00Z'), T('2026-12-03T11:30:00Z')] })]), [2]);
  // Как #114/#115/#112: принял PR, разрешил мерж, подтвердил мерж - коммитов после нет.
  const approvals = [up('2026-12-03T10:05:00Z'), down('2026-12-03T10:10:00Z'), up('2026-12-03T10:20:00Z'), down('2026-12-03T10:25:00Z'),
    up('2026-12-03T11:00:00Z'), down('2026-12-03T11:05:00Z')];
  assert.deepEqual(roundsByWindow(approvals, 'E', [win({ commits: [T('2026-12-03T09:50:00Z')] })]), [0]);
  // Как #86/#100: ни одного письма после открытия PR, кроме итогового отчёта.
  assert.deepEqual(roundsByWindow([up('2026-12-03T10:05:00Z')], 'E', [win({ commits: [T('2026-12-03T10:30:00Z')] })]), [0]);
});

test('круги: вопрос → ответ гасит пару; два отчёта подряд - одна пара; down после мержа не в счёт; без commits - режим пар', () => {
  const c = { commits: [T('2026-12-03T15:00:00Z')] };
  assert.deepEqual(roundsByWindow([up('2026-12-03T10:05:00Z', { questions: true }), down('2026-12-03T10:10:00Z')], 'E', [win(c)]), [0]);
  assert.deepEqual(roundsByWindow([up('2026-12-03T10:05:00Z'), up('2026-12-03T10:06:00Z', { questions: true }), down('2026-12-03T10:10:00Z')], 'E', [win(c)]), [0]);
  assert.deepEqual(roundsByWindow([up('2026-12-03T10:05:00Z'), up('2026-12-03T10:07:00Z'), down('2026-12-03T10:10:00Z')], 'E', [win(c)]), [1]);
  assert.deepEqual(roundsByWindow([up('2026-12-03T19:50:00Z'), down('2026-12-03T21:00:00Z')], 'E', [win({ commits: [T('2026-12-03T21:30:00Z')] })]), [0]);
  // Как #98: down-дополнение через 17 секунд не закрывает окно - его закрывает down следующей пары или мерж.
  assert.deepEqual(roundsByWindow([up('2026-12-03T10:05:00Z'), down('2026-12-03T10:10:00Z'), down('2026-12-03T10:10:17Z')], 'E',
    [win({ commits: [T('2026-12-03T10:12:00Z')] })]), [1]);
  // Без commits подтверждение коммитом выключено: одобрение тоже пара.
  assert.deepEqual(roundsByWindow([up('2026-12-03T10:05:00Z'), down('2026-12-03T10:10:00Z')], 'E', [win({ commits: undefined })]), [1]);
});

test('круги: два PR одного исполнителя - окна не перекрываются, итог прошлого PR не отчёт по новому', () => {
  const w1 = { startMs: T('2026-12-03T09:00:00Z'), openedMs: T('2026-12-03T10:00:00Z'), endMs: T('2026-12-03T12:00:00Z'), commits: [T('2026-12-03T10:30:00Z')] };
  const w2 = { startMs: T('2026-12-03T12:00:00Z'), openedMs: T('2026-12-03T14:00:00Z'), endMs: T('2026-12-03T16:00:00Z'), commits: [T('2026-12-03T13:00:00Z')] };
  const msgs = [up('2026-12-03T10:05:00Z'), down('2026-12-03T10:10:00Z'),
    up('2026-12-03T12:05:00Z'), down('2026-12-03T12:10:00Z'), // итог #1 и новое задание: до открытия #2
    up('2026-12-03T14:05:00Z'), down('2026-12-03T14:10:00Z')]; // одобрение, коммитов после нет
  assert.deepEqual(roundsByWindow(msgs, 'E', [w1, w2]), [1, 0]);
});

// --- fix-PR, эскалация, сбои API ---

test('findFix: fix-ветка или fix-заголовок с общим файлом; без общего файла - нет; неполные файлы - unknown', () => {
  const src = { number: 10, files: ['a.js', 'b.js'], filesComplete: true };
  assert.equal(findFix(src, [{ number: 13, headRefName: 'fix/a', files: ['a.js'], filesComplete: true, url: 'u13' }]).url, 'u13');
  assert.equal(findFix(src, [{ number: 13, headRefName: 'feat/x', title: 'fix(cli): y', files: ['b.js'], filesComplete: true, url: 'u' }]).status, 'found');
  assert.equal(findFix(src, [{ number: 13, headRefName: 'fix/a', files: ['c.js'], filesComplete: true }]).status, 'none');
  // Один fix-PR - ближайшему до него PR с общим файлом: #20 менял a.js позже #10, fix/a чинит #20.
  const s10 = { ...src, mergedAt: '2026-12-03T10:00:00Z' };
  const fixA = { number: 13, headRefName: 'fix/a', files: ['a.js'], filesComplete: true, url: 'u13', mergedAt: '2026-12-05T10:00:00Z' };
  const p20 = { number: 20, headRefName: 'feat/z', files: ['a.js', 'z.js'], filesComplete: true, mergedAt: '2026-12-04T10:00:00Z' };
  assert.equal(findFix(s10, [fixA], [p20, fixA]).status, 'none');
  assert.equal(findFix({ ...p20, files: ['a.js', 'z.js'] }, [fixA], [p20, fixA]).url, 'u13');
  assert.equal(findFix(s10, [fixA], [{ ...p20, files: ['z.js'] }, fixA]).url, 'u13', 'другие файлы - не перехват');
  // fix-PR правит a.js и b.js: a.js менял #10, b.js - позже #21; fix достаётся одному, последнему - #21.
  const fixAB = { ...fixA, files: ['a.js', 'b.js'] };
  const p21 = { number: 21, headRefName: 'feat/b', files: ['b.js'], filesComplete: true, mergedAt: '2026-12-04T10:00:00Z' };
  const a10 = { number: 10, files: ['a.js'], filesComplete: true, mergedAt: '2026-12-03T10:00:00Z' };
  assert.equal(findFix(a10, [fixAB], [p21, fixAB]).status, 'none');
  assert.equal(findFix(p21, [fixAB], [p21, fixAB]).url, 'u13');
  // Между ними PR с неполным списком файлов - владелец не установлен: unknown.
  assert.equal(findFix(a10, [fixA], [{ ...p21, files: ['z.js'], filesComplete: false }, fixA]).status, 'unknown');
  // У fix-PR неполный список файлов, между - PR: пропущенный файл мог быть его - unknown.
  assert.equal(findFix(a10, [{ ...fixA, filesComplete: false }], [p21, { ...fixA, filesComplete: false }]).status, 'unknown');
  // Тот же файл у PR с тем же mergedAt - порядок не установить: unknown.
  assert.equal(findFix(a10, [fixA], [{ ...p21, files: ['a.js'], mergedAt: a10.mergedAt }, fixA]).status, 'unknown');
  // Документация и lock-файлы - не общий код: README, AGENTS.md, docs/ трогает почти каждый PR.
  const docs = { number: 10, files: ['a.js', 'README.md', 'docs/x.md', 'docs/img/a.png', 'package-lock.json'], filesComplete: true };
  assert.equal(findFix(docs, [{ number: 13, headRefName: 'fix/a', files: ['README.md', 'docs/x.md', 'docs/img/a.png', 'package-lock.json'], filesComplete: true }]).status, 'none');
  assert.equal(findFix(src, [{ number: 13, headRefName: 'feat/a', title: 'feat: a', files: ['a.js'], filesComplete: true }]).status, 'none');
  assert.equal(findFix(src, [{ number: 13, headRefName: 'fix/a', files: ['c.js'], filesComplete: false }]).status, 'unknown');
  assert.equal(findFix({ ...src, filesComplete: false }, []).status, 'unknown');
});

test('эскалация: worktree-перезапуск - да; основной каталог - только то же имя без хвоста; другие head и opus? - нет', () => {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-esc-'));
  try {
    const main = join(dir, 'repo');
    const wt = join(dir, 'repo-x');
    mkdirSync(join(main, '.git'), { recursive: true });
    mkdirSync(wt);
    writeFileSync(join(wt, '.git'), 'gitdir: ../repo/.git/worktrees/repo-x\n');
    assert.equal(isMainCheckout(main), true);
    assert.equal(isMainCheckout(wt), false);
    assert.equal(isMainCheckout(join(dir, 'gone')), false, 'удалённый каталог - не основной (удаляют worktree)');
    assert.equal(isMainCheckout(main, { [main]: { branch: 'x' } }), false, 'worktrees.json помнит - worktree');
    const familyOf = (s) => chosenFamily(s.model);
    const at = (h) => `2026-12-06T${h}:00:00Z`;
    const merged = T(at('20'));
    const s = (o) => ({ headId: 'h1', cwd: main, at: at('10'), role: 'executor', ok: true, ...o });
    // Пример coord: разные head, один основной каталог - не эскалация.
    const a = s({ sessionId: 'a', name: '.deploy-target-opendeck', model: 'sonnet' });
    assert.equal(escalationOf(a, merged, [a, s({ sessionId: 'b', name: '.outcomes', model: 'opus', headId: 'h2', at: at('11') })], { familyOf }), null);
    // Тот же head, основной каталог, другое имя - параллельный исполнитель.
    assert.equal(escalationOf(a, merged, [a, s({ sessionId: 'b', name: '.other', model: 'opus', at: at('11') })], { familyOf }), null);
    // sonnet-name → sonnet-name-opus в основном каталоге - эскалация.
    const n = s({ sessionId: 'n', name: 'sonnet-name', model: 'sonnet' });
    assert.deepEqual(escalationOf(n, merged, [n, s({ sessionId: 'm', name: 'sonnet-name-opus', model: 'opus', at: at('12') })], { familyOf }),
      { sessionId: 'm', from: 'sonnet', to: 'opus' });
    // Worktree: новый исполнитель на Opus в --cwd worktree старого - эскалация, имя любое.
    const w = s({ sessionId: 'w', name: '.task', model: 'sonnet', cwd: wt });
    assert.equal(escalationOf(w, merged, [w, s({ sessionId: 'v', name: '.task-redo', model: 'opus', cwd: wt, at: at('12') })], { familyOf }).to, 'opus');
    // opus? → opus и null → opus - не эскалация; запуск после мержа - тоже.
    const q = s({ sessionId: 'q', name: 'x', model: 'opus?', cwd: wt });
    assert.equal(escalationOf(q, merged, [q, s({ sessionId: 'r', name: 'x', model: 'opus', cwd: wt, at: at('12') })], { familyOf }), null);
    const z = s({ sessionId: 'z', name: 'x', model: null, cwd: wt });
    assert.equal(escalationOf(z, merged, [z, s({ sessionId: 'r', name: 'x', model: 'opus', cwd: wt, at: at('12') })], { familyOf }), null);
    assert.equal(escalationOf(w, merged, [w, s({ sessionId: 'v', name: '.task', model: 'opus', cwd: wt, at: at('21') })], { familyOf }), null);
    // Неподтверждённый запуск и запуск coord - не замена исполнителя.
    assert.equal(escalationOf(w, merged, [w, s({ sessionId: 'v', name: 'x', model: 'opus', cwd: wt, at: at('12'), ok: 'unknown' })], { familyOf }), null);
    assert.equal(escalationOf(w, merged, [w, s({ sessionId: 'v', name: 'x', model: 'opus', cwd: wt, at: at('12'), role: 'coord' })], { familyOf }), null);
    // Подкаталог основного checkout - тоже основной: разные имена - параллельные исполнители.
    const sub = join(main, 'cli');
    mkdirSync(sub);
    assert.equal(isMainCheckout(sub), true);
    assert.equal(isMainCheckout(join(wt)), false);
    const u = s({ sessionId: 'u', name: '.one', model: 'sonnet', cwd: sub });
    assert.equal(escalationOf(u, merged, [u, s({ sessionId: 't', name: '.two', model: 'opus', cwd: sub, at: at('12') })], { familyOf }), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('apiErrorTimes: только записи isApiErrorMessage; «API Error» в тексте и оборванная строка - не сбой', () => {
  const raw = [
    { type: 'assistant', timestamp: '2026-12-03T11:15:00Z', isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'API Error: 529' }] } },
    { type: 'assistant', timestamp: '2026-12-03T11:20:00Z', message: { content: [{ type: 'text', text: 'обсуждаем API Error в хуке' }] } },
    { type: 'assistant', timestamp: '2026-12-03T13:00:00Z', isApiErrorMessage: true },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n{"isApiErrorMessage":true,"timest';
  const times = [T('2026-12-03T11:15:00Z'), T('2026-12-03T13:00:00Z')];
  assert.deepEqual(apiErrorTimes(raw), times);
  assert.deepEqual(apiErrorTimes(Buffer.from(raw)), times);
  assert.equal(reviewWorstOf([{ run: 1, firstRunWorst: 'MAJOR' }, { run: 2, firstRunWorst: 'MAJOR' }]), 'MAJOR');
  assert.equal(reviewWorstOf([{ run: 1, firstRunWorst: 'NONE' }]), 'NONE');
  assert.equal(reviewWorstOf([{ run: 3, firstRunWorst: 'MAJOR' }]), null, 'не первый прогон ветки');
  assert.equal(reviewWorstOf([]), null);
  assert.equal(modelKey({ model: null, role: null }, true), 'no spawn', 'создатель без строки spawn - не «умолчание»');
  assert.equal(modelKey({ model: null, role: 'executor' }, false), 'default?');
  assert.equal(modelKey({ model: 'opus?', role: 'executor', modelActual: 'sonnet' }, true), 'sonnet');
});

// --- отчёт целиком ---

// Ответ gh в его собственном виде: files - [{ path }], commits - [{ committedDate }].
const ghPr = (n, o) => ({ number: n, url: `https://github.com/demo/app/pull/${n}`, state: 'MERGED', title: `feat: pr ${n}`, ...o,
  changedFiles: o.files.length, files: o.files.map((path) => ({ path })), commits: (o.commits ?? []).map((committedDate) => ({ committedDate })) });
const shape = (p) => p;

function world() {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-out-'));
  const home = join(dir, 'home');
  const repo = join(dir, 'demo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const stats = join(home, '.ccfzf', 'stats');
  const kids = join(home, '.ccfzf', 'children');
  const proj = join(home, '.claude', 'projects', '-demo');
  for (const d of [stats, kids, proj]) mkdirSync(d, { recursive: true });
  const jl = (f, rows) => writeFileSync(join(stats, f), rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  const spawn = (o) => ({ ok: true, role: 'executor', headId: H, cwd: repo, project: 'demo', noAdvisor: false, effort: null, fork: false, ...o });
  jl('spawn-models.jsonl', [
    spawn({ at: '2026-12-03T09:00:00.000Z', sessionId: E1, name: '.e1', model: 'sonnet' }),
    spawn({ at: '2026-12-04T09:00:00.000Z', sessionId: E2, name: '.e2', model: 'opus' }),
    spawn({ at: '2026-12-04T10:00:00.000Z', sessionId: E3, name: '.e3', model: null, ok: 'unknown' }),
    spawn({ at: '2026-12-17T09:00:00.000Z', sessionId: E4, name: '.e4', model: 'sonnet?' }),
  ]);
  // D1 - потомок E1 только по записи children.
  writeFileSync(join(kids, `${D1}.json`), JSON.stringify({ sessionId: D1, name: '.d1', headId: E1, cwd: repo, createdAt: T('2026-12-03T10:50:00Z') / 1000 }));
  const pr = (o) => ({ sessionId: E1, headId: H, project: 'demo', cwd: repo, repo: 'demo/app', source: 'hook', ...o });
  jl('prs.jsonl', [
    pr({ at: '2026-12-03T10:00:00.000Z', number: 10, url: 'https://github.com/demo/app/pull/10', branch: 'main', toolUseId: 't1' }),
    pr({ at: '2026-12-03T14:00:00.000Z', number: 11, url: 'https://github.com/demo/app/pull/11', branch: 'main', toolUseId: 't2' }),
    pr({ at: '2026-12-17T10:00:00.000Z', number: 12, url: 'https://github.com/demo/app/pull/12', sessionId: E4, toolUseId: 't3' }),
    // Дубль из истории - схлопывается по url.
    pr({ at: '2026-12-03T10:00:01.000Z', number: 10, url: 'https://github.com/demo/app/pull/10', backfill: true, source: 'backfill' }),
  ]);
  const m = (at, dir, o = {}) => ({ at, sessionId: dir === 'up' ? E1 : H, toolUseId: `m${at}`, fromId: dir === 'up' ? E1 : H, toId: dir === 'up' ? H : E1, dir, questions: false, ...o });
  jl('messages.jsonl', [
    m('2026-12-03T09:01:00.000Z', 'up'), m('2026-12-03T09:02:00.000Z', 'down'),
    m('2026-12-03T10:05:00.000Z', 'up'), m('2026-12-03T10:10:00.000Z', 'down'),
    m('2026-12-03T12:05:00.000Z', 'up'), m('2026-12-03T12:10:00.000Z', 'down'),
    m('2026-12-03T14:05:00.000Z', 'up'), m('2026-12-03T14:10:00.000Z', 'down'),
  ]);
  const rv = (o) => ({ mode: 'branch', code: 0, critical: 0, major: 0, minor: 0, repo: 'demo/app', ...o });
  jl('reviews.jsonl', [
    rv({ at: '2026-12-03T11:00:00.000Z', branch: 'feat/a', code: 1, major: 2 }),
    rv({ at: '2026-12-03T11:30:00.000Z', branch: 'feat/a', code: 1, critical: 1 }),
    rv({ at: '2026-12-03T11:00:00.000Z', branch: 'feat/a', repo: 'other/app', code: 1, critical: 3 }),
    rv({ at: '2026-12-03T15:00:00.000Z', branch: 'feat/b', code: 2, reason: 'limit' }),
    rv({ at: '2026-12-03T15:10:00.000Z', branch: 'feat/b', mode: 'plan' }),
  ]);
  writeFileSync(join(proj, `${E1}.jsonl`), [
    { type: 'assistant', timestamp: '2026-12-03T11:15:00Z', isApiErrorMessage: true },
    { type: 'assistant', timestamp: '2026-12-03T11:20:00Z', message: { content: [{ type: 'text', text: 'API Error в тексте' }] } },
  ].map((r) => JSON.stringify(r)).join('\n'));
  const gh = {
    view: {
      10: shape(ghPr(10, { headRefName: 'feat/a', createdAt: '2026-12-03T10:00:00Z', mergedAt: '2026-12-03T12:00:00Z', files: ['a.js'], commits: ['2026-12-03T09:50:00Z', '2026-12-03T10:30:00Z'] })),
      11: shape(ghPr(11, { headRefName: 'feat/b', createdAt: '2026-12-03T14:00:00Z', mergedAt: '2026-12-03T16:00:00Z', files: ['b.js'], commits: ['2026-12-03T13:50:00Z'] })),
      12: shape(ghPr(12, { headRefName: 'feat/c', createdAt: '2026-12-17T10:00:00Z', mergedAt: '2026-12-18T10:00:00Z', files: ['c.js'], commits: [] })),
    },
    list: [
      shape(ghPr(13, { headRefName: 'fix/a-bug', mergedAt: '2026-12-05T10:00:00Z', files: ['a.js'] })),
      shape(ghPr(14, { headRefName: 'fix/late', mergedAt: '2026-12-12T10:00:00Z', files: ['b.js'] })),
    ],
    calls: [],
    failList: false,
  };
  gh.runner = async (args) => {
    gh.calls.push(args.join(' '));
    if (args[1] === 'view') {
      const p = gh.view[args[2]];
      return p ? { ok: true, stdout: JSON.stringify(p) } : { ok: false, error: 'not found' };
    }
    if (gh.failList) return { ok: false, error: 'gh pr list: HTTP 502 on page 2' };
    return { ok: true, stdout: JSON.stringify(gh.list) };
  };
  const loki = fakeLoki([
    { at: T('2026-12-03T11:00:00Z'), session: E1, model: 'claude-sonnet-5-5', usd: 1 },
    { at: T('2026-12-03T11:30:00Z'), session: D1, model: 'claude-haiku-5-5', usd: 0.5 },
    { at: T('2026-12-03T15:00:00Z'), session: E1, model: 'claude-sonnet-5-5', usd: 2 },
    { at: T('2026-12-03T17:00:00Z'), session: E1, model: 'claude-sonnet-5-5', usd: 4 },
    { at: T('2026-12-04T12:00:00Z'), session: E2, model: 'claude-opus-5-5', usd: 3 },
    { at: T('2026-12-03T11:00:00Z'), session: X, usd: 100 },
  ]);
  const env = { HOME: home, CCFZF_CHILDREN_DIR: kids, CCFZF_LOKI_URL: 'http://loki.test', CCFZF_WORKTREES_FILE: join(home, 'none.json') };
  const run = (opts = {}, deps = {}) => outcomesReport([], { since: '2026-12-01', until: '2026-12-31', ...opts }, env,
    { gh: gh.runner, fetchImpl: loki.fetchImpl, now: NOW, ...deps });
  return { dir, home, stats, env, gh, loki, run, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('outcomes: строки PR - окна, деньги исполнителя и потомка, круги, ревью, fix-PR, сбои API; итоги и без PR', async () => {
  const w = world();
  try {
    const r = await w.run();
    assert.equal(r.code, 0, r.error);
    assert.deepEqual(r.rows.map((x) => x.number), [10, 11, 12]);
    const [a, b, c] = r.rows;
    // #10: окно (spawn, мерж 12:00] - E1 $1 + потомок D1 $0.5; чужая сессия X не в счёт.
    assert.equal(a.cost, 1.5);
    assert.equal(a.rounds, 1);
    assert.equal(a.reviewed, true);
    assert.equal(a.reviewRuns, 2);
    assert.equal(a.reviewWorst, 'MAJOR', 'первый прогон, а не худший; другой репо с той же веткой не в счёт');
    assert.equal(a.fixPr, 'https://github.com/demo/app/pull/13');
    assert.equal(a.apiErrors, 1);
    assert.equal(a.model, 'sonnet');
    assert.equal(a.modelActual, 'sonnet');
    assert.equal(a.hoursToMerge, 3);
    // #11: окно (мерж #10, мерж #11] - $2; одобрение без коммита - 0 кругов; лимит и --plan - не ревью.
    assert.equal(b.cost, 2);
    assert.equal(b.rounds, 0);
    assert.equal(b.reviewed, false);
    assert.equal(b.reviewRuns, 1);
    assert.equal(b.fixPr, null, 'fix/late - через 9 дней');
    assert.equal(b.windowOpen, false);
    // #12: окно fix-PR не закрыто - вне доли.
    assert.equal(c.windowOpen, true);
    assert.equal(c.fixPr, null);
    assert.equal(c.cost, null, 'у дерева E4 в Loki ни строки - данных нет, а не $0');
    assert.equal(r.afterMerge, 4, 'расход после последнего мержа - отдельно');
    assert.deepEqual(r.noPr, { executors: 1, cost: 3 });
    assert.deepEqual(r.unconfirmed, { executors: 1 });
    assert.equal(r.executors, 3);
    assert.deepEqual(r.total.fix.reviewed, { prs: 1, counted: 1, fix: 1, share: 1 });
    assert.deepEqual(r.total.fix.unreviewed, { prs: 2, counted: 1, fix: 0, share: 0 });
    assert.equal(r.total.fix.windowOpen, 1);
    assert.match(r.text, /rounds: a report of the executor after the PR opened/);
    assert.match(r.text, /fix-PR within 7 days after the merge: with review 1\/1 \(100%\), without 0\/1 \(0%\); window still open 1/);
    // Сессия запроса Loki - только исполнитель и потомки.
    assert.ok(w.loki.calls.every((u) => /session_id=~/.test(u.searchParams.get('query'))));
  } finally { w.cleanup(); }
});

test('outcomes: кеш - смерженный PR второй раз из кеша; список fix-PR открытого окна - заново (fix появился позже)', async () => {
  const w = world();
  try {
    await w.run();
    const views = w.gh.calls.filter((c) => c.startsWith('pr view')).length;
    assert.equal(views, 3);
    assert.ok(readdirSync(join(w.stats, 'cache')).some((f) => f.startsWith('gh-pr-demo_2Fapp-10')));
    w.gh.calls.length = 0;
    w.gh.list.push(shape(ghPr(15, { headRefName: 'fix/c', mergedAt: '2026-12-19T10:00:00Z', files: ['c.js'] })));
    const r = await w.run();
    assert.equal(w.gh.calls.filter((c) => c.startsWith('pr view')).length, 0);
    assert.equal(w.gh.calls.filter((c) => c.startsWith('pr list')).length, 1, 'закрытые окна #10 и #11 - из кеша');
    assert.equal(r.rows[2].fixPr, 'https://github.com/demo/app/pull/15');
    // Повреждённый кеш - промах: PR запрашивается заново.
    writeFileSync(join(w.stats, 'cache', 'gh-pr-demo_2Fapp-10.json'), '{"state":"MER');
    w.gh.calls.length = 0;
    const again = await w.run();
    assert.equal(w.gh.calls.filter((c) => c.startsWith('pr view 10')).length, 1);
    assert.equal(again.rows[0].fixPr, 'https://github.com/demo/app/pull/13');
    // Окна всех PR репо закрыты - список из кеша: второй прогон без gh pr list.
    const later = T('2026-12-30T12:00:00Z');
    await w.run({}, { now: later });
    w.gh.calls.length = 0;
    const closed = await w.run({}, { now: later });
    assert.equal(w.gh.calls.length, 0, w.gh.calls.join('\n'));
    assert.equal(closed.rows[2].fixPr, 'https://github.com/demo/app/pull/15');
    assert.equal(closed.rows[2].windowOpen, false);
  } finally { w.cleanup(); }
});

test('outcomes: отказ gh на списке - fixPr unknown, вне доли, предупреждение; неполная выдача - тоже', async () => {
  const w = world();
  try {
    w.gh.failList = true;
    const r = await w.run();
    assert.equal(r.code, 0);
    assert.equal(r.rows[0].fixPr, 'unknown');
    assert.equal(r.total.fix.unknown, 2);
    assert.ok(r.warnings.some((x) => /fix-PR unknown for 3 PRs/.test(x)), r.warnings.join('\n'));
    w.gh.failList = false;
    w.gh.list = Array.from({ length: 1000 }, (_, i) => shape(ghPr(100 + i, { headRefName: 'feat/x', mergedAt: '2026-12-04T10:00:00Z', files: ['z.js'] })));
    const full = await w.run();
    assert.equal(full.rows[1].fixPr, 'unknown', 'ответ длиной --limit - неполный');
  } finally { w.cleanup(); }
});

test('outcomes: Loki недоступен - код 0, cost ?, модель по выбранной с ?, предупреждение', async () => {
  const w = world();
  try {
    const r = await w.run({}, { fetchImpl: async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } });
    assert.equal(r.code, 0);
    assert.equal(r.rows[0].cost, null);
    assert.equal(r.noPr.cost, null);
    assert.equal(r.afterMerge, null);
    assert.ok(r.warnings.some((x) => x.startsWith('loki unavailable')));
    const by = await w.run({ by: 'model' }, { fetchImpl: async () => { throw new Error('down'); } });
    assert.deepEqual(by.groups.map((g) => g.key), ['sonnet?']);
    assert.match(by.text, /\$\?|\?/);
  } finally { w.cleanup(); }
});

test('outcomes: --by model|day|project, --spawns-extra, неверные аргументы', async () => {
  const w = world();
  try {
    const m = await w.run({ by: 'model' });
    assert.deepEqual(m.groups.map((g) => [g.key, g.prs]), [['sonnet', 1 + 1], ['sonnet?', 1]].sort());
    // Группа без единой строки Loki - стоимость ?, а не $0.00.
    assert.equal(m.groups.find((g) => g.key === 'sonnet?').cost, null);
    assert.match(m.text, /sonnet\?\s+1\s+\S+\s+\?\s+\?/);
    assert.doesNotMatch(m.text, /\$0\.00/);
    const d = await w.run({ by: 'day' });
    assert.deepEqual(d.groups.map((g) => g.key), ['2026-12-03', '2026-12-18']);
    const p = await w.run({ by: 'project' });
    assert.deepEqual(p.groups.map((g) => [g.key, g.prs]), [['demo', 3]]);
    assert.equal((await w.run({ by: 'role' })).code, EXIT.REFUSED);
    assert.equal((await w.run({ 'spawns-extra': join(w.dir, 'missing.jsonl') })).code, EXIT.REFUSED);
    // Пробел живого журнала: исполнитель только в --spawns-extra входит в знаменатель.
    const extra = join(w.dir, 'extra.jsonl');
    const E5 = 'bbbbbbbb-0000-4000-8000-000000000051';
    writeFileSync(extra, `${JSON.stringify({ at: '2026-12-05T09:00:00.000Z', ok: true, sessionId: E5, role: 'executor', model: 'haiku', headId: H, cwd: '/x', backfill: true })}\n`
      + `${JSON.stringify({ at: '2026-12-03T09:00:00.000Z', ok: true, sessionId: E1, role: 'executor', model: 'opus?', headId: H, cwd: '/x', backfill: true })}\n`);
    const r = await w.run({ 'spawns-extra': extra });
    assert.equal(r.executors, 4);
    assert.equal(r.noPr.executors, 2);
    assert.equal(r.rows[0].model, 'sonnet', 'живая строка важнее');
  } finally { w.cleanup(); }
});

test('outcomes: spawn позже открытия PR (строка бэкфилла) - не начало окна, время до мержа неизвестно', async () => {
  const w = world();
  try {
    writeFileSync(join(w.stats, 'spawn-models.jsonl'), `${JSON.stringify({ at: '2026-12-03T13:00:00.000Z', ok: true, sessionId: E1, role: 'executor', model: 'sonnet?', headId: H, cwd: '/x', backfill: true })}\n`);
    const r = await w.run();
    assert.equal(r.rows[0].hoursToMerge, null);
    // Без начала работы у создателя PR денег окна нет: неделя до открытия захватила бы чужое (у head - всё дерево).
    assert.equal(r.rows[0].cost, null);
    assert.equal(r.rows[1].cost, null);
    assert.equal(r.afterMerge, 0, 'хвост такого создателя не считается');
    assert.equal(r.rows[0].rounds, 1, 'круги - по письмам, от начала окна не зависят');
    assert.equal(r.total.cost, null, 'строк с деньгами нет - сумма ?');
  } finally { w.cleanup(); }
});

test('outcomes: PR открыт за 40 дней до периода и смержен в нём - в отчёте; закрытый без мержа - заново', async () => {
  const w = world();
  try {
    const rows = [
      { at: '2026-11-15T10:00:00.000Z', sessionId: E2, headId: H, project: 'demo', repo: 'demo/app', number: 16, url: 'https://github.com/demo/app/pull/16', source: 'hook' },
      { at: '2026-12-02T10:00:00.000Z', sessionId: E2, headId: H, project: 'demo', repo: 'demo/app', number: 17, url: 'https://github.com/demo/app/pull/17', source: 'hook' },
    ];
    writeFileSync(join(w.stats, 'prs.jsonl'), `${readFileSync(join(w.stats, 'prs.jsonl'), 'utf8')}${rows.map((r) => `${JSON.stringify(r)}\n`).join('')}`);
    w.gh.view[16] = ghPr(16, { headRefName: 'feat/old', createdAt: '2026-11-15T10:00:00Z', mergedAt: '2026-12-05T10:00:00Z', files: ['o.js'] });
    w.gh.view[17] = ghPr(17, { state: 'CLOSED', headRefName: 'feat/no', createdAt: '2026-12-02T10:00:00Z', mergedAt: null, files: ['n.js'] });
    const r = await w.run();
    assert.ok(r.rows.some((x) => x.number === 16));
    w.gh.calls.length = 0;
    await w.run();
    assert.equal(w.gh.calls.filter((c) => c.startsWith('pr view 17')).length, 1, 'закрытый PR могут переоткрыть - не кешируется');
  } finally { w.cleanup(); }
});

test('outcomes: 100 коммитов (предел gh pr view) - круги неизвестны, предупреждение', async () => {
  const w = world();
  try {
    w.gh.view[11] = ghPr(11, { headRefName: 'feat/b', createdAt: '2026-12-03T14:00:00Z', mergedAt: '2026-12-03T16:00:00Z', files: ['b.js'],
      commits: Array.from({ length: 100 }, (_, i) => new Date(T('2026-12-03T13:00:00Z') + i * 60000).toISOString()) });
    const r = await w.run();
    assert.equal(r.rows[1].rounds, null);
    assert.ok(r.warnings.some((x) => /100 commits/.test(x)), r.warnings.join('\n'));
  } finally { w.cleanup(); }
});

test('outcomes: фактическая модель - по деньгам создателя в окне своего PR, а не за все PR', async () => {
  const w = world();
  try {
    const loki = fakeLoki([
      { at: T('2026-12-03T11:00:00Z'), session: E1, model: 'claude-sonnet-5-5', usd: 1 },
      { at: T('2026-12-03T15:00:00Z'), session: E1, model: 'claude-opus-5-5', usd: 2 },
    ]);
    const r = await w.run({}, { fetchImpl: loki.fetchImpl });
    assert.equal(r.rows[0].modelActual, 'sonnet');
    assert.equal(r.rows[1].modelActual, 'opus');
  } finally { w.cleanup(); }
});

test('ghPr: кеш различает foo/bar-baz и foo-bar/baz и сверяет номер', async () => {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-ghc-'));
  try {
    const calls = [];
    const gh = async (args) => {
      calls.push(args.join(' '));
      const repo = args[args.indexOf('--repo') + 1];
      return { ok: true, stdout: JSON.stringify(ghPr(1, { url: `https://github.com/${repo}/pull/1`, headRefName: repo, mergedAt: '2026-12-03T10:00:00Z', files: ['a'] })) };
    };
    const a = await ghPrFetch('foo/bar-baz', 1, { cacheDir: dir, gh });
    const b = await ghPrFetch('foo-bar/baz', 1, { cacheDir: dir, gh });
    assert.equal(calls.length, 2);
    assert.equal(a.pr.headRefName, 'foo/bar-baz');
    assert.equal(b.pr.headRefName, 'foo-bar/baz');
    const files = readdirSync(dir);
    for (const f of files) {
      const p = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      writeFileSync(join(dir, f), JSON.stringify({ ...p, number: 2 }));
    }
    await ghPrFetch('foo/bar-baz', 1, { cacheDir: dir, gh });
    assert.equal(calls.length, 3, 'чужой номер в кеше - промах');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stats review --file: строка fix-PR по тому же журналу ревью; нечитаемый журнал писем её не роняет', async () => {
  const w = world();
  try {
    const alt = join(w.dir, 'alt-reviews.jsonl');
    writeFileSync(alt, `${JSON.stringify({ at: '2026-12-03T15:00:00.000Z', mode: 'branch', code: 0, critical: 0, major: 0, minor: 0, repo: 'demo/app', branch: 'feat/b' })}\n`);
    const opts = { since: '2026-12-01', until: '2026-12-31', file: alt };
    const env = { ...w.env, CCFZF_MESSAGES_LOG: w.dir };
    const r = await review([], opts, env, { gh: w.gh.runner, now: NOW });
    assert.equal(r.code, 0, r.error);
    assert.deepEqual(r.fixPr.reviewed, { prs: 1, counted: 1, fix: 0, share: 0 });
  } finally { w.cleanup(); }
});

test('outcomes: ветка использована повторно - severity не от прошлого PR, а неизвестна', async () => {
  const w = world();
  try {
    // #11 на той же ветке feat/a: прогоны #10 (MAJOR) - до прошлого мержа, у #11 свой прогон 2 - не первый.
    w.gh.view[11] = ghPr(11, { headRefName: 'feat/a', createdAt: '2026-12-03T14:00:00Z', mergedAt: '2026-12-03T16:00:00Z', files: ['b.js'], commits: [] });
    const extra = { at: '2026-12-03T15:20:00.000Z', mode: 'branch', code: 0, critical: 0, major: 0, minor: 0, repo: 'demo/app', branch: 'feat/a' };
    writeFileSync(join(w.stats, 'reviews.jsonl'), `${readFileSync(join(w.stats, 'reviews.jsonl'), 'utf8')}${JSON.stringify(extra)}\n`);
    const r = await w.run();
    assert.equal(r.rows[0].reviewWorst, 'MAJOR');
    assert.equal(r.rows[1].reviewRuns, 1);
    assert.equal(r.rows[1].reviewed, true);
    assert.equal(r.rows[1].reviewWorst, null, 'firstRunWorst ветки - про прошлый PR');
  } finally { w.cleanup(); }
});

test('outcomes: эскалация на замену без выбранной модели - семейство из Loki по её сессии', async () => {
  const w = world();
  try {
    const R = 'bbbbbbbb-0000-4000-8000-000000000071';
    const repo = join(w.dir, 'demo');
    const rows = readFileSync(join(w.stats, 'spawn-models.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((x) => (x.sessionId === E1 ? { ...x, cwd: join(w.dir, 'wt') } : x));
    rows.push({ at: '2026-12-03T11:00:00.000Z', ok: true, role: 'executor', sessionId: R, name: '.e1-redo', model: null, headId: H, cwd: join(w.dir, 'wt'), project: 'demo' });
    writeFileSync(join(w.stats, 'spawn-models.jsonl'), rows.map((x) => `${JSON.stringify(x)}\n`).join(''));
    const loki = fakeLoki([
      { at: T('2026-12-03T11:00:00Z'), session: E1, model: 'claude-sonnet-5-5', usd: 1 },
      { at: T('2026-12-03T11:30:00Z'), session: R, model: 'claude-opus-5-5', usd: 2 },
    ]);
    assert.ok(repo);
    // У замены открытый PR: в «без PR» её деньги не читаются.
    const pr18 = { at: '2026-12-03T11:40:00.000Z', sessionId: R, headId: H, project: 'demo', repo: 'demo/app', number: 18, url: 'https://github.com/demo/app/pull/18', source: 'hook' };
    writeFileSync(join(w.stats, 'prs.jsonl'), `${readFileSync(join(w.stats, 'prs.jsonl'), 'utf8')}${JSON.stringify(pr18)}\n`);
    w.gh.view[18] = ghPr(18, { state: 'OPEN', headRefName: 'feat/redo', createdAt: '2026-12-03T11:40:00Z', mergedAt: null, files: ['a.js'] });
    const r = await w.run({}, { fetchImpl: loki.fetchImpl });
    assert.deepEqual(r.rows[0].escalation, { sessionId: R, from: 'sonnet', to: 'opus' });
  } finally { w.cleanup(); }
});

test('outcomes --by model: выбранная opus?, а Loki знает sonnet - строка в группе фактической модели', async () => {
  const w = world();
  try {
    // Выбранная opus?, а Loki знает sonnet - строка в группе фактической модели.
    const rows = readFileSync(join(w.stats, 'spawn-models.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    writeFileSync(join(w.stats, 'spawn-models.jsonl'), rows.map((x) => `${JSON.stringify(x.sessionId === E1 ? { ...x, model: 'opus?' } : x)}\n`).join(''));
    const actual = await w.run({ by: 'model' });
    assert.deepEqual(actual.groups.map((g) => [g.key, g.prs]), [['sonnet', 2], ['sonnet?', 1]]);
    assert.equal(actual.rows[0].model, 'opus?');
  } finally { w.cleanup(); }
});

test('outcomes: дети без строки spawn-models - предупреждение spawns skipped', async () => {
  const w = world();
  try {
    const kid = 'bbbbbbbb-0000-4000-8000-000000000061';
    writeFileSync(join(w.env.CCFZF_CHILDREN_DIR, `${kid}.json`), JSON.stringify({ sessionId: kid, name: '.lost', headId: H, createdAt: T('2026-12-05T10:00:00Z') / 1000 }));
    const r = await w.run();
    assert.ok(r.warnings.some((x) => /spawns skipped: 2 children/.test(x)), r.warnings.join('\n'));
  } finally { w.cleanup(); }
});

test('stats review: без журнала PR - ни строки fix-PR, ни вызовов gh; с журналом - строка', async () => {
  const w = world();
  try {
    const opts = { since: '2026-12-01', until: '2026-12-31' };
    const noPrs = { ...w.env, CCFZF_PRS_LOG: join(w.dir, 'none.jsonl') };
    const plain = await review([], opts, noPrs, { gh: w.gh.runner, now: NOW });
    assert.equal(plain.code, 0);
    assert.equal(plain.fixPr, undefined);
    assert.equal(w.gh.calls.length, 0);
    const r = await review([], opts, w.env, { gh: w.gh.runner, now: NOW });
    assert.equal(r.fixPr.reviewed.fix, 1);
    assert.match(r.text, /fix-PR within 7 days after the merge: with review 1\/1/);
    assert.equal(w.loki.calls.length, 0, 'stats review в Loki не ходит');
  } finally { w.cleanup(); }
});

test('ghRunner: настоящий запуск gh из PATH (подставной скрипт)', async () => {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-gh-'));
  try {
    const gh = join(dir, 'gh');
    writeFileSync(gh, '#!/bin/sh\nif [ "$1" = fail ]; then echo "boom" >&2; exit 1; fi\necho "{\\"args\\": \\"$*\\"}"\n');
    chmodSync(gh, 0o755);
    const run = ghRunner({ PATH: `${dir}:/usr/bin:/bin` });
    const ok = await run(['pr', 'view', '1']);
    assert.equal(JSON.parse(ok.stdout).args, 'pr view 1');
    const bad = await run(['fail']);
    assert.equal(bad.ok, false);
    assert.match(bad.error, /boom/);
    assert.ok(existsSync(gh));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Транскрипты всех исполнителей за всё время - гигабайты: строками в куче они роняли отчёт (30.12, 4 ГБ).
test('outcomes: транскрипты исполнителей не копятся в куче - три по 24 МБ при куче 48 МБ', () => {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-heap-'));
  try {
    const proj = join(dir, '.claude', 'projects', 'p');
    const stats = join(dir, '.ccfzf', 'stats');
    for (const d of [proj, stats]) mkdirSync(d, { recursive: true });
    const sids = [1, 2, 3].map((n) => `55555555-0000-4000-8000-00000000000${n}`);
    writeFileSync(join(stats, 'prs.jsonl'), sids.map((sessionId, i) => `${JSON.stringify({ at: '2026-12-03T10:00:00.000Z', sessionId, repo: 'demo/app', number: i + 1, url: `https://github.com/demo/app/pull/${i + 1}` })}\n`).join(''));
    const error = `${JSON.stringify({ timestamp: '2026-12-03T11:00:00Z', isApiErrorMessage: true })}\n`;
    const filler = `${JSON.stringify({ type: 'user', message: 'x'.repeat(1000) })}\n`;
    for (const sid of sids) writeFileSync(join(proj, `${sid}.jsonl`), error + filler.repeat(Math.ceil((24 << 20) / filler.length)));
    const script = `
      import { collectOutcomes } from ${JSON.stringify(new URL('../../cli/lib/outcomes.mjs', import.meta.url).href)};
      const gh = async (a) => ({ ok: true, stdout: JSON.stringify(a[1] !== 'view' ? [] : { number: Number(a[2]), url: 'https://github.com/demo/app/pull/' + a[2], state: 'MERGED',
        createdAt: '2026-12-03T10:00:00Z', mergedAt: '2026-12-03T12:00:00Z', headRefName: 'feat/a', files: [], commits: [] }) });
      const fetchImpl = async () => ({ ok: false, status: 500, text: async () => 'no loki in this test' });
      const o = await collectOutcomes(process.env, { since: null, until: null }, { gh, fetchImpl });
      const bare = await collectOutcomes(process.env, { since: null, until: null }, { gh, withCost: false });
      console.log(JSON.stringify([o, bare].map((x) => x.rows.map((r) => r.apiErrors))));
    `;
    const r = spawnSync(process.execPath, ['--max-old-space-size=48', '--input-type=module', '-e', script], { env: { PATH: process.env.PATH, HOME: dir }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr.slice(-600));
    assert.deepEqual(JSON.parse(r.stdout), [[1, 1, 1], [null, null, null]], 'без денег (stats review) транскрипты не читаются');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

