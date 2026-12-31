// claude-wt stats durations: время на задачу по транскриптам (cli/lib/durations.mjs, durations-parse.mjs).
// Транскрипты, дерево, журнал сна и вольт - синтетические, во временном HOME.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { runCli } from './helpers.mjs';
import { TEST_TMP } from './tmp.mjs';
import { parseTranscript } from '../../cli/lib/durations-parse.mjs';
import {
  aggregate, computeTask, dedupTurns, durationsReport, quantile, sleepWindows, subtract, typeOfCwd, union, vaultLabels,
} from '../../cli/lib/durations.mjs';

const id = (n) => `44444444-0000-4000-8000-${String(n).padStart(12, '0')}`;
const H = id(1); // root head
const C = id(2); // coord
const E = id(3); // исполнитель
const K = id(4); // консультант
const S = id(5); // одиночная сессия
const P = id(6); // claude -p
const DAY = '2026-12-10';
const at = (hm, day = DAY) => `${day}T${hm}:00.000Z`;
const MIN = 60000;
const NOW = Date.parse('2026-12-20T12:00:00Z');

// --- строки транскрипта ---
let seq = 0;
const uuid = () => `r-${seq++}`;
const human = (hm, text = 'сделай', extra = {}) => ({ type: 'user', uuid: uuid(), timestamp: at(hm), cwd: '/work/home', entrypoint: 'cli', origin: { kind: 'human' }, promptSource: 'typed', message: { role: 'user', content: text }, ...extra });
// Письмо другой сессии: user-запись isMeta с origin peer.
const peer = (hm, text = 'отчёт') => ({ type: 'user', uuid: uuid(), timestamp: at(hm), isMeta: true, origin: { kind: 'peer' }, promptSource: 'system', message: { role: 'user', content: `Another Claude session sent a message:\n${text}` } });
const say = (hm, text = 'ok', extra = {}) => ({ type: 'assistant', uuid: uuid(), timestamp: at(hm), cwd: '/work/home', entrypoint: 'cli', message: { id: `m-${seq++}`, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text }] }, ...extra });
const tool = (hm, name, input = {}, tid = `t-${seq++}`) => ({ type: 'assistant', uuid: uuid(), timestamp: at(hm), message: { id: `m-${seq++}`, role: 'assistant', content: [{ type: 'tool_use', id: tid, name, input }] } });
const result = (hm, tid) => ({ type: 'user', uuid: uuid(), timestamp: at(hm), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: 'x' }] } });
const turnEnd = (hm) => ({ type: 'system', subtype: 'turn_duration', durationMs: 1, uuid: uuid(), timestamp: at(hm) });
const title = (name) => ({ type: 'custom-title', customTitle: name });
const skillBody = (hm) => ({ type: 'user', uuid: uuid(), timestamp: at(hm), isMeta: true, message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /x' }] } });

function world() {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-durations-'));
  const projects = join(dir, '.claude', 'projects');
  const kids = join(dir, 'children');
  const heads = join(dir, 'heads');
  const vault = join(dir, 'vault');
  const bin = join(dir, 'bin');
  for (const d of [projects, kids, heads, vault, bin, join(dir, '.ccfzf', 'stats')]) mkdirSync(d, { recursive: true });
  const env = {
    HOME: dir, CCFZF_CHILDREN_DIR: kids, CCFZF_HEADS_DIR: heads, CCFZF_VAULT_DIR: vault,
    CCFZF_SLEEP_LOG: join(dir, 'sleep.jsonl'), CCFZF_WORKTREES_FILE: join(dir, 'wt.json'),
  };
  const write = (file, recs) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, recs.map((r) => `${typeof r === 'string' ? r : JSON.stringify(r)}\n`).join(''));
    return file;
  };
  const state = { sessions: [], projects: [{ path: '/work/home', type: 'home' }, { path: '/work/job', type: 'work' }] };
  const w = {
    dir, env, vault,
    session: (sid, recs, proj = '-work-home') => write(join(projects, proj, `${sid}.jsonl`), recs),
    sub: (sid, name, recs, proj = '-work-home') => write(join(projects, proj, sid, 'subagents', `${name}.jsonl`), recs),
    child: (rec) => writeFileSync(join(kids, `${rec.sessionId}.json`), JSON.stringify(rec)),
    spawn: (rows) => appendFileSync(join(dir, '.ccfzf', 'stats', 'spawn-models.jsonl'), rows.map((r) => `${JSON.stringify({ at: at('09:00'), ok: true, ...r })}\n`).join('')),
    prs: (rows) => write(join(dir, '.ccfzf', 'stats', 'prs.jsonl'), rows),
    sleep: (rows) => write(env.CCFZF_SLEEP_LOG, rows),
    state,
    deps: (extra = {}) => ({ now: NOW, readState: () => state, readAgents: () => [], readHidden: () => new Set(), gh: async () => ({ ok: false, error: 'no gh in tests' }), ...extra }),
    run: (opts = {}, deps = {}) => durationsReport([], { since: DAY, until: '2026-12-12', ...opts }, env, w.deps(deps)),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
  return w;
}

async function inWorld(fn) {
  const w = world();
  try { await fn(w); } finally { w.cleanup(); }
}

const min = (s) => Math.round(s / 60);

// Дерево задачи: head H → coord C → исполнитель E (с субагентом), консультант K у H; PR исполнителя смержен в 14:15.
function scene(w) {
  w.session(H, [
    title('x-head'),
    human('10:00'), say('10:00', 'смотрю'), say('10:05', 'План готов.\n\n**1.** Делать так?\n- a) Да'), turnEnd('10:05'),
    human('10:20', '1a'), skillBody('10:21'), tool('10:22', 'Bash', { command: 'claude-wt wait set --kind external --ask "жду детей"' }), say('10:30', 'жду детей'), turnEnd('10:30'),
    peer('11:00'), say('11:10', 'PR #1 готов.\n\n**2.** Мержить #1? (ок)\n- a) Да'), turnEnd('11:10'),
    human('11:30', '.'), say('11:30', '.'), turnEnd('11:30'),
    human('13:10', '2a'), say('13:15', 'Смержено.'), turnEnd('13:15'),
  ]);
  w.session(C, [peer('10:25', 'задание'), say('10:35', 'раздал'), turnEnd('10:35')]);
  w.session(E, [
    peer('10:30', 'задание'), tool('10:40', 'AskUserQuestion', {}, 'ask1'), result('10:50', 'ask1'), say('11:00', 'PR #1'), turnEnd('11:00'),
  ], '-work-home-wt');
  w.sub(E, 'agent-1', [{ ...human('10:35', 'найди'), origin: undefined }, say('10:45', 'нашёл')], '-work-home-wt');
  w.session(K, [peer('10:06', 'вопрос'), say('10:08', 'ответ'), turnEnd('10:08')]);
  w.child({ sessionId: C, name: 'co-x', headId: H, createdAt: 1 });
  w.child({ sessionId: E, name: '.x-impl', headId: C, createdAt: 1 });
  w.child({ sessionId: K, name: '.consult', headId: H, createdAt: 1 });
  w.spawn([{ sessionId: C, name: 'co-x', headId: H, role: 'coord' }, { sessionId: K, name: '.consult', headId: H, role: 'executor' }]);
  w.prs([{ at: at('11:00'), sessionId: E, repo: 'me/x', number: 1, url: 'https://github.com/me/x/pull/1' }]);
  w.sleep([{ at: at('11:20'), event: 'on' }, { at: at('12:50'), event: 'off' }, { at: at('12:55'), event: 'off' }]);
}
const merged = async (args) => ({ ok: true, stdout: JSON.stringify({ number: Number(args[2]), url: `https://github.com/me/x/pull/${args[2]}`, state: 'MERGED', mergedAt: at('14:15'), files: [], commits: [] }) });

test('дерево: работа ∪ и Σ, роли, виды ожидания, сон, обрезка, пинг, external, мерж PR, срок', () => inWorld(async (w) => {
  scene(w);
  const r = await w.run({ json: true }, { gh: merged });
  assert.equal(r.code, 0, r.error);
  const t = r.tasks.find((x) => x.id === H);
  assert.ok(t, 'задача дерева есть');
  assert.equal(t.sessions, 4);
  // H 30, C 10, E 20 (без паузы AskUserQuestion), субагент 10, консультант 2.
  assert.equal(min(t.work_sum_s), 72);
  assert.deepEqual([t.work_head_s, t.work_coord_s, t.work_executor_s, t.work_subagent_s, t.work_consultant_s].map(min), [30, 10, 20, 10, 2]);
  // ∪: 10:00-10:05, 10:06-10:08, 10:20-10:45, 10:50-11:10, 13:10-13:15.
  assert.equal(min(t.work_union_s), 57);
  // decision: 10:05-10:20 без работы консультанта (13) + пауза AskUserQuestion без работы субагента (5).
  assert.equal(min(t.wait_decision_s), 18);
  // ok: 11:10 → 13:10 без сна 11:20-12:50 - 10 + 20 мин; пинг «.» ожидание не закрыл.
  assert.equal(min(t.wait_ok_s), 30);
  // read: после последнего хода до мержа PR (13:15 → 14:15), обрезано до 60 мин.
  assert.equal(min(t.wait_read_s), 60);
  // срок: 10:00 → мерж 14:15; простой - остаток.
  assert.equal(min(t.span_total_s), 255);
  assert.equal(min(t.idle_s), 255 - 57 - 18 - 30 - 60);
  assert.equal(t.done, true);
  assert.equal(t.type, 'home');
  assert.equal(t.name, 'x-head');
  const sum = t.work_union_s + t.wait_decision_s + t.wait_ok_s + t.wait_read_s + t.idle_s;
  assert.ok(Math.abs(sum - t.span_total_s) <= 2, `виды ожидания + работа ∪ + простой = срок (${sum} vs ${t.span_total_s})`);
}));

test('обрезка ожидания: --cap-wait 20 оставляет первые 20 минут, остальное - простой', () => inWorld(async (w) => {
  scene(w);
  const r = await w.run({ json: true, 'cap-wait': '20' }, { gh: merged });
  const t = r.tasks.find((x) => x.id === H);
  assert.equal(min(t.wait_ok_s), 20); // 10 до сна + 10 после
  assert.equal(min(t.wait_read_s), 20);
  assert.equal(min(t.wait_decision_s), 18); // 13 и 5 - каждое меньше 20
  assert.equal(r.capWaitMin, 20);
}));

test('без журнала сна - ожидание без вычета сна и предупреждение', () => inWorld(async (w) => {
  scene(w);
  rmSync(w.env.CCFZF_SLEEP_LOG);
  const r = await w.run({ json: true }, { gh: merged });
  const t = r.tasks.find((x) => x.id === H);
  assert.equal(min(t.wait_ok_s), 60);
  assert.ok(r.warnings.some((x) => x.includes('no sleep journal')));
}));

test('gh недоступен: срок по последнему ходу, предупреждение', () => inWorld(async (w) => {
  scene(w);
  const r = await w.run({ json: true });
  const t = r.tasks.find((x) => x.id === H);
  assert.equal(min(t.span_total_s), 195);
  assert.equal(min(t.wait_read_s), 0);
  assert.ok(r.warnings.some((x) => x.startsWith('gh: 1 PR unknown')));
}));

test('одиночная сессия - задача с ролью other и типом по cwd; claude -p не задача', () => inWorld(async (w) => {
  scene(w);
  w.session(S, [{ ...human('15:00'), cwd: '/work/job/sub' }, say('15:10', 'готово'), turnEnd('15:10')], '-work-job-sub');
  w.session(P, [{ ...human('15:00'), entrypoint: 'sdk-cli' }, { ...say('15:05'), entrypoint: 'sdk-cli' }], '-work-job');
  const r = await w.run({ json: true, by: 'type' }, { gh: merged });
  const s = r.tasks.find((x) => x.id === S);
  assert.equal(s.type, 'work');
  assert.equal(min(s.work_other_s), 10);
  assert.equal(s.tree, false);
  assert.equal(r.tasks.some((x) => x.id === P), false);
  assert.match(r.text, /1 non-interactive session \(claude -p\) not counted/);
  const g = Object.fromEntries(r.groups.map((x) => [x.key, x]));
  assert.equal(min(g.work.work_union_s), 10);
  assert.equal(min(g.home.work_union_s), 57);
  // Строки по дням и типу - контракт для выгрузки.
  const day = r.days.find((x) => x.day === DAY && x.type === 'home');
  for (const k of ['work_union_s', 'work_sum_s', 'wait_decision_s', 'wait_ok_s', 'wait_read_s', 'idle_s', 'tasks_done', 'span_median_s', 'parallel',
    'work_head_s', 'work_coord_s', 'work_executor_s', 'work_consultant_s', 'work_subagent_s', 'work_other_s']) assert.ok(Object.hasOwn(day, k), k);
  assert.equal(day.tasks_done, 1);
  assert.equal(day.span_median_s, 255 * 60);
  assert.equal(day.parallel, Math.round((72 / 57) * 100) / 100);
}));

test('живой root head и тишина меньше 7 дней - задача не закончена', () => inWorld(async (w) => {
  scene(w);
  const r = await w.run({ json: true }, { gh: merged, now: Date.parse('2026-12-12T12:00:00Z'), readAgents: () => [{ sessionId: H }] });
  assert.equal(r.tasks.find((x) => x.id === H).done, false);
  assert.equal(r.total.tasks_done, 0);
  const closed = await w.run({ json: true }, { gh: merged, now: Date.parse('2026-12-12T12:00:00Z'), readAgents: () => [] });
  assert.equal(closed.tasks.find((x) => x.id === H).done, true);
}));

test('--by role: Σ по ролям; --by task: подпись из tasks.md вольта', () => inWorld(async (w) => {
  scene(w);
  writeFileSync(join(w.vault, 'tasks.md'), '- [ ] Другое\n- [x] Сделать X для теста ➕ 2026-12-09 ✅ 2026-12-10\n\t- Сессия x-head\n\t- Проект: [[projects]]\n');
  const roles = await w.run({ by: 'role' }, { gh: merged });
  const g = Object.fromEntries(roles.groups.map((x) => [x.key, x]));
  assert.equal(min(g.head.work_sum_s), 30);
  assert.equal(min(g.consultant.work_sum_s), 2);
  const tasks = await w.run({ by: 'task' }, { gh: merged });
  assert.match(tasks.text, /Сделать X для теста \(44444444\)/);
  assert.equal(tasks.tasks.find((x) => x.id === H).labelSource, 'tasks.md');
}));

test('подпись: старое имя, которое теперь носит другая сессия, не подписывает задачу', () => inWorld(async (w) => {
  scene(w);
  // S раньше называлась x-head, теперь s-new; x-head сейчас - имя корня H.
  w.session(S, [title('x-head'), { ...human('15:00'), cwd: '/work/job' }, say('15:10'), turnEnd('15:10'), title('s-new')], '-work-job');
  writeFileSync(join(w.vault, 'tasks.md'), '- [x] Задача H\n\t- Сессия x-head\n- [x] Задача S\n\t- Сессия s-old\n');
  const r = await w.run({ by: 'task', json: true }, { gh: merged });
  assert.equal(r.tasks.find((x) => x.id === H).label, 'Задача H');
  assert.equal(r.tasks.find((x) => x.id === S).label, null);
  // Своё старое имя, никем не занятое, подписывает.
  writeFileSync(join(w.vault, 'tasks.md'), '- [x] Задача S\n\t- Сессия s-older\n');
  w.session(S, [title('s-older'), { ...human('15:00'), cwd: '/work/job' }, say('15:10'), turnEnd('15:10'), title('s-new')], '-work-job');
  const again = await w.run({ by: 'task', json: true }, { gh: merged });
  assert.equal(again.tasks.find((x) => x.id === S).label, 'Задача S');
}));

test('подпись: имя перед кириллицей - другое имя', () => inWorld(async (w) => {
  scene(w);
  writeFileSync(join(w.vault, 'tasks.md'), '- [x] Чужая\n\t- Сессия x-headовая\n- [x] Своя\n\t- Сессия x-head\n');
  const r = await w.run({ by: 'task', json: true }, { gh: merged });
  assert.equal(r.tasks.find((x) => x.id === H).label, 'Своя');
}));

test('кеш: повторный прогон не читает файлы, изменённый файл читается заново', () => inWorld(async (w) => {
  scene(w);
  const a = await w.run({}, { gh: merged });
  assert.ok(a.cache.misses >= 5);
  const b = await w.run({}, { gh: merged });
  assert.equal(b.cache.misses, 0);
  appendFileSync(join(w.dir, '.claude', 'projects', '-work-home', `${H}.jsonl`), `${JSON.stringify(human('16:00'))}\n${JSON.stringify(say('16:05'))}\n`);
  const c = await w.run({ json: true }, { gh: merged });
  assert.equal(c.cache.misses, 1);
  assert.equal(min(c.tasks.find((x) => x.id === H).work_head_s), 35);
}));

// Запись ребёнка числится под spawn id, а rollout назван по id треда (agentId); у принятого через head adopt - это один id.
for (const [what, extra] of [['spawn id и agentId', { sessionId: id(7) }], ['запись под id треда', {}]]) test(`ребёнок codex (${what}): ходы из rollout (task_started → task_complete) - работа исполнителя`, () => inWorld(async (w) => {
  scene(w);
  const X = '01a29000-0000-7000-8000-000000000001';
  w.child({ sessionId: X, ...(extra.sessionId ? { agentId: X } : {}), name: '.x-codex', headId: H, agent: 'codex', createdAt: 1, ...extra });
  const ev =(hm, type, turn) => ({ timestamp: at(hm), type: 'event_msg', payload: { type, turn_id: turn } });
  const file = join(w.dir, 'codex', 'sessions', '2026', '12', '10', `rollout-2026-12-10T12-00-00-${X}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, [{ timestamp: at('12:00'), type: 'session_meta', payload: { id: X, cwd: '/work/home' } },
    ev('12:00', 'task_started', 't1'), ev('12:30', 'task_complete', 't1'), ev('12:40', 'task_started', 't2')].map((r) => JSON.stringify(r)).join('\n'));
  const r = await durationsReport([], { since: DAY, until: '2026-12-12', json: true }, { ...w.env, CODEX_HOME: join(w.dir, 'codex') }, w.deps({ gh: merged }));
  const t = r.tasks.find((x) => x.id === H);
  assert.equal(t.sessions, 5);
  assert.equal(min(t.work_executor_s), 20 + 30); // незакрытый ход t2 не считается
}));

test('флаги: незнакомый --by, --cap-wait не число, аргументы - отказ', async () => {
  const env = { HOME: mkdtempSync(join(TEST_TMP, 'claude-wt-durations-flags-')) };
  try {
    assert.equal((await durationsReport([], { by: 'model' }, env)).code, 1);
    assert.equal((await durationsReport([], { 'cap-wait': '1h' }, env)).code, 1);
    assert.equal((await durationsReport(['x'], {}, env)).code, 1);
    assert.equal((await durationsReport([], { file: 'x' }, env)).code, 1);
  } finally { rmSync(env.HOME, { recursive: true, force: true }); }
});

test('CLI: stats durations --json с заглушками ccfzf и claude', () => inWorld(async (w) => {
  scene(w);
  const stub = (name, body) => { const p = join(w.dir, 'bin', name); writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755); return p; };
  writeFileSync(join(w.dir, 'state.json'), JSON.stringify(w.state));
  const env = {
    ...w.env,
    CCFZF_BIN: stub('ccfzf', `if [ "$1" = --hidden ]; then echo '[]'; else cat '${join(w.dir, 'state.json')}'; fi`),
    CLAUDE_BIN: stub('claude', "echo '[]'"),
    PATH: `${join(w.dir, 'bin')}:${process.env.PATH}`,
  };
  stub('gh', 'exit 1');
  const r = runCli(['stats', 'durations', '--since', DAY, '--until', '2026-12-11', '--cap-wait', '60', '--json'], env);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.by, 'day');
  assert.ok(j.days.some((d) => d.day === DAY && d.type === 'home' && d.work_union_s === 57 * 60));
  const text = runCli(['stats', 'durations', '--since', DAY, '--until', '2026-12-11'], env);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^1 task in \[2026-12-10, 2026-12-11\): work ∪ 0\.9h, Σ 1\.2h \(×1\.26\)/);
}));

// --- части ---

test('разбор: письмо isMeta - вход, тело скилла - нет; конец хода по turn_duration; вид ожидания', () => {
  const p = parseTranscript([
    human('10:00'), skillBody('10:01'), say('10:02', 'итог\n**1.** Да? (ок)\n**2.** Как? '), turnEnd('10:02'),
    // работа после конца хода без знакомого входа - новый ход, а не пауза внутри старого
    say('12:00', 'сам'), turnEnd('12:01'),
    peer('13:00'), tool('13:01', 'Bash', { command: 'claude-wt wait set --kind review --ask x' }), say('13:02', 'проверь'),
    human('14:00', ' . '), say('14:00', '.'),
  ].map((r) => JSON.stringify(r)).join('\n'));
  assert.deepEqual(p.turns.map((t) => [t.src, t.kind, (t.e - t.s) / MIN]), [
    ['human', 'decision', 2], ['other', 'read', 1], ['other', 'read', 2], ['dot', 'read', 0],
  ]);
});

test('разбор: пауза AskUserQuestion - в asks хода; wait set external', () => {
  const p = parseTranscript([
    human('10:00'), tool('10:01', 'AskUserQuestion', {}, 'q'), result('10:09', 'q'),
    tool('10:10', 'Bash', { command: 'claude-wt wait set --kind external --ask "дети"' }), say('10:11', '**1.** Ждать?'),
  ].map((r) => JSON.stringify(r)).join('\n'));
  assert.equal(p.turns.length, 1);
  assert.deepEqual(p.turns[0].asks, [[Date.parse(at('10:01')), Date.parse(at('10:09'))]]);
  assert.equal(p.turns[0].kind, 'external');
});

test('разбор: msg send --wait - ожидание external; --wait в тексте письма, у msg read и в heredoc - нет', () => {
  const kindOf = (command) => parseTranscript([
    human('10:00'), tool('10:01', 'Bash', { command }), say('10:02', '**1.** Да?'),
  ].map((r) => JSON.stringify(r)).join('\n')).turns[0].kind;
  for (const command of [
    'claude-wt msg send --to a --wait "ответ" \'текст\'',
    'claude-wt msg send --to a --reply-to b \\\n  --file f.md --wait="ответ"',
    'claude-wt wait set --kind decision --ask x; claude-wt msg send --to a --wait y z',
  ]) assert.equal(kindOf(command), 'external', command);
  for (const command of [
    'claude-wt msg send --to a \'про --wait в тексте\'',
    'claude-wt msg send --to a "claude-wt msg send --wait x"',
    'claude-wt msg read --wait --timeout 5',
    "cat > n <<'EOF'\nclaude-wt msg send --to a --wait x y\nEOF",
    'claude-wt msg send --to a x; echo --wait',
    '# claude-wt msg send --to a --wait x y: \nclaude-wt msg send --to a x',
    'claude-wt msg send --to a x # claude-wt msg send --wait',
  ]) assert.equal(kindOf(command), 'decision', command);
});

test('сон: последний on → первый off, повторный off и окно длиннее 16 ч не считаются', () => {
  const w = sleepWindows([
    { at: '2026-12-10T22:00:00Z', event: 'on' }, { at: '2026-12-10T23:00:00Z', event: 'on' },
    { at: '2026-12-11T06:00:00Z', event: 'off' }, { at: '2026-12-11T07:00:00Z', event: 'off' },
    { at: '2026-12-12T00:00:00Z', event: 'on' }, { at: '2026-12-12T17:00:00Z', event: 'off' },
    { at: 'мусор', event: 'on' },
  ]);
  assert.deepEqual(w, [[Date.parse('2026-12-10T23:00:00Z'), Date.parse('2026-12-11T06:00:00Z')]]);
});

test('интервалы: union и subtract', () => {
  assert.deepEqual(union([[5, 7], [1, 3], [2, 4], [8, 8]]), [[1, 4], [5, 7]]);
  assert.deepEqual(subtract([[0, 10], [20, 30]], [[2, 3], [5, 22], [29, 40]]), [[0, 2], [3, 5], [22, 29]]);
  assert.deepEqual(subtract([[0, 10]], []), [[0, 10]]);
});

test('дедуп копий истории: берётся самая длинная версия хода, даже если копия прочитана первой', () => {
  const copy = { born: 1, turns: [{ u: 'a', s: 0, e: 5 * MIN, src: 'human', kind: 'read' }] };
  const orig = { born: 2, turns: [{ u: 'a', s: 0, e: 9 * MIN, src: 'human', kind: 'read' }, { u: 'b', s: 20 * MIN, e: 21 * MIN, src: 'human', kind: 'read' }] };
  const kept = dedupTurns([copy, orig]);
  assert.deepEqual(kept.get(copy), []);
  assert.deepEqual(kept.get(orig).map((t) => t.u), ['a', 'b']);
  // В задаче Σ не задваивается: копия форка - сессия-ребёнок.
  const r = computeTask({ capMs: 60 * MIN, sessions: [
    { id: 'f', role: 'executor', speaker: false, sources: [copy] },
    { id: 'h', role: 'head', speaker: true, sources: [orig] },
  ] });
  assert.equal(r.units.reduce((n, u) => n + u.work.reduce((m, [a, b]) => m + b - a, 0), 0), 10 * MIN);
});

test('корень codex: ходы - работа, ожидания Стаса нет', () => {
  const turns = [{ u: 'a', s: 0, e: 10 * MIN, src: 'other', kind: 'read' }, { u: 'b', s: 60 * MIN, e: 70 * MIN, src: 'other', kind: 'read' }];
  const r = computeTask({ capMs: 60 * MIN, sessions: [{ id: 'c', role: 'head', speaker: true, sources: [{ born: 0, turns, codex: true }] }] });
  assert.deepEqual(r.waits.read, []);
  assert.equal(r.work.reduce((n, [a, b]) => n + b - a, 0), 20 * MIN);
});

test('по дням: интервалы режутся по полуночи Europe/Belgrade, задача - в день окончания', () => {
  // 22:30 → 00:30 по Белграду (UTC+1) = 21:30 → 23:30 UTC: 90 мин до полуночи, 30 после.
  const s = Date.parse('2026-12-10T21:30:00Z');
  const task = { id: 'x', type: 'home', project: 'p', done: true, ...computeTask({ capMs: 60 * MIN, sessions: [{ id: 'x', role: 'other', speaker: true, sources: [{ born: 0, turns: [{ u: 'a', s, e: s + 120 * MIN, src: 'human', kind: 'read' }] }] }] }) };
  task.endMs = task.end;
  const agg = aggregate([task], { fromMs: Date.parse('2026-12-09T23:00:00Z'), toMs: Date.parse('2026-12-11T23:00:00Z'), by: 'day' });
  assert.deepEqual(agg.days.map((d) => [d.day, d.work_union_s / 60, d.tasks_done]), [['2026-12-10', 90, 0], ['2026-12-11', 30, 1]]);
});

test('тип проекта: ближайший предок, путь из worktree - путь основного репо', () => {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-durations-type-'));
  try {
    const main = join(dir, 'repo');
    const wt = join(dir, 'repo-wt');
    mkdirSync(join(main, '.git', 'worktrees', 'wt'), { recursive: true });
    writeFileSync(join(main, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(main, '.git', 'worktrees', 'wt', 'commondir'), '../..\n');
    mkdirSync(join(wt, 'sub'), { recursive: true });
    writeFileSync(join(wt, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'wt')}\n`);
    const projects = [{ path: dir, type: 'home' }, { path: join(main, 'sub'), type: 'work' }];
    assert.equal(typeOfCwd(join(wt, 'sub'), projects), 'work');
    assert.equal(typeOfCwd(wt, projects), 'home');
    assert.equal(typeOfCwd('/elsewhere', projects), 'unknown');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('подпись из вольта: подпункт tasks.md - текст пункта, Log - своя строка, имя целиком', () => {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-durations-vault-'));
  try {
    writeFileSync(join(dir, 'tasks.md'), '- [x] Задача A ✅ 2026-12-10\n\t- Сессия a-head\n');
    mkdirSync(join(dir, 'Log', '2026', '12'), { recursive: true });
    writeFileSync(join(dir, 'Log', '2026', '12', '2026-12-10.md'), '- Сессия b-head сделала B\n- Сессия a-head-2 другое\n');
    const label = vaultLabels([{ vault: dir, tasks: 'tasks.md' }]);
    assert.deepEqual(label(['a-head']), { label: 'Задача A', source: 'tasks.md', vault: basename(dir), done: true });
    assert.equal(label(['b-head']).label, 'Сессия b-head сделала B');
    assert.equal(label(['a-head-2']).source, join('Log', '2026', '12', '2026-12-10.md'));
    assert.equal(label(['c-head']), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- сохранённые подписи и несколько вольтов ---

const storeOf = (w) => join(w.dir, '.ccfzf', 'stats', 'task-labels.json');
const append = (w, sid, rec) => appendFileSync(join(w.dir, '.claude', 'projects', '-work-home', `${sid}.jsonl`), `${JSON.stringify(rec)}\n`);
const tasksMd = (w, text) => writeFileSync(join(w.vault, 'tasks.md'), text);
const labelled = async (w, sid = H) => {
  const r = await w.run({ by: 'task', json: true }, { gh: merged });
  const t = r.tasks.find((x) => x.id === sid);
  return { label: t.label, source: t.labelSource, warnings: r.warnings, code: r.code };
};
const BLOCK = '- [x] Задача H\n\t- Сессия x-head\n';
const stored = (w) => JSON.parse(readFileSync(storeOf(w), 'utf8'));
const rec = (label, done) => ({ label, source: 'tasks.md', vault: 'vault', done });

test('подпись: вольты из CCFZF_VAULTS_CONFIG, секция без tasks пропущена; нет конфига - домашний вольт', () => inWorld(async (w) => {
  scene(w);
  delete w.env.CCFZF_VAULT_DIR;
  const put = (rel, text) => { mkdirSync(dirname(join(w.dir, rel)), { recursive: true }); writeFileSync(join(w.dir, rel), text); };
  put('a/tasks.md', '- [ ] Другое\n');
  put('b/todo.md', '- [x] Задача из второго\n\t- Сессия x-head\n');
  put('c/tasks.md', '- [x] Не та\n\t- Сессия x-head\n');
  put('projects/text/obsidian/home/tasks.md', '- [x] Задача домашнего\n\t- Сессия x-head\n');
  w.env.CCFZF_VAULTS_CONFIG = join(w.dir, 'vaults.md');
  assert.equal((await labelled(w)).label, 'Задача домашнего'); // файла конфига нет
  rmSync(storeOf(w));
  writeFileSync(w.env.CCFZF_VAULTS_CONFIG, `## sync\n\n- \`vault\`: \`${join(w.dir, 'c')}\`\n\n## one\n\n- \`vault\`: \`${join(w.dir, 'a')}\`\n- \`tasks\`: \`tasks.md\`\n\n## two\n\n- \`vault\`: \`~/b\`\n- \`tasks\`: \`todo.md\`\n`);
  const r = await labelled(w);
  assert.deepEqual([r.label, r.source], ['Задача из второго', 'todo.md']);
}));

test('подпись сохраняется: удалённый из tasks.md блок и переименование её не теряют', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, BLOCK);
  assert.equal((await labelled(w)).label, 'Задача H');
  assert.deepEqual(stored(w), { [H]: { label: 'Задача H', source: 'tasks.md', vault: 'vault', done: true } });
  assert.equal(statSync(storeOf(w)).mode & 0o777, 0o600);
  const ino = statSync(storeOf(w)).ino;
  await labelled(w);
  assert.equal(statSync(storeOf(w)).ino, ino); // без изменений файл не переписывается
  tasksMd(w, '- [ ] Другое\n');
  const gone = await labelled(w);
  assert.deepEqual([gone.label, gone.source], ['Задача H', 'tasks.md']);
  append(w, H, title('y-head'));
  assert.equal((await labelled(w)).label, 'Задача H');
}));

test('подпись: сохранённая не переходит к сессии, занявшей старое имя', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, BLOCK);
  await labelled(w);
  append(w, H, title('y-head'));
  w.session(S, [title('x-head'), { ...human('15:00'), cwd: '/work/job' }, say('15:10'), turnEnd('15:10')], '-work-job');
  tasksMd(w, '- [ ] Другое\n');
  assert.equal((await labelled(w, S)).label, null);
  tasksMd(w, '- [x] Задача S\n\t- Сессия x-head\n');
  assert.equal((await labelled(w, S)).label, 'Задача S');
  assert.equal((await labelled(w, H)).label, 'Задача H');
}));

test('подпись: новая сессия с именем закрытой не перезаписывает её сохранённую', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, BLOCK);
  await labelled(w);
  w.session(S, [title('x-head'), { ...human('15:00'), cwd: '/work/job' }, say('15:10'), turnEnd('15:10')], '-work-job');
  tasksMd(w, '- [x] Задача S\n\t- Сессия x-head\n');
  assert.equal((await labelled(w, H)).label, 'Задача H');
  assert.equal((await labelled(w, S)).label, 'Задача S');
  const saved = JSON.parse(readFileSync(storeOf(w), 'utf8'));
  assert.deepEqual([saved[H].label, saved[S].label], ['Задача H', 'Задача S']);
}));

