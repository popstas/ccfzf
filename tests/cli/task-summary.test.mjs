// claude-wt task summary: итоги задачи дерева одной строкой JSON. Всё - синтетика во временном HOME;
// деньги считает настоящий `ccfzf --tree-cost` из этого checkout (CCFZF_BIN не задан).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runCli } from './helpers.mjs';
import { TEST_TMP } from './tmp.mjs';

const id = (n) => `55555555-0000-4000-8000-${String(n).padStart(12, '0')}`;
const H = id(1); // корень
const C = id(2); // coord
const E = id(3); // исполнитель с запрошенной моделью
const F = id(4); // исполнитель без --model
const OUT = id(9); // чужая сессия
const at = (hm) => `2026-12-10T${hm}:00.000Z`;

let seq = 0;
const human = (hm, text = 'сделай') => ({ type: 'user', uuid: `r-${seq++}`, timestamp: at(hm), origin: { kind: 'human' }, message: { role: 'user', content: text } });
const peer = (hm) => ({ type: 'user', uuid: `r-${seq++}`, timestamp: at(hm), isMeta: true, origin: { kind: 'peer' }, message: { role: 'user', content: 'Another Claude session sent a message:\nзадание' } });
const say = (hm, text = 'ok') => ({ type: 'assistant', uuid: `r-${seq++}`, timestamp: at(hm), message: { role: 'assistant', content: [{ type: 'text', text }] } });
const turnEnd = (hm) => ({ type: 'system', subtype: 'turn_duration', uuid: `r-${seq++}`, timestamp: at(hm) });

