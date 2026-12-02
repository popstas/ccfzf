import './bus-guard.mjs';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { put } from '../../cli/lib/bus/mailbox.mjs';
import { expectReply } from '../../cli/lib/bus/expect.mjs';
import { writeJson } from '../../cli/lib/bus/store.mjs';
import { BAD_RECORDS, fakeBus, journalLines, treeOf } from './bus-fake.mjs';
import { run } from './legacy-world.mjs';
import { legacyWorld as makeEnv, runAsync, liveProcess } from './legacy-world.mjs';

// claude-wt session close: закрыть своего ребёнка (SIGTERM, ждать выхода). Вывод и коды — как у close.mjs: 0/1.
// runAsync: занятый цикл событий не пожнёт убитый sleep, и close увидит зомби живым.

const CLOSE = ['session', 'close'];
let e;
let proc;
beforeEach(() => { e = makeEnv(); e.mark(); });
afterEach(() => { proc?.kill(); proc = undefined; e.cleanup(); });

// Мой живой ребёнок: настоящий процесс `sleep`, записанный сессией Claude.
function liveChild(record = {}, status = 'idle') {
  proc = liveProcess();
  const sid = randomUUID();
  e.write(`.claude/sessions/${proc.pid}.json`, { pid: proc.pid, sessionId: sid, name: 'kid', procStart: proc.procStart });
  e.agents([e.meAgent, { pid: proc.pid, cwd: '/p/x', kind: 'interactive', sessionId: sid, name: 'kid', status }]);
  e.write(`.ccfzf/children/${sid}.json`, { sessionId: sid, name: 'kid', head: 'boss', headId: e.me.sessionId, cwd: '/p/x', createdAt: 1, ...record });
  return sid;
}

test('close из head, который сам ребёнок', async () => {
  e.write(`.ccfzf/children/${e.me.sessionId}.json`, { sessionId: e.me.sessionId, head: 'top', headId: 'T' });
  const sid = liveChild();
  const r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '5'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.closed, true);
});

test('привязанный: closed и adopted:true', async () => {
  const sid = liveChild({ adopted: true });
  const r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '5'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.closed, true);
  assert.equal(r.json.adopted, true);
});

test('старая запись spawn: adopted:false', async () => {
  const sid = liveChild();
  assert.deepEqual(readdirSync(join(e.home, '.ccfzf/prompts')), []);
  const r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '5'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.closed, true);
  assert.equal(r.json.adopted, false);
});

test('busy привязанный: отказ с adopted', async () => {
  const sid = liveChild({ adopted: true }, 'busy');
  const r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '5'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.closed, false);
  assert.equal(r.json.adopted, true);
  process.kill(proc.pid, 0); // still alive: throws if it is gone
});

test('close удаляет копии промпта и файлы канала', async () => {
  const sid = liveChild();
  for (const ext of ['md', 'task.md', 'mcp.json', 'channels', 'fork', 'model', 'effort']) e.write(`.ccfzf/prompts/${sid}.${ext}`, 'x');
  e.write('.ccfzf/prompts/other.md', 'x');
  const r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '5'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(readdirSync(join(e.home, '.ccfzf/prompts')), ['other.md']);
});

// Отметка закрытия: без неё свежая отметка хука держала закрытого ребёнка
// живым в `ccfzf --state` ещё до HOOK_LIVE_TTL (2 мин) после выхода.
test('close кладёт <id>.closed.json рядом с состоянием хуков', async () => {
  const sid = liveChild();
  const before = Math.floor(Date.now() / 1000);
  const r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '5'], e.env);
  assert.equal(r.code, 0, r.stdout);
  const mark = e.read(`.claude/claude-wt/${sid}.closed.json`);
  assert.equal(mark.sessionId, sid);
  assert.equal(mark.by, e.me.sessionId);
  assert.ok(mark.closedAt >= before, JSON.stringify(mark));
});

test('отказ: отметки закрытия нет', async () => {
  const sid = liveChild({ head: 'other', headId: 'O' });
  const r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '1'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(e.exists(`.claude/claude-wt/${sid}.closed.json`), false);
});