test('подпись: изменённый текст задачи обновляет сохранённую', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, BLOCK);
  await labelled(w);
  tasksMd(w, '- [x] Задача H, уточнённая\n\t- Сессия x-head\n');
  assert.equal((await labelled(w)).label, 'Задача H, уточнённая');
  assert.equal(JSON.parse(readFileSync(storeOf(w), 'utf8'))[H].label, 'Задача H, уточнённая');
}));

test('подпись: подпункт второго вольта важнее Log/ первого; из Log/ не сохраняется', () => inWorld(async (w) => {
  scene(w);
  delete w.env.CCFZF_VAULT_DIR;
  w.env.CCFZF_VAULTS_CONFIG = join(w.dir, 'vaults.md');
  const second = join(w.dir, 'second');
  mkdirSync(join(w.vault, 'Log'), { recursive: true });
  mkdirSync(second);
  writeFileSync(join(w.vault, 'Log', '2026-12-10.md'), '- Сессия x-head: строка лога\n');
  writeFileSync(w.env.CCFZF_VAULTS_CONFIG, [w.vault, second].map((v, i) => `## v${i}\n- \`vault\`: \`${v}\`\n- \`tasks\`: \`tasks.md\`\n`).join(''));
  assert.equal((await labelled(w)).label, 'Сессия x-head: строка лога');
  assert.equal(existsSync(storeOf(w)), false);
  writeFileSync(join(second, 'tasks.md'), BLOCK);
  assert.equal((await labelled(w)).label, 'Задача H');
  // Сохранённая тоже важнее строки лога.
  writeFileSync(join(second, 'tasks.md'), '');
  assert.equal((await labelled(w)).label, 'Задача H');
}));

