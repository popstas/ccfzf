// Обход лимитов в боте (cli/lib/limits-sweep.mjs): файлы уровней и письмо ждущим после сброса.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync, readdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { TEST_TMP } from './tmp.mjs';
import { procOf } from '../../cli/lib/bus/proc.mjs';
import {
  createLimits, wakeByLetter, limitsDir, hintsDir, usageFiles,
} from '../../cli/lib/limits-sweep.mjs';

const SID = '11111111-1111-4111-8111-111111111111';
const NOW = 1_800_000_000;

// Мир: каталоги в tmp, участник шины - этот же процесс (инструмент без адаптера: письмо остаётся в ящике).
function world(t, { member = true } = {}) {
  const dir = mkdtempSync(join(TEST_TMP, 'limits-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    HOME: dir,
    CCFZF_LIMITS_DIR: join(dir, 'limits'),
    CCFZF_USAGE_DIR: join(dir, 'log'),
    CLAUDE_WT_STATE_DIR: join(dir, 'state'),
    CCFZF_BUS_DIR: join(dir, 'bus'),
  };
  for (const d of ['log/agy-usage', 'state', 'bus/members', 'limits/waiting']) mkdirSync(join(dir, d), { recursive: true });
  const w = {
    dir, env, now: NOW, woken: [], logs: [], answer: { ok: true },
    usage(agent, left, resetIn = 3600) {
      writeFileSync(usageFiles(env)[agent], JSON.stringify({
        fiveHour: { remainingPercent: left, resetsAtUnix: w.now + resetIn },
        updated_at: new Date((w.now - 30) * 1000).toISOString(),
      }));
    },
    level(agent) {
      try { return JSON.parse(readFileSync(join(env.CCFZF_LIMITS_DIR, `${agent}.json`), 'utf8')); } catch { return null; }
    },
    waiting(rec, sid = SID) {
      writeFileSync(join(env.CCFZF_LIMITS_DIR, 'waiting', `${sid}.json`), typeof rec === 'string' ? rec : JSON.stringify(rec));
    },
    record(sid = SID) {
      try { return JSON.parse(readFileSync(join(env.CCFZF_LIMITS_DIR, 'waiting', `${sid}.json`), 'utf8')); } catch { return null; }
    },
    state(s) { writeFileSync(join(env.CLAUDE_WT_STATE_DIR, `${SID}.state.json`), JSON.stringify(s)); },
    member(over = {}) {
      const p = procOf(process.pid);
      writeFileSync(join(env.CCFZF_BUS_DIR, 'members', `${SID}.json`), JSON.stringify({
        id: SID, tool: 'fake', name: 'ex', cwd: dir, pid: process.pid, pidStarted: p.started, boot: p.boot, ...over,
      }));
    },
    make() {
      return createLimits(env, {
        now: () => w.now, log: (o) => w.logs.push(o), wake: async (rec) => { w.woken.push(rec); return w.answer; },
      });
    },
  };
  if (member) w.member();
  return w;
}

test('каталоги по умолчанию и из переменных', () => {
  assert.equal(limitsDir({ HOME: '/h' }), '/h/.ccfzf/limits');
  assert.equal(hintsDir({ HOME: '/h' }), '/h/.ccfzf/hints');
  assert.equal(limitsDir({ HOME: '/h', CCFZF_LIMITS_DIR: '/l' }), '/l');
  assert.equal(hintsDir({ HOME: '/h', CCFZF_HINTS_DIR: '/x' }), '/x');
  assert.deepEqual(usageFiles({ HOME: '/h' }), {
    claude: '/h/log/claude-usage.json', codex: '/h/log/codex-usage.json', agy: '/h/log/agy-usage/agy-gemini-usage.json',
  });
  assert.equal(usageFiles({ CCFZF_USAGE_DIR: '/u' }).codex, '/u/codex-usage.json');
});

test('остаток ниже порога - файл уровня; поднялся - файла нет', async (t) => {
  const w = world(t);
  w.usage('codex', 12);
  const s = w.make();
  await s.sweep();
  const level = w.level('codex');
  assert.deepEqual(
    { ...level, text: null, textAlone: null },
    { level: 'stop', until: NOW + 3660, resetsAt: NOW + 3600, left: 12, text: null, textAlone: null, at: NOW },
  );
  assert.match(level.text, /^Лимит codex на исходе: осталось 12%/);
  assert.match(level.textAlone, /Сам ты не проснёшься/);
  w.usage('codex', 40);
  await s.sweep();
  assert.equal(w.level('codex'), null);
});

test('нет файла остатка или битый JSON - уровня нет, остальные агенты посчитаны', async (t) => {
  const w = world(t);
  writeFileSync(usageFiles(w.env).claude, '{"fiveHour":');
  w.usage('agy', 5);
  await w.make().sweep();
  assert.equal(w.level('claude'), null);
  assert.equal(w.level('codex'), null);
  assert.equal(w.level('agy').level, 'stop');
});

test('at обновляется обходом, until держится при сдвиге сброса на 3 с, и после перезапуска бота', async (t) => {
  const w = world(t);
  w.usage('codex', 12);
  await w.make().sweep();
  w.now += 60;
  w.usage('codex', 11, 3600 - 60 + 3);
  await w.make().sweep();
  assert.equal(w.level('codex').at, NOW + 60);
  assert.equal(w.level('codex').until, NOW + 3660);
  assert.equal(w.level('codex').left, 11);
});

test('темп по замерам службы даёт soon', async (t) => {
  const w = world(t);
  const s = w.make();
  for (const [min, left] of [[0, 40], [10, 30], [20, 20]]) {
    w.now = NOW + min * 60;
    w.usage('codex', left, 3600 - min * 60);
    await s.sweep();
  }
  assert.equal(w.level('codex').level, 'soon');
  assert.match(w.level('codex').text, /^Прогноз по лимиту codex: .* останется 15%/);
});

test('до until не будим; после - один раз, записи нет', async (t) => {
  const w = world(t);
  w.usage('codex', 80);
  w.waiting({ agent: 'codex', until: NOW + 100, at: NOW - 10 });
  const s = w.make();
  await s.sweep();
  assert.equal(w.woken.length, 0);
  assert.ok(w.record());
  w.now = NOW + 101;
  await s.sweep();
  await s.sweep();
  assert.deepEqual(w.woken, [{ sessionId: SID, agent: 'codex', until: NOW + 100, at: NOW - 10 }]);
  assert.equal(w.record(), null);
});

test('до доставки запись помечена sent: повтор после падения не положит второе письмо', async (t) => {
  const w = world(t);
  w.waiting({ agent: 'codex', until: NOW - 1, at: NOW - 100 });
  const seen = [];
  w.answer = { ok: true, deliver: async () => { seen.push(w.record()); return null; } };
  await w.make().sweep();
  assert.deepEqual(seen, [{ agent: 'codex', until: NOW - 1, at: NOW - 100, sent: NOW }]);
  assert.equal(w.record(), null);
});

test('запись сняли, пока будили - не пишем заново и не доставляем', async (t) => {
  for (const answer of ['deliver', 'refused']) {
    const w = world(t);
    w.waiting({ agent: 'codex', until: NOW - 1, at: NOW - 100 });
    let delivered = 0;
    const s = createLimits(w.env, {
      now: () => NOW,
      log: (o) => w.logs.push(o),
      wake: async () => {
        rmSync(join(w.env.CCFZF_LIMITS_DIR, 'waiting', `${SID}.json`));
        return answer === 'deliver' ? { ok: true, deliver: async () => { delivered += 1; return null; } } : { ok: false, reason: 'x' };
      },
    });
    await s.sweep();
    assert.equal(w.record(), null, answer);
    assert.equal(delivered, 0, answer);
    assert.deepEqual(w.logs.filter((l) => l.event.startsWith('limit-wake')), [], answer);
  }
});

test('запись заменили новой, пока будили, - новая цела', async (t) => {
  for (const fresh of [{ agent: 'codex', until: NOW + 5000, at: NOW - 100 }, { agent: 'codex', until: NOW - 1, at: NOW }]) {
    for (const answer of [{ ok: true, deliver: async () => 'x' }, { ok: true }, { ok: false, reason: 'x' }]) {
      const w = world(t);
      w.waiting({ agent: 'codex', until: NOW - 1, at: NOW - 100 });
      const s = createLimits(w.env, { now: () => NOW + 24 * 3600, wake: async () => { w.waiting(fresh); return answer; } });
      await s.sweep();
      assert.deepEqual(w.record(), fresh);
    }
  }
});

test('письмо не отдалось - запись остаётся, следующий обход доставляет то же письмо', async (t) => {
  const w = world(t);
  w.waiting({ agent: 'agy', until: NOW - 1, at: NOW - 100 });
  w.answer = { ok: true, deliver: async () => 'user typing' };
  const s = w.make();
  await s.sweep();
  w.now = NOW + 60;
  await s.sweep();
  assert.equal(w.record().sent, NOW);
  assert.deepEqual(w.woken.map((r) => r.sent ?? null), [null, NOW]);
  w.answer = { ok: true, deliver: async () => null };
  w.now = NOW + 120;
  await s.sweep();
  assert.equal(w.record(), null);
  assert.deepEqual(w.logs.filter((l) => l.event.startsWith('limit-')).map((l) => [l.event, l.reason ?? null]), [
    ['limit-wake-pending', 'user typing'], ['limit-wake', null],
  ]);
});

test('письмо не отдаётся сутки - запись удаляется с логом', async (t) => {
  const w = world(t);
  w.waiting({ agent: 'agy', until: NOW - 1, at: NOW - 100 });
  w.answer = { ok: true, deliver: async () => 'no pty proxy' };
  const s = w.make();
  await s.sweep();
  w.now = NOW + 24 * 3600;
  await s.sweep();
  assert.equal(w.record(), null);
  assert.ok(w.logs.some((l) => l.event === 'limit-wake-dropped' && l.reason === 'no pty proxy'));
});

test('ход, получивший stop, ещё идёт после until - ждём его конца', async (t) => {
  for (const turn of [{ turnAt: NOW - 200 }, { turnAt: NOW - 98.5 }, {}]) {
    const w = world(t);
    w.state({ state: 'active', ...turn });
    w.waiting({ agent: 'codex', until: NOW - 1, at: NOW - 100 });
    const s = w.make();
    await s.sweep();
    assert.ok(w.record(), JSON.stringify(turn));
    assert.equal(w.woken.length, 0);
    w.state({ state: 'review', ...turn });
    w.now = NOW + 60;
    await s.sweep();
    assert.equal(w.woken.length, 1);
    assert.equal(w.record(), null);
  }
});

test('ход не кончается сутки - запись удаляется с логом', async (t) => {
  const w = world(t);
  w.state({ state: 'active', turnAt: NOW - 200 });
  w.waiting({ agent: 'codex', until: NOW - 1, at: NOW - 100 });
  w.now = NOW + 24 * 3600;
  await w.make().sweep();
  assert.equal(w.record(), null);
  assert.ok(w.logs.some((l) => l.event === 'limit-wake-dropped' && l.reason === 'busy'));
});

// Первый PreInvocation хода: agy-progress и хук подсказки берут время разными процессами.
test('agy: humanAt того же хода, что и stop, запись не снимает', async (t) => {
  const w = world(t);
  w.state({ state: 'active', humanAt: NOW - 99, turnAt: NOW - 99 });
  w.waiting({ agent: 'agy', until: NOW + 100, at: NOW - 100 });
  await w.make().sweep();
  assert.ok(w.record());
});

test('остаток всё ещё ниже порога в новом окне - запись остаётся с новым until', async (t) => {
  const w = world(t);
  w.usage('codex', 3, 5 * 3600);
  w.waiting({ agent: 'codex', until: NOW - 1, at: NOW - 100 });
  await w.make().sweep();
  assert.equal(w.woken.length, 0);
  assert.deepEqual(w.record(), { agent: 'codex', until: NOW + 5 * 3600 + 60, at: NOW - 100 });
});

test('не будим и убираем запись: человек писал, сессия работает, закрыта', async (t) => {
  for (const [name, prepare, until, agent = 'codex'] of [
    ['agy: humanAt позже at', (w) => w.state({ humanAt: NOW - 50 }), NOW + 1000, 'agy'],
    ['уже работает новый ход', (w) => w.state({ state: 'active', humanAt: NOW - 500, turnAt: NOW - 50 }), NOW - 1],
    ['участника нет', (w) => rmSync(join(w.env.CCFZF_BUS_DIR, 'members', `${SID}.json`)), NOW + 1000],
    ['процесс умер', (w) => w.member({ pid: 2 ** 22 + 1 }), NOW - 1],
  ]) {
    const w = world(t);
    prepare(w);
    w.waiting({ agent, until, at: NOW - 100 });
    await w.make().sweep();
    assert.equal(w.record(), null, name);
    assert.equal(w.woken.length, 0, name);
  }
});

test('работает до until и humanAt не позже at - запись остаётся', async (t) => {
  const w = world(t);
  w.state({ state: 'active', humanAt: NOW - 100 });
  w.waiting({ agent: 'codex', until: NOW + 1000, at: NOW - 100 });
  await w.make().sweep();
  assert.ok(w.record());
});

// У codex humanAt двигает и письмо шины: промпт человека снимает запись сам хук (claude-wt-hints.sh).
test('codex: humanAt позже at запись не снимает - письмо до сброса пробуждения не отменяет', async (t) => {
  const w = world(t);
  w.state({ state: 'review', humanAt: NOW - 50 });
  w.waiting({ agent: 'codex', until: NOW + 100, at: NOW - 100 });
  const s = w.make();
  await s.sweep();
  assert.ok(w.record());
  w.now = NOW + 101;
  await s.sweep();
  assert.equal(w.woken.length, 1);
});

test('участника не прочитать - запись остаётся', async (t) => {
  const w = world(t);
  writeFileSync(join(w.env.CCFZF_BUS_DIR, 'members', `${SID}.json`), 'x');
  w.waiting({ agent: 'codex', until: NOW + 1000, at: NOW - 100 });
  await w.make().sweep();
  assert.ok(w.record());
});

test('wake отказал - запись до следующего обхода, старше суток - удаляется с логом', async (t) => {
  const w = world(t);
  w.answer = { ok: false, reason: 'mailbox full' };
  w.waiting({ agent: 'codex', until: NOW - 1, at: NOW - 100 });
  const s = w.make();
  await s.sweep();
  assert.ok(w.record());
  w.now = NOW + 24 * 3600;
  await s.sweep();
  assert.equal(w.record(), null);
  assert.equal(w.woken.length, 2);
  assert.ok(w.logs.some((l) => l.event === 'limit-wake-dropped' && l.sessionId === SID && l.reason === 'mailbox full'));
});

test('битая запись waiting удаляется', async (t) => {
  for (const bad of ['{', '[]', '{"agent":"gpt","until":1,"at":1}', '{"agent":"codex","at":1}', '{"agent":"codex","until":1}']) {
    const w = world(t);
    w.waiting(bad);
    await w.make().sweep();
    assert.equal(w.record(), null, bad);
    assert.equal(w.woken.length, 0, bad);
  }
});

const letters = (w) => {
  const box = join(w.env.CCFZF_BUS_DIR, 'mail', SID);
  return existsSync(box) ? readdirSync(box).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(readFileSync(join(box, f), 'utf8'))) : [];
};