function world(t) {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-summary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (rel, data) => {
    const file = join(dir, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
    return file;
  };
  const lines = (rel, rows) => write(rel, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  const state = '.claude/claude-wt';
  // gh не должен вызываться: вызов оставит отметку.
  const gh = write('bin/gh', `#!/bin/sh\ntouch '${join(dir, 'gh-called')}'\nexit 1\n`);
  chmodSync(gh, 0o755);
  const env = {
    HOME: dir, PATH: `${dirname(gh)}:${process.env.PATH}`, CCFZF_CHILDREN_DIR: join(dir, 'children'),
    CCFZF_HEADS_DIR: join(dir, 'heads'), CLAUDE_WT_STATE_DIR: join(dir, state), CCFZF_SLEEP_LOG: join(dir, 'sleep.jsonl'),
  };
  mkdirSync(join(dir, state), { recursive: true });
  const w = {
    dir, env, write, lines,
    session: (sid, rows) => lines(`.claude/projects/-work/${sid}.jsonl`, rows),
    child: (rec) => write(`children/${rec.sessionId}.json`, rec),
    status: (sid, o) => write(`${state}/${sid}.status.json`, o),
    journal: (name, rows) => lines(`.ccfzf/${name}`, rows),
    run: (...args) => runCli(['task', 'summary', ...args], env),
    summary: (sid) => {
      const r = w.run('--session-id', sid);
      assert.equal(r.status, 0, r.stderr || r.stdout);
      assert.equal(r.stdout.trim().split('\n').length, 1, 'одна строка');
      return JSON.parse(r.stdout);
    },
  };
  return w;
}

function scene(w) {
  w.session(H, [
    { type: 'custom-title', customTitle: 'x-head' },
    human('10:00'), say('10:05', 'План.\n\n**1.** Делать так?\n- a) Да'), turnEnd('10:05'),
    human('10:15', '1a'), say('10:30', 'готово'), turnEnd('10:30'),
  ]);
  w.session(C, [peer('10:16'), say('10:20'), turnEnd('10:20')]);
  w.session(E, [peer('10:06'), say('10:08'), turnEnd('10:08')]);
  w.child({ sessionId: C, name: 'co-x', headId: H, createdAt: 1 });
  w.child({ sessionId: E, name: '.x-impl', headId: C, createdAt: 1 });
  w.child({ sessionId: F, name: '.x-two', headId: C, createdAt: 1 });
  w.journal('stats/spawn-models.jsonl', [
    { at: at('10:01'), ok: true, sessionId: C, name: 'co-x', headId: H, role: 'coord', model: 'sonnet' },
    { at: at('10:02'), ok: true, sessionId: E, name: '.x-impl', headId: C, role: 'executor', model: 'haiku' },
    { at: at('10:03'), ok: true, sessionId: F, name: '.x-two', headId: C, role: 'executor', model: null },
  ]);
  w.status(H, { costUsdExact: 5.19, model: 'claude-opus-5-6' });
  w.status(C, { costUsdExact: 3.5, model: 'claude-sonnet-5-6' });
  w.status(E, { costUsdExact: 0.01, model: 'claude-haiku-5-5' });
  w.status(F, { costUsdExact: 2.46, model: 'claude-sonnet-5-6' });
  const pr = (sid, number) => ({ at: at('10:25'), sessionId: sid, repo: 'me/x', number, url: `https://github.com/me/x/pull/${number}` });
  w.journal('stats/prs.jsonl', [pr(E, 2), pr(F, 1), pr(E, 2), pr(OUT, 3)]);
  // PR #2 смержен в 10:40 - из кеша gh; PR #1 в кеше нет, gh за ним не идёт.
  w.write('.ccfzf/stats/cache/gh-pr-me_2Fx-2.json', { number: 2, url: 'https://github.com/me/x/pull/2', state: 'MERGED', mergedAt: at('10:40'), files: [], commits: [] });
  w.lines('sleep.jsonl', [{ at: at('10:32'), event: 'on' }, { at: at('10:36'), event: 'off' }]);
  const made = (sid, kind, n, extra) => ({ at: at('10:20'), sessionId: sid, rootHead: H, by: 'coord', kind, n, ...extra });
  w.journal('decisions/decisions.jsonl', [
    made(C, 'self', 2), made(H, 'self', 1), made(E, 'adr', 1, { op: 'autopilot-55555555-x-0001' }),
    made(E, 'adr', 1, { op: 'autopilot-55555555-x-0001', backfill: true }), made(C, 'up', 3), made(OUT, 'self', 5),
  ]);
  const answer = (sid, n, chosen, extra) => ({ ts: at('10:15'), session: sid, n, chosen, options: { a: 'да', b: 'нет' }, ...extra });
  w.journal('decisions/divergence.jsonl', [answer(H, 1, 'a'), answer(H, 2, 'b', { ok: true }), answer(H, 3, 'z'), answer(OUT, 1, 'a')]);
  const review = (sid, code, n) => ({ at: at(`10:2${n}`), sessionId: sid, code, cwd: '/w', headSha: `s${n}` });
  w.journal('stats/reviews.jsonl', [review(E, 1, 1), review(E, 0, 2), review(E, 2, 3), review(OUT, 0, 4)]);
  w.write('heads/x.json', {});
  w.write(`heads/${H}.json`, { sessionId: H, name: 'x-head', autopilot: true });
  const list = (n) => Array.from({ length: n }, (_, i) => ({ name: `s${i}`, percent: 25, done: true }));
  w.write(`.claude/claude-wt/${H}.steps.json`, { sessionId: H, steps: list(4), startedAt: 1000, forecastMin: 90, firstForecastMin: 60, finishedAt: 3072 });
  w.write(`.claude/claude-wt/${C}.steps.json`, { sessionId: C, steps: list(3), startedAt: 1000, finishedAt: 9000 });
  w.journal('stats/steps.jsonl', [{ at: at('09:00'), sessionId: H, startedAt: 100, finishedAt: 200, forecastMin: 10, count: 2 }]);
}

test('дерево: все поля карточки по контракту', (t) => {
  const w = world(t);
  scene(w);
  assert.deepEqual(w.summary(H), {
    ok: true,
    session: 'x-head',
    steps: { count: 6, seconds: 2172, forecastMin: 70, pieces: null },
    // Срок 10:00 → мерж 10:40; работа 10:00-10:05, 10:06-10:08, 10:15-10:30; ожидание 8 мин до ответа
    // и 10:30 → 10:40 без 4 мин сна.
    time: { span_s: 2400, work_s: 1320, wait_s: 840, idle_s: 240, queue_s: 0 },
    cost: { totalUsd: 11.16, headUsd: 5.19, childrenUsd: 5.97, lowerBound: false },
    prs: [
      { repo: 'me/x', number: 1, url: 'https://github.com/me/x/pull/1' },
      { repo: 'me/x', number: 2, url: 'https://github.com/me/x/pull/2' },
    ],
    decisions: { by: 'autopilot', agents: 4, stas: 2 },
    reviews: { rounds: 2 },
    models: { head: 'opus', children: [{ model: 'sonnet', count: 2 }, { model: 'haiku', count: 1 }] },
  });
  assert.equal(existsSync(join(w.dir, 'gh-called')), false, 'gh не вызывался');
  assert.equal(existsSync(join(w.dir, '.ccfzf', 'stats', 'cache', 'durations-v4.json')), false, 'только чтение');
});

test('план-факт по кускам: старый список с прежним прогнозом - из долей, со сменённым - null', (t) => {
  const w = world(t);
  w.session(H, [human('10:00'), say('10:02'), turnEnd('10:02')]);
  const steps = [['Код', 45, 2700], ['Стенд', 25, 2701], ['Выкатка', 30, 3072]].map(([name, percent, doneAt]) => ({ name, percent, done: true, doneAt }));
  const file = { sessionId: H, steps, startedAt: 1000, forecastMin: 60, firstForecastMin: 60, finishedAt: 3072 };
  w.write(`.claude/claude-wt/${H}.steps.json`, file);
  assert.deepEqual(w.summary(H).steps, {
    count: 3, seconds: 2072, forecastMin: 60,
    pieces: [{ names: ['Код', 'Стенд'], planMin: 42, factSec: 1701, added: false }, { names: ['Выкатка'], planMin: 18, factSec: 371, added: false }],
  });
  w.write(`.claude/claude-wt/${H}.steps.json`, { ...file, forecastMin: 300 });
  assert.deepEqual(w.summary(H).steps, { count: 3, seconds: 2072, forecastMin: 60, pieces: null });
});

test('ребёнок без промптов Стаса: отчёты head - не ожидание', (t) => {
  const w = world(t);
  scene(w);
  const o = w.summary(C);
  assert.equal(o.session, 'co-x');
  assert.equal(o.time.wait_s, 0);
  assert.equal(o.cost.headUsd, 3.5);
  assert.equal(o.cost.childrenUsd, 2.47);
  assert.equal(o.decisions.by, 'head');
});

test('одиночная сессия без данных: null и пустые списки', (t) => {
  const w = world(t);
  w.session(H, [human('10:00'), say('10:02'), turnEnd('10:02')]);
  assert.deepEqual(w.summary(H), {
    ok: true, session: H.slice(0, 8), steps: null, time: { span_s: 120, work_s: 120, wait_s: 0, idle_s: 0, queue_s: 0 },
    cost: null, prs: [], decisions: null, reviews: null, models: null,
  });
});

test('деньги: ребёнок без status.json - нижняя граница', (t) => {
  const w = world(t);
  w.session(H, [human('10:00'), say('10:02'), turnEnd('10:02')]);
  w.child({ sessionId: C, name: 'co-x', headId: H, createdAt: 1 });
  w.status(H, { costUsdExact: 1.5, model: 'claude-fable-5-2' });
  const o = w.summary(H);
  assert.deepEqual(o.cost, { totalUsd: 1.5, headUsd: 1.5, childrenUsd: 0, lowerBound: true });
  assert.deepEqual(o.models, { head: 'fable', children: [] });
});

test('codex: ожидание и простой неизвестны, модель - codex, имя из журнала codex', (t) => {
  const w = world(t);
  const T = '01a2b85d-f24b-7c31-9ffc-11f5983355f7';
  const ev = (hm, type) => ({ timestamp: at(hm), type: 'event_msg', payload: { type, turn_id: '1' } });
  w.lines(`.codex/sessions/2026/12/10/rollout-2026-12-10T10-00-00-${T}.jsonl`, [ev('10:00', 'task_started'), ev('10:03', 'task_complete')]);
  w.journal('codex-sessions.jsonl', [{ id: T, name: 'stand-codex', cwd: '/w' }]);
  assert.deepEqual(w.summary(T), {
    ok: true, session: 'stand-codex', steps: null, time: { span_s: 180, work_s: 180, wait_s: null, idle_s: null, queue_s: 0 },
    cost: null, prs: [], decisions: null, reviews: null, models: { head: 'codex', children: [] },
  });
});

test('agy: времени нет, модель - agy', (t) => {
  const w = world(t);
  w.write(`.claude/claude-wt/${H}.state.json`, { source: 'agy' });
  const o = w.summary(H);
  assert.equal(o.time, null);
  assert.deepEqual(o.models, { head: 'agy', children: [] });
});

test('отказы: незнакомая сессия, нет id, лишний флаг', (t) => {
  const w = world(t);
  for (const [args, error] of [[['--session-id', OUT], 'unknown-session'], [[], 'usage'], [['--session-id', 'x'], 'usage'], [['--session-id', OUT, '--fresh'], 'usage']]) {
    const r = w.run(...args);
    assert.equal(r.status, 1, r.stdout);
    const o = JSON.parse(r.stdout);
    assert.equal(o.ok, false);
    assert.equal(o.error, error);
    assert.ok(o.why);
  }
});
