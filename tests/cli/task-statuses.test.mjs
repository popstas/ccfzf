import './bus-guard.mjs';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { legacyWorld } from './legacy-world.mjs';
import { CLI } from './helpers.mjs';
import { withLock } from '../../cli/lib/bus/store.mjs';

// claude-wt task statuses / jev-key: список статусов и ключ TypeSafe в ~/.config.

let e;
let vault;
beforeEach(() => {
  e = legacyWorld();
  vault = join(e.home, 'vault');
  mkdirSync(vault);
  writeFileSync(join(vault, 'tasks.md'), '');
  e.env.CCFZF_VAULT_DIR = vault;
});
afterEach(() => e.cleanup());

function task(args, input = '') {
  const r = spawnSync(process.execPath, [CLI, 'task', ...args], { env: e.env, input, encoding: 'utf8', timeout: 20000 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* не JSON */ }
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, json };
}
const statusesFile = () => join(e.home, '.config', 'claude-wt-statuses.json');
const keyFile = () => join(e.home, '.config', 'claude-wt-jev.env');

const NAMES = ['Решить', 'Написать человеку', 'Сделать руками', 'Можно запускать', 'В работе', 'Ждём ответа',
  'Осталась проверка', 'Отложена', 'Не разобрана', 'Готово'];

test('без файла - десять умолчаний в порядке таблицы, custom:false', () => {
  const r = task(['statuses']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.custom, false);
  assert.equal(r.json.owner, 'the user');
  assert.equal(r.json.keyTail, null);
  assert.deepEqual(r.json.orphans, []);
  assert.deepEqual(r.json.statuses.map((s) => s.name), NAMES);
  assert.deepEqual(r.json.statuses.map((s) => s.id),
    ['decide', 'write', 'hands', 'run', 'working', 'wait_reply', 'check', 'later', 'unsorted', 'done']);
  assert.deepEqual(r.json.statuses.map((s) => s.date), [null, null, null, null, null, 'detail', 'detail', 'name', null, null]);
  assert.ok(r.json.statuses[0].when.includes('{owner}'));
});

test('--table: без done, чей ход и что писать после тире', () => {
  const r = task(['statuses', '--table']);
  assert.equal(r.code, 0, r.stderr);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines[0], '| Чей ход | Название | Что писать после тире |');
  assert.equal(lines.length, 2 + 9);
  assert.equal(lines[2], '| the user | `Решить` | вопрос, ок или что посмотреть |');
  assert.equal(lines[5], '| Агент | `Можно запускать` | что нужно от Стаса: ничего или ок в конце |');
  assert.ok(!r.stdout.includes('Готово'));
});

const custom = () => ({
  owner: 'Stas',
  statuses: [
    { id: 'done', name: 'Готово', turn: 'done', when: 'finished', detail: '', date: null },
    { id: 'decide', name: 'Спросить', turn: 'you', when: '{owner} answers', detail: 'что', date: null },
  ],
});

test('--save сохраняет порядок и owner, --reset возвращает умолчания', () => {
  const saved = task(['statuses', '--save'], JSON.stringify(custom()));
  assert.equal(saved.code, 0, saved.stdout + saved.stderr);
  assert.equal(saved.json.custom, true);
  const r = task(['statuses']);
  assert.equal(r.json.owner, 'Stas');
  assert.deepEqual(r.json.statuses.map((s) => s.name), ['Готово', 'Спросить']);
  const reset = task(['statuses', '--reset']);
  assert.equal(reset.json.custom, false);
  assert.deepEqual(reset.json.statuses.map((s) => s.name), NAMES);
});

