import './bus-guard.mjs';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { put } from '../../cli/lib/bus/mailbox.mjs';
import { expectReply } from '../../cli/lib/bus/expect.mjs';
import { writeJson } from '../../cli/lib/bus/store.mjs';
import { procOf } from '../../cli/lib/bus/proc.mjs';
import { spawn } from 'node:child_process';
import { BAD_RECORDS, fakeBus, journalLines, treeOf } from './bus-fake.mjs';
import { agyHead, codexHead, run } from './legacy-world.mjs';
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
  for (const ext of ['md', 'task.md', 'mcp.json', 'channels', 'fork', 'model', 'effort', 'no-advisor']) e.write(`.ccfzf/prompts/${sid}.${ext}`, 'x');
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

test('Codex head closes only its own Codex child', async () => {
  const env = codexHead(e);
  const c = codexChild({ headId: env.CODEX_THREAD_ID });
  const args = ['--session-id', c.sid, '--wait', '5'];
  assert.equal((await runAsync(CLOSE, args, env)).code, 1);
  assert.ok(isAlive(proc.pid));
  assert.equal(run(['head','mark'], [], env).code, 0);
  const result = await runAsync(CLOSE, args, env);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(result.json.closed, true);
});

// --- codex-ребёнок (session spawn --agent codex): процесс - по agentId из записи участника шины ---

// Процесс codex: настоящий sleep (или игнорирующий SIGTERM), запись участника шины - как её пишет хук codex.
// member: дополнение записи участника, null - записи нет. Claude Code о нём не знает: в agents только head.
function codexChild(record = {}, member = {}, { ignoreTerm = false } = {}) {
  if (ignoreTerm) {
    // exec сохраняет игнорирование: SIGTERM не берёт сам sleep.
    const c = spawn('sh', ['-c', 'trap "" TERM; exec sleep 60'], { stdio: 'ignore' });
    proc = { pid: c.pid, kill: () => { try { c.kill('SIGKILL'); } catch {} } };
  } else proc = liveProcess();
  const sid = randomUUID();
  const agentId = randomUUID();
  const dir = join(e.home, '.ccfzf', 'bus');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (member !== null) {
    // Процесс читается после exec: до него pidStarted тот же, но cmdline ещё sh.
    const p = procOf(proc.pid);
    writeJson(join(dir, 'members', `${agentId}.json`), {
      id: agentId, tool: 'codex', name: 'kid-codex', cwd: '/p/x', pid: p.pid, pidStarted: p.started, boot: p.boot,
      joinedAt: 1, updatedAt: 1, registeredAt: 1, ...member,
    });
  }
  e.write(`.ccfzf/children/${sid}.json`, {
    sessionId: sid, name: 'kid-codex', head: 'boss', headId: e.me.sessionId, cwd: '/p/x', createdAt: 1, agent: 'codex', agentId, ...record,
  });
  return { sid, agentId, dir };
}
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('close codex: SIGTERM процессу из записи участника, closed: true, спутники <sid>.* удалены, участник ушёл из шины', async () => {
  const c = codexChild();
  for (const ext of ['md', 'task.md', 'agent']) e.write(`.ccfzf/prompts/${c.sid}.${ext}`, 'x');
  const sandboxFile = `.ccfzf/prompts/${c.sid}.sandbox`;
  const otherSandbox = `${randomUUID()}.sandbox`;
  e.write(sandboxFile, 'danger-full-access\n');
  e.write(`.ccfzf/prompts/${otherSandbox}`, 'workspace-write\n');
  e.write('.ccfzf/prompts/other.md', 'x');
  const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '5'], e.env);
  assert.equal(r.code, 0, r.stdout);
  const { pid, ...rest } = r.json;
  assert.equal(pid, proc.pid);
  assert.deepEqual(rest, {
    ok: true, sessionId: c.sid, name: 'kid-codex', agent: 'codex', agentId: c.agentId, closed: true, busy: 'unknown',
    signal: 'SIGTERM', why: 'exited on SIGTERM',
  });
  assert.equal(isAlive(proc.pid), false);
  assert.equal(e.exists(sandboxFile), false);
  assert.deepEqual(readdirSync(join(e.home, '.ccfzf/prompts')).sort(), [otherSandbox, 'other.md']);
  assert.equal(readFileSync(join(e.home, '.ccfzf/prompts', otherSandbox), 'utf8'), 'workspace-write\n');
  assert.equal(existsSync(join(c.dir, 'members', `${c.agentId}.json`)), false);
  assert.ok(existsSync(join(e.home, `.ccfzf/children/${c.sid}.json`)), 'запись ребёнка остаётся истории');
});

test('close codex: после clear - процесс по концу цепочки movedTo', async () => {
  const c = codexChild({}, { pid: null, pidStarted: null, boot: null, movedTo: '' });
  const next = randomUUID();
  const p = procOf(proc.pid);
  writeJson(join(c.dir, 'members', `${c.agentId}.json`), {
    id: c.agentId, tool: 'codex', name: 'kid-codex', cwd: '/p/x', pid: null, pidStarted: null, boot: null,
    joinedAt: 1, updatedAt: 1, registeredAt: 1, movedTo: next,
  });
  writeJson(join(c.dir, 'members', `${next}.json`), {
    id: next, tool: 'codex', name: 'kid-codex', cwd: '/p/x', pid: p.pid, pidStarted: p.started, boot: p.boot,
    joinedAt: 1, updatedAt: 1, registeredAt: 2,
  });
  const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '5'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.closed, true);
  assert.equal(isAlive(proc.pid), false);
});

