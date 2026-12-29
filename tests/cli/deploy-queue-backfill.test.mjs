// cli/scripts/deploy-queue-backfill.mjs: пары queued/left из транскриптов Claude Code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEST_TMP } from './tmp.mjs';
import { deployWaitCall } from '../../cli/lib/durations-parse.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli', 'scripts', 'deploy-queue-backfill.mjs');
const id = (n) => `88888888-0000-4000-8000-${String(n).padStart(12, '0')}`;
const S = id(1);
const MINI = 'minipc:ccfzf-picker';
const at = (hm) => `2026-12-10T${hm}:00.000Z`;
const CMD = `# очередь на стенд: \nclaude-wt deploy claim --target ${MINI} --branch feat/x --wait`;

let seq = 0;
const call = (t, tid, command = CMD, bg = true) => ({ type: 'assistant', uuid: `b-${seq++}`, timestamp: t, message: { role: 'assistant', content: [{ type: 'tool_use', id: tid, name: 'Bash', input: { command, ...(bg ? { run_in_background: true } : {}) } }] } });
const result = (t, tid, content) => ({ type: 'user', uuid: `b-${seq++}`, timestamp: t, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content }] } });
const started = (t, tid, file) => result(t, tid, `Command running in background with ID: ${tid}. Output is being written to: ${file}. You will be notified when it completes`);
const notice = (t, tid, status, code) => ({ type: 'queue-operation', operation: 'enqueue', timestamp: t, content: `<task-notification>\n<tool-use-id>${tid}</tool-use-id>\n<status>${status}</status>\n<summary>Background command "x"${code == null ? ' was stopped' : ` ${status} (exit code ${code})`}</summary>\n</task-notification>` });
const claimed = (since, waited, extra = {}) => JSON.stringify({ code: 0, target: MINI, claim: { target: MINI, branch: 'feat/x', pr: 5, since, updated: since, sessionId: S, name: '.x' }, created: true, ...(waited == null ? {} : { waited }), ...extra });