test('подпись: битый task-labels.json - предупреждение, файл не тронут; не записалось - отчёт цел', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, BLOCK);
  for (const bad of ['{битый', '[1]']) {
    writeFileSync(storeOf(w), bad);
    const r = await labelled(w);
    assert.deepEqual([r.code, r.label], [0, 'Задача H']);
    assert.ok(r.warnings.some((x) => x.includes('task-labels.json')), bad);
    assert.equal(readFileSync(storeOf(w), 'utf8'), bad);
  }
  // Запись без строки source не роняет отчёт.
  writeFileSync(storeOf(w), JSON.stringify({ [H]: { label: 'x' } }));
  tasksMd(w, '');
  assert.equal((await labelled(w)).label, null);
  tasksMd(w, BLOCK);
  rmSync(storeOf(w));
  chmodSync(dirname(storeOf(w)), 0o500);
  try {
    const r = await labelled(w);
    assert.deepEqual([r.code, r.label], [0, 'Задача H']);
    assert.ok(r.warnings.some((x) => x.includes('task labels not saved')));
  } finally { chmodSync(dirname(storeOf(w)), 0o700); }
}));

test('подпись ребёнка со своей строкой сохраняется и переживает удаление блока', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, '- [ ] Задача ребёнка\n\t- Сессия co-x\n');
  await labelled(w);
  assert.deepEqual(stored(w), { [C]: rec('Задача ребёнка', false) });
  tasksMd(w, '- [ ] Другое\n');
  await labelled(w);
  assert.deepEqual(stored(w), { [C]: rec('Задача ребёнка', false) });
}));

