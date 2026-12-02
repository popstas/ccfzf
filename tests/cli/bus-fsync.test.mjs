// Записи участников пишутся с fsync: сам файл до rename, каталог members/ после rename и после удаления.
// Подменён только fsync, и только внутри каталога проверки. Настоящий сбой питания здесь не проверяется.
import './bus-guard.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, readFileSync, readdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { send, deliver } from '../../cli/lib/bus/core.mjs';
import { put as putLetter } from '../../cli/lib/bus/mailbox.mjs';
import {
  register, getMember, removeMember, prune,
} from '../../cli/lib/bus/members.mjs';
import { writeJson } from '../../cli/lib/bus/store.mjs';
import {
  fakeBus, fakeProc, journalLines, failClose, onFsync, watchListing, treeOf, isRoot,
} from './bus-fake.mjs';

const DAY = 24 * 3600 * 1000;
const T0 = 1_700_000_000_000;
const A = 'aaaaaa01-0000';
const B = 'bbbbbb02-0000';
const C = 'cccccc03-0000'; // закрыт, отметки ещё нет: уборка её поставит
const D = 'dddddd04-0000'; // жив, но с отметкой: уборка её снимет
const N = 'eeeeee05-0000';
const Z = 'f2f2f202-0000'; // закрыт 8 суток назад: уборка удалит

const memberPath = (bus, id) => join(bus.dir, 'members', `${id}.json`);
// У временного файла номер процесса и случайная часть каждый раз свои, их убираем.
const shown = (path) => path.replace(/\.json\.\d+\.[0-9a-f]{8}\.tmp$/, '.json.tmp');
// Все файлы в members/: имя -> текст.
function records(bus) {
  let names = [];
  try { names = readdirSync(join(bus.dir, 'members')).sort(); } catch { /* каталога ещё нет */ }
  return Object.fromEntries(names.map((name) => [shown(name), readFileSync(join(bus.dir, 'members', name), 'utf8')]));
}
const raw = (id, over = {}) => ({
  id, tool: 'fake', name: id, cwd: '/w', pid: null, pidStarted: null, boot: null, joinedAt: T0, updatedAt: T0, registeredAt: T0, ...over,
});
const letter = (id, to) => ({
  id, from: { id: B, tool: 'fake', name: 'worker' }, to, ts: 0, body: `текст ${id}`,
});
const addExpect = (bus, msgId, owner, waiting) => writeJson(join(bus.dir, 'expect', `${msgId}.json`), {
  msgId, owner, waiting: waiting.map((ids) => ({ ids })), dueAt: T0, minutes: 1,
});

function setup(t, opts) {
  const f = fakeBus(opts);
  t.after(f.cleanup);
  const add = async (id, pid, over = {}) => {
    f.procs.set(pid, fakeProc(pid));
    return (await register(f.bus, {
      tool: 'fake', cwd: '/w', reason: 'startup', id, proc: fakeProc(pid), ...over,
    })).member;
  };
  return { ...f, add };
}

// A и B живы, у C, D и Z есть что делать уборке.
async function full(t, opts) {
  const w = setup(t, opts);
  const { bus, add } = w;
  await add(A, 10);
  await add(B, 20);
  w.procs.set(40, fakeProc(40));
  writeJson(memberPath(bus, C), raw(C));
  writeJson(memberPath(bus, D), raw(D, {
    pid: 40, pidStarted: fakeProc(40).started, boot: fakeProc(40).boot, deadSince: T0 - 8 * DAY,
  }));
  writeJson(memberPath(bus, Z), raw(Z, { deadSince: T0 - 8 * DAY }));
  await putLetter(bus, letter('letter-z', Z));
  return w;
}

// Выполнить fn и записать каждый fsync: путь и какими в этот момент были записи. fail(path) - код ошибки вместо fsync.
async function traced(bus, fn, fail = () => null) {
  const steps = [];
  const undo = onFsync(bus.dir, (path) => {
    steps.push({ path: shown(path), files: records(bus) });
    const code = fail(shown(path));
    if (code) throw Object.assign(new Error(`${code}: injected, fsync`), { code });
  });
  try {
    return { steps, ...await fn().then((value) => ({ value }), (error) => ({ error })) };
  } finally {
    undo();
  }
}