test('close codex: нет agentId - отказ "codex has not joined the bus yet", никто не убит', async () => {
  const c = codexChild({ agentId: undefined });
  const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '1'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.closed, false);
  assert.equal(r.json.agent, 'codex');
  assert.match(r.json.why, /codex has not joined the bus yet/);
  assert.ok(isAlive(proc.pid));
});

test('close codex: процесс участника не тот, участника нет, не codex или процесс мёртв - "session is not running"', async () => {
  const cases = [
    ['другое время запуска', (p) => ({ pidStarted: p.started + 1 })],
    ['другая загрузка', () => ({ boot: 'other-boot' })],
    ['участник не codex', () => ({ tool: 'claude' })],
    ['участника нет', null],
  ];
  for (const [what, over] of cases) {
    const pre = liveProcess();
    const p = procOf(pre.pid);
    pre.kill();
    const c = codexChild({}, over === null ? null : over(p));
    if (over !== null) {
      // поля - от этого процесса, сдвиг - как в over
      const m = JSON.parse(readFileSync(join(c.dir, 'members', `${c.agentId}.json`), 'utf8'));
      const q = procOf(proc.pid);
      writeJson(join(c.dir, 'members', `${c.agentId}.json`), { ...m, pid: q.pid, pidStarted: q.started, boot: q.boot, ...over(q) });
    }
    const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '1'], e.env);
    assert.equal(r.code, 1, `${what}: ${r.stdout}`);
    assert.equal(r.json.closed, false, what);
    assert.match(r.json.why, /session is not running/, what);
    assert.ok(isAlive(proc.pid), what);
    proc.kill();
  }
  // Процесс уже закрылся сам.
  const c = codexChild();
  const dead = proc.pid;
  proc.kill();
  await proc.exited;
  const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '1'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /session is not running/);
  assert.equal(isAlive(dead), false);
});

test('close codex: чужой headId - отказ, как у Claude, даже без agentId', async () => {
  for (const record of [{ head: 'other', headId: 'O' }, { head: 'other', headId: 'O', agentId: undefined }]) {
    const c = codexChild(record);
    const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '1'], e.env);
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.json.closed, false);
    assert.match(r.json.why, /not your child \(head: other\)/);
    assert.ok(isAlive(proc.pid));
    proc.kill();
  }
});

test('close codex: SIGTERM не помог - без --kill отказ, с --kill SIGKILL', async () => {
  let c = codexChild({}, {}, { ignoreTerm: true });
  let r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '1'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.closed, false);
  assert.match(r.json.why, /did not exit after SIGTERM/);
  assert.ok(isAlive(proc.pid));
  proc.kill();
  c = codexChild({}, {}, { ignoreTerm: true });
  e.write(`.ccfzf/prompts/${c.sid}.agent`, 'codex\n');
  r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '1', '--kill'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.closed, true);
  assert.equal(r.json.signal, 'SIGKILL');
  assert.equal(isAlive(proc.pid), false);
  assert.equal(existsSync(join(e.home, `.ccfzf/prompts/${c.sid}.agent`)), false);
});

test('close codex: участник agentId больше не обслуживается (окно сделало resume другого треда) - отказ, окно может быть открыто', async () => {
  const c = codexChild({}, { pid: null, pidStarted: null, boot: null });
  const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '1'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.closed, false);
  assert.match(r.json.why, /no longer served by a process/);
  assert.match(r.json.why, /window may still be open/);
  assert.ok(isAlive(proc.pid));
});

// --- ESRCH: процесс вышел между проверкой pid и сигналом (preload подменяет process.kill) ---

const ESRCH_PRELOAD = fileURLToPath(new URL('./fixtures/kill-esrch.mjs', import.meta.url));
const esrchEnv = (signal) => ({ ...e.env, KILL_ESRCH_SIGNAL: signal, NODE_OPTIONS: `--import=${ESRCH_PRELOAD}` });

test('ESRCH на SIGTERM (Claude): уже вышел - закрыт, спутники удалены, отметка закрытия есть', async () => {
  const sid = liveChild();
  e.write(`.ccfzf/prompts/${sid}.md`, 'x');
  const r = await runAsync(CLOSE, ['--session-id', sid, '--wait', '5'], esrchEnv('SIGTERM'));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.closed, true);
  assert.equal(r.json.signal, 'SIGTERM');
  assert.match(r.json.why, /already exited/);
  assert.equal(existsSync(join(e.home, `.ccfzf/prompts/${sid}.md`)), false);
  assert.ok(existsSync(join(e.home, `.claude/claude-wt/${sid}.closed.json`)));
});

test('ESRCH на SIGTERM (codex): уже вышел - закрыт, спутники удалены, участник ушёл из шины', async () => {
  const c = codexChild();
  e.write(`.ccfzf/prompts/${c.sid}.agent`, 'codex\n');
  const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '5'], esrchEnv('SIGTERM'));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.closed, true);
  assert.match(r.json.why, /already exited/);
  assert.equal(existsSync(join(e.home, `.ccfzf/prompts/${c.sid}.agent`)), false);
  assert.equal(existsSync(join(c.dir, 'members', `${c.agentId}.json`)), false);
});

test('ESRCH на SIGKILL (codex, --kill): вышел после SIGTERM - закрыт, без SIGKILL в ответе', async () => {
  const c = codexChild({}, {}, { ignoreTerm: true });
  const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '1', '--kill'], esrchEnv('SIGKILL'));
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.closed, true);
  assert.equal(r.json.signal, 'SIGTERM');
  assert.equal(r.json.why, 'exited on SIGTERM');
  assert.equal(isAlive(proc.pid), false);
});

