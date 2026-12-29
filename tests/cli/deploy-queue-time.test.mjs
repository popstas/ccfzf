// Потерянное в очереди выкатки время задачи (queue_s): stats durations и task summary по журналу
// ~/.ccfzf/stats/deploy-queue.jsonl. Транскрипты и журнал - синтетика во временном HOME.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runCli } from './helpers.mjs';
import { TEST_TMP } from './tmp.mjs';
import { parseTranscript } from '../../cli/lib/durations-parse.mjs';
import { durationsReport } from '../../cli/lib/durations.mjs';

const id = (n) => `66666666-0000-4000-8000-${String(n).padStart(12, '0')}`;
const H = id(1); // head
const E = id(2); // исполнитель
const N = id(3); // сосед
const S = id(5); // одиночная сессия
const MINI = 'minipc:ccfzf-picker';
const NB = 'nb:ccfzf-picker';
const at = (hm, day = 10) => `2026-12-${day}T${hm}:00.000Z`;
const NOW = Date.parse('2026-12-20T12:00:00Z');
const min = (s) => Math.round(s / 60);

let seq = 0;
const uuid = () => `q-${seq++}`;
const human = (t, text = 'сделай') => ({ type: 'user', uuid: uuid(), timestamp: t, cwd: '/work/home', entrypoint: 'cli', origin: { kind: 'human' }, message: { role: 'user', content: text } });
const peer = (t) => ({ type: 'user', uuid: uuid(), timestamp: t, cwd: '/work/home', entrypoint: 'cli', isMeta: true, origin: { kind: 'peer' }, message: { role: 'user', content: 'Another Claude session sent a message:\nзадание' } });
const say = (t, text = 'ok') => ({ type: 'assistant', uuid: uuid(), timestamp: t, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const turnEnd = (t) => ({ type: 'system', subtype: 'turn_duration', uuid: uuid(), timestamp: t });
const bash = (t, command, tid, extra = {}) => ({ type: 'assistant', uuid: uuid(), timestamp: t, message: { role: 'assistant', content: [{ type: 'tool_use', id: tid, name: 'Bash', input: { command, ...extra } }] } });
const result = (t, tid) => ({ type: 'user', uuid: uuid(), timestamp: t, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: 'x' }] } });
const WAIT = `claude-wt deploy claim --target ${MINI} --branch feat/x --wait`;
// Ход с работой от a до b: чужое письмо, ответ, конец хода.
const turn = (a, b, text) => [peer(a), say(b, text), turnEnd(b)];
// Пара queued/left журнала.
const wait = (sessionId, target, from, to, outcome = 'claimed') => [
  { at: from, event: 'queued', target, sessionId, name: 'n', branch: 'b', pr: null, holder: null },
  { at: to, event: 'left', target, sessionId, name: 'n', queuedAt: from, outcome },
];

function world(t) {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-queue-time-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    HOME: dir, CCFZF_CHILDREN_DIR: join(dir, 'children'), CCFZF_HEADS_DIR: join(dir, 'heads'), CCFZF_VAULT_DIR: join(dir, 'vault'),
    CCFZF_SLEEP_LOG: join(dir, 'sleep.jsonl'), CCFZF_DEPLOY_DIR: join(dir, 'deploy'), CCFZF_WORKTREES_FILE: join(dir, 'wt.json'),
    CLAUDE_WT_STATE_DIR: join(dir, 'state'),
  };
  for (const d of ['children', 'heads', 'vault', 'deploy', '.ccfzf/stats']) mkdirSync(join(dir, d), { recursive: true });
  const lines = (rel, rows) => {
    const file = join(dir, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  };
  const state = { sessions: [], projects: [{ path: '/work/home', type: 'home' }] };
  const w = {
    dir, env,
    session: (sid, rows) => lines(`.claude/projects/-work/${sid}.jsonl`, rows),
    child: (sid, headId, name = '.x-impl') => writeFileSync(join(dir, 'children', `${sid}.json`), JSON.stringify({ sessionId: sid, name, headId, createdAt: 1 })),
    journal: (rows) => lines('.ccfzf/stats/deploy-queue.jsonl', rows),
    run: async (opts = {}) => {
      const r = await durationsReport([], { since: '2026-12-10', until: '2026-12-13', ...opts }, env,
        { now: NOW, readState: () => state, readAgents: () => [], readHidden: () => new Set(), gh: async () => ({ ok: false }) });
      assert.equal(r.code, 0, r.error);
      return r;
    },
  };
  return w;
}
const taskOf = (r, sid) => r.tasks.find((x) => x.id === sid);

test('без журнала: queue_s и tasks_queued - нули, не отсутствие', async (t) => {
  const w = world(t);
  w.session(S, [human(at('10:00')), say(at('10:05')), turnEnd(at('10:05'))]);
  const r = await w.run({ json: true });
  for (const o of [r.total, r.days[0], r.groups[0], taskOf(r, S)]) assert.deepEqual([o.queue_s, o.tasks_queued], [0, 0]);
});