// Записи (write) и удаления (drop) по порядку, и других fsync нет. У записи два шага: временный файл (он уже
// целый, прежняя запись на месте) и каталог (новая на месте, временного нет). У удаления один: каталог, записи нет.
function checkSteps(bus, steps, before, want) {
  const left = [...steps];
  let files = before;
  for (const [op, id] of want) {
    const name = `${id}.json`;
    if (op === 'write') {
      const { path, files: seen } = left.shift() ?? {};
      assert.equal(path, `members/${name}.tmp`);
      const text = seen[`${name}.tmp`];
      assert.deepEqual(seen, { ...files, [`${name}.tmp`]: text });
      assert.equal(JSON.parse(text).id, id);
      files = { ...files, [name]: text };
    } else {
      files = { ...files };
      delete files[name];
    }
    assert.deepEqual(left.shift(), { path: 'members', files });
  }
  assert.deepEqual(left, []);
  assert.deepEqual(records(bus), files);
}

const ACTIONS = {
  'register на пустой шине': [(t) => setup(t), ({ add }) => add(A, 10), [['write', A]]],
  'register с тем же id': [async (t) => { const w = setup(t); await w.add(A, 10); return w; }, ({ add }) => add(A, 10, { name: 'new-name' }), [['write', A]]],
  'register (clear) вместе с уборкой': [
    full, ({ add }) => add(N, 10, { reason: 'clear' }), [['write', N], ['write', A], ['write', C], ['write', D], ['drop', Z]],
  ],
  prune: [full, ({ bus }) => prune(bus), [['write', C], ['write', D], ['drop', Z]]],
  removeMember: [full, ({ bus }) => removeMember(bus, B), [['drop', B]]],
};

for (const [name, [make, act, want]] of Object.entries(ACTIONS)) {
  test(`${name}: fsync временного файла, rename, fsync каталога; при удалении - удаление, fsync каталога`, async (t) => {
    const w = await make(t);
    const before = records(w.bus);
    const { steps, error } = await traced(w.bus, () => act(w));
    assert.equal(error, undefined);
    checkSteps(w.bus, steps, before, want);
    assert.deepEqual(journalLines(w.bus).filter((l) => l.ev !== 'ack'), []);
  });

  for (const code of ['EINVAL', 'EIO']) {
    for (const close of [false, true]) {
      test(`${name}: fsync каталога не удался (${code}${close ? ', и close тоже' : ''}): итог тот же, по строке журнала на каждый, дескриптор закрыт один раз`, async (t) => {
        const w = await make(t);
        const before = records(w.bus);
        const inject = failClose(w.bus.dir, '/members', { error: close });
        let r;
        try {
          r = await traced(w.bus, () => act(w), (path) => (path === 'members' ? code : null));
        } finally {
          inject.restore();
        }
        assert.equal(r.error, undefined);
        checkSteps(w.bus, r.steps, before, want);
        assert.deepEqual(journalLines(w.bus), want.map(() => ({
          t: T0, ev: 'fsync-failed', path: 'members', code,
        })));
        assert.equal(inject.hits.length, want.length);
        inject.assertReuse();
      });
    }
  }

  test(`${name}: fsync каталога удался, а close - нет: итог тот же, по строке журнала на каждый, close один`, async (t) => {
    const w = await make(t);
    const before = records(w.bus);
    const inject = failClose(w.bus.dir, '/members');
    let r;
    try { r = await traced(w.bus, () => act(w)); } finally { inject.restore(); }
    assert.equal(r.error, undefined);
    checkSteps(w.bus, r.steps, before, want);
    assert.deepEqual(journalLines(w.bus), want.map(() => ({
      t: T0, ev: 'fsync-failed', path: 'members', code: 'EIO',
    })));
    assert.equal(inject.hits.length, want.length);
    inject.assertReuse();
  });
}