test('подпись: ребёнок без своей строки не получает подпись корня', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, BLOCK);
  await labelled(w);
  assert.deepEqual(Object.keys(stored(w)), [H]);
}));

test('подпись: ребёнок, упомянутый только в Log/, не сохраняется', () => inWorld(async (w) => {
  scene(w);
  mkdirSync(join(w.vault, 'Log'), { recursive: true });
  writeFileSync(join(w.vault, 'Log', '2026-12-10.md'), '- Сессия co-x: строка лога\n');
  await labelled(w);
  assert.equal(existsSync(storeOf(w)), false);
}));

test('подпись: два ребёнка разных head с одним именем: строка вольта - про нового, у старого остаётся сохранённая', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, '- [x] Задача старого\n\t- Сессия .x-impl\n');
  await labelled(w);
  const twin = id(7);
  w.session(S, [title('s-head'), { ...human('15:00'), cwd: '/work/job' }, say('15:10'), turnEnd('15:10')], '-work-job');
  w.session(twin, [peer('15:01', 'задание'), say('15:05', 'готово'), turnEnd('15:05')], '-work-job');
  w.child({ sessionId: twin, name: '.x-impl', headId: S, createdAt: 2 });
  tasksMd(w, '- [ ] Задача нового\n\t- Сессия .x-impl\n');
  await labelled(w);
  assert.deepEqual(stored(w), { [E]: rec('Задача старого', true), [twin]: rec('Задача нового', false) });
}));

