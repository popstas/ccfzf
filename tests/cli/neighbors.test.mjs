// claude-wt neighbors: записка о соседях — список, разница со снимком и режим --hook.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildNeighbors, diffNeighbors, render, renderDiff } from '../../cli/lib/neighbors.mjs';
import { codexHead, legacyWorld } from './legacy-world.mjs';
import { CLI } from './helpers.mjs';

const id = (n) => `${String(n).repeat(8)}-1111-2222-3333-444444444444`;
const [ME, MYHEAD, SISTER, MYKID, MYGRANDKID, OTHER, KID, GRANDKID, FORK, CLOSED] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(id);
const row = (sid, title, more = {}) => ({ id: sid, title, cwd: `/home/u/p/${title}`, live: true, kind: 'interactive', ...more });
const task = (text) => ({ task: { text, done: false, vault: 'home' } });
const child = (sessionId, headId, more = {}) => ({ sessionId, headId, ...more });
const build = (sessions, children = [], selfId = ME) => buildNeighbors({ sessions, children, selfId, home: '/home/u' });

const SESSIONS = [
  row(ME, 'me'), row(MYHEAD, 'boss', task('задача моего head')), row(SISTER, 'sister'), row(MYKID, 'mykid'), row(MYGRANDKID, 'mygrandkid'),
  row(OTHER, 'other', { ...task('чужая задача'), agent: { state: 'active' }, worktree: { path: '/home/u/p/other', branch: 'feat/x' } }),
  row(KID, 'kid'), row(GRANDKID, 'grandkid', task('своя задача внука')),
  row(FORK, 'fork', { kind: 'background' }), row(CLOSED, 'closed', { live: false }),
];
const CHILDREN = [child(ME, MYHEAD), child(SISTER, MYHEAD), child(MYKID, ME), child(MYGRANDKID, MYKID), child(KID, OTHER), child(GRANDKID, KID)];

test('buildNeighbors: без себя, своих предков и потомков, форков и закрытых; дети с отступом и задачей предка', () => {
  const got = build(SESSIONS, CHILDREN);
  assert.deepEqual(got.map((r) => [r.name, r.depth, r.task, r.inherited]), [
    ['sister', 0, 'задача моего head', true],
    ['other', 0, 'чужая задача', false],
    ['kid', 1, 'чужая задача', true],
    ['grandkid', 2, 'своя задача внука', false],
  ]);
  assert.deepEqual(got[1], { id: OTHER, name: 'other', dir: '~/p/other', branch: 'feat/x', task: 'чужая задача', inherited: false, state: 'working', depth: 0 });
  assert.equal(got[0].branch, null);
  assert.equal(got[0].state, 'waiting');
});

test('buildNeighbors: codex-ребёнок находится по agentId, скрытые не соседи, поля в одну строку и не длиннее предела', () => {
  const sessions = [row(OTHER, 'имя\nв две строки', { ...task(`длинная ${'😀'.repeat(200)}`), shell: 'sleep' }),
    row(KID, '', { cwd: '/srv/x' }), row(SISTER, 'srb', { hidden: true })];
  const got = build(sessions, [child('spawn-1', OTHER, { agent: 'codex', agentId: KID })]);
  assert.deepEqual(got.map((r) => r.name), ['имя в две строки', KID.slice(0, 8)]);
  assert.equal(Array.from(got[0].task).length, 100);
  assert.ok(got[0].task.isWellFormed());
  assert.equal(got[0].state, 'working');
  assert.deepEqual([got[1].depth, got[1].inherited, got[1].dir], [1, true, '/srv/x']);
  // Свой codex-ребёнок тоже не сосед.
  assert.deepEqual(build(sessions, [child('spawn-1', ME, { agent: 'codex', agentId: KID })]).map((r) => r.name), ['имя в две строки']);
});

test('buildNeighbors: цикл в записях никого не теряет', () => {
  assert.equal(build([row(OTHER, 'a'), row(KID, 'b')], [child(OTHER, KID), child(KID, OTHER)]).length, 2);
});