test('--save отказывает и не трогает файл', () => {
  task(['statuses', '--save'], JSON.stringify(custom()));
  const before = readFileSync(statusesFile());
  const done = custom().statuses[0];
  const ok = custom().statuses[1];
  for (const [bad, why] of [
    [{ ...ok, name: ' ' }, /#2/],
    [{ ...ok, name: 'готово' }, /готово/i],
    [{ ...ok, name: 'a\nb' }, /a\sb/],
    [{ ...ok, name: 'a - b' }, /a - b/],
    [{ ...ok, when: '' }, /Спросить/],
    [{ ...ok, turn: 'me' }, /Спросить/],
    [{ ...ok, turn: 'done' }, /done/],
    [{ ...ok, id: 'done' }, /Спросить/],
  ]) {
    const r = task(['statuses', '--save'], JSON.stringify({ owner: 'x', statuses: [done, bad] }));
    assert.equal(r.code, 1, `${JSON.stringify(bad)}: ${r.stdout}`);
    assert.equal(r.json.error, 'invalid');
    assert.match(r.json.why, why);
  }
  for (const body of [
    JSON.stringify({ owner: 'x', statuses: [done] }),
    JSON.stringify({ owner: 'x', statuses: [ok, { ...ok, id: 'b', name: 'Б' }] }),
    'не json',
  ]) {
    const r = task(['statuses', '--save'], body);
    assert.equal(r.code, 1, body);
    assert.equal(r.json.error, 'invalid');
  }
  assert.deepEqual(readFileSync(statusesFile()), before);
});

test('новому статусу без id даётся custom-<n>, занятый id не повторяется', () => {
  const body = custom();
  body.statuses.push({ name: 'Новый', turn: 'you', when: 'x' }, { id: 'custom-1', name: 'Старый', turn: 'you', when: 'x' },
    { name: 'Ещё', turn: 'agent', when: 'y' });
  const r = task(['statuses', '--save'], JSON.stringify(body));
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json.statuses.map((s) => s.id), ['done', 'decide', 'custom-2', 'custom-1', 'custom-3']);
  assert.equal(r.json.statuses[2].date, null);
  assert.equal(r.json.statuses[2].detail, '');
});

test('битый файл: ok:false, why содержит путь, файл цел', () => {
  mkdirSync(dirname(statusesFile()), { recursive: true });
  writeFileSync(statusesFile(), '{oops');
  const r = task(['statuses']);
  assert.equal(r.code, 1);
  assert.equal(r.json.ok, false);
  assert.ok(r.json.why.includes(statusesFile()), r.json.why);
  assert.equal(readFileSync(statusesFile(), 'utf8'), '{oops');
});

test('orphans: переименовал "Решить" - две открытые задачи; закрытые не считаются', () => {
  writeFileSync(join(vault, 'tasks.md'), [
    '- [ ] один', '\t- Статус: Решить - вопрос', '- [ ] два', '\t- Статус: Решить - ок',
    '- [x] закрытая', '\t- Статус: Решить - было', '- [ ] три', '\t- Статус: Отложена до 2026-12-30 - x', '',
  ].join('\n'));
  assert.deepEqual(task(['statuses']).json.orphans, []);
  const body = task(['statuses']).json;
  body.statuses[0].name = 'Ответить';
  const r = task(['statuses', '--save'], JSON.stringify(body));
  assert.deepEqual(r.json.orphans, [{ name: 'Решить', count: 2 }]);
});

test('ключ: файл 0600, stdout без ключа, пустой stdin прежний не трогает', () => {
  const key = 'test-key-0123456789abcdef-WXYZ';
  mkdirSync(dirname(keyFile()), { recursive: true });
  writeFileSync(keyFile(), 'TYPESAFE_API_KEY=old\n');
  chmodSync(keyFile(), 0o644);
  const r = task(['jev-key', '--save'], `${key}\n`);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json, { ok: true, keyTail: 'WXYZ' });
  assert.ok(!(r.stdout + r.stderr).includes(key));
  assert.equal(statSync(keyFile()).mode & 0o777, 0o600);
  assert.equal(readFileSync(keyFile(), 'utf8'), `TYPESAFE_API_KEY=${key}\n`);
  assert.equal(task(['statuses']).json.keyTail, 'WXYZ');
  for (const bad of ['', ' \n', 'two words-long-enough']) {
    const n = task(['jev-key', '--save'], bad);
    assert.equal(n.code, 1, JSON.stringify(bad));
    assert.equal(n.json.ok, false);
  }
  assert.equal(readFileSync(keyFile(), 'utf8'), `TYPESAFE_API_KEY=${key}\n`);
});

