import './bus-guard.mjs';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { legacyWorld } from './legacy-world.mjs';
import { findTask, futureDate, parseStatus, sessionInfo, sessionNames, statusLine, writeStatus } from '../../cli/lib/task-status/task-file.mjs';
import { DEFAULTS } from '../../cli/lib/task-status/statuses.mjs';

// Задача сессии в tasks.md и её строка `Статус:`. Только временные вольты.

const S = DEFAULTS.statuses;
const byId = (id) => S.find((s) => s.id === id);

let e;
let vaults;
beforeEach(() => {
  e = legacyWorld({ name: 'kb-head' });
  vaults = ['home', 'work'].map((n) => {
    const vault = join(e.home, n);
    mkdirSync(vault);
    return { vault, tasks: 'tasks.md' };
  });
});
afterEach(() => e.cleanup());

const file = (i = 0) => join(vaults[i].vault, 'tasks.md');
const put = (text, i = 0) => writeFileSync(file(i), text);
const get = (i = 0) => readFileSync(file(i), 'utf8');
const find = (...names) => findTask(vaults, names, S);
const write = (task, names, body, opts = {}) => writeStatus(task, names, body, { env: e.env, ...opts });

const BASE = [
  '# Week:', '- [ ] первая задача ➕ 2026-12-01', '\t- Сессия kb', '\t- Статус: Решить - вопрос',
  '\t- заметка', '- [ ] вторая', '\t- Сессия kb-head', '\t- Статус: Отложена до 2026-12-30 - x', '',
].join('\n');

test('меняется одна строка: diff файла - ровно одна замена', async () => {
  put(BASE);
  const { task, why } = find('kb');
  assert.equal(why, null);
  assert.equal(task.title, 'первая задача');
  assert.deepEqual(task.status, { name: 'Решить', id: 'decide', detail: 'вопрос', line: 3, body: 'Статус: Решить - вопрос' });
  const r = await write(task, ['kb'], 'Статус: В работе - kb');
  assert.deepEqual(r, { previous: 'Статус: Решить - вопрос', line: 'Статус: В работе - kb' });
  assert.equal(get(), BASE.replace('\t- Статус: Решить - вопрос', '\t- Статус: В работе - kb'));
});

test('файл с CRLF и без последнего перевода строки остаётся таким; права прежние', async () => {
  const text = '- [ ] задача\r\n\t- Сессия kb\r\n\t- Статус: Решить - x';
  put(text);
  chmodSync(file(), 0o640);
  await write(find('kb').task, ['kb'], 'Статус: В работе - kb');
  assert.equal(get(), '- [ ] задача\r\n\t- Сессия kb\r\n\t- Статус: В работе - kb');
  assert.equal(statSync(file()).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(vaults[0].vault), ['tasks.md']);
});

test('нет строки Статус - вставлена после Сессия/Задача/Проект с тем же отступом, и удаляется байт в байт', async () => {
  for (const text of [
    '- [ ] a\n  - Проект p\n  - Сессия kb\n  - Задача t\n    - под задачей\n  - заметка\n- [ ] b\n',
    '- [ ] a\r\n\t- Сессия kb\r\n',
    '- [ ] a\r\n\t- Сессия kb',
  ]) {
    put(text);
    const r = await write(find('kb').task, ['kb'], 'Статус: В работе - kb');
    assert.equal(r.previous, null);
    const nl = text.includes('\r\n') ? '\r\n' : '\n';
    if (text.includes('Задача')) {
      assert.equal(get(), text.replace('под задачей\n', 'под задачей\n  - Статус: В работе - kb\n'));
    } else {
      assert.equal(get(), text.endsWith(nl) ? `${text}\t- Статус: В работе - kb${nl}` : `${text}${nl}\t- Статус: В работе - kb`);
    }
    await write(find('kb').task, ['kb'], null, { expect: r.line });
    assert.equal(get(), text);
  }
});

test('expect: строку правили после нас - changed, файл цел', async () => {
  put(BASE);
  const { task } = find('kb');
  await assert.rejects(write(task, ['kb'], null, { expect: 'Статус: В работе - kb' }), { code: 'changed' });
  assert.equal(get(), BASE);
});