test('подпись: закрытие задачи меняет done на true при том же тексте', () => inWorld(async (w) => {
  scene(w);
  for (const [line, done] of [['- [ ] Задача H', false], ['- [x] Задача H', true], ['- Задача H', false]]) {
    tasksMd(w, `${line}\n\t- Сессия x-head\n`);
    await labelled(w);
    assert.deepEqual(stored(w)[H], rec('Задача H', done), line);
  }
}));

test('подпись: старая запись без vault и done дополняется, пока строка в вольте есть, и остаётся как была, когда её нет', () => inWorld(async (w) => {
  scene(w);
  const old = JSON.stringify({ [H]: { label: 'Задача H', source: 'tasks.md' } });
  writeFileSync(storeOf(w), old);
  tasksMd(w, '- [ ] Другое\n');
  assert.equal((await labelled(w)).label, 'Задача H');
  assert.equal(readFileSync(storeOf(w), 'utf8'), old);
  tasksMd(w, BLOCK);
  await labelled(w);
  assert.deepEqual(stored(w)[H], rec('Задача H', true));
}));

test('подпись ребёнка: имя читается как в --state - `└имя` и точка после не мешают', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, '- [ ] Задача coord\n\t- Сессия └co-x\n- [ ] Задача исполнителя\n\t- Сессия .x-impl.\n');
  await labelled(w);
  assert.deepEqual(stored(w), { [C]: rec('Задача coord', false), [E]: rec('Задача исполнителя', false) });
}));