test('незнакомый флаг - error usage до действия', () => {
  for (const args of [['statuses', '--save', '--dry-run'], ['statuses', 'x'], ['jev-key']]) {
    const r = task(args, JSON.stringify(custom()));
    assert.equal(r.code, 1, args.join(' '));
    assert.equal(r.json.error, 'usage', r.stdout);
  }
});

const SETTINGS = { atTurnEnd: false, onlyLinked: false, skipQuestions: true, autoWrite: false, minConfidence: 0.6 };
const ON = { ...SETTINGS, atTurnEnd: true, minConfidence: 0.8 };

test('файл без settings - умолчания, список цел', () => {
  assert.deepEqual(task(['statuses']).json.settings, SETTINGS);
  mkdirSync(dirname(statusesFile()), { recursive: true });
  writeFileSync(statusesFile(), JSON.stringify(custom()));
  const r = task(['statuses']);
  assert.deepEqual(r.json.settings, SETTINGS);
  assert.deepEqual(r.json.statuses.map((s) => s.name), ['Готово', 'Спросить']);
});

test('--save без settings не сбрасывает их; --reset сбрасывает', () => {
  assert.deepEqual(task(['statuses', '--save'], JSON.stringify({ ...custom(), settings: ON })).json.settings, ON);
  assert.deepEqual(task(['statuses', '--save'], JSON.stringify(custom())).json.settings, ON);
  assert.match(readFileSync(statusesFile(), 'utf8'), /"atTurnEnd": true/); // эту строку ищет хук
  assert.deepEqual(task(['statuses', '--reset']).json.settings, SETTINGS);
});

test('--save с неполными или кривыми settings - отказ, файл цел', () => {
  task(['statuses', '--save'], JSON.stringify({ ...custom(), settings: ON }));
  const before = readFileSync(statusesFile());
  const { atTurnEnd, ...partial } = ON;
  for (const bad of [partial, { ...ON, atTurnEnd: 'yes' }, { ...ON, minConfidence: 2 }, { ...ON, minConfidence: '0.5' }, 'x']) {
    const r = task(['statuses', '--save'], JSON.stringify({ ...custom(), settings: bad }));
    assert.equal(r.json.error, 'invalid', `${JSON.stringify(bad)}: ${r.stdout}`);
    assert.match(r.json.why, /settings/);
  }
  assert.deepEqual(readFileSync(statusesFile()), before);
});

const TURNS = [
  { id: 'you', name: 'You', color: 'amber' }, { id: 'agent', name: 'Agent', color: 'project' },
  { id: 'other', name: 'Other', color: 'purple' }, { id: 'nobody', name: 'Nobody', color: 'cyan' },
  { id: 'unclear', name: 'Unclear', color: 'grey' },
];
const LAWYER = { id: 'turn-1', name: 'Lawyer', color: 'blue' };
const save = (body) => task(['statuses', '--save'], JSON.stringify(body));
const lawyered = () => {
  const body = custom();
  body.statuses[1].turn = 'turn-1';
  return { ...body, turns: [...TURNS, LAWYER] };
};

test('turns: умолчания без файла и в файле без turns', () => {
  const r = task(['statuses']);
  assert.deepEqual(r.json.turns, TURNS);
  assert.equal(r.json.statuses.find((s) => s.id === 'wait_reply').turn, 'other');
  mkdirSync(dirname(statusesFile()), { recursive: true });
  writeFileSync(statusesFile(), JSON.stringify({ ...custom(), settings: ON }));
  const old = task(['statuses']).json;
  assert.deepEqual(old.turns, TURNS);
  assert.deepEqual(old.settings, ON);
});