// --- спутники при отказе «не запущен» ---

const SIDE_ALL = ['md', 'task.md', 'mcp.json', 'channels', 'fork', 'model', 'effort', 'no-advisor', 'env', 'agent'];
const sideOf = (sid) => readdirSync(join(e.home, '.ccfzf/prompts')).filter((f) => f.startsWith(`${sid}.`)).sort();
const putSide = (sid, exts = SIDE_ALL) => { for (const ext of exts) e.write(`.ccfzf/prompts/${sid}.${ext}`, 'x'); };
const OLD = Math.floor(Date.now() / 1000) - 11 * 60; // claude-wt-new пишет createdAt в unix-секундах

test('не запущен (Claude): своя запись старше 10 минут - спутники удалены, sideRemoved: true', async () => {
  const sid = randomUUID();
  e.write(`.ccfzf/children/${sid}.json`, { sessionId: sid, name: 'kid', head: 'boss', headId: e.me.sessionId, cwd: '/p/x', createdAt: OLD });
  putSide(sid);
  e.write('.ccfzf/prompts/other.md', 'x');
  const r = run(CLOSE, ['--session-id', sid], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.why, 'session is not running: nothing to close');
  assert.equal(r.json.sideRemoved, true);
  assert.deepEqual(sideOf(sid), []);
  assert.deepEqual(readdirSync(join(e.home, '.ccfzf/prompts')), ['other.md']);
});

test('не запущен (Claude): без createdAt возраст - по mtime записи', async () => {
  const sid = randomUUID();
  e.write(`.ccfzf/children/${sid}.json`, { sessionId: sid, name: 'kid', headId: e.me.sessionId });
  putSide(sid, ['md']);
  let r = run(CLOSE, ['--session-id', sid], e.env);
  assert.equal(r.json.sideRemoved, false, 'свежий mtime - может ещё стартовать');
  assert.deepEqual(sideOf(sid), [`${sid}.md`]);
  const t = OLD;
  utimesSync(join(e.home, `.ccfzf/children/${sid}.json`), t, t);
  r = run(CLOSE, ['--session-id', sid], e.env);
  assert.equal(r.json.sideRemoved, true);
  assert.deepEqual(sideOf(sid), []);
});

test('не запущен (Claude): свежая, чужая или нет записи - спутники на месте, sideRemoved: false', async () => {
  const now = Math.floor(Date.now() / 1000);
  const cases = [
    ['свежая своя: ребёнок может ещё стартовать (.mcp.json claude читает после записи)', { headId: e.me.sessionId, createdAt: now }],
    ['старая чужая', { head: 'other', headId: 'O', createdAt: OLD }],
    ['записи нет', null],
  ];
  for (const [what, rec] of cases) {
    const sid = randomUUID();
    if (rec) e.write(`.ccfzf/children/${sid}.json`, { sessionId: sid, name: 'kid', cwd: '/p/x', ...rec });
    putSide(sid);
    const r = run(CLOSE, ['--session-id', sid], e.env);
    assert.equal(r.code, 1, `${what}: ${r.stdout}`);
    assert.equal(r.json.why, 'session is not running: nothing to close', what);
    assert.equal(r.json.sideRemoved, false, what);
    assert.equal(sideOf(sid).length, SIDE_ALL.length, what);
  }
});

test('не запущен (codex): процесса нет - спутники удалены, sideRemoved: true', async () => {
  const c = codexChild();
  putSide(c.sid, ['md', 'task.md', 'agent']);
  proc.kill();
  await proc.exited;
  const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '1'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /session is not running/);
  assert.equal(r.json.sideRemoved, true);
  assert.deepEqual(sideOf(c.sid), []);
});

test('codex ещё не вступил в шину: спутники на месте - он может ещё стартовать', async () => {
  const c = codexChild({ agentId: undefined });
  putSide(c.sid, ['md', 'task.md', 'agent']);
  const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '1'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /codex has not joined the bus yet/);
  assert.ok(!('sideRemoved' in r.json) || r.json.sideRemoved === false, JSON.stringify(r.json));
  assert.deepEqual(sideOf(c.sid), [`${c.sid}.agent`, `${c.sid}.md`, `${c.sid}.task.md`]);
});

const busyState = (id, state) => e.write(`.claude/claude-wt/${id}.state.json`, { sessionId: id, state, source: 'codex' });

test('close codex: занят по state.json - отказ без --force, с --force закрыт', async () => {
  const c = codexChild();
  busyState(c.agentId, 'active');
  const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '5'], e.env);
  assert.equal(r.code, 1, r.stdout);
  assert.deepEqual([r.json.closed, r.json.busy], [false, 'busy']);
  assert.match(r.json.why, /child is busy \(working\): ask the user, then --force/);
  assert.equal(isAlive(proc.pid), true);
  const forced = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '5', '--force'], e.env);
  assert.equal(forced.code, 0, forced.stdout);
  assert.equal(forced.json.busy, 'busy');
});

test('close codex: занят по хвосту rollout (state.json молчит) - отказ', async () => {
  const c = codexChild();
  e.write(`.codex/sessions/2026/12/19/rollout-2026-12-19T06-00-00-${c.agentId}.jsonl`,
    `${JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } })}\n`);
  const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '5'], { ...e.env, CODEX_HOME: join(e.home, '.codex') });
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.busy, 'busy');
  assert.equal(isAlive(proc.pid), true);
});