// --- отказы: в CLI проверки те же, что в close.mjs ---

test('чужой ребёнок: not your child, процесс жив', async () => {
  const sid = liveChild({ head: 'other', headId: 'O' });
  const r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '1'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.deepEqual(r.json, { ok: false, sessionId: sid, name: 'kid', closed: false, why: 'not your child (head: other)', adopted: false });
  process.kill(proc.pid, 0);
});

test('не ребёнок ничей: закрывает пользователь', async () => {
  const sid = liveChild();
  e.write(`.ccfzf/children/${sid}.json`, '');
  const r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '1'], e.env);
  assert.equal(r.code, 1);
  assert.match(r.json.why, /not a child of any head/);
});

test('busy без --force — отказ; с --force — закрыт', async () => {
  const sid = liveChild({}, 'busy');
  let r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '1'], e.env);
  assert.equal(r.code, 1);
  assert.match(r.json.why, /child is busy/);
  r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '5', '--force'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.signal, 'SIGTERM');
  assert.equal(r.json.why, 'exited on SIGTERM');
});

test('pid не совпадает с реестром — сигнала нет', async () => {
  const sid = liveChild();
  e.write(`.claude/sessions/${proc.pid}.json`, { pid: proc.pid, sessionId: sid, name: 'kid', procStart: '1' });
  const r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '1'], e.env);
  assert.equal(r.code, 1);
  assert.match(r.json.why, new RegExp(`pid ${proc.pid} does not match the session registry`));
  process.kill(proc.pid, 0);
});

test('без метки head; метка мёртвой сессии; сам себя; не запущена; usage', () => {
  const ghost = '22222222-2222-4222-8222-222222222222';
  let r = run(CLOSE, ['--session-id', e.me.sessionId], e.env);
  assert.deepEqual(r.json, { ok: false, sessionId: e.me.sessionId, closed: false, why: 'a head does not close itself' });
  r = run(CLOSE, ['--session-id', ghost], e.env);
  assert.equal(r.code, 1);
  assert.equal(r.json.why, 'session is not running: nothing to close');
  assert.ok(!('adopted' in r.json), 'до чтения записи adopted нет');
  r = run(CLOSE, ['--session-id', 'nope'], e.env);
  assert.equal(r.code, 1);
  assert.match(r.json.why, /^usage: claude-wt session close --session-id <uuid>/);
  e.write(`.claude/sessions/${e.me.pid}.json`, { pid: e.me.pid, sessionId: 'someone-else', name: 'boss' });
  r = run(CLOSE, ['--session-id', ghost], e.env);
  assert.equal(r.json.detail, 'head mark of a session that is not alive');
  e.write(`.ccfzf/heads/${e.me.sessionId}.json`, '');
  r = run(CLOSE, ['--session-id', ghost], e.env);
  assert.equal(r.code, 1);
  assert.deepEqual(r.json, { ok: false, sessionId: ghost, closed: false, why: 'session-close только из head-сессии: вызови /head-session', detail: 'no head mark' });
});

// --- шина: close убирает участника, как msg leave; сбой шины закрытие не отменяет ---

const OTHER = 'cccccc03-0000';
const THIRD = 'dddddd04-0000';
const lid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const rec = (id) => ({
  id, tool: 'fake', name: id.slice(0, 6), cwd: '/w', pid: null, pidStarted: null, boot: null, joinedAt: 1, updatedAt: 1, registeredAt: 1,
});
const SENDER = { id: THIRD, tool: 'fake', name: 'third' };