test('render: точный текст', () => {
  assert.equal(render(build(SESSIONS, CHILDREN)), [
    'Соседи:',
    'sister · ~/p/sister · задача моего head (та же задача) · ждёт',
    'other · ~/p/other, ветка feat/x · чужая задача · работает',
    '  kid · ~/p/kid · та же задача · ждёт',
    '    grandkid · ~/p/grandkid · своя задача внука · ждёт',
    'Обновить: claude-wt neighbors',
  ].join('\n'));
  assert.equal(render(build([row(OTHER, 'a')])).split('\n')[1], 'a · ~/p/a · без задачи · ждёт');
  assert.equal(render([]), 'Соседей нет\nОбновить: claude-wt neighbors');
});

test('render: «та же задача» без повтора, только когда текст напечатан выше по цепочке', () => {
  const lines = (sessions, children) => render(build(sessions, children)).split('\n').slice(1, -1);
  const family = [row(OTHER, 'a', task('дело')), row(KID, 'b'), row(GRANDKID, 'c')];
  const tree = [child(KID, OTHER), child(GRANDKID, KID)];
  assert.deepEqual(lines(family, tree), [
    'a · ~/p/a · дело · ждёт',
    '  b · ~/p/b · та же задача · ждёт',
    '    c · ~/p/c · та же задача · ждёт',
  ]);
  // Предок исключён (мой head): первый в цепочке печатает текст, дальше - коротко.
  assert.deepEqual(lines([row(MYHEAD, 'boss', task('дело')), ...family.slice(1)],
    [child(ME, MYHEAD), child(KID, MYHEAD), child(GRANDKID, KID)]), [
    'b · ~/p/b · дело (та же задача) · ждёт',
    '  c · ~/p/c · та же задача · ждёт',
  ]);
  // Задача от закрытого посредника: строкой выше другой текст, поэтому свой печатается.
  assert.deepEqual(lines([family[0], row(KID, 'b', { ...task('другое'), live: false }), family[2]], tree), [
    'a · ~/p/a · дело · ждёт',
    '  c · ~/p/c · другое (та же задача) · ждёт',
  ]);
});

test('render: лимит в 30 режет хвост дерева, предок напечатанной строки остаётся', () => {
  const solo = Array.from({ length: 28 }, (_, i) => row(`id-${i}`, `s${i}`));
  const family = [row(OTHER, 'a', task('дело')), row(KID, 'b'), row(GRANDKID, 'c')];
  assert.deepEqual(render(build([...solo, ...family], [child(KID, OTHER), child(GRANDKID, KID)])).split('\n').slice(29), [
    'a · ~/p/a · дело · ждёт',
    '  b · ~/p/b · та же задача · ждёт',
    'ещё 1',
    'Обновить: claude-wt neighbors',
  ]);
});

test('render: больше 30 - первые 30 и «ещё N»', () => {
  const many = Array.from({ length: 33 }, (_, i) => row(`id-${i}`, `s${i}`));
  const lines = render(build(many)).split('\n');
  assert.equal(lines.length, 33);
  assert.match(lines[30], /^s29 /);
  assert.deepEqual(lines.slice(31), ['ещё 3', 'Обновить: claude-wt neighbors']);
});

test('diffNeighbors: состояние и отступ - не изменения, переименование - одна строка', () => {
  const before = build([row(OTHER, 'a'), row(KID, 'b'), row(SISTER, 'c')]);
  const after = build([row(OTHER, 'a', { agent: { state: 'active' } }), row(KID, 'b2', { cwd: '/home/u/p/b' }), row(GRANDKID, 'd')],
    [child(OTHER, KID)]);
  const diff = diffNeighbors(before, after);
  assert.deepEqual([diff.added.map((r) => r.name), diff.gone.map((r) => r.name), diff.changed.map((r) => r.name)], [['d'], ['c'], ['b2']]);
  assert.equal(renderDiff(diff), [
    'Соседи, изменения:',
    '+ d · ~/p/d · без задачи · ждёт',
    '- c · ~/p/c · без задачи',
    '~ b2 (был b) · ~/p/b · без задачи · ждёт',
    'Обновить: claude-wt neighbors',
  ].join('\n'));
  assert.equal(renderDiff(diffNeighbors(before, before)), '');
});

