// Бэкфилл журнала spawn-models по записям детей и транскриптам (спека 2026-12-04-model-stats-design.md).
// Временный HOME с фикстурами; живые ~/.ccfzf и ~/.claude не читаются.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_TMP } from './tmp.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli', 'scripts', 'spawn-models-backfill.mjs');
const DEC2 = Date.UTC(2026, 11, 2, 12) / 1000;
const NOV30 = Date.UTC(2026, 10, 30, 12) / 1000;

let home;
beforeEach(() => {
  home = mkdtempSync(join(TEST_TMP, 'claude-wt-backfill-'));
  put('.claude/settings.json', { model: 'opus', effortLevel: 'high' });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function put(rel, data) {
  const p = join(home, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data));
}

const INTRO = 'Ты дочерняя сессия head-сессии "boss" (sessionId h). Задачу head пришлёт отдельным сообщением.';
const FORK_INTRO = 'Ты НЕ head. Ты дочерняя сессия-форк head-сессии "boss" (sessionId h). Весь разговор выше - копия.';
const user = (text) => ({ type: 'user', message: { role: 'user', content: text } });
const shape = (advisor) => ({ type: 'api-request-shape', shape: { system: [], tools: [{ name: 'Bash' }, ...(advisor ? [{ type: 'advisor_20260301', name: 'advisor' }] : [])] } });
const asst = (model, effort) => ({ type: 'assistant', effort, message: { model, role: 'assistant', content: [] } });

function child(sid, { name = `.${sid}`, createdAt = DEC2, cwd = home, transcript, ...rest } = {}) {
  put(`.ccfzf/children/${sid}.json`, { sessionId: sid, name, head: 'boss', headId: 'h', cwd, createdAt, ...rest });
  if (transcript) put(`.claude/projects/-p-${sid}/${sid}.jsonl`, transcript.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

function backfill(...args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, HOME: home, TZ: 'UTC' }, encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch {}
  return { ...r, json };
}
const out = () => join(home, 'out', 'spawn-models.jsonl');
const lines = () => readFileSync(out(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('backfill: sonnet с advisor и effort по умолчанию - high?', () => {
  child('a1', { transcript: [user(INTRO), shape(true), asst('<synthetic>', 'high'), asst('claude-sonnet-5-5', 'high')] });
  const r = backfill('--out', out());
  assert.equal(r.status, 0, r.stderr);
  const [l] = lines();
  assert.deepEqual(l, { at: new Date(DEC2 * 1000).toISOString(), ok: true, sessionId: 'a1', name: '.a1', headId: 'h',
    project: l.project, cwd: home, role: 'executor', model: 'sonnet', noAdvisor: false, effort: 'high?', fork: false, env: null, backfill: true });
  assert.equal(r.json.written, 1);
});

test('backfill: opus без advisor - opus?, effort не по умолчанию - как есть', () => {
  child('b1', { name: 'co-x', transcript: [user(INTRO), shape(false), asst('claude-opus-5-5', 'low')] });
  backfill('--out', out());
  const [l] = lines();
  assert.equal(l.role, 'coord');
  assert.equal(l.model, 'opus?');
  assert.equal(l.noAdvisor, true);
  assert.equal(l.effort, 'low');
});

test('backfill: форк - модель и инструменты после вступления форка, fork true', () => {
  child('c1', { transcript: [user(INTRO), shape(true), asst('claude-opus-5-5', 'high'),
    user(FORK_INTRO), shape(false), asst('claude-sonnet-5-5', 'medium')] });
  backfill('--out', out());
  const [l] = lines();
  assert.equal(l.model, 'sonnet');
  assert.equal(l.noAdvisor, true);
  assert.equal(l.effort, 'medium');
  assert.equal(l.fork, true);
});

test('backfill: вступление строкой в content-массиве тоже якорь', () => {
  child('c2', { transcript: [shape(true), asst('claude-opus-5-5', 'high'),
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: FORK_INTRO }] } }, shape(true), asst('claude-haiku-5-5', 'high')] });
  backfill('--out', out());
  assert.equal(lines()[0].model, 'haiku');
});

test('backfill: codex - строка без транскрипта', () => {
  child('d1', { name: 'r-codex', agent: 'codex', agentId: 'x' });
  backfill('--out', out());
  const [l] = lines();
  assert.equal(l.role, 'codex');
  assert.equal(l.model, null);
});

test('backfill: неизвестное не выдумывается, adopted и старые пропускаются', () => {
  child('e1');
  child('e2', { transcript: [user(INTRO), shape(true)] });
  child('e3', { transcript: [user(INTRO), asst('claude-sonnet-5-5', 'high')] });
  child('e4', { adopted: true, transcript: [user('привет'), shape(true), asst('claude-sonnet-5-5', 'high')] });
  child('e5', { createdAt: NOV30, transcript: [user(INTRO), shape(true), asst('claude-sonnet-5-5', 'high')] });
  child('e6', { transcript: [user(INTRO), shape(true), asst('claude-sonnet-5-5', 'high')] });
  put('.ccfzf/children/broken.json', '{');
  const r = backfill('--out', out());
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lines().map((l) => l.sessionId), ['e6']);
  assert.deepEqual(r.json.skipped, { 'no-transcript': 1, 'no-model': 1, 'no-request-shape': 1, adopted: 1, 'before-since': 1, 'bad-record': 1 });
});

test('backfill: --since сдвигает границу', () => {
  child('f1', { createdAt: NOV30, transcript: [user(INTRO), shape(true), asst('claude-sonnet-5-5', 'high')] });
  backfill('--out', out(), '--since', '2026-11-30');
  assert.equal(lines().length, 1);
});

test('backfill: без --out и в живой журнал - отказ, ничего не написано', () => {
  child('g1', { transcript: [user(INTRO), shape(true), asst('claude-sonnet-5-5', 'high')] });
  const r = backfill();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--out/);
  const live = backfill('--out', join(home, '.ccfzf/stats/spawn-models.jsonl'));
  assert.equal(live.status, 1);
  assert.ok(!existsSync(join(home, '.ccfzf/stats')));
  assert.equal(backfill('--out', out(), '--since', 'x').status, 1);
});

test('backfill: привязанный ребёнок со вступлением spawn - строка с прежним head', () => {
  child('h1', { adopted: true, headId: 'new', prevHeadId: 'old', transcript: [user(INTRO), shape(true), asst('claude-sonnet-5-5', 'high')] });
  child('h2', { adopted: true, headId: 'new', transcript: [user('сам открыл'), shape(true), asst('claude-sonnet-5-5', 'high')] });
  child('h3', { adopted: true, createdAt: NOV30, transcript: [user('сам открыл'), shape(true), asst('claude-sonnet-5-5', 'high')] });
  const r = backfill('--out', out());
  assert.deepEqual(lines().map((l) => [l.sessionId, l.headId]), [['h1', 'old']]);
  assert.deepEqual(r.json.skipped, { adopted: 1, 'before-since': 1 });
});