test('close codex: имя берётся с шины, после выхода - отметка <member.id>.closed.json', async () => {
  const c = codexChild({ name: 'old-name' }, { name: 'bus-name' });
  busyState(c.agentId, 'review');
  const r = await runAsync(CLOSE, ['--session-id', c.sid, '--wait', '5'], e.env);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual([r.json.name, r.json.busy], ['bus-name', 'idle']);
  assert.equal(e.exists(`.claude/claude-wt/${c.agentId}.closed.json`), true);
});

// --- session close --self: сессия закрывает себя сама после конца хода ---
// «Я» - настоящий процесс sleep в реестре; state хуков и status реестра подменяются файлами. Наблюдатель -
// отвязанный процесс: тест ждёт строки result в его логе и в конце убивает его сам.

let selfProc;
const watchers = [];
afterEach(() => {
  for (const w of watchers.splice(0)) { try { process.kill(w, 'SIGKILL'); } catch {} }
  selfProc?.kill(); selfProc = undefined;
});
const SELF = (...a) => ['--self', ...a];
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const setState = (state) => e.write(`.claude/claude-wt/${e.me.sessionId}.state.json`, { state, source: 'claude' });
const setReg = (o = {}) => e.write(`.claude/sessions/${selfProc.pid}.json`, {
  pid: selfProc.pid, sessionId: e.me.sessionId, name: 'boss', procStart: selfProc.procStart, status: 'busy', ...o,
});
// Свой мир: pid сессии - живой процесс; метки head нет (--self она не нужна).
function selfWorld({ state = 'active', status = 'busy' } = {}) {
  selfProc?.kill(); // второй мир в том же тесте: прежний sleep 60 держал бы процесс файла до своего конца
  selfProc = liveProcess();
  e.cleanup();
  e = makeEnv({ pid: selfProc.pid });
  setReg({ status });
  setState(state);
  return { ...e.env, CLAUDE_WT_SELF_CLOSE_POLL_MS: '50', CLAUDE_WT_SELF_CLOSE_SETTLE_MS: '400' };
}
const logLines = (r) => { try { return readFileSync(r.json.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
async function result(r, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const last = logLines(r).find((l) => l.result);
    if (last) return last;
    await sleepMs(50);
  }
  assert.fail(`no result in the watcher log: ${JSON.stringify(logLines(r))}`);
}
async function selfClose(env, args = []) {
  const r = await runAsync(CLOSE, SELF(...args), env);
  if (r.json?.watcherPid) watchers.push(r.json.watcherPid);
  return r;
}

test('--self: сразу ответ scheduled, Bash-вызов не ждёт наблюдателя', () => {
  const env = selfWorld();
  const t0 = Date.now();
  const r = run(CLOSE, SELF(), env); // spawnSync с каналами: держи наблюдатель их - вызов висел бы до таймаута
  if (r.json?.watcherPid) watchers.push(r.json.watcherPid);
  assert.equal(r.timedOut, false);
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const { watcherPid, ...rest } = r.json;
  assert.ok(isAlive(watcherPid), 'наблюдатель жив после конца вызова');
  assert.deepEqual(rest, {
    ok: true, sessionId: e.me.sessionId, name: 'boss', pid: selfProc.pid, scheduled: true, waitIdle: 600,
    log: join(e.home, '.ccfzf', 'tmp', `self-close-${e.me.sessionId}.log`),
  });
});

test('--self: пока ход идёт (active, question, review при busy) - сигнала нет; review и idle - SIGINT и уборка', async () => {
  const env = selfWorld();
  e.write(`.ccfzf/prompts/${e.me.sessionId}.md`, 'x');
  const r = await selfClose(env);
  assert.equal(r.code, 0, r.stdout);
  for (const [state, status] of [['active', 'busy'], ['question', 'idle'], ['review', 'busy'], ['unknown', 'idle'], ['review', 'waiting']]) {
    setState(state);
    setReg({ status });
    await sleepMs(700);
    assert.ok(isAlive(selfProc.pid), `${state}/${status}: сигнала нет`);
    assert.equal(logLines(r).find((l) => l.result), undefined, `${state}/${status}`);
  }
  setState('review');
  setReg({ status: 'idle' });
  const last = await result(r);
  assert.equal(last.result, 'closed', JSON.stringify(logLines(r)));
  assert.equal(last.signal, 'SIGINT');
  assert.deepEqual(await selfProc.exited, { code: null, signal: 'SIGINT' });
  const sig = logLines(r).find((l) => l.ev === 'signal');
  assert.equal(sig.state, 'review');
  assert.equal(sig.status, 'idle');
  const mark = e.read(`.claude/claude-wt/${e.me.sessionId}.closed.json`);
  assert.equal(mark.by, e.me.sessionId);
  assert.equal(e.exists(`.ccfzf/prompts/${e.me.sessionId}.md`), false, 'спутники убраны');
});

test('--self: фоновая задача (status shell) после конца хода не держит закрытие', async () => {
  const env = selfWorld({ state: 'idle', status: 'shell' });
  const r = await selfClose(env, ['--wait-idle', '5']);
  assert.equal(r.code, 0, r.stdout);
  assert.equal(r.json.waitIdle, 5);
  assert.equal((await result(r)).result, 'closed');
  assert.equal(logLines(r).find((l) => l.ev === 'signal').status, 'shell');
});

test('--self: ход оборвался на секунду короче SETTLE - сигнала нет, отсчёт заново', async () => {
  const env = { ...selfWorld({ state: 'review', status: 'idle' }), CLAUDE_WT_SELF_CLOSE_SETTLE_MS: '3000' };
  const r = await selfClose(env);
  await sleepMs(1400);
  setState('active'); // Stop-хук с block или письмо шины: ход продолжился
  await sleepMs(600);
  setState('review');
  await sleepMs(2000);
  assert.ok(isAlive(selfProc.pid), 'review не продержался SETTLE подряд');
  assert.equal((await result(r)).result, 'closed');
});

test('--self: таймаут без конца хода - сигнала нет', async () => {
  const env = selfWorld();
  const r = await selfClose(env, ['--wait-idle', '1']);
  const last = await result(r);
  assert.equal(last.result, 'timeout');
  assert.equal(last.state, 'active');
  assert.ok(isAlive(selfProc.pid));
  assert.equal(e.exists(`.claude/claude-wt/${e.me.sessionId}.closed.json`), false);
});

test('--self: pid не сходится с реестром - отказ сразу или в наблюдателе, сигнала нет', async () => {
  let env = selfWorld();
  setReg({ procStart: '1' });
  let r = await selfClose(env);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /does not match the session registry/);
  assert.equal(r.json.watcherPid, undefined);

  env = selfWorld();
  r = await selfClose(env);
  assert.equal(r.code, 0, r.stdout);
  setReg({ procStart: '1', status: 'idle' });
  setState('review');
  assert.equal((await result(r)).result, 'pid-mismatch');
  assert.ok(isAlive(selfProc.pid));
});

test('--self: сессия вышла сама до сигнала - gone, уборки нет', async () => {
  const env = selfWorld();
  const r = await selfClose(env);
  selfProc.kill();
  await selfProc.exited;
  assert.equal((await result(r)).result, 'gone');
  assert.equal(e.exists(`.claude/claude-wt/${e.me.sessionId}.closed.json`), false);
});

test('--self: живые дети - отказ со списком; --force - закрыться всё равно; мёртвые не считаются', async () => {
  const env = selfWorld();
  const kid = liveProcess();
  try {
    const sid = randomUUID();
    e.write(`.claude/sessions/${kid.pid}.json`, { pid: kid.pid, sessionId: sid, name: 'kid', procStart: kid.procStart });
    e.write(`.ccfzf/children/${sid}.json`, { sessionId: sid, name: 'kid', headId: e.me.sessionId });
    const ghost = randomUUID();
    e.write(`.ccfzf/children/${ghost}.json`, { sessionId: ghost, name: 'gone', headId: e.me.sessionId });
    const other = randomUUID();
    e.write(`.ccfzf/children/${other}.json`, { sessionId: other, name: 'theirs', headId: 'O' });
    const c = codexChild({ headId: e.me.sessionId });
    let r = await selfClose(env);
    assert.equal(r.code, 1, r.stdout);
    assert.equal(r.json.why, 'live children: close them first, or --force');
    const byName = (a) => [...a].sort((x, y) => x.name.localeCompare(y.name));
    assert.deepEqual(byName(r.json.children), [
      { name: 'kid', sessionId: sid },
      { name: 'kid-codex', sessionId: c.sid, agent: 'codex' },
    ]);
    assert.equal(r.json.watcherPid, undefined);
    r = await selfClose(env, ['--force']);
    assert.equal(r.code, 0, r.stdout);
    assert.equal(r.json.scheduled, true);
    assert.equal(r.json.children.length, 2);
  } finally { kid.kill(); }
});

test('--self: usage - с --session-id, --kill, плохой --wait-idle', () => {
  const env = selfWorld();
  for (const args of [['--session-id', e.me.sessionId], ['--kill'], ['--wait-idle', '0'], ['--wait-idle', 'x']]) {
    const r = run(CLOSE, SELF(...args), env);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.json.why, /^usage: claude-wt session close --self/, args.join(' '));
  }
  assert.ok(isAlive(selfProc.pid));
});

