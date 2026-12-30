// --help: группы session и head видны в справке; справка команды из скилла — тоже справка.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCli } from './helpers.mjs';

test('--help называет команды сессий и head', () => {
  const r = runCli(['--help']);
  assert.equal(r.status, 0);
  for (const c of ['window icon <session>', 'window badge <session>', 'window icons', 'session open <session>', 'session unread <session>', 'session seen <session>', 'session find', 'session rename', 'session close', 'session spawn', 'head mark', 'head adopt', 'waiting [--tree]', 'wait set --kind', 'wait clear', 'wait show', 'stats models', 'stats cost', 'stats spend', 'stats advisor [--since', 'say (<text> | --stdin)', 'review [--base <ref>]', 'inbox open --spec <base64-JSON>', 'why <file>:<line>']) {
    assert.ok(r.stdout.includes(c), c);
  }
  assert.match(r.stdout, /compatible with the skill scripts/);
  assert.match(r.stdout, /session spawn .*\[--model <name>\]/);
  assert.match(r.stdout, /session spawn .*\[--effort <level>\]/);
  assert.match(r.stdout, /session spawn .*\[--no-advisor\]/);
  assert.match(r.stdout, /session spawn .*\[--env KEY=VAL\]/);
  assert.match(r.stdout, /session spawn .*\[--agent claude\|codex\|agy\]/);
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

// 23.12 `session close --dry-run` закрыл сессию по-настоящему: незнакомый флаг пропускался молча.
test('незнакомый флаг у команд сессий и head - отказ с его именем до действия', async () => {
  const { legacyWorld, run } = await import('./legacy-world.mjs');
  const e = legacyWorld();
  const id = '11111111-2222-4333-8444-000000000000';
  try {
    for (const [cmd, args, flag] of [
      [['session', 'close'], ['--session-id', id, '--dry-run'], '--dry-run'],
      [['session', 'close'], ['--session-id', id, '--force', '-n'], '-n'],
      [['session', 'close'], ['--self', '--dryrun'], '--dryrun'],
      [['session', 'end'], ['--session-id', id, '--dry-run'], '--dry-run'],
      [['session', 'clarify'], ['--session-id', id, '--dry-run'], '--dry-run'],
      [['session', 'rename'], ['--session-id', id, '--to', 'x', '--dry-run'], '--dry-run'],
      [['session', 'find'], [`--session-id=${id}`], `--session-id=${id}`],
      [['session', 'spawn'], ['--task', 't', '--dry-run', '--forck'], '--forck'],
      [['head', 'adopt'], ['--dry-run', 'boss'], '--dry-run'],
      [['head', 'mark'], ['--dry-run'], '--dry-run'],
    ]) {
      const r = run(cmd, args, e.env);
      const label = `${cmd.join(' ')} ${args.join(' ')}`;
      assert.equal(r.code, 1, `${label}: ${r.stdout}${r.stderr}`);
      assert.equal(r.json.ok, false, label);
      assert.equal(r.json.why, `unknown flag: ${flag}`, label);
    }
    assert.ok(!e.exists(`.ccfzf/heads/${e.me.sessionId}.json`), 'head mark не выполнился');
    // Значение с одним дефисом после флага со значением - не флаг.
    const v = run(['session', 'find'], ['--name', '-x'], e.env);
    assert.deepEqual(v.json, { found: false, name: '-x' });
  } finally { e.cleanup(); }
});

// 23.12 `session close … dry-run` (без дефисов) закрыл бы сессию: лишнее слово пропускалось молча.
test('лишнее слово у команд сессий и head - отказ до действия', async () => {
  const { legacyWorld, run } = await import('./legacy-world.mjs');
  const e = legacyWorld();
  const id = '11111111-2222-4333-8444-000000000000';
  try {
    for (const [cmd, args, why] of [
      [['session', 'close'], ['--session-id', id, 'dry-run'], 'dry-run'],
      [['session', 'close'], ['--session-id', id, '--force', 'now'], 'now'],
      [['session', 'close'], ['--self', 'force'], 'force (flags take two dashes: --force)'],
      [['session', 'close'], [id], id],
      [['session', 'end'], ['--session-id', id, 'x'], 'x'],
      [['session', 'clarify'], ['--session-id', id, 'x'], 'x'],
      [['session', 'rename'], ['--session-id', id, '--to', 'my', 'name'], 'name'],
      [['session', 'find'], ['--list', 'all'], 'all'],
      [['session', 'spawn'], ['--task', 't', '--dry-run', 'x'], 'x'],
      [['head', 'mark'], ['boss'], 'boss'],
    ]) {
      const r = run(cmd, args, e.env);
      const label = `${cmd.join(' ')} ${args.join(' ')}`;
      assert.equal(r.code, 1, `${label}: ${r.stdout}${r.stderr}`);
      assert.equal(r.json.ok, false, label);
      assert.equal(r.json.why, `unexpected argument: ${why}`, label);
    }
    assert.ok(!e.exists(`.ccfzf/heads/${e.me.sessionId}.json`), 'head mark не выполнился');
    // Пустая строка (незаданная переменная в обёртке) не слово.
    const v = run(['session', 'find'], ['--name', 'nobody', ''], e.env);
    assert.deepEqual(v.json, { found: false, name: 'nobody' });
  } finally { e.cleanup(); }
});

// 29.12: --help команды - только её блоки и описания их флагов, а не все 42 КБ.
test('<команда> --help - блоки команды, описания её флагов и строка про полную справку', () => {
  const help = (...args) => {
    const r = runCli(args);
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stdout, /^usage: claude-wt[\s\S]*\nfull help: claude-wt --help\n$/, args.join(' '));
    assert.ok(Buffer.byteLength(r.stdout) < 4000, `${args.join(' ')}: ${Buffer.byteLength(r.stdout)}`);
    return r.stdout;
  };
  const claim = help('deploy', 'claim', '--help');
  assert.match(claim, /\n  deploy claim --target <t> /);
  assert.match(claim, /\n  deploy claim --stand <repo> /);
  assert.match(claim, /\n  Targets: [\s\S]*minipc:ccfzf-picker[\s\S]*unknown target/);
  assert.doesNotMatch(claim, /kb search|deploy release --target|-h, --help/);
  // Вся группа больше 4000 байт: пять команд deploy с описаниями.
  assert.match(runCli(['deploy', '-h']).stdout, /\n  deploy status [\s\S]*\nfull help: claude-wt --help\n$/);
  assert.match(help('session', 'find', '--help'), /\n  session find --session-id /);
  assert.match(help('review', '--help'), /\n  review --plan <file> /);
  assert.match(help('inbox', 'open', '-h'), /\n  inbox open --spec /);
  const search = help('kb', 'search', '--help');
  assert.match(search, /\n  -p, --project P /);
  assert.match(search, /\n  --limit N .*\n/);
  assert.doesNotMatch(search, /\n  kb add |\n  Targets: /);
  const stats = runCli(['stats', 'bogus', '--help']).stdout;
  assert.match(stats, /\n  stats cost /);
  assert.match(stats, /\n  stats calls /);
});

test('--help без команды и с незнакомой группой - вся справка', () => {
  const full = runCli(['--help']).stdout;
  assert.ok(Buffer.byteLength(full) > 20000);
  for (const args of [[], ['help'], ['nosuch', '--help'], ['an', '--help']]) {
    assert.equal(runCli(args).stdout, full, args.join(' '));
  }
});

test('<команда> --help не показывает описания тех же флагов от других команд', () => {
  const help = (...args) => runCli([...args, '--help']).stdout;
  // У review --timeout в минутах, а в Options под тем же именем секунды msg read.
  assert.doesNotMatch(help('review'), /msg read|agent codex/);
  assert.doesNotMatch(help('session', 'spawn'), /\n  --(dry-run|name|prompt-file) /);
  assert.doesNotMatch(help('session', 'close'), /\n  --wait /);
  assert.doesNotMatch(help('notify'), /msg send/);
  assert.match(help('session', 'compact'), /\n  --min-idle [\s\S]*\n  --dry-run /);
  assert.match(help('msg', 'read'), /\n  --wait [\s\S]*\n  --timeout S /);
  assert.match(help('deploy', 'claim'), /\n  --wait [\s\S]*\n  --timeout S /);
  assert.match(help('stats', 'spend'), /\n  --since [\s\S]*\n  --until /);
  assert.match(help('say'), /\n  --stdin /);
  assert.match(help('kb', 'index'), /\n  --scope /);
});