function world(t) {
  const dir = mkdtempSync(join(TEST_TMP, 'claude-wt-backfill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const journal = join(dir, '.ccfzf', 'stats', 'deploy-queue.jsonl');
  const w = {
    dir, journal,
    output: (tid, text, mtime) => {
      const file = join(dir, `${tid}.output`);
      writeFileSync(file, text);
      if (mtime) utimesSync(file, new Date(mtime), new Date(mtime));
      return file;
    },
    session: (sid, rows, rel = `${sid}.jsonl`) => {
      const file = join(dir, '.claude', 'projects', '-work', rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
    },
    rows: () => (existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    run: (...args) => {
      const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } });
      assert.equal(r.status, 0, r.stderr);
      return r;
    },
  };
  return w;
}
const pairs = (rows) => rows.map((r) => [r.event, r.at, r.outcome ?? null]);

test('фоновое ожидание: пара по since и waited; повтор ничего не добавляет; --dry-run не пишет', (t) => {
  const w = world(t);
  const out = w.output('t1', `${claimed(at('10:30'), 1200)}\n`);
  const rows = [{ type: 'custom-title', customTitle: '.x' }, call(at('10:09'), 't1'), started(at('10:09'), 't1', out), notice(at('10:31'), 't1', 'completed', 0)];
  w.session(S, rows);
  // Копия истории (форк) - тот же tool_use.
  w.session(id(2), rows);
  const dry = w.run('--dry-run');
  assert.equal(existsSync(w.journal), false);
  assert.equal(dry.stdout.trim().split('\n').length, 2);
  assert.match(dry.stderr, /1 wait/);
  w.run();
  assert.deepEqual(pairs(w.rows()), [['queued', at('10:10'), null], ['left', at('10:30'), 'claimed']]);
  const [q, l] = w.rows();
  assert.deepEqual([q.target, q.sessionId, q.name, q.branch, q.backfill, l.queuedAt, l.backfill], [MINI, S, '.x', 'feat/x', true, at('10:10'), true]);
  w.run();
  assert.equal(w.rows().length, 2);
});

test('мгновенный захват, отказ и упоминание команды в тексте - не ожидания', (t) => {
  const w = world(t);
  const now = w.output('t1', `${claimed(at('10:00'), null)}\n`);
  w.session(S, [
    call(at('10:00'), 't1'), started(at('10:00'), 't1', now), notice(at('10:05'), 't1', 'completed', 0),
    call(at('11:00'), 't2', `cat > f <<'EOF'\nclaude-wt deploy claim --target ${MINI} --branch b --wait\nEOF`, false), result(at('11:00'), 't2', claimed(at('11:00'), 600)),
    call(at('12:00'), 't3', `grep -n "deploy claim --wait" docs/x.md`, false), result(at('12:00'), 't3', claimed(at('12:00'), 600)),
  ]);
  w.run();
  assert.deepEqual(w.rows(), []);
});

test('срок, прерывание без уведомления, ожидание не фоном', (t) => {
  const w = world(t);
  const late = w.output('t1', `claude-wt: gave up\n${JSON.stringify({ code: 4, error: `${MINI}: gave up waiting after 600 s; left the queue`, timedOut: true, target: MINI })}\n`);
  const killed = w.output('t2', `${JSON.stringify({ code: 1, error: 'interrupted', interrupted: 'SIGTERM', target: MINI })}\n`, at('11:20'));
  w.session(S, [
    call(at('10:00'), 't1'), started(at('10:00'), 't1', late), notice(at('10:11'), 't1', 'failed', 4),
    call(at('11:00'), 't2'), started(at('11:00'), 't2', killed),
    call(at('12:00'), 't3', CMD, false), result(at('12:30'), 't3', claimed(at('12:30'), 1500)),
  ]);
  w.run();
  assert.deepEqual(pairs(w.rows()), [
    ['queued', at('10:00'), null], ['left', at('10:10'), 'timeout'],
    ['queued', at('11:00'), null], ['left', at('11:20'), 'interrupted'],
    ['queued', at('12:05'), null], ['left', at('12:30'), 'claimed'],
  ]);
});

test('вывод ушёл в файл: ответ берётся оттуда, только если захват за время вызова', (t) => {
  const w = world(t);
  const log = join(w.dir, 'deploy.log');
  writeFileSync(log, `== захват\n${claimed(at('10:20'), 600)}\n`);
  const out = w.output('t1', 'exit=0\n');
  const cmd = `L=${log}; claude-wt deploy claim --target ${MINI} --branch b --wait > $L 2>&1; tail -1 $L`;
  w.session(S, [
    call(at('10:00'), 't1', cmd), started(at('10:00'), 't1', out), notice(at('10:25'), 't1', 'completed', 0),
    call(at('11:00'), 't2', cmd), started(at('11:00'), 't2', out), notice(at('11:25'), 't2', 'completed', 0),
  ]);
  w.run();
  assert.deepEqual(pairs(w.rows()), [['queued', at('10:10'), null], ['left', at('10:20'), 'claimed']]);
  // Повтор: тот же ответ в общем файле у второго вызова не добавляется.
  writeFileSync(log, `== захват\n${claimed(at('11:05'), 600)}\n`);
  w.session(id(4), [call(at('10:58'), 't3', cmd), started(at('10:58'), 't3', out), notice(at('11:26'), 't3', 'completed', 0)]);
  w.run();
  w.run();
  assert.equal(w.rows().length, 4);
});

test('файла вывода нет: по уведомлению берётся только выход по сроку, долгий exit 0 не очередь', (t) => {
  const w = world(t);
  w.session(S, [
    call(at('10:00'), 't1'), started(at('10:00'), 't1', join(w.dir, 'gone1.output')), notice(at('10:30'), 't1', 'completed', 0),
    call(at('11:00'), 't2'), started(at('11:00'), 't2', join(w.dir, 'gone2.output')), notice(at('11:40'), 't2', 'failed', 4),
    call(at('12:00'), 't3'), started(at('12:00'), 't3', join(w.dir, 'gone3.output')), notice(at('12:00'), 't3', 'completed', 0),
  ]);
  const r = w.run();
  // exit 0 через полчаса - это и `claim --wait && выкатка`: очередь по нему не выдумываем.
  assert.deepEqual(pairs(w.rows()), [['queued', at('11:00'), null], ['left', at('11:40'), 'timeout']]);
  assert.match(r.stderr, /1 wait added/);
  assert.match(r.stderr, /1 call skipped: output file is gone/);
});

test('только до первой живой строки и без двойника живой записи', (t) => {
  const w = world(t);
  const a = w.output('t1', `${claimed(at('10:30'), 600)}\n`);
  const b = w.output('t2', `${claimed(at('12:30'), 600)}\n`);
  const c = w.output('t3', `${claimed(at('11:10'), 1200)}\n`);
  w.session(S, [
    call(at('10:20'), 't1'), started(at('10:20'), 't1', a), call(at('12:20'), 't2'), started(at('12:20'), 't2', b),
  ]);
  // Ждал на старом коде, захват уже на новом: ожидание началось до первой живой строки - берётся.
  w.session(id(3), [call(at('10:50'), 't3'), started(at('10:50'), 't3', c)]);
  mkdirSync(dirname(w.journal), { recursive: true });
  const live = { at: at('11:00'), event: 'claimed', target: MINI, sessionId: id(9), name: 'z', branch: 'b', pr: null };
  writeFileSync(w.journal, `${JSON.stringify(live)}\n`);
  w.run();
  assert.deepEqual(pairs(w.rows()), [['claimed', at('11:00'), null], ['queued', at('10:20'), null], ['left', at('10:30'), 'claimed'], ['queued', at('10:50'), null], ['left', at('11:10'), 'claimed']]);
});

test('deployWaitCall: вызов команды, а не её упоминание', () => {
  for (const yes of [
    CMD, `cd /x && claude-wt deploy claim --target a --branch b --wait && ./d.sh`,
    `{ claude-wt deploy claim --target a --branch b --wait; rc=$?; } > log`,
    `claude-wt deploy claim --target a --branch b \\\n  --wait --timeout 60`,
    `if true; then\n  ~/bin/claude-wt deploy claim --wait --target a --branch b\nfi`,
    `node /x/cli/claude-wt.mjs deploy claim --target a --branch b --wait`,
  ]) assert.equal(deployWaitCall(yes), true, yes);
  for (const no of [
    `claude-wt deploy claim --target a --branch b`, `claude-wt deploy status; echo --wait`,
    `grep "deploy claim --wait" x`, `echo 'claude-wt deploy claim --wait'`,
    `cat <<'EOF'\nclaude-wt deploy claim --target a --branch b --wait\nEOF`, `# claude-wt deploy claim --wait`,
  ]) assert.equal(deployWaitCall(no), false, no);
});