test('очередь двух целей внахлёст считается один раз, pc-virt:rust не в счёт', async (t) => {
  const w = world(t);
  w.session(S, [...turn(at('10:00'), at('10:01')), ...turn(at('11:00'), at('11:01'))]);
  w.journal([...wait(S, MINI, at('10:10'), at('10:30')), ...wait(S, NB, at('10:20'), at('10:40')), ...wait(S, 'pc-virt:rust', at('10:45'), at('10:55'))]);
  const r = await w.run({ json: true });
  assert.equal(min(taskOf(r, S).queue_s), 30);
  assert.equal(min(r.total.queue_s), 30);
  assert.equal(r.total.tasks_queued, 1);
});

test('работа соседа из того же дерева во время очереди - не потеря; чужая задача не в счёт', async (t) => {
  const w = world(t);
  w.session(H, [...turn(at('10:00'), at('10:01')), ...turn(at('10:50'), at('10:51'))]);
  w.session(E, [...turn(at('10:02'), at('10:03')), ...turn(at('10:15'), at('10:25'))]);
  w.session(N, turn(at('10:00'), at('10:50')));
  w.child(E, H);
  w.journal(wait(H, MINI, at('10:05'), at('10:45')));
  const r = await w.run({ json: true });
  // 40 минут очереди head минус 10 минут работы исполнителя; сосед N - другая задача.
  assert.equal(min(taskOf(r, H).queue_s), 30);
  assert.equal(taskOf(r, N).queue_s, 0);
});

test('фоновый claim --wait и работа рядом: потеря без работы; не фоном - вызов работой не считается', async (t) => {
  const w = world(t);
  // S: claim --wait не фоном - ход тянется всю очередь.
  w.session(S, [peer(at('10:00')), bash(at('10:05'), WAIT, 'w1'), result(at('10:35'), 'w1'), say(at('10:40')), turnEnd(at('10:40'))]);
  // N: фоном - после запуска работает 10:05-10:15 и кончает ход.
  w.session(N, [peer(at('10:00')), bash(at('10:05'), WAIT, 'w2', { run_in_background: true }), result(at('10:05'), 'w2'), say(at('10:15')), turnEnd(at('10:15')),
    ...turn(at('10:35'), at('10:40'))]);
  w.journal([...wait(S, MINI, at('10:05'), at('10:35')), ...wait(N, NB, at('10:05'), at('10:35'))]);
  const r = await w.run({ json: true });
  assert.equal(min(taskOf(r, S).queue_s), 30);
  assert.equal(min(taskOf(r, N).queue_s), 20);
  // Остальные числа не меняются: не фоном ожидание по-прежнему работа.
  assert.equal(min(taskOf(r, S).work_union_s), 40);
  assert.equal(taskOf(r, S).idle_s, 0);
});

test('не фоном, но команда ещё и выкатывает после захвата: выкатка - работа', async (t) => {
  const w = world(t);
  w.session(E, [peer(at('10:25')), say(at('10:26')), turnEnd(at('10:26'))]);
  w.session(H, [peer(at('10:00')), bash(at('10:00'), `${WAIT} && ./deploy.sh`, 'w1'), result(at('10:30'), 'w1'), turnEnd(at('10:30'))]);
  w.child(E, H);
  w.journal(wait(H, MINI, at('10:00'), at('10:20')));
  const r = await w.run({ json: true });
  assert.equal(min(taskOf(r, H).queue_s), 20);
});

test('вопрос и ок Стаса вычитаются, отчёт без вопроса - нет', async (t) => {
  const w = world(t);
  w.session(H, [human(at('10:00')), say(at('10:05'), '**1.** Как?\n- a) да'), turnEnd(at('10:05')), human(at('10:25'), '1a'), say(at('10:26'), 'жду стенд'), turnEnd(at('10:26')),
    ...turn(at('10:50'), at('10:51'))]);
  w.journal(wait(H, MINI, at('10:05'), at('10:46')));
  const r = await w.run({ json: true });
  // 41 минута очереди минус 20 минут ожидания ответа и 1 минута работы.
  assert.equal(min(taskOf(r, H).queue_s), 20);
});

test('полночь: каждый день своей частью; меньше минуты за день - не задача с ожиданием', async (t) => {
  const w = world(t);
  // Полночь по Белграду - 23:00Z.
  w.session(S, [...turn(at('22:00'), at('22:01')), ...turn(at('23:40'), at('23:41'))]);
  w.session(N, [...turn(at('22:00'), at('22:01')), ...turn(at('23:40'), at('23:41'))]);
  w.journal([...wait(S, MINI, at('22:30'), at('23:30')), ...wait(N, NB, at('22:59'), at('23:00', 10).replace(':00.000Z', ':30.000Z'))]);
  const r = await w.run({ json: true });
  const days = Object.fromEntries(r.days.map((d) => [d.day, [min(d.queue_s), d.tasks_queued]]));
  assert.deepEqual(days, { '2026-12-10': [31, 2], '2026-12-11': [30, 1] });
  assert.equal(min(r.total.queue_s), 61);
  assert.equal(r.total.tasks_queued, 2);
  assert.deepEqual([min(taskOf(r, N).queue_s), taskOf(r, N).tasks_queued], [2, 1], 'в задаче - всё потерянное');
});