function writeFakeProcEntry(procDir, pid, { comm = 'agy', argv = ['agy'], lockPath = null, boot = 'boot-test' } = {}) {
  mkdirSync(join(procDir, 'sys', 'kernel', 'random'), { recursive: true });
  writeFileSync(join(procDir, 'self'), 'self\n');
  writeFileSync(join(procDir, 'sys', 'kernel', 'random', 'boot_id'), `${boot}\n`);
  const pdir = join(procDir, String(pid));
  mkdirSync(join(pdir, 'fd'), { recursive: true });
  const real = readFileSync(`/proc/${pid}/stat`, 'utf8');
  writeFileSync(join(pdir, 'stat'), real.replace(/\([^)]*\)/, `(${comm})`));
  writeFileSync(join(pdir, 'cmdline'), `${argv.join('\0')}\0`);
  if (lockPath) symlinkSync(lockPath, join(pdir, 'fd', '3'));
}

function writeVendorMember(tool, id, proc, overrides = {}) {
  const p = procOf(proc.pid);
  e.write(`.ccfzf/bus/members/${id}.json`, {
    id, tool, name: `${tool}-self`, cwd: '/p/demo',
    pid: p.pid, pidStarted: p.started, boot: p.boot,
    joinedAt: 1, updatedAt: 1, registeredAt: 1, ...overrides,
  });
  return p;
}

test('--self: без CLAUDE_CODE_SESSION_ID - отказ; конфликт env и неизвестный CLAUDE_WT_AGENT - отказ', () => {
  selfWorld();
  const { CLAUDE_CODE_SESSION_ID, ...bare } = e.env;
  let r = run(CLOSE, SELF(), bare);
  assert.equal(r.code, 1);
  assert.match(r.json.why, /CLAUDE_CODE_SESSION_ID missing/);

  r = run(CLOSE, SELF(), {
    ...bare,
    ANTIGRAVITY_CONVERSATION_ID: randomUUID(),
    CODEX_THREAD_ID: randomUUID(),
  });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /conflicting Codex and Antigravity/);
  assert.equal(r.json.watcherPid, undefined);

  r = run(CLOSE, SELF(), { ...bare, CLAUDE_WT_AGENT: 'gemini' });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /unknown agent: gemini/);
  assert.equal(r.json.watcherPid, undefined);
  assert.ok(isAlive(selfProc.pid));
});

