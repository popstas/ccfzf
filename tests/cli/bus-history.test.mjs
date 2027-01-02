// Дневной архив принятых пир-писем шины (`history/YYYY-MM-DD.jsonl`) для `ccfzf --messages`.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { send } from '../../cli/lib/bus/core.mjs';
import { register, prune } from '../../cli/lib/bus/members.mjs';
import { historyDir, recordHistory, HISTORY_DAYS } from '../../cli/lib/bus/history.mjs';
import {
  fakeBus, fakeProc, journalLines, T0, DAY, notRoot,
} from './bus-fake.mjs';

const A = 'aaaaaa01-0000';
const B = 'bbbbbb02-0000';
const C = 'cccccc03-0000';

async function setup(t, opts) {
  const f = fakeBus(opts);
  t.after(f.cleanup);
  const { bus, procs } = f;
  const join_ = async (id, pid, name, over = {}) => {
    const proc = over.proc ?? fakeProc(pid);
    procs.set(proc.pid, proc);
    const r = await register(bus, {
      tool: 'fake', cwd: '/w', reason: 'startup', name, id, ...over, proc,
    });
    return r.member;
  };
  const a = await join_(A, 10, 'alpha');
  const b = await join_(B, 20, 'beta');
  const c = await join_(C, 30, 'gamma');
  return { ...f, a, b, c, join: join_ };
}

const dayOf = (tsMs) => new Date(tsMs).toISOString().slice(0, 10);
const readHistory = (bus, tsMs = T0) => {
  const file = join(historyDir(bus), `${dayOf(tsMs)}.jsonl`);
  return readFileSync(file, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
};

test('принятое пир-письмо пишется в history/YYYY-MM-DD.jsonl с правами 0700/0600, а отклонённое — нет', async (t) => {
  const { bus, a } = await setup(t);
  const res = await send(bus, { from: a, to: [B, 'no-such-member'], body: 'привет шина' });
  assert.equal(res.results.length, 2);
  assert.equal(res.results[0].status, 'handed');
  assert.equal(res.results[1].status, 'rejected');

  const dir = historyDir(bus);
  const file = join(dir, `${dayOf(T0)}.jsonl`);
  assert.equal(existsSync(file), true);
  const rows = readHistory(bus);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    id: res.id,
    src: A,
    dst: B,
    at: T0 / 1000,
    srcName: 'alpha',
    dstName: 'beta',
    body: 'привет шина',
  });
  if (notRoot(t)) {
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
});

test('мульти-получатели одной отправки пишут по строке на каждого получателя с тем же id', async (t) => {
  const { bus, a } = await setup(t);
  const res = await send(bus, { from: a, to: [B, C], body: 'всем привет' });
  assert.equal(res.results.every((r) => r.status === 'handed'), true);
  const rows = readHistory(bus);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => [r.id, r.src, r.dst, r.srcName, r.dstName, r.body]), [
    [res.id, A, B, 'alpha', 'beta', 'всем привет'],
    [res.id, A, C, 'alpha', 'gamma', 'всем привет'],
  ]);
});

test('notice (from: null) не попадает в history', async (t) => {
  const { bus } = await setup(t);
  recordHistory(bus, {
    id: 'n1', notice: true, from: null, body: 'системное уведомление',
  }, B, 'beta', T0);
  assert.equal(existsSync(historyDir(bus)), false);
});

test('сбой записи истории fail-open и не ломает send', async (t) => {
  const { bus, a } = await setup(t);
  // Обычный файл вместо каталога history: ensureDir/openSync гарантированно упадут.
  writeFileSync(historyDir(bus), 'not a dir');
  const res = await send(bus, { from: a, to: [B], body: 'всё равно дойдёт' });
  assert.equal(res.results[0].status, 'handed');
  assert.equal(res.results[0].msgId ?? res.id, res.id);
  const errs = journalLines(bus).filter((l) => l.ev === 'history-failed');
  assert.equal(errs.length, 1);
  assert.ok(errs[0].error);
});

test('prune удаляет дневные файлы старше 15 дней и оставляет свежие и посторонние', async (t) => {
  const { bus } = await setup(t);
  const dir = historyDir(bus);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const oldDay = dayOf(T0 - (HISTORY_DAYS + 1) * DAY);
  const edgeDay = dayOf(T0 - HISTORY_DAYS * DAY);
  const freshDay = dayOf(T0 - 2 * DAY);
  writeFileSync(join(dir, `${oldDay}.jsonl`), '{}\n');
  writeFileSync(join(dir, `${edgeDay}.jsonl`), '{}\n');
  writeFileSync(join(dir, `${freshDay}.jsonl`), '{}\n');
  writeFileSync(join(dir, 'notes.txt'), 'keep me\n');

  await prune(bus);
  assert.deepEqual(readdirSync(dir).sort(), [edgeDay + '.jsonl', freshDay + '.jsonl', 'notes.txt'].sort());
});