test('каталог не открыть для fsync (настоящий EACCES): запись и удаление проходят, по одной строке журнала', async (t) => {
  if (isRoot()) { t.skip('root обходит права файлов'); return; }
  const { bus, add } = setup(t);
  await add(A, 10);
  const dir = join(bus.dir, 'members');
  const line = {
    t: T0, ev: 'fsync-failed', path: 'members', code: 'EACCES',
  };
  // Права меняем между проверкой шины и rename: 0300 разрешает rename, но каталог для чтения не открыть.
  const undo = onFsync(bus.dir, (path) => { if (path.endsWith('.tmp')) chmodSync(dir, 0o300); });
  let member;
  try { member = await add(A, 10, { name: 'new-name' }); } finally { undo(); chmodSync(dir, 0o700); }
  assert.deepEqual([member.name, getMember(bus, A)], ['new-name', member]);
  // Уборка в конце регистрации тоже не смогла перечислить каталог: это отдельная, прежняя строка.
  assert.deepEqual(journalLines(bus).map((l) => l.ev), ['fsync-failed', 'prune-failed']);
  assert.deepEqual(journalLines(bus)[0], line);

  await putLetter(bus, letter('letter-1', A));
  const listing = watchListing(dir); // после первого списка (проверки шины) права станут 0300
  try { await removeMember(bus, A); } finally { listing.restore(); }
  assert.deepEqual([existsSync(memberPath(bus, A)), existsSync(join(bus.dir, 'mail', A))], [false, false]);
  assert.deepEqual(journalLines(bus).slice(2), [line]);
});

// Записи нет - удалять нечего, но каталог всё равно сбрасываем: прошлое удаление могло прерваться до fsync.
test('removeMember, когда записи нет: как раньше, ошибок и строк журнала нет, каталог members/ не появляется', async (t) => {
  const empty = setup(t);
  assert.deepEqual(await traced(empty.bus, () => removeMember(empty.bus, B)), { steps: [], value: undefined });
  assert.deepEqual([existsSync(join(empty.bus.dir, 'members')), journalLines(empty.bus)], [false, []]);

  const { bus, add } = setup(t);
  await add(A, 10);
  const files = records(bus);
  assert.deepEqual(await traced(bus, () => removeMember(bus, B)), { steps: [{ path: 'members', files }], value: undefined });
  assert.deepEqual([records(bus), journalLines(bus)], [files, []]);
});

for (const code of ['EIO', 'EINVAL', 'ENOSPC']) {
  for (const close of [false, true]) {
    const how = `${code}${close ? ', и close тоже' : ''}`;
    // Файлы, которыми failClose занимает освободившиеся номера, к шине не относятся.
    const tree = (bus) => Object.fromEntries(Object.entries(treeOf(bus)).filter(([path]) => !path.startsWith('reuse-')));

    test(`register: fsync временного файла не удался (${how}): ошибка, прежняя запись байт в байт, .tmp нет, больше ничего не изменилось, close один`, async (t) => {
      for (const [id, over] of [[A, { name: 'new-name' }], [N, { reason: 'clear' }], [N, { proc: null }]]) {
        const w = await full(t);
        const { bus, add } = w;
        await putLetter(bus, letter('letter-1', A));
        addExpect(bus, 'letter-2', A, [[B]]);
        const before = tree(bus);
        const inject = failClose(bus.dir, '.tmp', { error: close });
        let r;
        try {
          r = await traced(bus, () => add(id, 10, over), (path) => (path.endsWith('.tmp') ? code : null));
        } finally {
          inject.restore();
        }
        assert.equal(r.error?.message, `${code}: injected, fsync`); // не ошибка close
        assert.deepEqual(r.steps.map((s) => s.path), [`members/${id}.json.tmp`]);
        assert.deepEqual([tree(bus), journalLines(bus)], [before, []]);
        assert.equal(inject.hits.length, 1);
        inject.assertReuse();
        assert.equal((await add(id, 10, over)).id, id);
      }
    });
  }
}

test('register: fsync временного файла удался, а close - нет: это ошибка записи, прежняя запись на месте, каталог не сбрасывали', async (t) => {
  const { bus, add } = setup(t);
  await add(A, 10);
  const before = records(bus);
  const inject = failClose(bus.dir, '.tmp');
  let r;
  try { r = await traced(bus, () => add(A, 10, { name: 'new-name' })); } finally { inject.restore(); }
  assert.deepEqual([r.error?.code, r.error?.syscall], ['EIO', 'close']);
  assert.deepEqual(r.steps.map((s) => s.path), [`members/${A}.json.tmp`]);
  assert.deepEqual([records(bus), journalLines(bus)], [before, []]);
  assert.equal(inject.hits.length, 1);
  inject.assertReuse();
});

