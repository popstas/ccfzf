// session extend: `.` в поле ввода idle-сессии по просьбе пикера — продление
// кеша промпта детям живого проекта вместо автокомпакта. Механика и гейты
// session compact; мир и подделка ssh — те же, что в session-compact.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { runCli, world, now } from './helpers.mjs';
import { loadState, trackers, CHILDREN, HEADS, CHILD1, CHILD2, OTHER } from './fixtures.mjs';

const RULE = '─'.repeat(60);
const screen = (box) => (box === null
  ? ['● Bash(rm -rf build)', ' Do you want to proceed?', ' ❯ 1. Yes', '   2. No', ''].join('\r\n')
  : ['● Done.', '', `${RULE} .child-one ─`, `❯ ${box}`, RULE, '  ⏵⏵ auto mode on', ''].join('\r\n'));
const LIST = JSON.stringify([{ window_id: 0, tab_id: 0, pane_id: 0, title: '✳ child-one' }]);
const ok = (o) => ({ stdout: `${JSON.stringify({ ok: true, ...o })}\r\n` });
const sent = (box) => ({ stdout: `SENT\r\n${JSON.stringify({ ok: true, sent: true, screen: screen(box) })}\r\n` });

const FAKE_SSH = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const dir = process.env.FAKE_SSH_DIR;
const input = fs.readFileSync(0, 'utf8');
const nl = input.indexOf('\\n');
const p = JSON.parse(input.slice(nl + 1));
const journal = path.join(dir, '.ccfzf', 'typed.jsonl');
const logged = fs.existsSync(journal) ? fs.readFileSync(journal, 'utf8').trim().split('\\n').length : 0;
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ argv: process.argv.slice(2), payload: p, logged }) + '\\n');
const all = JSON.parse(fs.readFileSync(path.join(dir, 'responses.json'), 'utf8'));
const q = all[p.mode] || [];
const r = (Array.isArray(q) ? q.shift() : q) || { stdout: '', stderr: 'no response', status: 1 };
fs.writeFileSync(path.join(dir, 'responses.json'), JSON.stringify(all));
process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || '');
process.exit(r.status ?? 0);
`;

// Сессия молчит час без двух минут: 58 мин от последнего ответа с кешем.
const IDLE_CACHE = () => now() - 58 * 60 - 10;

function setup({ caller, child = {}, win = {}, hook = null, responses = {}, agent = {}, row = {} } = {}) {
  const t = trackers(now());
  t['box-a'].windows[CHILD1] = { title: '└child-one', app: 'wezterm-gui.exe', pid: 4242, ...win };
  const state = loadState();
  const s1 = state.sessions.find((s) => s.id === CHILD1);
  s1.agent = { state: 'idle', updated: IDLE_CACHE(), cacheAt: IDLE_CACHE(), ...agent };
  Object.assign(s1, row);
  const w = world({ state, trackers: t, children: CHILDREN, heads: HEADS, caller });
  const sessions = join(w.dir, '.claude', 'sessions');
  const hooks = join(w.dir, '.claude', 'claude-wt');
  mkdirSync(sessions, { recursive: true });
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(sessions, '2.json'), JSON.stringify({ pid: process.pid, sessionId: CHILD1, name: '.child-one', status: 'idle', ...child }));
  if (hook) writeFileSync(join(hooks, `${CHILD1}.state.json`), JSON.stringify(hook));
  const fake = join(w.dir, 'fake-ssh');
  writeFileSync(fake, FAKE_SSH);
  chmodSync(fake, 0o755);
  writeFileSync(join(w.dir, 'responses.json'), JSON.stringify(responses));
  const env = { ...w.env, CLAUDE_WT_SSH: fake, FAKE_SSH_DIR: w.dir };
  const read = (f) => (existsSync(join(w.dir, f)) ? readFileSync(join(w.dir, f), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return {
    dir: w.dir,
    run: (args) => {
      const r = runCli(['session', 'extend', ...args, '--json'], env);
      const raw = read('.ccfzf/typed.jsonl');
      return { ...r, calls: read('calls.jsonl'), raw, log: raw.filter((e) => e.result !== 'sending'), o: r.stdout ? JSON.parse(r.stdout) : null };
    },
    cleanup: w.cleanup,
  };
}

function withSetup(opts, fn) {
  const s = setup(opts);
  try { return fn(s); } finally { s.cleanup(); }
}

// Проба, отвечающая одним и тем же сколько угодно раз (объект, не очередь).
const EMPTY_FOREVER = () => ok({ list: LIST, screen: screen('') });
const GOOD = { probe: [ok({ list: LIST, screen: screen('') })], text: [sent('.')], enter: [sent('')] };

const refused = (r, reason, code = 1) => {
  assert.equal(r.status, code, r.stderr);
  assert.equal(r.o.ok, false);
  assert.equal(r.o.reason, reason, JSON.stringify(r.o));
  assert.equal(r.o.code, code);
  assert.ok(r.o.error, 'error text for the human');
};

test('точка и Enter; журнал extend с намерением до Enter', () => withSetup({ responses: GOOD }, (s) => {
  const r = s.run([CHILD1, '--min-idle', '52']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.ok, true);
  assert.equal(r.o.result, 'ok');
  assert.equal(r.o.id, CHILD1);
  assert.equal(r.o.host, 'box-a');
  assert.deepEqual(r.calls.map((c) => c.payload.mode), ['probe', 'text', 'enter']);
  assert.equal(Buffer.from(r.calls[1].payload.text, 'base64').toString('utf8'), '.');
  assert.deepEqual(r.raw.map((e) => [e.result, e.step]), [['sending', 'text'], ['sending', 'enter'], ['ok', undefined]]);
  assert.equal(r.calls[2].logged, 2);
  for (const e of r.raw) {
    assert.equal(e.command, 'extend');
    assert.equal(e.text, '.');
    assert.equal(e.minIdle, 52);
    assert.equal(e.id, CHILD1);
    assert.ok(Number.isInteger(e.atSec) && Math.abs(e.atSec - now()) < 30, JSON.stringify(e));
  }
}));

test('--dry-run: только проба, журнал пуст', () => withSetup({ responses: GOOD }, (s) => {
  const r = s.run([CHILD1, '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.result, 'dry-run');
  assert.deepEqual(r.calls.map((c) => c.payload.mode), ['probe']);
  assert.equal(r.raw.length, 0);
}));

test('выключенный автокомпакт выключает и продление — disabled', () => {
  withSetup({ row: { autoCompact: false }, responses: GOOD }, (s) => {
    const r = s.run([CHILD1]);
    refused(r, 'disabled');
    assert.equal(r.calls.length, 0);
    assert.equal(r.log[0].command, 'extend');
  });
  withSetup({ row: { autoCompact: false }, responses: GOOD }, (s) => {
    const r = s.run([CHILD1, '--dry-run']);
    refused(r, 'disabled');
    assert.equal(r.calls.length, 0);
    assert.equal(r.raw.length, 0);
  });
});

test('--force обходит только autoCompact: false и пишет force: true в журнал', () => {
  withSetup({ row: { autoCompact: false }, responses: GOOD }, (s) => {
    const r = s.run([CHILD1, '--force', '--dry-run']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.o.result, 'dry-run');
    assert.deepEqual(r.calls.map((c) => c.payload.mode), ['probe']);
    assert.equal(r.raw.length, 0);
  });
  withSetup({ row: { autoCompact: false }, responses: GOOD }, (s) => {
    const r = s.run([CHILD1, '--force']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.o.result, 'ok');
    assert.deepEqual(r.calls.map((c) => c.payload.mode), ['probe', 'text', 'enter']);
    assert.equal(r.raw.length, 3);
    for (const e of r.raw) {
      assert.equal(e.command, 'extend');
      assert.equal(e.force, true);
    }
  });
});

test('--force не обходит not-claude и --min-idle', () => {
  for (const vendor of ['codex', 'agy']) {
    withSetup({ row: { vendor, autoCompact: false }, responses: GOOD }, (s) => {
      const r = s.run([CHILD1, '--force', '--dry-run']);
      refused(r, 'not-claude');
      assert.equal(r.calls.length, 0);
    });
  }
  withSetup({ row: { autoCompact: false }, responses: GOOD }, (s) => {
    const r = s.run([CHILD1, '--force', '--min-idle', '60', '--dry-run']);
    refused(r, 'min-idle');
    assert.equal(r.calls.length, 0);
  });
});

test('codex и agy не продлеваются — not-claude, без ssh', () => {
  for (const vendor of ['codex', 'agy']) {
    withSetup({ row: { vendor }, responses: GOOD }, (s) => {
      const r = s.run([CHILD1]);
      refused(r, 'not-claude');
      assert.equal(r.calls.length, 0);
    });
  }
});

test('--min-idle от cacheAt; нет cacheAt — min-idle', () => {
  withSetup({ responses: GOOD }, (s) => {
    const r = s.run([CHILD1, '--min-idle', '60']);
    refused(r, 'min-idle');
    assert.equal(r.calls.length, 0);
  });
  withSetup({ agent: { cacheAt: undefined }, responses: GOOD }, (s) => refused(s.run([CHILD1, '--min-idle', '52']), 'min-idle'));
});

test('поле не пусто (даже точка) — input-busy; точка не встала — not-landed, Enter не нажат', () => {
  for (const box of ['.', 'Стас набирает']) {
    withSetup({ responses: { ...GOOD, probe: [ok({ list: LIST, screen: screen(box) })] } }, (s) => {
      const r = s.run([CHILD1]);
      refused(r, 'input-busy');
      assert.deepEqual(r.calls.map((c) => c.payload.mode), ['probe']);
    });
  }
  withSetup({ responses: { ...GOOD, probe: EMPTY_FOREVER(), text: [sent('')] } }, (s) => {
    const r = s.run([CHILD1]);
    refused(r, 'not-landed');
    assert.deepEqual(r.calls.map((c) => c.payload.mode), ['probe', 'text', 'probe', 'probe', 'probe']);
  });
});

test('точка нарисована позже первого взгляда — перечитано, Enter нажат', () => {
  const probe = [ok({ list: LIST, screen: screen('') }), ok({ list: LIST, screen: screen('') }), ok({ list: LIST, screen: screen('.') })];
  withSetup({ responses: { ...GOOD, probe, text: [sent('')] } }, (s) => {
    const r = s.run([CHILD1]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.o.result, 'ok');
    assert.deepEqual(r.calls.map((c) => c.payload.mode), ['probe', 'text', 'probe', 'probe', 'enter']);
  });
});

test('на перечитанном экране рядом с точкой чужой текст — Enter не нажат', () => {
  const probe = [ok({ list: LIST, screen: screen('') }), ...[1, 2, 3].map(() => ok({ list: LIST, screen: screen('.Стас') }))];
  withSetup({ responses: { ...GOOD, probe, text: [sent('')] } }, (s) => {
    const r = s.run([CHILD1]);
    refused(r, 'not-landed');
    assert.ok(!r.calls.some((c) => c.payload.mode === 'enter'));
  });
});

test('на перечитанном экране уже другая панель — Enter не нажат', () => {
  const other = JSON.stringify([{ window_id: 0, tab_id: 0, pane_id: 0, title: '✳ чужая' }]);
  const probe = [ok({ list: LIST, screen: screen('') }), ok({ list: other, screen: screen('.') })];
  withSetup({ responses: { ...GOOD, probe, text: [sent('')] } }, (s) => {
    const r = s.run([CHILD1]);
    refused(r, 'not-landed');
    assert.deepEqual(r.calls.map((c) => c.payload.mode), ['probe', 'text', 'probe']);
  });
});

// Прошлая попытка: not-landed, а точка всё-таки дошла до поля.
const lateDot = (second) => ({
  probe: [ok({ list: LIST, screen: screen('') }), ...[1, 2, 3].map(() => ok({ list: LIST, screen: screen('') })), ok({ list: LIST, screen: screen(second) })],
  text: [sent('')],
  enter: [sent('')],
});

test('следующая попытка узнаёт свою точку: только Enter', () => withSetup({ responses: lateDot('.') }, (s) => {
  refused(s.run([CHILD1]), 'not-landed');
  const r = s.run([CHILD1]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.result, 'ok');
  assert.equal(r.o.already, true);
  assert.deepEqual(r.calls.slice(5).map((c) => c.payload.mode), ['probe', 'enter']);
  assert.deepEqual(r.raw.slice(-2).map((e) => [e.result, e.step]), [['sending', 'enter'], ['ok', undefined]]);
}));

test('после not-landed в поле другой текст — input-busy', () => {
  for (const box of ['..', 'Стас набирает']) {
    withSetup({ responses: lateDot(box) }, (s) => {
      refused(s.run([CHILD1]), 'not-landed');
      const r = s.run([CHILD1]);
      refused(r, 'input-busy');
      assert.ok(!r.calls.some((c) => c.payload.mode === 'enter'));
    });
  }
});

test('точка своя, только пока not-landed — последняя запись об этой сессии', () => {
  const row = (o) => JSON.stringify({ command: 'extend', id: CHILD1, text: '.', ...o });
  const mine = row({ result: 'refused', reason: 'not-landed', typed: true });
  const dot = { ...GOOD, probe: [ok({ list: LIST, screen: screen('.') })] };
  const cases = [
    [[mine], 'ok'],
    [[mine, row({ id: CHILD2, result: 'ok' })], 'ok'], // чужая сессия не в счёт
    [[mine, row({ result: 'ok' })], 'input-busy'],
    [[mine, row({ result: 'refused', reason: 'input-busy' })], 'input-busy'],
    [[mine, JSON.stringify({ child: 'x', childId: CHILD1, text: 'hi', result: 'ok' })], 'input-busy'], // session type
    [[row({ result: 'refused', reason: 'not-landed', typed: true, text: '/compact' })], 'input-busy'],
  ];
  for (const [lines, want] of cases) {
    withSetup({ responses: dot }, (s) => {
      mkdirSync(join(s.dir, '.ccfzf'), { recursive: true });
      writeFileSync(join(s.dir, '.ccfzf', 'typed.jsonl'), `${lines.join('\n')}\n`);
      const r = s.run([CHILD1]);
      if (want === 'ok') assert.equal(r.o.already, true, JSON.stringify(r.o));
      else refused(r, want);
    });
  }
});

test('лишние аргументы и чужие флаги — usage', () => withSetup({ responses: GOOD }, (s) => {
  refused(s.run([CHILD1, CHILD2]), 'usage');
  refused(s.run([]), 'usage');
  refused(s.run([CHILD1, '--kind', 'x']), 'usage');
  assert.match(s.run([CHILD1, '--kind', 'x']).o.error, /session extend/);
}));

test('справка называет команду', () => {
  const r = runCli(['--help']);
  assert.match(r.stdout, /session extend <session> \[--min-idle <min>\] \[--force \| --global \[--notify-only\]\] \[--dry-run\]/);
});

test('--global не печатает сессии, которую нашли по заголовку вместо id', () => {
  const absent = '99999999-9999-4999-8999-999999999999';
  withSetup({ row: { title: absent }, child: { name: absent }, win: { title: absent }, responses: GOOD }, (s) => {
    const r = s.run([absent, '--global', '--min-idle', '52']);
    refused(r, 'not-found');
    assert.equal(r.calls.length, 0);
  });
});

test('два пикера с одной отметкой кеша отправляют одну точку', () => withSetup({ responses: GOOD }, (s) => {
  const args = [CHILD1, '--global', '--min-idle', '52'];
  assert.equal(s.run(args).o.result, 'ok');
  const second = s.run(args);
  refused(second, 'duplicate');
  assert.equal(second.calls.length, 3);
  refused(s.run([CHILD1, '--force', '--global']), 'usage');
}));

test('бюджет переживает рестарт, уведомляет один раз после 3ч, истекает в 12ч', async (t) => {
  const { globalExtend } = await import('../../cli/lib/commands/session-extend.mjs');
  const s = setup();
  t.after(s.cleanup);
  const dir = join(s.dir, '.claude', 'claude-wt');
  const start = 1800000000;
  const ops = [];
  const run = (age, result = 'ok', only = false) => globalExtend(CHILD1, { HOME: s.dir },
    { 'notify-only': only }, () => ({ result }), async (op) => {
      ops.push(op);
      return { code: ops.length === 1 ? 1 : 0 };
    }, () => start + age);
  await run(-60, 'refused');
  assert.equal(existsSync(join(dir, CHILD1 + '.extend.json')), false);
  await run(0);
  await run(10799, 'ok', true);
  assert.deepEqual(ops, []);
  await run(10800, 'ok', true);
  assert.equal(ops.length, 1);
  await Promise.all([run(10801, 'ok', true), run(10801, 'ok', true)]);
  assert.equal(ops.length, 2);
  assert.equal(ops[0], ops[1]);
  assert.equal((await run(43199)).result, 'ok');
  assert.equal((await run(43200)).reason, 'expired');
  writeFileSync(join(dir, CHILD1 + '.state.json'), JSON.stringify({ userInputAt: start + 43201 }));
  assert.equal((await run(43202)).result, 'ok');
  assert.equal(JSON.parse(readFileSync(join(dir, CHILD1 + '.extend.json'))).startedAt, start + 43202);
});

test('бюджет сериализует одновременные точки и не повторяет неизвестный исход', async (t) => {
  const { globalExtend } = await import('../../cli/lib/commands/session-extend.mjs');
  const s = setup();
  t.after(s.cleanup);
  let calls = 0;
  const run = (cacheAt, result) => globalExtend(CHILD1, { HOME: s.dir }, {}, (check) => {
    const refusal = check({ id: CHILD1, agent: { cacheAt } });
    if (refusal) return refusal;
    calls++;
    return { result };
  }, assert.fail);
  await run(10, 'unknown');
  assert.equal((await run(10, 'ok')).reason, 'duplicate');
  const results = await Promise.all([run(11, 'ok'), run(11, 'ok')]);
  assert.equal(results.filter(r => r.reason === 'duplicate').length, 1);
  assert.equal(calls, 2);
});