// Шина с ребёнком sid и другим участником: у обоих письмо в ящике, у sid ещё запись приёмника.
// dir - каталог шины: по умолчанию ~/.ccfzf/bus подставного HOME, иначе CCFZF_BUS_DIR.
async function busWith(sid, { dir = join(e.home, '.ccfzf', 'bus') } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { bus } = fakeBus({ dir });
  for (const id of [sid, OTHER, THIRD]) writeJson(join(dir, 'members', `${id}.json`), rec(id));
  writeJson(join(dir, 'waiters', `${sid}.json`), { pid: 1, pidStarted: 1, boot: 'b' });
  for (const [n, to] of [[1, sid], [2, OTHER]]) {
    const r = await put(bus, { id: lid(n), from: SENDER, to, ts: 0, body: 'text' });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  return bus;
}
const at = (bus, ...p) => join(bus.dir, ...p);
const ls = (dir) => { try { return readdirSync(dir).sort(); } catch { return []; } };
const handed = (bus, to, msgId, from) => writeJson(at(bus, 'handed', to, `${msgId}.json`), { msgId, from, startedAt: 1, handedAt: 2 });
// Ответ close без меняющихся полей: pid у каждого ребёнка свой.
const answer = (r) => { const { pid, ...rest } = r.json; return rest; };
const CLOSED = (sid) => ({ ok: true, sessionId: sid, name: 'kid', closed: true, signal: 'SIGTERM', why: 'exited on SIGTERM', adopted: false });

test('close удаляет участника, ящик и его сроки; чужое ожидание ответа от него остаётся', async () => {
  const sid = liveChild();
  const bus = await busWith(sid);
  await expectReply(bus, { msgId: lid(3), owner: sid, recipients: [OTHER], minutes: 10 });
  await expectReply(bus, { msgId: lid(4), owner: OTHER, recipients: [sid], minutes: 10 });
  const r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '5'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(answer(r), CLOSED(sid));
  assert.equal(existsSync(at(bus, 'members', `${sid}.json`)), false, 'запись участника удалена');
  assert.equal(existsSync(at(bus, 'mail', sid)), false, 'ящик удалён');
  assert.equal(existsSync(at(bus, 'waiters', `${sid}.json`)), false, 'запись приёмника удалена');
  assert.equal(existsSync(at(bus, 'expect', `${lid(3)}.json`)), false, 'свой срок удалён');
  const theirs = JSON.parse(readFileSync(at(bus, 'expect', `${lid(4)}.json`), 'utf8'));
  assert.deepEqual(theirs.waiting, [{ ids: [sid] }], 'чужое ожидание ответа от него осталось');
  assert.deepEqual(ls(at(bus, 'members')), [`${OTHER}.json`, `${THIRD}.json`]);
  assert.equal(ls(at(bus, 'mail', OTHER)).length, 1, 'чужой ящик цел');
});

test('close удаляет записи handed, где сессия получатель или отправитель; остальные остаются', async () => {
  const sid = liveChild();
  const dir = join(e.home, 'elsewhere', 'bus');
  const bus = await busWith(sid, { dir });
  handed(bus, sid, lid(5), THIRD);
  handed(bus, OTHER, lid(6), sid);
  handed(bus, OTHER, lid(7), THIRD);
  handed(bus, THIRD, lid(8), OTHER);
  const r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '5'], { ...e.env, CCFZF_BUS_DIR: dir });
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(answer(r), CLOSED(sid));
  assert.equal(existsSync(at(bus, 'handed', sid)), false);
  assert.deepEqual(ls(at(bus, 'handed', OTHER)), [`${lid(7)}.json`]);
  assert.deepEqual(ls(at(bus, 'handed', THIRD)), [`${lid(8)}.json`]);
  assert.equal(existsSync(at(bus, 'members', `${sid}.json`)), false, 'CCFZF_BUS_DIR, а не ~/.ccfzf/bus');
  assert.equal(existsSync(join(e.home, '.ccfzf', 'bus')), false, 'каталог по умолчанию не создан');
});