test('clear: fsync не удался у второй записи - ошибка, старая запись байт в байт, письмо уже в новом ящике; повтор заканчивает перенос', async (t) => {
  const { bus, calls, add } = setup(t);
  await add(A, 10);
  await add(B, 20);
  await putLetter(bus, letter('letter-1', A));
  const before = records(bus);
  const r = await traced(bus, () => add(N, 10, { reason: 'clear' }), (path) => (path === `members/${A}.json.tmp` ? 'EIO' : null));
  assert.equal(r.error?.code, 'EIO');
  const { [`${N}.json`]: added, ...rest } = records(bus);
  assert.deepEqual([JSON.parse(added).pid, rest], [10, before]);
  assert.deepEqual([readdirSync(join(bus.dir, 'mail')), journalLines(bus)], [[N], []]);
  await add(N, 10, { reason: 'clear' });
  assert.equal(getMember(bus, A).movedTo, N);
  assert.deepEqual([await deliver(bus, { id: A }), await deliver(bus, { id: N })], [{ handed: ['letter-1'] }, { handed: [] }]);
  assert.deepEqual(calls.map((c) => c.member.id), [N]);
});

test('prune: fsync файла одного участника не удался - его запись прежняя, остальное сделано, в журнале только ошибка', async (t) => {
  const { bus } = await full(t);
  const before = records(bus);
  const r = await traced(bus, () => prune(bus), (path) => (path === `members/${C}.json.tmp` ? 'EIO' : null));
  assert.deepEqual(r.value, [Z]);
  const after = records(bus);
  assert.deepEqual(Object.keys(after), [A, B, C, D].map((id) => `${id}.json`));
  assert.equal(after[`${C}.json`], before[`${C}.json`]);
  assert.equal('deadSince' in getMember(bus, D), false);
  assert.deepEqual(journalLines(bus), [{ t: T0, ev: 'prune-failed', error: 'EIO: injected, fsync' }]);
});

test('письма, сроки, записи о передаче и журнал пишутся без fsync; при clear fsync есть только у записей участников', async (t) => {
  const { bus, calls, add } = setup(t, { switchedAt: () => null });
  const a = await add(A, 10);
  await add(B, 20);
  const expectFile = (id) => JSON.parse(readFileSync(join(bus.dir, 'expect', `${id}.json`), 'utf8'));
  addExpect(bus, 'old-letter', B, [[A], [C]]);
  const sent = await traced(bus, () => send(bus, {
    from: a, to: [B], body: 'x', replyTo: 'old-letter', replyWithin: 5,
  }));
  const { id, results } = sent.value;
  assert.deepEqual([results, calls.length, sent.steps], [[{ to: B, status: 'handed' }], 1, []]);
  // Всё это отправка действительно записала: новый срок, прежний срок без A, запись о передаче, журнал.
  assert.deepEqual([expectFile(id).owner, expectFile('old-letter').waiting], [A, [{ ids: [C] }]]);
  assert.equal(existsSync(join(bus.dir, 'handed', B, `${id}.json`)), true);
  assert.deepEqual(journalLines(bus).map((l) => l.ev), ['send', 'hand', 'ack']);

  // clear пишет ещё и предупреждение отправителю, срок нового владельца и письмо, которому нужно другое имя.
  await putLetter(bus, letter('letter-1', B));
  writeJson(join(bus.dir, 'mail', N, `${T0}-letter-1.json`), { ...letter('letter-1', N), ts: T0 });
  const before = records(bus);
  const moved = await traced(bus, () => add(N, 20, { reason: 'clear' }));
  checkSteps(bus, moved.steps, before, [['write', N], ['write', B]]);
  assert.deepEqual([readdirSync(join(bus.dir, 'mail', A)).length, expectFile('old-letter').owner], [1, N]);
  assert.deepEqual(readdirSync(join(bus.dir, 'mail', N)).sort(), [`${T0}-letter-1.json`, `${T0 + 1}-letter-1.json`]);
});