test('подпись ребёнка: из нескольких задач - как в --state: открытая, затем свежая по ➕', () => inWorld(async (w) => {
  scene(w);
  const block = (line) => `${line}\n\t- Сессия co-x\n`;
  tasksMd(w, ['- [x] Первая ➕ 2026-12-01', '- [ ] Открытая ➕ 2026-12-02', '- [ ] Открытая свежая ➕ 2026-12-05', '- [x] Закрытая свежая ➕ 2026-12-09'].map(block).join(''));
  await labelled(w);
  assert.deepEqual(stored(w)[C], rec('Открытая свежая', false));
}));

test('подпись ребёнка: имя - всё слово, `co-x/y` и `co-x+y` - другие сессии', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, '- [ ] Чужая\n\t- Сессия co-x/y\n- [ ] Тоже чужая\n\t- Сессия co-x+y\n');
  await labelled(w);
  assert.equal(existsSync(storeOf(w)), false);
  tasksMd(w, '- [ ] Своя\n\t- Сессия `co-x`; #12\n');
  await labelled(w);
  assert.deepEqual(stored(w), { [C]: rec('Своя', false) });
}));

test('подпись ребёнка: заметка между задачей и подпунктом не подписывает; пункт без чекбокса - сам', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, '- [x] Задача\n\t- заметка\n\t\t- Сессия co-x\n- Пункт\n\t- Сессия .x-impl\n');
  await labelled(w);
  assert.deepEqual(stored(w), { [C]: rec('Задача', true), [E]: rec('Пункт', false) });
}));