test('--self agy: участник шины (даже с протёкшим CLAUDE_CODE_SESSION_ID) планирует наблюдатель с agent: agy', async () => {
  const env = selfWorld();
  const id = randomUUID();
  writeVendorMember('agy', id, selfProc);
  const r = await selfClose({
    ...env,
    CLAUDE_WT_AGENT: 'agy',
    ANTIGRAVITY_CONVERSATION_ID: id,
    CLAUDE_CODE_SESSION_ID: e.me.sessionId,
  });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const { watcherPid, ...rest } = r.json;
  assert.ok(isAlive(watcherPid));
  assert.deepEqual(rest, {
    ok: true, agent: 'agy', sessionId: id, name: 'agy-self', pid: selfProc.pid,
    scheduled: true, waitIdle: 600,
    log: join(e.home, '.ccfzf', 'tmp', `self-close-${id}.log`),
  });
});

test('--self agy: сабагент (ROOT_CONVERSATION_ID != CONVERSATION_ID) - отказ без сигнала', () => {
  const env = selfWorld();
  const parentId = randomUUID();
  const subId = randomUUID();
  writeVendorMember('agy', parentId, selfProc);
  const r = run(CLOSE, SELF(), {
    ...env,
    CLAUDE_WT_AGENT: 'agy',
    ANTIGRAVITY_CONVERSATION_ID: subId,
    ANTIGRAVITY_ROOT_CONVERSATION_ID: parentId,
  });
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.why, 'subagent cannot self-close');
  assert.equal(r.json.watcherPid, undefined);
  assert.ok(isAlive(selfProc.pid));
});

test('--self agy: голая сессия вне шины через CCFZF_PROC_DIR + presence/<id>.lock планирует наблюдатель', async () => {
  const env = selfWorld();
  const id = randomUUID();
  const procDir = join(e.home, 'fake-proc');
  const agyDir = join(e.home, 'agy-home');
  writeFakeProcEntry(procDir, selfProc.pid, {
    comm: 'agy',
    argv: ['/usr/bin/agy', '--resume', id],
    lockPath: `/home/u/.gemini/antigravity-cli/presence/${id.toUpperCase()}.lock`,
  });
  e.write(`agy-home/annotations/${id}.pbtxt`, 'title: "bare-agy"\n');
  const r = await selfClose({
    ...env,
    ANTIGRAVITY_CONVERSATION_ID: id,
    CCFZF_PROC_DIR: procDir,
    CCFZF_AGY_DIR: agyDir,
  });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.agent, 'agy');
  assert.equal(r.json.name, 'bare-agy');
  assert.equal(r.json.pid, selfProc.pid);
  assert.equal(r.json.scheduled, true);
  assert.ok(isAlive(r.json.watcherPid));
});

test('--self codex: участник шины (даже с протёкшим CLAUDE_CODE_SESSION_ID) планирует наблюдатель с agent: codex', async () => {
  const env = selfWorld();
  const id = randomUUID();
  writeVendorMember('codex', id, selfProc);
  const r = await selfClose({
    ...env,
    CODEX_THREAD_ID: id,
    CLAUDE_CODE_SESSION_ID: e.me.sessionId,
  });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const { watcherPid, ...rest } = r.json;
  assert.ok(isAlive(watcherPid));
  assert.deepEqual(rest, {
    ok: true, agent: 'codex', sessionId: id, name: 'codex-self', pid: selfProc.pid,
    scheduled: true, waitIdle: 600,
    log: join(e.home, '.ccfzf', 'tmp', `self-close-${id}.log`),
  });
});

test('--self codex: не в шине или processState !== alive (песочница/протухший pid) - отказ без наблюдателя', () => {
  const env = selfWorld();
  const missingId = randomUUID();
  let r = run(CLOSE, SELF(), { ...env, CODEX_THREAD_ID: missingId });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /not a live bus member/);
  assert.equal(r.json.watcherPid, undefined);

  const staleId = randomUUID();
  writeVendorMember('codex', staleId, selfProc, { pidStarted: 1 });
  r = run(CLOSE, SELF(), { ...env, CODEX_THREAD_ID: staleId });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /not running|sandbox/);
  assert.equal(r.json.watcherPid, undefined);

  const emptyProcDir = join(e.home, 'empty-proc');
  mkdirSync(emptyProcDir, { recursive: true });
  const liveId = randomUUID();
  writeVendorMember('codex', liveId, selfProc);
  r = run(CLOSE, SELF(), { ...env, CODEX_THREAD_ID: liveId, CCFZF_PROC_DIR: emptyProcDir });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.json.why, /cannot tell whether codex process/);
  assert.equal(r.json.watcherPid, undefined);
  assert.ok(isAlive(selfProc.pid));
});