test('имя kb не находит задачу "Сессия kb-head"; имя в обратных кавычках находится', () => {
  put('- [ ] a\n\t- Сессия kb-head\n- [ ] b\n\t- Сессия `zz` (сервер)\n');
  assert.equal(find('kb').why, 'none');
  assert.equal(find('zz').task.title, 'b');
  assert.equal(find('zz').task.status, null);
  assert.equal(find().why, 'none');
});

test('подпись в закрытой задаче - none; в двух открытых, в том числе разных вольтов, - many', () => {
  put('- [x] a\n\t- Сессия kb\n');
  assert.deepEqual(find('kb'), { task: null, why: 'none' });
  put('- [ ] a\n\t- Сессия kb\n- [ ] b\n\t- Сессия kb\n');
  assert.deepEqual(find('kb'), { task: null, why: 'many' });
  put('- [ ] a\n\t- Сессия kb\n');
  put('- [ ] b\n\t- Сессия old\n', 1);
  assert.deepEqual(find('kb', 'old'), { task: null, why: 'many' });
});

test('одна задача под двумя именами - одна', () => {
  put('- [ ] a\n\t- Сессия kb\n\t- Сессия old\n');
  assert.equal(find('kb', 'old').task.title, 'a');
});

test('подпись только в projects.md или глубже второго уровня - none', () => {
  writeFileSync(join(vaults[0].vault, 'projects.md'), '- [ ] p\n\t- Сессия kb\n');
  put('- [ ] a\n\t- [ ] подзадача\n\t\t- Сессия kb\n\t- [x] другая\n  \n- просто пункт\n\t- Сессия kb\n');
  assert.equal(find('kb').why, 'none');
});

test('прежнее имя сессии находит задачу; имя, которое носит другая сессия, - нет', () => {
  const title = (t) => JSON.stringify({ type: 'custom-title', customTitle: t, sessionId: e.me.sessionId });
  e.write(`.claude/projects/-p-demo/${e.me.sessionId}.jsonl`, [
    title('first'), JSON.stringify({ type: 'user', text: 'про "custom-title"' }), title('taken'), title('second'), '{битая "custom-title"', '',
  ].join('\n'));
  e.agents([e.meAgent, { ...e.meAgent, sessionId: '11111111-2222-4333-8444-999999999999', name: 'taken' }]);
  assert.deepEqual(sessionNames(e.env, e.me.sessionId), ['kb-head', 'second', 'first']);
});

test('файл изменён между чтением и записью - обе правки на месте; меняется каждый раз - busy', async () => {
  put(BASE);
  let n = 0;
  await write(find('kb').task, ['kb'], 'Статус: В работе - kb', {
    beforeRename: () => { if (n++ === 0) put(`${get()}- [ ] чужая\n`); },
  });
  assert.equal(get(), `${BASE.replace('Решить - вопрос', 'В работе - kb')}- [ ] чужая\n`);
  assert.equal(n, 2);

  put(BASE);
  await assert.rejects(write(find('kb').task, ['kb'], 'Статус: В работе - kb', {
    beforeRename: () => put(`${get()}x\n`),
  }), { code: 'busy' });
  assert.equal(get(), `${BASE}x\nx\nx\n`);
  assert.deepEqual(readdirSync(vaults[0].vault), ['tasks.md']);
});

test('задачу закрыли до записи - changed, файл цел', async () => {
  put(BASE);
  const { task } = find('kb');
  const closed = BASE.replace('- [ ] первая', '- [x] первая');
  put(closed);
  await assert.rejects(write(task, ['kb'], 'Статус: В работе - kb'), { code: 'changed' });
  assert.equal(get(), closed);
});

test('futureDate', () => {
  const now = new Date(2026, 11, 26, 15, 0);
  for (const [text, date] of [
    ['до 28.12', '2026-12-28'],
    ['05.01', '2027-01-05'],
    ['сегодня, 26.12.', '2026-12-26'],
    ['было 2026-12-01, будет 2027-01-10', '2027-01-10'],
    ['15.01.2027 и 28.12', '2027-01-15'],
    ['jev 1.16.0 и 20.12', null],
    ['версия 10.12.5, v2.01', null],
    ['31.02.2027', null],
    ['2028-01-01', null],
  ]) assert.equal(futureDate(text, now), date, text);
});