test('подпись ребёнка: только подпункт `- Сессия`, упоминание в тексте не в счёт', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, '- [ ] Проверить, что Сессия co-x закрыта\n- [x] Задача\n\t- см. Сессия .x-impl\n');
  await labelled(w);
  assert.equal(existsSync(storeOf(w)), false);
}));

test('подпись ребёнка: отступ табуляцией - четыре колонки, как в --state', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, '- [ ] Верхняя\n  - [x] Вложенная\n\t- Сессия co-x\n');
  await labelled(w);
  assert.deepEqual(stored(w)[C], rec('Вложенная', true));
}));

test('подпись: тёзка вне периода отчёта тоже считается - старый ребёнок не берёт строку нового', () => inWorld(async (w) => {
  scene(w);
  const twin = id(7);
  const later = (row) => ({ ...row, timestamp: at('15:00', '2026-12-15') });
  w.session(S, [title('s-head'), later({ ...human('15:00'), cwd: '/work/job' }), later(turnEnd('15:00'))], '-work-job');
  w.session(twin, [later(peer('15:00', 'задание')), later(say('15:00', 'готово')), later(turnEnd('15:00'))], '-work-job');
  w.child({ sessionId: twin, name: '.x-impl', headId: S, createdAt: 2 });
  tasksMd(w, '- [ ] Задача нового\n\t- Сессия .x-impl\n');
  await labelled(w); // период теста кончается 12.12: дерево нового вне его
  assert.equal(existsSync(storeOf(w)), false);
}));

test('подпись ребёнка: подпункт без пункта-родителя не подписывает, сохранённую не затирает', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, '- [ ] Задача\n\t- Сессия co-x\n');
  await labelled(w);
  tasksMd(w, '- Сессия co-x\n- [ ] Другая\n## Раздел\n\t- Сессия co-x\n');
  await labelled(w);
  assert.deepEqual(stored(w)[C], rec('Задача', false));
}));

test('подпись ребёнка: абзац с отступом внутри блока задачи её не закрывает', () => inWorld(async (w) => {
  scene(w);
  tasksMd(w, '- [x] Задача\n  абзац\n    - Сессия co-x\n');
  await labelled(w);
  assert.deepEqual(stored(w)[C], rec('Задача', true));
}));

// --- до main: merged / closed ---

const T0 = Date.parse('2026-12-10T10:00:00Z');
const lead = (turnMin, { merges = [], closes = [], id = 'x', done = true } = {}) => {
  const r = computeTask({ capMs: 60 * MIN, merges: merges.map((m) => T0 + m * MIN), sessions: [{ id, role: 'other', speaker: true, sources: [{ born: 0, closes: closes.map((c) => T0 + c * MIN), turns: [{ u: id, s: T0, e: T0 + turnMin * MIN, src: 'human', kind: 'read' }] }] }] });
  return { id, type: 'home', project: 'p', done, endMs: r.end, ...r };
};
const WIN = { fromMs: Date.parse('2026-12-09T23:00:00Z'), toMs: Date.parse('2026-12-20T23:00:00Z'), by: 'type' };
const mins = (s) => s / 60;

test('до main: merged - последний мерж; два PR берут поздний; близкие и ранние start не считаются', () => {
  const t = lead(10, { merges: [-5, 30, 90] });
  assert.equal(t.endKind, 'merged');
  assert.equal(t.mergedAt, T0 + 90 * MIN);
  assert.equal(t.endAt, T0 + 90 * MIN);
  assert.equal(t.end, T0 + 90 * MIN); // срок как раньше: до последнего мержа
  assert.equal(lead(10, { merges: [-5] }).endKind, null);
});

test('до main: closed - только close-task; и PR, и close-task - merged; без обоих - вне метрики', () => {
  const c = lead(10, { closes: [4, 8] });
  assert.deepEqual([c.endKind, c.closedAt, c.mergedAt, c.end], ['closed', T0 + 8 * MIN, null, T0 + 10 * MIN]);
  const both = lead(10, { merges: [60], closes: [9] });
  assert.deepEqual([both.endKind, both.endAt], ['merged', T0 + 60 * MIN]);
  assert.equal(both.closedAt, T0 + 9 * MIN);
  const none = lead(10, { closes: [-3] });
  assert.deepEqual([none.endKind, none.endAt, none.mergedAt, none.closedAt], [null, null, null, null]);
});

test('до main: агрегаты merged и closed отдельно, незаконченная и без конца - вне метрики', () => {
  const tasks = [
    lead(10, { id: 'a', merges: [60] }), lead(10, { id: 'b', merges: [120] }), lead(10, { id: 'c', merges: [600] }),
    lead(10, { id: 'd', closes: [20] }), lead(10, { id: 'e', closes: [40] }),
    lead(10, { id: 'f' }), lead(10, { id: 'g', merges: [30], done: false }),
  ];
  const { total, days } = aggregate(tasks, WIN);
  assert.deepEqual([total.tasks_merged, total.tasks_closed], [3, 2]);
  assert.deepEqual([total.lead_merged_median_s, total.lead_merged_p90_s].map(mins), [120, 504]); // idx 1.8: 120 + 0.8 * 480 = 504
  assert.deepEqual([total.lead_closed_median_s, total.lead_closed_p90_s].map(mins), [30, 38]);
  assert.equal(total.span_p90_s, Math.round(quantile(tasks.filter((t) => t.done).map((t) => (t.end - t.start) / 1000), 0.9)));
  assert.deepEqual([days[0].tasks_merged, days[0].tasks_closed], [3, 2]);
  assert.equal(aggregate([lead(10, { id: 'f' })], WIN).total.lead_merged_median_s, null);
});