// --- команда и --hook ------------------------------------------------------

let e;
let env;
const SNAP = () => `.ccfzf/neighbors/${e.me.sessionId}.json`;

beforeEach(() => {
  e = legacyWorld({ sessionId: ME });
  const bin = join(e.home, 'bin', 'ccfzf');
  writeFileSync(bin, '#!/bin/sh\n[ -f "$HOME/broken" ] && exit 1\ncat "$HOME/state.json"\n');
  chmodSync(bin, 0o755);
  env = { ...e.env, CCFZF_BIN: bin };
  sessions([row(ME, 'me'), row(OTHER, 'other')]);
});
afterEach(() => e.cleanup());

const sessions = (list) => e.write('state.json', { sessions: list });
const cli = (args, extra = {}) => spawnSync(process.execPath, [CLI, 'neighbors', ...args], { env, encoding: 'utf8', timeout: 10000, ...extra });

function hook(event = 'PostToolUse', more = {}) {
  const r = cli(['--hook'], { input: JSON.stringify({ session_id: e.me.sessionId, hook_event_name: event, ...more }) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  if (!r.stdout) return '';
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, event);
  return out.additionalContext;
}

test('команда: список и --json', () => {
  const r = cli([]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `Соседи:\nother · /home/u/p/other · без задачи · ждёт\nОбновить: claude-wt neighbors\n`);
  assert.deepEqual(JSON.parse(cli(['--json']).stdout).rows.map((x) => x.name), ['other']);
});

test('команда: сбой ccfzf - отказ 1 с причиной', () => {
  e.write('broken', '');
  const r = cli([]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /ccfzf --state/);
});

test('команда из Codex: своя сессия - по CODEX_THREAD_ID, а не по протёкшему id Claude', () => {
  env = { ...env, ...codexHead(e), CCFZF_BIN: env.CCFZF_BIN, CLAUDE_CODE_SESSION_ID: OTHER };
  sessions([row(env.CODEX_THREAD_ID, 'codex-me'), row(OTHER, 'other')]);
  assert.deepEqual(JSON.parse(cli(['--json']).stdout).rows.map((x) => x.name), ['other']);
});

test('--hook без метки и у субагента: пусто, снимка нет', () => {
  assert.equal(hook(), '');
  e.mark();
  assert.equal(hook('PostToolUse', { agent_id: 'a1' }), '');
  assert.ok(!e.exists(SNAP()));
});

test('--hook: полный список, дальше только изменения; SessionStart начинает заново', () => {
  e.mark();
  assert.match(hook('UserPromptSubmit'), /^Соседи:\nother · /);
  assert.equal(hook(), '', 'тот же список');
  sessions([row(ME, 'me'), row(OTHER, 'other', { agent: { state: 'active' } })]);
  assert.equal(hook(), '', 'смена только состояния');
  sessions([row(ME, 'me'), row(OTHER, 'other'), row(KID, 'kid')]);
  assert.match(hook(), /^Соседи, изменения:\n\+ kid · /);
  sessions([row(ME, 'me'), row(OTHER, 'other', task('новая')), row(KID, 'kid')]);
  assert.match(hook(), /^Соседи, изменения:\n~ other · .* · новая · ждёт\n/);
  sessions([row(ME, 'me'), row(OTHER, 'other', task('новая'))]);
  assert.match(hook(), /^Соседи, изменения:\n- kid · /);
  assert.equal(hook('SessionStart', { source: 'compact' }), '');
  assert.ok(!e.exists(SNAP()));
  assert.match(hook(), /^Соседи:\nother · /);
  assert.deepEqual(readdirSync(join(e.home, '.ccfzf/neighbors')), [`${ME}.json`], 'без .tmp');
});

test('--hook: соседей нет - молчит, первый появившийся приходит изменением', () => {
  e.mark();
  sessions([row(ME, 'me')]);
  assert.equal(hook(), '');
  sessions([row(ME, 'me'), row(OTHER, 'other')]);
  assert.match(hook(), /^Соседи, изменения:\n\+ other/);
});

test('--hook: сбой ccfzf и мусор на входе - молча 0, снимок цел', () => {
  e.mark();
  hook();
  const before = e.read(SNAP());
  e.write('broken', '');
  assert.equal(hook(), '');
  assert.deepEqual(e.read(SNAP()), before);
  for (const input of ['', 'не json', 'null', '{"session_id":"../x","hook_event_name":"PostToolUse"}']) {
    const r = cli(['--hook'], { input });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], input);
  }
});

