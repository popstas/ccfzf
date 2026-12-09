// claude-wt stats advisor: вызовы advisor по транскриптам Claude Code (cli/lib/advisor-usage.mjs).
// Транскрипты синтетические, во временном HOME.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runCli } from './helpers.mjs';
import { TEST_TMP } from './tmp.mjs';
import { advisorReport, isRound } from '../../cli/lib/advisor-usage.mjs';

const id = (n) => `33333333-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';
const FABLE = 'claude-fable-5-2';
const AT = '2026-12-04T10:00:00.000Z';

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// --- строки транскрипта ---
let seq = 0;
const adv = (input = 1000, output = 100) => ({ type: 'advisor_message', model: FABLE, input_tokens: input, output_tokens: output });
// Одна строка assistant: calls - итерации advisor этой строки.
const reply = (mid, { at = AT, model = SONNET, calls = [], content = [{ type: 'text', text: 'ok' }], cwd = '/work/demo' } = {}) => ({
  type: 'assistant', uuid: `a-${mid}-${seq++}`, timestamp: at, cwd,
  message: { id: mid, role: 'assistant', model, content, usage: { input_tokens: 1, output_tokens: 2, iterations: [{ type: 'message', input_tokens: 1, output_tokens: 2 }, ...calls] } },
});
const prompt = (text = 'do it', { at = AT, uuid = `u-${seq++}`, extra = {} } = {}) => ({ type: 'user', uuid, timestamp: at, cwd: '/work/demo', message: { role: 'user', content: text }, ...extra });
// Письмо или промпт посреди хода: attachment queued_command, а не user-запись.
const queued = (text, { at = AT, uuid = `q-${seq++}`, mode = 'prompt' } = {}) => ({ type: 'attachment', uuid, timestamp: at, attachment: { type: 'queued_command', commandMode: mode, prompt: text } });
const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } };
const title = (name) => ({ type: 'custom-title', customTitle: name });
const toolResult = (at = AT) => ({ type: 'user', uuid: `u-${seq++}`, timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] } });

function world() {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-advisor-'));
  const projects = join(dir, '.claude', 'projects');
  const kids = join(dir, 'children');
  const heads = join(dir, 'heads');
  for (const d of [projects, kids, heads, join(dir, '.ccfzf', 'stats')]) mkdirSync(d, { recursive: true });
  const env = { HOME: dir, CCFZF_CHILDREN_DIR: kids, CCFZF_HEADS_DIR: heads, CCFZF_WORKTREES_FILE: join(dir, 'wt.json') };
  const write = (file, recs) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, recs.map((r) => `${typeof r === 'string' ? r : JSON.stringify(r)}\n`).join(''));
    return file;
  };
  const w = {
    dir,
    env,
    session: (sid, recs, proj = '-work-demo') => write(join(projects, proj, `${sid}.jsonl`), recs),
    sub: (sid, name, recs, proj = '-work-demo') => write(join(projects, proj, sid, 'subagents', `${name}.jsonl`), recs),
    head: (sid) => writeFileSync(join(heads, `${sid}.json`), JSON.stringify({ sessionId: sid })),
    spawn: (rows) => appendFileSync(join(dir, '.ccfzf', 'stats', 'spawn-models.jsonl'), rows.map((r) => `${JSON.stringify({ at: AT, ok: true, ...r })}\n`).join('')),
    run: async (opts = {}, deps) => advisorReport([], { since: '2026-12-01', ...opts }, env, deps),
    cli: (...args) => {
      const r = runCli(['stats', 'advisor', ...args], env);
      let json = null;
      try { json = JSON.parse(r.stdout); } catch { /* не JSON */ }
      return { ...r, json };
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
  return w;
}

async function inWorld(fn) {
  const w = world();
  try { await fn(w); } finally { w.cleanup(); }
}

const byKey = (r) => Object.fromEntries(r.groups.map((g) => [g.key, g]));

test('дедуп по message.id: итерация advisor только в поздней строке не теряется и не удваивается', () => inWorld(async (w) => {
  w.session(id(1), [
    prompt(),
    reply('m1'), // первая строка сообщения - ещё без advisor
    reply('m1', { calls: [adv(5000, 300)] }),
    reply('m1', { calls: [adv(5000, 300), adv(7000, 200)] }),
    reply('m2', { calls: [adv(1000, 100)] }),
    reply('m2', { calls: [adv(1000, 100)] }),
  ]);
  const r = await w.run();
  assert.equal(r.code, 0);
  assert.equal(r.total.replies, 2);
  assert.equal(r.total.calls, 3);
  assert.equal(r.total.inputTokens, 13000);
  assert.equal(r.total.outputTokens, 600);
  assert.equal(r.total.avgInput, 13000 / 3);
  assert.equal(r.total.per1k, 1500);
  assert.deepEqual(r.advisorModels, { [FABLE]: 3 });
}));

test('server_tool_use advisor без итерации - неоплаченная попытка, вызовом не считается', () => inWorld(async (w) => {
  w.session(id(1), [prompt(), reply('m1', { content: [{ type: 'server_tool_use', id: 's1', name: 'advisor', input: {} }] })]);
  const r = await w.run();
  assert.equal(r.total.calls, 0);
  assert.equal(r.total.replies, 1);
  assert.equal(r.total.sessions, 1);
  assert.equal(r.total.sessionsWithAdvisor, 0);
  assert.equal(r.total.avgInput, null);
}));

test('<synthetic> - не ответ модели', () => inWorld(async (w) => {
  w.session(id(1), [prompt(), reply('m1'), reply('e1', { model: '<synthetic>' })]);
  assert.equal((await w.run()).total.replies, 1);
}));

test('копия истории в другом файле (форк): вызовы, ответы и раунды - один раз, у исходной сессии', () => inWorld(async (w) => {
  const history = [prompt('start', { uuid: 'u-shared' }), reply('m1', { calls: [adv()] })];
  // Исходный файл создан раньше, но дописан позже копии и по имени идёт вторым: решает время создания.
  const origin = w.session(id(2), history);
  sleep(30);
  w.session(id(1), [...history, prompt('after the fork', { uuid: 'u-fork' }), reply('m2', { calls: [adv()] })]);
  appendFileSync(origin, `${JSON.stringify(reply('m3'))}\n`);
  const r = await w.run({ by: 'session' });
  assert.equal(r.total.calls, 2);
  assert.equal(r.total.replies, 3);
  assert.equal(r.total.rounds, 2);
  const g = byKey(r);
  assert.equal(g[id(2)].calls, 1);
  assert.equal(g[id(2)].rounds, 1);
  assert.equal(g[id(1)].calls, 1);
  assert.equal(g[id(1)].rounds, 1);
}));

test('роли: журнал запусков, метка head, имя co- и . для остальных, субагенты отдельной ролью', () => inWorld(async (w) => {
  const call = (n) => [prompt(), reply(`m${n}`, { calls: [adv()] })];
  w.head(id(1));
  w.spawn([{ sessionId: id(2), role: 'executor', headId: id(1), name: 'co-looks-like-coord', project: 'demo' }]);
  w.session(id(1), call(1));
  w.session(id(2), [title('co-looks-like-coord'), ...call(2)]); // журнал важнее имени
  w.session(id(3), [title('old'), ...call(3), title('co-named')]); // последнее имя
  w.session(id(4), [title('.named'), ...call(4)]);
  w.session(id(5), [title('loose'), ...call(5)]);
  w.sub(id(1), 'agent-a', [prompt('task'), reply('s1', { calls: [adv(), adv()] }), reply('s2')]);
  w.sub(id(1), 'workflows/wf_1/agent-b', [prompt('task'), reply('s3', { calls: [adv()] })]);
  const r = await w.run({ by: 'role' });
  assert.deepEqual(r.groups.map((g) => [g.key, g.sessions, g.calls]), [['head', 1, 1], ['coord', 1, 1], ['executor', 2, 2], ['subagent', 1, 3], ['other', 1, 1]]);
  const g = byKey(r);
  assert.equal(g.subagent.maxPerSession, 3);
  assert.equal(g.subagent.rounds, 0);
  assert.equal(g.subagent.perRound, null);
  // Итог: сессии различные, а не сумма групп; максимум за сессию - с её субагентами.
  assert.equal(r.total.sessions, 5);
  assert.equal(r.total.sessionsWithAdvisor, 5);
  assert.equal(r.total.calls, 8);
  assert.equal(r.total.maxPerSession, 4);
  assert.equal(r.total.rounds, 5);
  assert.equal(r.total.perRound, 8 / 5);
}));

test('--by day: роли внутри дня, все ключи с нулями, сумма = calls дня', () => inWorld(async (w) => {
  const d2 = '2026-12-05T10:00:00.000Z';
  const d3 = '2026-12-06T10:00:00.000Z';
  w.head(id(1));
  w.session(id(1), [prompt(), reply('m1', { calls: [adv()] }), reply('m2')]);
  w.sub(id(1), 'agent-a', [prompt('task'), reply('s1', { calls: [adv()] })]);
  w.session(id(2), [title('.named'), prompt('a', { at: d2 }), reply('m3', { at: d2, calls: [adv(), adv()] })]);
  w.session(id(3), [reply('m4', { at: d2 }), prompt('no answer yet', { at: d3 })]); // день из одних промптов
  const r = await w.run({ by: 'day' });
  const zero = { calls: 0, replies: 0 };
  const empty = { head: zero, coord: zero, executor: zero, codex: zero, subagent: zero, other: zero };
  assert.deepEqual(r.groups.map((g) => [g.key, g.roles]), [
    ['2026-12-04', { ...empty, head: { calls: 1, replies: 2 }, subagent: { calls: 1, replies: 1 } }],
    ['2026-12-05', { ...empty, executor: { calls: 2, replies: 1 }, other: { calls: 0, replies: 1 } }],
    ['2026-12-06', empty],
  ]);
  for (const g of r.groups) {
    assert.deepEqual(Object.keys(g.roles), ['head', 'coord', 'executor', 'codex', 'subagent', 'other'], g.key);
    for (const field of ['calls', 'replies']) assert.equal(Object.values(g.roles).reduce((n, x) => n + x[field], 0), g[field], `${g.key} ${field}`);
  }
  for (const by of ['model', 'role', 'session', 'project']) {
    for (const g of (await w.run({ by })).groups) assert.equal('roles' in g, false, by);
  }
  const json = w.cli('--since', '2026-12-01', '--by', 'day', '--json');
  assert.deepEqual(json.json.groups[0].roles, r.groups[0].roles);
}));

test('раунды: служебные записи не считаются, письма и вставленный текст на [ или < - считаются', () => inWorld(async (w) => {
  const service = [
    '[Cross-session idle notice] "co-x" is idle', '[Cross-session delivery notice] held', '[Image: original 100x100, displayed at 50x50.]',
    '[Usage limit reached; a short grace allowance remains]', '[Earlier usage-limit notes no longer apply. Continue working]',
    '[Your previous response had no visible output.]', '<task-notification>\n<task-id>1</task-id>', '<system-reminder>\nnote', '<system-reminder id="1">',
    '<local-command-caveat>x', '<local-command-stdout>x', '<command-name>/compact</command-name>', '<bash-input>ls</bash-input>', '<bash-stdout>x',
    '(Re-invocation of /skill — the skill instructions were previously loaded)', 'Your claude.ai usage limit has reset. Continue the task', '## Context Usage\n',
    'Another Claude session sent a message:\n<agent-message from="a1">\nreport', '<agent-message from="a1">\nreport',
  ];
  const real = [
    'plain prompt', 'Another Claude session sent a message:\n<cross-session-message from="x">', '[claude-wt mail from co-x] text',
    '[10.11.26 12:00] Someone: pasted chat', '<pasted_content id="1">x', '<command-message>commit</command-message>', '<channel source="telegram">hi',
    '[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT] x',
  ];
  for (const t of service) assert.equal(isRound(prompt(t)), false, t);
  for (const t of real) assert.equal(isRound(prompt(t, { extra: { isMeta: true } })), true, t);
  assert.equal(isRound(prompt('summary of the conversation', { extra: { isCompactSummary: true } })), false);
  assert.equal(isRound(toolResult()), false);
  w.session(id(1), [...service.map((t) => prompt(t)), ...real.map((t) => prompt(t)), toolResult(), reply('m1', { calls: [adv()] })]);
  const r = await w.run();
  assert.equal(r.total.rounds, real.length);
  assert.equal(r.total.userRecords, real.length + service.length);
}));

test('раунды: письмо и набранное из очереди - раунд, task-notification и отчёт субагента из очереди - нет', () => inWorld(async (w) => {
  assert.equal(isRound(queued('<cross-session-message from="uds:x">\ngo\n</cross-session-message>')), true);
  assert.equal(isRound(queued('and check the docs')), true);
  assert.equal(isRound(queued([{ type: 'text', text: 'look' }, image])), true);
  assert.equal(isRound(queued('<task-notification>\n<task-id>1</task-id>', { mode: 'task-notification' })), false);
  assert.equal(isRound(queued('<agent-message from="a1">\nreport')), false);
  assert.equal(isRound({ type: 'attachment', attachment: { type: 'edited_text_file', prompt: 'x' } }), false);
  w.session(id(1), [
    prompt('start'), reply('m1'),
    queued('<cross-session-message from="uds:x">\ngo'), queued('and check the docs'),
    queued('<task-notification>\n<task-id>1</task-id>', { mode: 'task-notification' }),
    reply('m2', { calls: [adv(), adv(), adv()] }),
  ]);
  const r = await w.run();
  assert.equal(r.total.rounds, 3);
  assert.equal(r.total.perRound, 1);
  assert.equal(r.total.userRecords, 1, 'userRecords - только строковые user-записи, как у adv7');
}));

test('раунды: промпт с картинкой - раунд; результат инструмента с картинкой и список без картинки - нет', () => inWorld(async (w) => {
  const list = (content) => ({ type: 'user', uuid: `u-${seq++}`, timestamp: AT, message: { role: 'user', content } });
  const withImage = list([{ type: 'text', text: 'what is on the screenshot?' }, image]);
  const toolImage = list([{ type: 'tool_result', tool_use_id: 't1', content: [image] }, image]);
  const skillBody = list([{ type: 'text', text: 'Base directory for this skill: /x' }]);
  assert.equal(isRound(withImage), true);
  assert.equal(isRound(toolImage), false);
  assert.equal(isRound(skillBody), false);
  w.session(id(1), [withImage, toolImage, skillBody, reply('m1', { calls: [adv()] })]);
  const r = await w.run();
  assert.deepEqual([r.total.rounds, r.total.userRecords], [1, 0]);
}));

test('копия истории: письма из очереди и промпты с картинкой не считаются дважды', () => inWorld(async (w) => {
  const history = [
    queued('<cross-session-message from="uds:x">\ngo', { uuid: 'q-shared' }),
    { type: 'user', uuid: 'u-img', timestamp: AT, message: { role: 'user', content: [image] } },
    reply('m1', { calls: [adv()] }),
  ];
  w.session(id(1), history);
  sleep(30);
  w.session(id(2), [...history, queued('new one in the fork'), reply('m2', { calls: [adv()] })]);
  const r = await w.run({ by: 'session' });
  assert.equal(r.total.rounds, 3);
  const g = byKey(r);
  assert.deepEqual([g[id(1)].rounds, g[id(2)].rounds], [2, 1]);
}));

test('день - по Белграду, --until исключительно', () => inWorld(async (w) => {
  w.session(id(1), [
    prompt('a', { at: '2026-12-02T22:59:59.000Z' }), reply('m1', { at: '2026-12-02T22:59:59.000Z', calls: [adv()] }),
    prompt('b', { at: '2026-12-02T23:00:00.000Z' }), reply('m2', { at: '2026-12-02T23:00:00.000Z', calls: [adv()] }),
    reply('m3', { at: '2026-12-03T22:59:59.000Z' }),
    reply('m4', { at: '2026-12-03T23:00:00.000Z' }),
  ]);
  const days = await w.run();
  assert.deepEqual(days.groups.map((g) => [g.key, g.replies, g.calls, g.rounds]), [['2026-12-02', 1, 1, 1], ['2026-12-03', 2, 1, 1], ['2026-12-04', 1, 0, 0]]);
  const one = await w.run({ since: '2026-12-03', until: '2026-12-04' });
  assert.deepEqual([one.total.replies, one.total.calls, one.total.rounds], [2, 1, 1]);
}));

test('сообщение из строк по разные стороны полуночи - один ответ в дне первой строки', () => inWorld(async (w) => {
  w.session(id(1), [reply('m1', { at: '2026-12-02T22:59:59.000Z' }), reply('m1', { at: '2026-12-02T23:00:01.000Z', calls: [adv()] })]);
  assert.deepEqual((await w.run()).groups.map((g) => [g.key, g.replies, g.calls]), [['2026-12-02', 1, 1]]);
}));

test('файл с mtime раньше --since не читается', () => inWorld(async (w) => {
  const old = w.session(id(1), [reply('m1', { calls: [adv()] })]);
  w.session(id(2), [reply('m2', { calls: [adv()] })]);
  const before = new Date('2026-12-02T22:00:00Z'); // 23:00 2 декабря по Белграду
  utimesSync(old, before, before);
  assert.equal((await w.run({ since: '2026-12-03' })).total.calls, 1);
  assert.equal((await w.run({ since: '2026-12-02' })).total.calls, 2);
}));

test('--by model: раунд относится к модели следующего ответа, модель - семейство', () => inWorld(async (w) => {
  w.session(id(1), [
    prompt('a'), reply('m1', { model: OPUS, calls: [adv()] }),
    prompt('b'), reply('m2', { calls: [adv()] }), reply('m3', { calls: [adv()] }),
    prompt('c'), // без ответа после - модель предыдущего
  ]);
  const r = await w.run({ by: 'model' });
  assert.deepEqual(r.groups.map((g) => [g.key, g.replies, g.calls, g.rounds]), [['sonnet', 2, 2, 2], ['opus', 1, 1, 1]]);
}));

test('--by session: имя, модель, роль, вызовы субагентов в строке родителя; --by project', () => inWorld(async (w) => {
  w.spawn([{ sessionId: id(1), role: 'coord', headId: id(9), name: 'co-a', project: 'from-journal' }]);
  w.session(id(1), [title('co-a'), prompt(), reply('m1', { model: OPUS, calls: [adv()] })]);
  w.sub(id(1), 'agent-a', [reply('s1', { calls: [adv(), adv()] })]);
  w.session(id(2), [title('.b'), prompt(), reply('m2', { calls: [adv()], cwd: '/work/other' })]);
  w.session(id(3), [prompt(), reply('m3')]); // без вызовов - в топ не входит
  const r = await w.run({ by: 'session' });
  assert.deepEqual(r.groups.map((g) => [g.key, g.name, g.model, g.role, g.calls, g.subagentCalls]), [
    [id(1), 'co-a', 'opus', 'coord', 3, 2],
    [id(2), '.b', 'sonnet', 'executor', 1, 0],
  ]);
  assert.equal(r.total.sessions, 3);
  assert.match(r.text, /co-a/);
  assert.match(r.text, /^total\s/m);
  const p = await w.run({ by: 'project' });
  assert.deepEqual(p.groups.map((g) => [g.key, g.sessions, g.calls]), [['from-journal', 1, 3], ['demo', 1, 0], ['other', 1, 1]].sort((a, b) => b[2] - a[2]));
}));

test('по умолчанию - по дням за последние 7 дней; только --until - 7 дней до него', () => inWorld(async (w) => {
  w.session(id(1), [
    reply('m1', { at: '2026-11-30T12:00:00Z', calls: [adv()] }),
    reply('m2', { at: '2026-12-01T12:00:00Z', calls: [adv()] }),
    reply('m3', { at: '2026-12-07T12:00:00Z', calls: [adv()] }),
  ]);
  const now = Date.parse('2026-12-07T15:00:00Z');
  const r = await advisorReport([], {}, w.env, { now });
  assert.deepEqual([r.by, r.since, r.until], ['day', '2026-12-01', null]);
  assert.deepEqual(r.groups.map((g) => g.key), ['2026-12-01', '2026-12-07']);
  const u = await advisorReport([], { until: '2026-12-07' }, w.env, { now });
  assert.deepEqual([u.since, u.until, u.total.calls], ['2026-11-30', '2026-12-07', 2]);
}));

test('CLI: таблица, --json, битая строка не роняет отчёт', () => inWorld(async (w) => {
  w.session(id(1), [prompt(), '{"type":"assistant","message":{"id":', 'null', reply('m1', { calls: [adv(250000, 1500)] })]);
  const text = w.cli('--since', '2026-12-01');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^1 advisor call in 1 of 1 sessions since 2026-12-01/);
  assert.match(text.stdout, /^day\s+sessions\s+w\/adv\s+replies\s+calls\s+\/1k\s+\/round\s+max\s+adv in\s+adv out\s+in\/call$/m);
  assert.match(text.stdout, /^2026-12-04\s+1\s+1\s+1\s+1\s+1000\.0\s+1\.00\s+1\s+250\.0k\s+1\.5k\s+250\.0k$/m);
  assert.match(text.stderr, /1 unreadable line skipped/);
  const json = w.cli('--since', '2026-12-01', '--json');
  assert.equal(json.json.total.calls, 1);
}));

test('нет каталога транскриптов - пустой отчёт, код 0', () => inWorld(async (w) => {
  rmSync(join(w.dir, '.claude'), { recursive: true });
  const r = w.cli('--json');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.json.total.calls, 0);
}));

test('отказ на неверные флаги и аргументы', () => inWorld(async (w) => {
  for (const args of [['extra'], ['--by', 'week'], ['--since', 'x'], ['--until', '2026-13-01'], ['--since', '2026-12-03', '--until', '2026-12-03'], ['--file', 'x'], ['--spawns-extra', 'x'], ['--model', 'x']]) {
    const r = w.cli(...args);
    assert.equal(r.status, 1, args.join(' '));
  }
}));

test('скрытая по имени сессия не входит ни в ответы, ни в вызовы, в отчёте названа', () => inWorld(async (w) => {
  w.session(id(1), [title('real'), prompt(), reply('m1', { calls: [adv()] })]);
  w.session(id(2), [title('morning-time'), prompt(), reply('m2', { calls: [adv(), adv()] })]);
  w.sub(id(2), 'agent-1', [reply('m3', { calls: [adv()] })]);
  const r = await w.run();
  assert.deepEqual(r.warnings, []);
  assert.equal(r.total.calls, 1);
  assert.equal(r.total.replies, 1);
  assert.equal(r.total.sessions, 1);
  assert.equal(r.hidden, 1);
  assert.match(r.text, /1 session hidden by name is not counted/);
}));
