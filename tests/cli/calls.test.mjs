// Журнал вызовов команд (~/.ccfzf/stats/calls.jsonl) и claude-wt stats calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { runCli } from './helpers.mjs';
import { TEST_TMP } from './tmp.mjs';
import { AUTO_ENV, callerOf, callsFile, logCall } from '../../cli/lib/calls.mjs';
import { localDate } from '../../cli/lib/stats.mjs';
import { shiftDay } from '../../cli/lib/loki.mjs';

function home() {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-calls-'));
  const file = callsFile(dir);
  return {
    dir,
    file,
    run: (args, env = {}) => runCli(args, { HOME: dir, ...env }),
    rows: () => {
      let text;
      try { text = readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
      return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    },
    seed: (rows) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
const cmds = (h) => h.rows().map((r) => r.cmd);

test('вызов пишется строкой: время, команда без аргументов, caller - и ничего больше', () => {
  const h = home();
  try {
    const before = Date.now();
    const r = h.run(['stats', 'models', '--since', '2026-01-02', '--json']);
    assert.equal(r.status, 0, r.stderr);
    const [row, ...rest] = h.rows();
    assert.equal(rest.length, 0);
    assert.deepEqual(Object.keys(row), ['at', 'cmd', 'caller']);
    assert.deepEqual([row.cmd, row.caller], ['stats models', 'script']);
    assert.ok(Date.parse(row.at) >= before - 1000 && Date.parse(row.at) <= Date.now() + 1000, row.at);
    assert.ok(!readFileSync(h.file, 'utf8').includes('2026-01-02'));
  } finally { h.cleanup(); }
});

test('caller: agent по признаку сессии любого из трёх агентов, без него - script или terminal по tty', () => {
  const h = home();
  try {
    for (const env of [{ CLAUDE_CODE_SESSION_ID: 'a' }, { CODEX_THREAD_ID: 'b' }, { ANTIGRAVITY_CONVERSATION_ID: 'c' }, {}]) {
      h.run(['stats', 'models'], env);
    }
    assert.deepEqual(h.rows().map((r) => r.caller), ['agent', 'agent', 'agent', 'script']);
  } finally { h.cleanup(); }
  assert.equal(callerOf({}, true), 'terminal');
  assert.equal(callerOf({}, false), 'script');
  assert.equal(callerOf({ CLAUDE_CODE_SESSION_ID: 'a' }, true), 'agent');
});

test('--help, -h, help и незнакомая команда - не вызовы', () => {
  const h = home();
  try {
    for (const args of [
      ['--help'], ['help'], [], ['stats', 'models', '--help'], ['tree', '-h'], ['tree', '--bogus', '--help'],
      ['session', 'find', '--help'], ['review', '--help'], ['review', '-h'], ['inbox', 'open', '--help'],
      ['nosuch'], ['stats', 'nosuch'], ['stats'], ['inbox', 'nosuch'],
    ]) h.run(args);
    assert.deepEqual(h.rows(), []);
    h.run(['stats', 'models']);
    assert.deepEqual(cmds(h), ['stats models']);
  } finally { h.cleanup(); }
});

test('отказ известной команды - всё равно вызов', () => {
  const h = home();
  try {
    for (const [args, code, env] of [
      [['stats', 'models', '--bogus'], 1],
      [['stats', 'models', 'extra'], 1],
      [['session', 'find', '--bogus'], 1],
      [['review', '--bogus'], 2],
      [['inbox', 'open'], 1],
      [['kb', 'search', 'x'], 1, { CLAUDE_WT_KB_OFF: '1' }],
    ]) assert.equal(h.run(args, env).status, code, args.join(' '));
    assert.deepEqual(cmds(h), ['stats models', 'stats models', 'session find', 'review', 'inbox open', 'kb search']);
  } finally { h.cleanup(); }
});

test('автоматические вызовы из хуков не пишутся, те же команды от руки - пишутся', () => {
  const h = home();
  try {
    h.run(['msg', 'hook', 'claude']);
    h.run(['neighbors', '--hook']);
    h.run(['task', 'status', '--session-id', 'x', '--detect', '--auto']);
    h.run(['msg', 'deliver'], { [AUTO_ENV]: '1' });
    assert.deepEqual(h.rows(), []);
    h.run(['neighbors']);
    h.run(['task', 'status', '--session-id', 'x', '--detect']);
    h.run(['msg', 'deliver']);
    assert.deepEqual(cmds(h), ['neighbors', 'task status', 'msg deliver']);
  } finally { h.cleanup(); }
});

test('пометка автоматического вызова не наследуется дальше', () => {
  const h = home();
  try {
    const env = { HOME: h.dir, [AUTO_ENV]: '1' };
    logCall('msg deliver', [], env, false);
    assert.equal(AUTO_ENV in env, false);
    assert.deepEqual(h.rows(), []);
    logCall('msg deliver', [], env, false);
    assert.deepEqual(cmds(h), ['msg deliver']);
  } finally { h.cleanup(); }
});

test('сбой записи не меняет ни вывод, ни код выхода', () => {
  const ok = home();
  const dirAsFile = home();
  const noDir = home();
  try {
    mkdirSync(dirAsFile.file, { recursive: true }); // вместо файла каталог
    mkdirSync(join(noDir.dir, '.ccfzf'));
    writeFileSync(join(noDir.dir, '.ccfzf', 'stats'), ''); // вместо каталога файл
    for (const args of [['decision', 'count', '--self', '0'], ['nosuch-group'], ['tree', '--bogus']]) {
      const good = ok.run(args);
      for (const bad of [dirAsFile, noDir]) {
        const r = bad.run(args);
        assert.deepEqual([r.status, r.stdout, r.stderr.replaceAll(bad.dir, ok.dir)], [good.status, good.stdout, good.stderr], args.join(' '));
      }
    }
    assert.ok(cmds(ok).length > 0);
  } finally { ok.cleanup(); dirAsFile.cleanup(); noDir.cleanup(); }
});

const today = localDate(Date.now());
const at = (days) => `${shiftDay(today, days)}T10:00:00.000Z`;
const row = (days, cmd, caller = 'agent') => ({ at: at(days), cmd, caller });

test('stats calls: команда × день и caller, итог, команды без вызовов; по умолчанию 7 дней', () => {
  const h = home();
  try {
    h.seed([row(-30, 'bot'), row(-7, 'why'), row(-6, 'tree'), row(-1, 'tree', 'terminal'), row(-1, 'tree'), row(-1, 'say', 'script')]);
    const r = h.run(['stats', 'calls', '--json']);
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.since, shiftDay(today, -6));
    // Сам stats calls тоже вызов (сегодняшний).
    assert.equal(out.total, 5);
    assert.deepEqual(out.commands.map((c) => [c.command, c.total]), [['tree', 3], ['say', 1], ['stats calls', 1]]);
    assert.deepEqual(out.commands[0].days, { [shiftDay(today, -6)]: 1, [shiftDay(today, -1)]: 2 });
    assert.deepEqual(out.commands[0].callers, { agent: 2, terminal: 1 });
    for (const c of ['bot', 'why', 'session spawn', 'review', 'inbox open']) assert.ok(out.unused.includes(c), c);
    for (const c of ['tree', 'say', 'stats calls', 'msg hook']) assert.ok(!out.unused.includes(c), c);
  } finally { h.cleanup(); }
});

test('stats calls: --since, --until и таблицы по дням и по caller', () => {
  const h = home();
  try {
    h.seed([row(-30, 'bot', 'script'), row(-29, 'bot', 'terminal'), row(-1, 'tree')]);
    const range = ['--since', shiftDay(today, -30), '--until', shiftDay(today, -28)];
    const day = h.run(['stats', 'calls', ...range]);
    assert.equal(day.status, 0, day.stderr);
    const lines = day.stdout.split('\n');
    assert.match(lines[0], /^2 calls in \[.*\): agent 0, terminal 1, script 1$/);
    assert.match(lines[1], new RegExp(`^command +${shiftDay(today, -30)} +${shiftDay(today, -29)} +total$`));
    assert.match(lines[2], /^bot +1 +1 +2$/);
    assert.match(lines[3], /^total +1 +1 +2$/);
    assert.match(lines[4], /^no calls \(\d+\): .*\btree\b/);
    const caller = h.run(['stats', 'calls', ...range, '--by', 'caller']).stdout.split('\n');
    assert.match(caller[1], /^command +agent +terminal +script +total$/);
    assert.match(caller[2], /^bot +0 +1 +1 +2$/);
  } finally { h.cleanup(); }
});

test('stats calls: пустой журнал, битая строка и отказы', () => {
  const h = home();
  try {
    const empty = h.run(['stats', 'calls', '--until', '2026-01-01']);
    assert.equal(empty.status, 0, empty.stderr);
    assert.match(empty.stdout, /^0 calls /);
    mkdirSync(dirname(h.file), { recursive: true });
    writeFileSync(h.file, 'оборванная строка\n');
    assert.match(h.run(['stats', 'calls']).stderr, /1 unreadable line skipped/);
    for (const args of [['--by', 'project'], ['extra'], ['--file', 'x'], ['--since', 'вчера']]) {
      assert.equal(h.run(['stats', 'calls', ...args]).status, 1, args.join(' '));
    }
  } finally { h.cleanup(); }
});