test('--self agy/codex: живой ребёнок - отказ без --force, с --force планирует наблюдатель', async () => {
  for (const tool of ['agy', 'codex']) {
    const env = selfWorld();
    const id = randomUUID();
    writeVendorMember(tool, id, selfProc);
    const kid = liveProcess();
    try {
      const sid = randomUUID();
      e.write(`.claude/sessions/${kid.pid}.json`, { pid: kid.pid, sessionId: sid, name: 'kid', procStart: kid.procStart });
      e.write(`.ccfzf/children/${sid}.json`, { sessionId: sid, name: 'kid', headId: id });
      const vendorEnv = tool === 'agy'
        ? { ...env, CLAUDE_WT_AGENT: 'agy', ANTIGRAVITY_CONVERSATION_ID: id }
        : { ...env, CLAUDE_WT_AGENT: 'codex', CODEX_THREAD_ID: id };
      let r = await selfClose(vendorEnv);
      assert.equal(r.code, 1, r.stdout);
      assert.equal(r.json.why, 'live children: close them first, or --force');
      assert.deepEqual(r.json.children, [{ name: 'kid', sessionId: sid }]);
      assert.equal(r.json.watcherPid, undefined);

      r = await selfClose(vendorEnv, ['--force']);
      assert.equal(r.code, 0, r.stdout);
      assert.equal(r.json.agent, tool);
      assert.equal(r.json.scheduled, true);
      assert.equal(r.json.children.length, 1);
    } finally { kid.kill(); selfProc?.kill(); selfProc = undefined; }
  }
});

function writeCodexRollout(id, lines, date = new Date()) {
  const y = String(date.getFullYear());
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const rel = `.codex/sessions/${y}/${m}/${d}/rollout-${y}-${m}-${d}T06-00-00-${id}.jsonl`;
  const full = join(e.home, rel);
  mkdirSync(join(e.home, `.codex/sessions/${y}/${m}/${d}`), { recursive: true });
  writeFileSync(full, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
  return full;
}

const turnEvent = (type) => ({ type: 'event_msg', payload: { type } });

test('--self agy watcher: active/question/null/missing ждут; review -> SIGTERM, closed.json, уборка спутников и шины', async () => {
  const env = selfWorld();
  const id = randomUUID();
  const spawnId = randomUUID();
  writeVendorMember('agy', id, selfProc);
  e.write(`.ccfzf/children/${spawnId}.json`, { sessionId: spawnId, name: 'agy-self', headId: randomUUID(), agent: 'agy', agentId: id });
  e.write(`.ccfzf/prompts/${spawnId}.md`, 'prompt');
  e.write(`.ccfzf/prompts/${spawnId}.agent`, 'agy');
  const agyEnv = { ...env, CLAUDE_WT_AGENT: 'agy', ANTIGRAVITY_CONVERSATION_ID: id };
  const r = await selfClose(agyEnv);
  assert.equal(r.code, 0, r.stdout + r.stderr);

  for (const state of ['active', 'question', null]) {
    e.write(`.claude/claude-wt/${id}.state.json`, { state, source: 'agy' });
    await sleepMs(600);
    assert.ok(isAlive(selfProc.pid), `state=${state}: сигнала нет`);
    assert.equal(logLines(r).find((l) => l.result), undefined, `state=${state}`);
  }
  e.write(`.claude/claude-wt/${id}.state.json`, { state: 'review', source: 'agy' });
  const last = await result(r);
  assert.equal(last.result, 'closed', JSON.stringify(logLines(r)));
  assert.equal(last.signal, 'SIGTERM');
  assert.deepEqual(await selfProc.exited, { code: null, signal: 'SIGTERM' });
  assert.equal(e.read(`.claude/claude-wt/${id}.closed.json`).by, id);
  assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.md`), false);
  assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.agent`), false);
  assert.equal(e.exists(`.ccfzf/bus/members/${id}.json`), false);
});

test('--self agy watcher: active прерывает review и сбрасывает SETTLE', async () => {
  const env = { ...selfWorld(), CLAUDE_WT_SELF_CLOSE_SETTLE_MS: '2500' };
  const id = randomUUID();
  writeVendorMember('agy', id, selfProc);
  e.write(`.claude/claude-wt/${id}.state.json`, { state: 'review', source: 'agy' });
  const r = await selfClose({ ...env, CLAUDE_WT_AGENT: 'agy', ANTIGRAVITY_CONVERSATION_ID: id });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  await sleepMs(1200);
  e.write(`.claude/claude-wt/${id}.state.json`, { state: 'active', source: 'agy' });
  await sleepMs(500);
  e.write(`.claude/claude-wt/${id}.state.json`, { state: 'review', source: 'agy' });
  await sleepMs(1500);
  assert.ok(isAlive(selfProc.pid), 'review не продержался SETTLE подряд');
  const last = await result(r);
  assert.equal(last.result, 'closed');
  assert.equal(last.signal, 'SIGTERM');
});

test('--self agy watcher: pid-mismatch через fake /proc и gone без closed.json', async () => {
  const env = selfWorld();
  const id = randomUUID();
  const procDir = join(e.home, 'fake-proc');
  writeFakeProcEntry(procDir, selfProc.pid, {
    comm: 'agy',
    argv: ['/usr/bin/agy', '--resume', id],
    lockPath: `/home/u/.gemini/antigravity-cli/presence/${id}.lock`,
    boot: 'boot-a',
  });
  e.write(`.claude/claude-wt/${id}.state.json`, { state: 'review', source: 'agy' });
  let r = await selfClose({ ...env, ANTIGRAVITY_CONVERSATION_ID: id, CCFZF_PROC_DIR: procDir });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  // Подменяем boot_id, как будто pid переиспользован после перезагрузки.
  writeFileSync(join(procDir, 'sys', 'kernel', 'random', 'boot_id'), 'boot-b\n');
  const mismatch = await result(r);
  assert.equal(mismatch.result, 'pid-mismatch');
  assert.match(mismatch.why, /no longer the same agy process/);
  assert.ok(isAlive(selfProc.pid));
  assert.equal(e.exists(`.claude/claude-wt/${id}.closed.json`), false);

  const id2 = randomUUID();
  writeVendorMember('agy', id2, selfProc);
  r = await selfClose({ ...env, CLAUDE_WT_AGENT: 'agy', ANTIGRAVITY_CONVERSATION_ID: id2 });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  selfProc.kill();
  await selfProc.exited;
  assert.equal((await result(r)).result, 'gone');
  assert.equal(e.exists(`.claude/claude-wt/${id2}.closed.json`), false);
});