test('ошибка шины не отменяет закрытие, вывод и код прежние', async () => {
  // Каталога шины нет: не ошибка, ничего не создаётся.
  let sid = liveChild();
  const missing = join(e.home, 'no', 'bus');
  let r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '5'], { ...e.env, CCFZF_BUS_DIR: missing });
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(answer(r), CLOSED(sid));
  assert.equal(existsSync(join(e.home, 'no')), false, 'каталог шины не создан');
  assert.equal(existsSync(join(e.home, '.ccfzf', 'bus')), false, 'и каталог по умолчанию тоже');
  proc.kill();

  // Вместо каталога шины обычный файл: блокировку не открыть.
  sid = liveChild();
  const file = join(e.home, 'bus-file');
  writeFileSync(file, 'x');
  r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '5'], { ...e.env, CCFZF_BUS_DIR: file });
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(answer(r), CLOSED(sid));
  assert.equal(r.stderr, '');
  assert.equal(readFileSync(file, 'utf8'), 'x');
  proc.kill();

  // Шина стоит: запись другого участника битая. Удаление участника - ошибка до первого удаления.
  sid = liveChild();
  const bus = await busWith(sid);
  const bad = at(bus, 'members', `${OTHER}.json`);
  writeFileSync(bad, BAD_RECORDS['битый JSON'](readFileSync(bad, 'utf8')));
  const before = treeOf(bus);
  r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '5'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(answer(r), CLOSED(sid));
  assert.equal(r.stderr, '');
  assert.deepEqual(treeOf(bus), before, 'ничего не удалено');
  assert.equal(e.exists(`.claude/claude-wt/${sid}.closed.json`), true, 'отметка закрытия на месте');
  const lines = journalLines(bus).filter((l) => l.ev === 'close-failed');
  assert.equal(lines.length, 1, JSON.stringify(journalLines(bus)));
  assert.equal(lines[0].id, sid);
  assert.ok(!JSON.stringify(lines[0]).includes(e.home), 'без путей');
});

test('отказ в закрытии не трогает ящик', async () => {
  for (const [record, status, why] of [
    [{ head: 'other', headId: 'O' }, 'idle', /not your child/],
    [{}, 'busy', /child is busy/],
  ]) {
    const sid = liveChild(record, status);
    const dir = join(e.home, `bus-${status}`);
    const bus = await busWith(sid, { dir });
    handed(bus, sid, lid(5), THIRD);
    await expectReply(bus, { msgId: lid(3), owner: sid, recipients: [OTHER], minutes: 10 });
    const before = treeOf(bus);
    const r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '1'], { ...e.env, CCFZF_BUS_DIR: dir });
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.json.why, why);
    assert.deepEqual(treeOf(bus), before);
    assert.deepEqual(journalLines(bus), []);
    process.kill(proc.pid, 0);
    proc.kill();
  }
});

// Голова закрывает сотни детей, и почти никто из них не вступал в шину: close такого ребёнка не создаёт в
// каталоге шины ни одного файла (и блокировок тоже). Вступившего - удаляет, как раньше.
test('close ребёнка вне шины не создаёт файлов в каталоге шины; вступившего удаляет', async () => {
  const joined = liveChild();
  const bus = await busWith(joined);
  proc.kill();
  const all = () => readdirSync(bus.dir, { recursive: true }).sort();
  const sid = liveChild();
  const before = all();
  let r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '5'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(answer(r), CLOSED(sid));
  assert.deepEqual(all(), before, 'ни блокировок, ни журнала, ни каталогов');
  proc.kill();
  proc = liveProcess();
  e.write(`.claude/sessions/${proc.pid}.json`, { pid: proc.pid, sessionId: joined, name: 'kid', procStart: proc.procStart });
  e.agents([e.meAgent, { pid: proc.pid, cwd: '/p/x', kind: 'interactive', sessionId: joined, name: 'kid', status: 'idle' }]);
  e.write(`.ccfzf/children/${joined}.json`, { sessionId: joined, name: 'kid', head: 'boss', headId: e.me.sessionId, cwd: '/p/x', createdAt: 1 });
  r = await runAsync(CLOSE, ['--session-id', joined, '--wait', '5'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(existsSync(at(bus, 'members', `${joined}.json`)), false, 'вступивший удалён');
  assert.equal(existsSync(at(bus, 'mail', joined)), false);
});
