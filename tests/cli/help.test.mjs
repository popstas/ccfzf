// --help: группы session и head видны в справке; справка команды из скилла — тоже справка.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCli } from './helpers.mjs';

test('--help называет команды сессий и head', () => {
  const r = runCli(['--help']);
  assert.equal(r.status, 0);
  for (const c of ['window icon <session>', 'window badge <session>', 'window icons', 'session open <session>', 'session unread <session>', 'session seen <session>', 'session find', 'session rename', 'session close', 'session spawn', 'head mark', 'head adopt', 'waiting [--tree]', 'wait set --kind', 'wait clear', 'wait show', 'stats models', 'stats cost', 'stats spend', 'stats advisor [--since', 'say (<text> | --stdin)', 'review [--base <ref>]', 'inbox open --spec <base64-JSON>']) {
    assert.ok(r.stdout.includes(c), c);
  }
  assert.match(r.stdout, /compatible with the skill scripts/);
  assert.match(r.stdout, /session spawn .*\[--model <name>\]/);
  assert.match(r.stdout, /session spawn .*\[--effort <level>\]/);
  assert.match(r.stdout, /session spawn .*\[--no-advisor\]/);
  assert.match(r.stdout, /session spawn .*\[--env KEY=VAL\]/);
  assert.match(r.stdout, /session spawn .*\[--agent codex\|agy\]/);
  assert.match(r.stdout, /agent codex\|agy /);
});

test('session find --help — справка с кодом 0, а не поиск', () => {
  const r = runCli(['session', 'find', '--help']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^usage: claude-wt/);
});

test('-h как значение не справка: session find --name -h ищет имя «-h»', async () => {
  const { legacyWorld, run } = await import('./legacy-world.mjs');
  const e = legacyWorld();
  try {
    const r = run(['session', 'find'], ['--name', '-h'], e.env);
    assert.equal(r.code, 2, r.stdout);
    assert.deepEqual(r.json, { found: false, name: '-h' });
    const n = run(['session', 'rename'], ['--session-id', e.me.sessionId, '--to', '-h'], e.env);
    assert.notEqual(n.json, null, 'rename с --to -h отвечает JSON, а не справкой');
  } finally { e.cleanup(); }
});

test('--help и -h после флагов — справка, а не действие', async () => {
  const { legacyWorld, run } = await import('./legacy-world.mjs');
  const e = legacyWorld();
  const id = e.me.sessionId;
  try {
    for (const [cmd, args] of [
      [['session', 'close'], ['--session-id', id, '--help']],
      [['session', 'end'], ['--session-id', id, '-h']],
      [['session', 'rename'], ['--session-id', id, '--to', 'x', '--help']],
      // --dry-run: без правки команда не должна открыть настоящее окно.
      [['session', 'spawn'], ['--dry-run', '--help']],
      [['head', 'adopt'], ['--release', '-h']],
    ]) {
      const r = run(cmd, args, e.env);
      assert.match(r.stdout, /^usage: claude-wt/, `${cmd.join(' ')} ${args.join(' ')}`);
      assert.equal(r.code, 0);
    }
  } finally { e.cleanup(); }
});
