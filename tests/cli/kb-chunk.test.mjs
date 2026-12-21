// Чанкер kb: куски markdown по заголовкам, kind по пути, стабильные id.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunkMarkdown, kindOf, chunkId } from '../../cli/lib/kb/chunk.mjs';

test('режет по ## и ###, текст до первого заголовка - кусок с именем файла', () => {
  const md = 'вступление\n\n## Деплой\nскрипт\n### На nb\nssh\n## Тесты\nnode --test\n';
  const cs = chunkMarkdown(md, 'docs/a.md', 'proj');
  assert.deepEqual(cs.map((c) => c.heading), ['a.md', 'Деплой', 'Деплой / На nb', 'Тесты']);
  assert.equal(cs[0].body, 'вступление');
  assert.equal(cs[2].body, 'ssh');
  assert.ok(cs.every((c) => c.kind === 'doc' && c.part === 0));
});

test('заголовок # - корень цепочки, ## под ним', () => {
  const cs = chunkMarkdown('# Проект\nо проекте\n## Сборка\nmake\n', 'README.md', 'p');
  assert.deepEqual(cs.map((c) => c.heading), ['Проект', 'Проект / Сборка']);
});

test('заголовки в блоке кода не режут', () => {
  const cs = chunkMarkdown('## A\n```\n## не заголовок\n```\nтекст\n', 'x.md', 'p');
  assert.equal(cs.length, 1);
  assert.match(cs[0].body, /не заголовок/);
});

test('пустые разделы не дают кусков', () => {
  const cs = chunkMarkdown('## A\n\n## B\nтекст\n', 'x.md', 'p');
  assert.deepEqual(cs.map((c) => c.heading), ['B']);
});

test('кусок больше 2048 байт режется по абзацам, part 1..n', () => {
  const para = 'абв '.repeat(100).trim(); // ~800 байт
  const md = `## Большой\n${[para, para, para, para].join('\n\n')}\n`;
  const cs = chunkMarkdown(md, 'x.md', 'p');
  assert.ok(cs.length >= 2);
  assert.deepEqual(cs.map((c) => c.part), cs.map((_, i) => i + 1));
  assert.ok(cs.every((c) => Buffer.byteLength(c.body) <= 2048));
  assert.equal(new Set(cs.map((c) => c.id)).size, cs.length);
});

test('frontmatter факта: kind и tags, в body не попадает', () => {
  const md = '---\nkind: decision\ntags: [deploy, nb]\nby: x\n---\nДеплой - скриптом.\n';
  const [c, ...rest] = chunkMarkdown(md, 'docs/kb/2026-12-21-deploy.md', 'p');
  assert.equal(rest.length, 0);
  assert.equal(c.kind, 'decision');
  assert.deepEqual(c.tags, ['deploy', 'nb']);
  assert.equal(c.body, 'Деплой - скриптом.');
});

test('файл факта без frontmatter - kind fact; tags строкой через запятую', () => {
  assert.equal(chunkMarkdown('факт\n', 'docs/kb/a.md', 'p')[0].kind, 'fact');
  assert.deepEqual(chunkMarkdown('---\ntags: a, b\n---\nx\n', 'docs/kb/a.md', 'p')[0].tags, ['a', 'b']);
});

test('kindOf по пути', () => {
  assert.equal(kindOf('docs/adr/0001-x.md'), 'adr');
  assert.equal(kindOf('docs/superpowers/plans/a.md'), 'history');
  assert.equal(kindOf('docs/superpowers/specs/a.md'), 'history');
  assert.equal(kindOf('docs/plans/a.md'), 'history');
  assert.equal(kindOf('docs/specs/a.md'), 'history');
  assert.equal(kindOf('packages/x/docs/specs/a.md'), 'history');
  assert.equal(kindOf('~/projects/js/other/docs/plans/a.md', undefined, { vault: true }), 'history');
  assert.equal(kindOf('docs/specsheet.md'), 'doc');
  assert.equal(kindOf('Log/2026/12/x.md'), 'history');
  assert.equal(kindOf('AGENTS.md'), 'rule');
  assert.equal(kindOf('CLAUDE.md'), 'rule');
  assert.equal(kindOf('docs/rules/git.md'), 'rule');
  assert.equal(kindOf('docs/kb/a.md'), 'fact');
  assert.equal(kindOf('docs/kb/a.md', 'report'), 'report');
  assert.equal(kindOf('docs/kb/a.md', 'мусор'), 'fact');
  assert.equal(kindOf('README.md'), 'doc');
  assert.equal(kindOf('Notes/x.md', undefined, { vault: true }), 'note');
  assert.equal(kindOf('Log/x.md', undefined, { vault: true }), 'history');
  assert.equal(kindOf('Notes/kb/x.md', 'fact', { vault: true }), 'fact');
});

test('chunkId детерминирован, 10 hex, зависит от проекта, пути, заголовков и части', () => {
  const a = chunkId('p', 'x.md', ['A', 'B']);
  assert.match(a, /^[0-9a-f]{10}$/);
  assert.equal(a, chunkId('p', 'x.md', ['A', 'B']));
  assert.notEqual(a, chunkId('q', 'x.md', ['A', 'B']));
  assert.notEqual(a, chunkId('p', 'y.md', ['A', 'B']));
  assert.notEqual(a, chunkId('p', 'x.md', ['A', 'B'], 2));
});

test('повтор заголовка в файле - разные id', () => {
  const cs = chunkMarkdown('## A\nx\n## A\ny\n', 'x.md', 'p');
  assert.equal(cs.length, 2);
  assert.notEqual(cs[0].id, cs[1].id);
});

test('факты в вольте: папка kb/ где угодно', () => {
  assert.equal(kindOf('Notes/claude-wt/kb/a.md', undefined, { vault: true }), 'fact');
});

test('kindOf: планы, дизайны и разборы вольта - history, прочие ноты - note', () => {
  const vault = { vault: true };
  for (const name of ['план', 'дизайн', 'разбор']) assert.equal(kindOf(`Notes/x/Фонарь - ${name}.md`, undefined, vault), 'history', name);
  assert.equal(kindOf('Фонарь — план.md', undefined, vault), 'history');
  assert.equal(kindOf('Фонарь – дизайн.md', undefined, vault), 'history');
  assert.equal(kindOf('Фонарь - план 2030-01-02.md', undefined, vault), 'history');
  assert.equal(kindOf('Фонарь - разбор 2.md', undefined, vault), 'history');
  assert.equal(kindOf('Фонарь - head.md', undefined, vault), 'note');
  assert.equal(kindOf('Фонарь - план прогулок.md', undefined, vault), 'note');
  assert.equal(kindOf('План.md', undefined, vault), 'note');
  assert.equal(kindOf('docs/Фонарь - план.md'), 'doc'); // репо не задето
  assert.equal(kindOf('Notes/kb/Фонарь - план.md', 'decision', vault), 'decision');
});