test('parseStatus', () => {
  assert.deepEqual(parseStatus('Статус: Отложена до 2026-12-30 - x'), { name: 'Отложена', detail: 'x' });
  assert.deepEqual(parseStatus('Статус: Ждём ответа - кто до 2026-12-30'), { name: 'Ждём ответа', detail: 'кто до 2026-12-30' });
  assert.deepEqual(parseStatus('Статус: Не разобрана'), { name: 'Не разобрана', detail: '' });
});

test('statusLine', () => {
  const o = { session: 'kb', at: new Date(2026, 11, 26, 9, 5), date: null };
  assert.equal(statusLine(byId('working'), o), 'Статус: В работе - kb');
  assert.equal(statusLine(byId('decide'), o), 'Статус: Решить - см. ответ kb 26.12 09:05');
  assert.equal(statusLine(byId('later'), o), 'Статус: Отложена до 2027-01-02 - см. ответ kb 26.12 09:05');
  assert.equal(statusLine(byId('later'), { ...o, date: '2026-12-28' }), 'Статус: Отложена до 2026-12-28 - см. ответ kb 26.12 09:05');
  assert.equal(statusLine(byId('check'), { ...o, date: '2026-12-28' }), 'Статус: Осталась проверка - бот до 2026-12-28, см. ответ kb 26.12 09:05');
  assert.equal(statusLine(byId('wait_reply'), { ...o, date: '2026-12-28' }), 'Статус: Ждём ответа - до 2026-12-28, см. ответ kb 26.12 09:05');
  assert.equal(statusLine(byId('check'), o), 'Статус: Осталась проверка - см. ответ kb 26.12 09:05');
  assert.equal(statusLine(byId('decide'), { ...o, date: '2026-12-28' }), 'Статус: Решить - см. ответ kb 26.12 09:05');
});

test('подставленная ссылка на месте временного файла не затирает чужой файл', async () => {
  put(BASE);
  const other = join(e.home, 'other.md');
  writeFileSync(other, 'keep');
  symlinkSync(other, join(vaults[0].vault, `.tasks.md.${process.pid}.tmp`));
  await write(find('kb').task, ['kb'], 'Статус: В работе - kb');
  assert.equal(readFileSync(other, 'utf8'), 'keep');
  assert.ok(lstatSync(file()).isFile());
});

test('граница имени - и для кириллицы', () => {
  put('- [ ] a\n\t- Сессия тестирование\n');
  assert.equal(find('тест').why, 'none');
  assert.equal(find('тестирование').why, null);
});

test('под подписью уже другая задача - changed, файл цел', async () => {
  put(BASE);
  const { task } = find('kb');
  const other = BASE.replace('первая задача', 'другая задача');
  put(other);
  await assert.rejects(write(task, ['kb'], 'Статус: В работе - kb'), { code: 'changed' });
  assert.equal(get(), other);
});

test('вольт не читается - ошибка, а не единственная задача в другом', () => {
  put('- [ ] a\n\t- Сессия kb\n');
  mkdirSync(file(1));
  assert.throws(() => find('kb'), { code: 'EISDIR' });
});

const closedId = '11111111-2222-4333-8444-999999999999';

test('закрытый Codex без участника шины: имя из журнала', () => {
  e.write('.ccfzf/codex-sessions.jsonl', JSON.stringify({ id: closedId, name: 'old-work', cwd: '/w' }));
  const info = sessionInfo(e.env, closedId);
  assert.equal(info.known, true);
  assert.equal(info.current, 'old-work');
  assert.deepEqual(info.names, ['old-work']);
});

test('закрытая agy без участника шины: занятое имя из аннотации не участвует в поиске задачи', () => {
  e.env.CCFZF_AGY_DIR = join(e.home, 'agy-home');
  e.write(`agy-home/annotations/${closedId}.pbtxt`, 'title: "kb-head"\n');
  const info = sessionInfo(e.env, closedId);
  assert.equal(info.known, true);
  assert.equal(info.current, 'kb-head');
  assert.deepEqual(info.names, []);
});

test('без следов сессии на диске и в шине id неизвестен', () => {
  assert.equal(sessionInfo(e.env, closedId).known, false);
});