test('--hook agy: PreInvocation возвращает injectSteps, пустой дифф и SessionStart возвращают {}', () => {
  e.mark();
  const agyHook = (event = 'PreInvocation', more = {}, extraEnv = {}) => {
    const r = spawnSync(process.execPath, [CLI, 'neighbors', '--hook'], {
      env: { ...env, CLAUDE_WT_AGENT: 'agy', ...extraEnv },
      input: JSON.stringify({ conversationId: e.me.sessionId, hookEventName: event, ...more }),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    return JSON.parse(r.stdout);
  };
  // Полный список
  const first = agyHook('PreInvocation');
  assert.match(first.injectSteps[0].systemMessage.systemMessage, /^Соседи:\nother · /);
  // Без изменений -> {}
  assert.deepEqual(agyHook('PreInvocation'), {});
  // Изменение -> дифф
  sessions([row(ME, 'me'), row(OTHER, 'other'), row(KID, 'kid')]);
  const diff = agyHook('PreInvocation');
  assert.match(diff.injectSteps[0].systemMessage.systemMessage, /^Соседи, изменения:\n\+ kid · /);
  // Субагент -> {}
  assert.deepEqual(agyHook('PreInvocation', {}, { ANTIGRAVITY_ROOT_CONVERSATION_ID: OTHER }), {});
  // SessionStart удаляет снимок и возвращает {}
  assert.deepEqual(agyHook('SessionStart'), {});
  assert.ok(!e.exists(SNAP()));
  // После SessionStart снова полный список
  const again = agyHook('PreInvocation');
  assert.match(again.injectSteps[0].systemMessage.systemMessage, /^Соседи:\nother · /);
  // Ошибка ccfzf -> всё равно {}
  e.write('broken', '');
  assert.deepEqual(agyHook('PreInvocation'), {});
});

test('codex afterRegister сбрасывает снимок и штамп neighbors на SessionStart', async () => {
  const { codex } = await import('../../cli/lib/bus/adapters/codex.mjs');
  const { mkdirSync } = await import('node:fs');
  const busDir = join(e.home, '.ccfzf', 'bus');
  const ndir = join(e.home, '.ccfzf', 'neighbors');
  mkdirSync(ndir, { recursive: true });
  const snap = join(ndir, `${ME}.json`);
  const stamp = join(ndir, `${ME}.checked`);
  writeFileSync(snap, '{"at":1,"rows":[]}\n');
  writeFileSync(stamp, '9999999999\n');
  const proc = { pid: process.pid, started: 100, boot: 'b1' };
  const bus = {
    dir: busDir,
    env: { ...env, CLAUDE_WT_AGENT: 'codex', CCFZF_BUS_DIR: busDir },
    now: Date.now,
    procOf: () => proc,
    adapters: { codex },
  };
  const res = await codex.hook(bus, {
    event: { hook_event_name: 'SessionStart', session_id: ME, transcript_path: '/tmp/t.jsonl', cwd: '/tmp', source: 'compact' },
    proc,
    at: Date.now(),
  }, { spawn: () => {} });
  assert.equal(res.code, 0);
  assert.ok(!e.exists(`.ccfzf/neighbors/${ME}.json`));
  assert.ok(!e.exists(`.ccfzf/neighbors/${ME}.checked`));
});