test('save без turns оставляет сохранённые', () => {
  assert.equal(save(lawyered()).code, 0);
  const body = lawyered();
  delete body.turns;
  const r = save(body);
  assert.equal(r.code, 0, r.stdout);
  assert.deepEqual(r.json.turns, [...TURNS, LAWYER]);
  assert.equal(r.json.statuses[1].turn, 'turn-1');
  assert.deepEqual(task(['statuses', '--reset']).json.turns, TURNS);
});

test('статус удалённого ответственного', () => {
  save(lawyered());
  const before = readFileSync(statusesFile());
  const r = save({ ...lawyered(), turns: TURNS });
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.error, 'invalid');
  assert.match(r.json.why, /Спросить.*unknown turn/);
  assert.deepEqual(readFileSync(statusesFile()), before);
});

test('кривые turns', () => {
  save(custom());
  const before = readFileSync(statusesFile());
  const you = TURNS[0];
  for (const bad of [[], 'x', [you, { ...LAWYER, name: ' ' }], [you, { ...LAWYER, name: 'you' }],
    [you, { ...LAWYER, name: 'a\nb' }], [you, { ...LAWYER, name: 'a|b' }], [you, { ...LAWYER, id: 'done' }],
    [you, { ...LAWYER, id: 'you' }], [you, { ...LAWYER, id: 'Turn 1' }], [you, { ...LAWYER, id: 'a'.repeat(41) }],
    [you, { ...LAWYER, color: 'pink' }]]) {
    const r = save({ ...custom(), turns: bad });
    assert.equal(r.code, 1, `${JSON.stringify(bad)}: ${r.stdout}`);
    assert.equal(r.json.error, 'invalid');
    assert.match(r.json.why, /turn/);
  }
  assert.deepEqual(readFileSync(statusesFile()), before);
});

test('--table: ответственные по именам из списка', () => {
  const rows = () => task(['statuses', '--table']).stdout.trim().split('\n').slice(2);
  assert.ok(rows().some((r) => r.startsWith('| Другой | `Ждём ответа` |')), rows().join('\n'));
  const body = task(['statuses']).json;
  body.turns = [...TURNS.map((t) => (t.id === 'agent' ? { ...t, name: 'Robot' } : t)), LAWYER];
  body.statuses.find((s) => s.id === 'wait_reply').turn = 'turn-1';
  assert.equal(save(body).code, 0);
  assert.ok(rows().some((r) => r.startsWith('| Robot | `Можно запускать` |')), rows().join('\n'));
  assert.ok(rows().some((r) => r.startsWith('| Lawyer | `Ждём ответа` |')), rows().join('\n'));
  assert.ok(rows().some((r) => r.startsWith('| the user | `Решить` |')), rows().join('\n'));
});

test('--save и --reset ждут замок: чужая запись между чтением и записью не теряется', async () => {
  save(lawyered());
  const before = readFileSync(statusesFile(), 'utf8');
  for (const args of [['--save'], ['--reset']]) {
    let done;
    await withLock({ dir: join(e.home, '.ccfzf'), env: e.env }, 'task-statuses', async () => {
      const c = spawn(process.execPath, [CLI, 'task', 'statuses', ...args], { env: e.env });
      done = new Promise((r) => c.on('close', r));
      c.stdin.end(JSON.stringify(custom()));
      await new Promise((r) => setTimeout(r, 1000));
      assert.equal(readFileSync(statusesFile(), 'utf8'), before, args[0]);
    });
    assert.equal(await done, 0, args[0]);
    if (args[0] === '--save') writeFileSync(statusesFile(), before);
  }
  assert.equal(existsSync(statusesFile()), false);
});
