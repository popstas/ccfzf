// Незнакомое непустое слово агента: команды над одной сессией отказывают, называя слово; читатели многих
// записей пропускают или помечают эту запись и идут дальше. Ветка Claude или Codex не берётся.
import './bus-guard.mjs';
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { legacyWorld, liveProcess, run, runAsync } from './legacy-world.mjs';
import { descendants } from '../../cli/lib/lineage.mjs';
import { summarize } from '../../cli/lib/stats.mjs';
import { buildTree } from '../../cli/lib/spend.mjs';
import { buildReport, renderReport } from '../../cli/lib/tree-cost.mjs';

const ID = (n) => `33333333-0000-4000-8000-${String(n).padStart(12, '0')}`;
const cleanups = [];
afterEach(() => { while (cleanups.length) cleanups.pop()(); });
function world() {
  const e = legacyWorld();
  cleanups.push(e.cleanup);
  e.mark();
  return e;
}
function sleeper() {
  const p = liveProcess();
  cleanups.push(p.kill);
  return p;
}

test('currentHead: CLAUDE_WT_AGENT=gemini - отказ; команды по своему CLAUDE_CODE_SESSION_ID работают', () => {
  const e = world();
  const env = { ...e.env, CLAUDE_WT_AGENT: 'gemini' };
  const head = run(['head', 'mark'], [], env);
  assert.equal(head.code, 1, head.stdout + head.stderr);
  assert.deepEqual(head.json, { ok: false, error: 'unknown agent: gemini' });
  const find = run(['session', 'find'], ['--list'], env);
  assert.equal(find.code, 0, find.stdout + find.stderr);
  assert.deepEqual(find.json.map((s) => s.name), ['boss']);
});

test('session close записи с agent gemini: отказ, спутники на месте', () => {
  const e = world();
  const sid = randomUUID();
  e.write(`.ccfzf/children/${sid}.json`, { sessionId: sid, name: 'kid', head: 'boss', headId: e.me.sessionId, agent: 'gemini', createdAt: 1 });
  e.write(`.ccfzf/prompts/${sid}.md`, 'x');
  const r = run(['session', 'close'], ['--session-id', sid], e.env);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.deepEqual(r.json, { ok: false, sessionId: sid, closed: false, why: 'unknown agent: gemini' });
  assert.equal(e.exists(`.ccfzf/prompts/${sid}.md`), true);
});

test('session end участника шины с tool gemini: отказ, /proc за agy не обходится', async () => {
  const e = world();
  const sid = randomUUID();
  const victim = sleeper();
  e.write(`.ccfzf/bus/members/${sid}.json`, { id: sid, tool: 'gemini', name: 'gem', cwd: '/p/x', pid: null, pidStarted: null, boot: null });
  // Ложный /proc: интерактивный agy держит presence-замок того же id - с обходом его бы закрыли.
  const procDir = join(e.home, 'proc');
  mkdirSync(join(procDir, 'sys', 'kernel', 'random'), { recursive: true });
  writeFileSync(join(procDir, 'self'), 'self\n');
  writeFileSync(join(procDir, 'sys', 'kernel', 'random', 'boot_id'), 'boot-test\n');
  mkdirSync(join(procDir, String(victim.pid), 'fd'), { recursive: true });
  writeFileSync(join(procDir, String(victim.pid), 'stat'), `${victim.pid} (agy) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n`);
  writeFileSync(join(procDir, String(victim.pid), 'cmdline'), 'agy\0');
  symlinkSync(`/x/presence/${sid}.lock`, join(procDir, String(victim.pid), 'fd', '3'));
  const r = await runAsync(['session', 'end'], ['--session-id', sid], { ...e.env, CCFZF_PROC_DIR: procDir, SESSION_END_WAIT_MS: '2000' });
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.deepEqual(r.json, { ok: false, error: 'unknown-agent', sessionId: sid, why: 'unknown agent: gemini' });
  process.kill(victim.pid, 0); // жив: сигнала не было
});

// Дерево с одной незнакомой записью среди двух понятных.
const HEAD = ID(1);
const CHILDREN = [
  { sessionId: ID(2), headId: HEAD, name: 'claude-kid' },
  { sessionId: ID(3), headId: HEAD, name: 'gem-kid', agent: 'gemini', agentId: ID(9) },
  { sessionId: ID(4), headId: HEAD, name: 'codex-kid', agent: 'codex', agentId: ID(8) },
];

test('descendants: у незнакомой записи нет ребра по agentId, остальные на месте', () => {
  const found = descendants(HEAD, '/nonexistent', CHILDREN);
  assert.deepEqual([...found].sort(), [ID(2), ID(3), ID(4), ID(8)].sort());
});

test('stats summarize: незнакомая роль - не исполнитель, счётчик unknownAgent', () => {
  const s = summarize([{ role: 'gemini' }, { role: 'executor' }, { role: 'coord' }, { role: 'codex' }]);
  assert.deepEqual([s.launches, s.executors, s.coord, s.codex, s.unknownAgent, s.unknown], [4, 1, 1, 1, 1, 0]);
});

test('spend buildTree: незнакомый узел помечен и не считается, остальные считаются', () => {
  const tree = buildTree({
    root: HEAD, children: CHILDREN,
    spawns: [{ sessionId: ID(5), headId: HEAD, name: 'gem-log', role: 'gemini' }],
  });
  const by = Object.fromEntries(tree.nodes.map((n) => [n.name || 'head', n]));
  for (const name of ['gem-kid', 'gem-log']) {
    assert.deepEqual([by[name].agent, by[name].counted, by[name].reason], ['gemini', false, 'unknown:gemini'], name);
  }
  assert.deepEqual([by['claude-kid'].counted, by['claude-kid'].agent], [true, undefined]);
  assert.equal(by['codex-kid'].agent, 'codex');
});

test('tree-cost: незнакомый узел - без денег и без open, в итог не входит', () => {
  const node = (id, depth, o = {}) => ({ id, parentId: depth ? HEAD : '', depth, name: '', createdAt: 0, counted: true, usd: 1, exact: true, ...o });
  const tree = { root: HEAD, totalUsd: 3, lowerBound: false, missing: [], heads: [HEAD], nodes: [node(HEAD, 0), node(ID(3), 1, { agent: 'gemini' })] };
  const live = new Map([[HEAD, {}], [ID(3), {}]]);
  const costs = { byId: new Map([[HEAD, 2], [ID(3), 5]]), rows: [] };
  for (const [source, total] of [['status.json', 3], ['loki', 2]]) {
    const r = buildReport(tree, { live, costs, source });
    const gem = r.sessions[1];
    assert.deepEqual([gem.usd, gem.open, gem.counted, gem.reason], [null, null, false, 'unknown:gemini'], source);
    assert.equal(r.sessions[0].open, true);
    assert.equal(r.totalUsd, total, source);
    assert.match(renderReport(r), /unknown agent gemini, not counted/);
  }
});