test('до main: день - по дню конца (endAt), вне окна по endAt не считается', () => {
  // старт 10 дек, мерж через 2 суток - строка 12 дек; окно, где мержа ещё нет, его не берёт
  const t = lead(10, { merges: [2 * 24 * 60] });
  const days = aggregate([t], WIN).days;
  assert.deepEqual(days.filter((d) => d.tasks_merged).map((d) => d.day), ['2026-12-12']);
  assert.equal(aggregate([t], { ...WIN, toMs: Date.parse('2026-12-11T23:00:00Z') }).total.tasks_merged, 0);
});

test('перцентиль: линейная интерполяция как в numpy', () => {
  assert.equal(quantile([], 0.9), null);
  assert.equal(quantile([7], 0.9), 7);
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(quantile([10, 20, 30, 40, 50], 0.9), 46); // idx 3.6: 40 + 0.6 * 10
  assert.equal(quantile([50, 10, 40, 20, 30], 0.5), 30);
});

test('разбор: close-task - Skill и команда /close-task; упоминание в тексте не считается', () => {
  const cmd = (hm) => human(hm, '<command-message>close-task</command-message>\n<command-name>/close-task</command-name>\n<command-args>x</command-args>');
  const p = parseTranscript([
    human('10:00', 'закрой close-task и /close-task'), say('10:01', 'вызову close-task'),
    tool('10:02', 'Skill', { skill: 'commit' }), tool('10:03', 'Skill', { skill: 'close-task', args: 'x' }),
    cmd('10:05'), say('10:06', 'готово <command-name>/close-task</command-name>'),
  ].map((r) => JSON.stringify(r)).join('\n'));
  assert.deepEqual(p.closes, [Date.parse(at('10:03')), Date.parse(at('10:05'))]);
});

test('разбор: маркер /close-task внутри письма, блоков text и tool_result - не команда', () => {
  const mark = '<command-message>close-task</command-message>\n<command-name>/close-task</command-name>';
  const p = parseTranscript([
    human('10:00', `<cross-session-message from="x">пример:\n${mark}</cross-session-message>`),
    peer('10:01', `пример:\n${mark}`),
    { ...human('10:02'), message: { role: 'user', content: [{ type: 'text', text: mark }] } },
    { ...human('10:03'), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: mark }] } },
    human('10:04', mark, { isMeta: true }),
    human('10:05', `  \n${mark}`),
  ].map((r) => JSON.stringify(r)).join('\n'));
  assert.deepEqual(p.closes, [Date.parse(at('10:05'))]);
});

test('время шагов: steps_s и прогноз у задачи, медиана в сводке и колонка; без списков - null', () => inWorld(async (w) => {
  scene(w);
  w.session(S, [human('09:00'), say('09:05'), turnEnd('09:05')]);
  const t0 = Date.parse(at('10:00')) / 1000;
  const state = join(w.dir, '.claude', 'claude-wt');
  mkdirSync(state, { recursive: true });
  // Шаги задачи - списки корня: список coord не считается.
  writeFileSync(join(state, `${C}.steps.json`), JSON.stringify({ steps: [{}], startedAt: t0, finishedAt: t0 + 9999 }));
  writeFileSync(join(w.dir, '.ccfzf', 'stats', 'steps.jsonl'), [
    { at: at('10:30'), sessionId: H, startedAt: t0, finishedAt: t0 + 600, forecastMin: 15, count: 2 },
    { at: at('13:15'), sessionId: H, startedAt: t0 + 700, finishedAt: t0 + 1300, forecastMin: 5, count: 1 },
  ].map((r) => `${JSON.stringify(r)}\n`).join(''));
  const r = await w.run({ json: true }, { gh: merged });
  const t = r.tasks.find((x) => x.id === H);
  assert.deepEqual([t.steps_s, t.steps_forecast_min], [1200, 20]);
  const s = r.tasks.find((x) => x.id === S);
  assert.deepEqual([s.steps_s, s.steps_forecast_min], [null, null]);
  assert.equal(r.total.steps_median_s, 1200);
  assert.deepEqual(r.groups.map((g) => g.steps_median_s), [1200]);
  assert.equal(r.days.find((d) => d.type === 'home').steps_median_s, 1200);
  assert.ok(!('stepTimes' in r.total) && !('stepTimes' in r.days[0]));
  // 1200 с против первого прогноза 20 мин.
  assert.deepEqual([t.steps_ratio, s.steps_ratio], [1, null]);
  const ratios = (x) => [x.steps_ratio_median, x.steps_ratio_n, x.steps_within_25];
  assert.deepEqual(ratios(r.total), [1, 1, 1]);
  assert.deepEqual(r.groups.map(ratios), [[1, 1, 1]]);
  assert.deepEqual(ratios(r.days.find((d) => d.type === 'home')), [1, 1, 1]);
  const text = (await w.run({}, { gh: merged })).text;
  assert.match(text, /span med +steps med +fact\/fc/);
  assert.match(text, /^forecast: 1 task, median fact\/forecast 1, within 25% 1 \(100%\)$/m);
}));

test('точность прогноза: медиана, границы 0.75 и 1.25 включительно; без прогноза в счёт не идёт', () => {
  const at0 = Date.parse(at('10:00'));
  const task = (id, seconds, forecastMin) => ({
    id, type: 'home', project: 'x', start: at0, end: at0 + 60000, endMs: at0 + 60000, done: false, work: [], units: [],
    waits: { decision: [], ok: [], read: [] }, steps: { seconds, forecastMin, finishedAt: at0 / 1000 + 60 },
  });
  const tasks = [task('a', 450, 10), task('b', 750, 10), task('c', 762, 10), task('d', 444, 10), task('e', 60, null)];
  const { total } = aggregate(tasks, { fromMs: at0 - 1, toMs: at0 + 3600000, by: 'day' });
  assert.deepEqual([total.steps_ratio_n, total.steps_ratio_median, total.steps_within_25], [4, 1, 0.5]);
  const none = aggregate([task('e', 60, null)], { fromMs: at0 - 1, toMs: at0 + 3600000, by: 'day' }).total;
  assert.deepEqual([none.steps_ratio_n, none.steps_ratio_median, none.steps_within_25], [0, null, null]);
});