test('письмо: уведомление шины с постоянным id, повтор второго не создаёт', async (t) => {
  const w = world(t);
  const wake = wakeByLetter(w.env);
  const rec = { sessionId: SID, agent: 'codex', until: NOW, at: NOW - 100 };
  const r = await wake(rec);
  assert.equal(r.ok, true);
  // У участника без адаптера доставить нечем: письмо остаётся в ящике, причина возвращается.
  assert.equal(typeof await r.deliver(), 'string');
  await (await wake(rec)).deliver();
  await (await wake({ ...rec, sent: NOW })).deliver();
  const [letter, ...rest] = letters(w);
  assert.equal(rest.length, 0);
  assert.match(letter.id, /^limit-[0-9a-f]{32}$/);
  assert.equal(letter.from, null);
  assert.equal(letter.notice, true);
  assert.equal(letter.body, '[claude-wt] Лимит codex вернулся. Выполни `claude-wt wait clear` и продолжай с места остановки.');
});

test('письмо уже забрано из ящика - второго нет и доставлять нечего', async (t) => {
  const w = world(t);
  const wake = wakeByLetter(w.env);
  const rec = { sessionId: SID, agent: 'codex', until: NOW, at: NOW - 100 };
  await wake(rec);
  rmSync(join(w.env.CCFZF_BUS_DIR, 'mail', SID), { recursive: true });
  assert.deepEqual(await wake({ ...rec, sent: NOW }), { ok: true });
  assert.equal(letters(w).length, 0);
});

test('письмо некому - отказ', async (t) => {
  const w = world(t, { member: false });
  const r = await wakeByLetter(w.env)({ sessionId: SID, agent: 'codex', until: NOW, at: NOW - 100 });
  assert.deepEqual(r, { ok: false, reason: 'not found' });
});