test('по дню и type: задача с потерей меньше минуты не входит ни в сумму, ни в число', async (t) => {
  const w = world(t);
  w.session(S, [...turn(at('10:00'), at('10:01')), ...turn(at('11:00'), at('11:01'))]);
  w.session(N, [...turn(at('10:00'), at('10:01')), ...turn(at('11:00'), at('11:01'))]);
  w.journal([...wait(S, MINI, at('10:10'), at('10:15')), ...wait(N, NB, at('10:10'), at('10:10').replace(':00.000Z', ':59.000Z'))]);
  const r = await w.run({ json: true });
  assert.deepEqual([r.days.length, r.days[0].type, r.days[0].queue_s, r.days[0].tasks_queued], [1, 'home', 300, 1]);
  assert.equal(taskOf(r, N).queue_s, 59);
  assert.equal(taskOf(r, N).tasks_queued, 0);
});

test('остальные числа с журналом и без него одинаковые; колонка queue в таблице', async (t) => {
  const w = world(t);
  w.session(S, [peer(at('10:00')), bash(at('10:05'), WAIT, 'w1'), result(at('10:35'), 'w1'), say(at('10:40'), 'готово'), turnEnd(at('10:40')), human(at('12:00')), say(at('12:01')), turnEnd(at('12:01'))]);
  const before = await w.run({ json: true });
  w.journal(wait(S, MINI, at('10:05'), at('10:35')));
  const after = await w.run({ json: true });
  const strip = (r) => JSON.parse(JSON.stringify({ total: r.total, days: r.days, groups: r.groups, tasks: r.tasks }, (k, v) => (k === 'queue_s' || k === 'tasks_queued' ? undefined : v)));
  assert.deepEqual(strip(after), strip(before));
  assert.match(after.text, /\bqueue\b/);
  assert.equal(min(after.total.queue_s), 30);
});

test('убитый ждущий без left: до renewed; живой - до конца срока задачи; пропавший из очереди - не считается', async (t) => {
  const w = world(t);
  w.session(S, [...turn(at('10:00'), at('10:01')), ...turn(at('11:00'), at('11:01'))]);
  const queued = (target, since) => ({ at: since, event: 'queued', target, sessionId: S, name: 'n', branch: 'b', pr: null, holder: null });
  w.journal([queued(MINI, at('10:10')), queued(NB, at('10:30'))]);
  writeFileSync(join(w.env.CCFZF_DEPLOY_DIR, `${MINI}.queue.json`), JSON.stringify({ target: MINI, queue: [
    { sessionId: S, name: 'n', branch: 'b', pr: null, pid: 999999, pidStarted: 1, boot: 'other-boot', pidNs: 'pid:[1]', since: at('10:10'), updated: at('10:10'), renewed: at('10:20'), pollMs: 5000 },
  ] }));
  const r = await w.run({ json: true });
  assert.equal(min(taskOf(r, S).queue_s), 10);
});

test('разбор: ожидание не фоном - fg хода, фоном - нет', () => {
  const p = parseTranscript([peer(at('10:00')), bash(at('10:05'), WAIT, 'w1'), result(at('10:35'), 'w1'),
    bash(at('10:36'), WAIT, 'w2', { run_in_background: true }), result(at('10:36'), 'w2'), bash(at('10:37'), 'claude-wt deploy status', 'w3'), result(at('10:38'), 'w3'), turnEnd(at('10:40'))]
    .map((x) => JSON.stringify(x)).join('\n'));
  assert.deepEqual(p.turns[0].fg, [[Date.parse(at('10:05')), Date.parse(at('10:35'))]]);
});

test('task summary: time.queue_s - потерянное в очереди', (t) => {
  const w = world(t);
  w.session(H, [...turn(at('10:00'), at('10:01')), ...turn(at('11:00'), at('11:01'))]);
  w.session(E, turn(at('10:15'), at('10:25')));
  w.child(E, H);
  const summary = () => {
    const r = runCli(['task', 'summary', '--session-id', H], w.env);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return JSON.parse(r.stdout);
  };
  assert.equal(summary().time.queue_s, 0);
  w.journal([...wait(H, MINI, at('10:05'), at('10:45')), ...wait(E, 'pc-virt:rust', at('10:46'), at('10:50'))]);
  assert.equal(min(summary().time.queue_s), 30);
});