test('--self codex watcher: task_started держит (даже при state review); task_complete и turn_aborted -> SIGTERM и уборка', async () => {
  for (const endEv of ['task_complete', 'turn_aborted']) {
    const env = selfWorld();
    const id = randomUUID();
    const spawnId = randomUUID();
    writeVendorMember('codex', id, selfProc);
    e.write(`.ccfzf/children/${spawnId}.json`, { sessionId: spawnId, name: 'codex-self', headId: randomUUID(), agent: 'codex', agentId: id });
    e.write(`.ccfzf/prompts/${spawnId}.md`, 'prompt');
    e.write(`.ccfzf/prompts/${spawnId}.agent`, 'codex');
    e.write(`.claude/claude-wt/${id}.state.json`, { state: 'review', source: 'codex' });
    const rollout = writeCodexRollout(id, [turnEvent('task_started')]);
    const r = await selfClose({ ...env, CODEX_THREAD_ID: id, CODEX_HOME: join(e.home, '.codex') });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    await sleepMs(600);
    assert.ok(isAlive(selfProc.pid), `${endEv}: task_started держит закрытие`);
    appendFileSync(rollout, `${JSON.stringify(turnEvent(endEv))}\n`);
    const last = await result(r);
    assert.equal(last.result, 'closed', `${endEv}: ${JSON.stringify(logLines(r))}`);
    assert.equal(last.signal, 'SIGTERM');
    assert.deepEqual(await selfProc.exited, { code: null, signal: 'SIGTERM' });
    assert.equal(e.read(`.claude/claude-wt/${id}.closed.json`).by, id);
    assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.md`), false);
    assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.agent`), false);
    assert.equal(e.exists(`.ccfzf/bus/members/${id}.json`), false);
    selfProc = undefined;
  }
});

test('--self codex watcher: нет rollout -> timeout; rollout task_complete при state active -> ждёт', async () => {
  const env = selfWorld();
  const idMissing = randomUUID();
  writeVendorMember('codex', idMissing, selfProc);
  let r = await selfClose({ ...env, CODEX_THREAD_ID: idMissing, CODEX_HOME: join(e.home, '.codex') }, ['--wait-idle', '1']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal((await result(r)).result, 'timeout');
  assert.ok(isAlive(selfProc.pid));

  const idGuarded = randomUUID();
  writeVendorMember('codex', idGuarded, selfProc);
  writeCodexRollout(idGuarded, [turnEvent('task_complete')]);
  e.write(`.claude/claude-wt/${idGuarded}.state.json`, { state: 'active', source: 'codex' });
  r = await selfClose({ ...env, CODEX_THREAD_ID: idGuarded, CODEX_HOME: join(e.home, '.codex') });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  await sleepMs(600);
  assert.ok(isAlive(selfProc.pid), 'state.json active держит закрытие');
  e.write(`.claude/claude-wt/${idGuarded}.state.json`, { state: 'review', source: 'codex' });
  const last = await result(r);
  assert.equal(last.result, 'closed');
  assert.equal(last.signal, 'SIGTERM');
});

test('--self codex watcher: movedTo A -> B после запуска наблюдателя - ждёт B, пишет closed.json для обоих и чистит шину', async () => {
  const env = selfWorld();
  const idA = randomUUID();
  const idB = randomUUID();
  const spawnId = randomUUID();
  writeVendorMember('codex', idA, selfProc);
  e.write(`.ccfzf/children/${spawnId}.json`, { sessionId: spawnId, name: 'codex-self', headId: randomUUID(), agent: 'codex', agentId: idA });
  e.write(`.ccfzf/prompts/${spawnId}.md`, 'prompt');
  const rolloutA = writeCodexRollout(idA, [turnEvent('task_started')]);
  const r = await selfClose({ ...env, CODEX_THREAD_ID: idA, CODEX_HOME: join(e.home, '.codex') });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  // /clear после постановки наблюдателя: старый тред A завершён, окно переехало в B с активным ходом.
  writeVendorMember('codex', idB, selfProc);
  writeVendorMember('codex', idA, selfProc, { movedTo: idB });
  const rolloutB = writeCodexRollout(idB, [turnEvent('task_started')]);
  appendFileSync(rolloutA, `${JSON.stringify(turnEvent('task_complete'))}\n`);
  await sleepMs(600);
  assert.ok(isAlive(selfProc.pid), 'пока активен B, A не закрывает процесс');
  appendFileSync(rolloutB, `${JSON.stringify(turnEvent('task_complete'))}\n`);
  const last = await result(r);
  assert.equal(last.result, 'closed', JSON.stringify(logLines(r)));
  assert.equal(last.signal, 'SIGTERM');
  assert.deepEqual(await selfProc.exited, { code: null, signal: 'SIGTERM' });
  assert.equal(e.read(`.claude/claude-wt/${idB}.closed.json`).by, idB);
  assert.equal(e.read(`.claude/claude-wt/${idA}.closed.json`).by, idB);
  assert.equal(e.exists(`.ccfzf/prompts/${spawnId}.md`), false);
  assert.equal(e.exists(`.ccfzf/bus/members/${idB}.json`), false);
  assert.equal(e.exists(`.ccfzf/bus/members/${idA}.json`), false);
});
