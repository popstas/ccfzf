// Ошибка разбора или неизвестная команда - короткая справка из USAGE, а не вся.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CLI, runCli } from './helpers.mjs';

const LIMIT = 4096;
const keys = readFileSync(CLI, 'utf8').match(/^const COMMANDS = \{$([\s\S]*?)^\};$/m)[1]
  .match(/^  (?:'[^']+'|\w+):/gm).map((k) => k.trim().replace(/[':]/g, ''));

function short(args) {
  const r = runCli(args);
  // У login неверные аргументы - код 2: 1 у него значит «вход не состоялся».
  assert.equal(r.status, args[0] === 'login' ? 2 : 1, args.join(' '));
  assert.match(r.stderr, /usage: claude-wt[\s\S]*\nfull help: claude-wt --help\n$/, args.join(' '));
  assert.ok(Buffer.byteLength(r.stderr) <= LIMIT, `${args.join(' ')}: ${Buffer.byteLength(r.stderr)}`);
  return r;
}

test('незнакомый флаг - блок своей команды с пояснением', () => {
  assert.ok(keys.length > 40, String(keys.length));
  for (const key of keys) {
    const r = short([...key.split(' '), '--bogus']);
    const lines = r.stderr.split('\n');
    assert.ok(lines.some((l) => l.startsWith(`  ${key} `)), `${key}:\n${r.stderr}`);
  }
  const cost = short(['stats', 'cost', '--bogus']).stderr;
  assert.match(cost, /^claude-wt: unknown option: --bogus\n/);
  assert.match(cost, /descendants by creation date/);
  assert.doesNotMatch(cost, /stats spend/);
  assert.doesNotMatch(short(['window', 'icon', '--bogus']).stderr, /window icons/);
});

test('неизвестное действие - только сигнатуры группы', () => {
  const { stderr } = short(['mark', 'later']);
  assert.match(stderr, /^claude-wt: unknown command: mark later\n/);
  assert.match(stderr, /\n  mark important\n/);
  const stats = short(['stats', 'frob']).stderr;
  assert.match(stats, /\n  stats cost \[<session>\] \[--since <time>\] \[--until <time>\] \[--json\]\n/);
  assert.doesNotMatch(stats, /cost of a head|descendants/);
  assert.match(short(['session', 'frob']).stderr, /\n  session find --session-id <id>.*\n[\s\S]*\n  session spawn /);
});

test('неизвестная группа - одна строка со списком команд первого уровня', () => {
  for (const args of [['nosuch'], ['--bogus'], ['an']]) {
    const { stderr } = short(args);
    assert.match(stderr, /\ncommands: tree, .*\bsession\b.*\breview\b.*\binbox\b.*\n/, args.join(' '));
    assert.equal(stderr.split('\n').length, 5, stderr);
  }
});

test('deploy: JSON в stdout, короткая справка в stderr', () => {
  const r = short(['deploy', 'frob']);
  assert.equal(JSON.parse(r.stdout).error, 'unknown command: deploy frob');
  assert.match(r.stderr, /\n  deploy claim --target <t> --branch <b> /);
  assert.match(short(['deploy', 'claim', '--bogus']).stderr, /held by another live session/);
});

test('claude-wt --help остаётся полной справкой', () => {
  const r = runCli(['--help']);
  assert.equal(r.status, 0);
  assert.ok(Buffer.byteLength(r.stdout) > 20000);
});
