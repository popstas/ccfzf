// claude-wt inbox open: контракт spec v1 (cli/lib/inbox-spec.mjs) - разбор и отказы, без диска.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSpec, inboxSkipReason } from '../../cli/lib/inbox-spec.mjs';

const GOOD = {
  v: 1, inbox: 'yesterday', file: 'files/incoming-yesterday/2026-12-05.md', name: 'yesterday-2026-12-05',
  skill: 'yesterday-analyze', once: true, processedDir: 'processed', duplicatesDir: 'duplicates', log: '~/log/inbox.log',
};
const b64 = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o), 'utf8').toString('base64');
const withField = (k, v) => ({ ...GOOD, [k]: v });

test('полный spec менеджера разбирается, умолчания и canonicalName', () => {
  const r = parseSpec(b64(GOOD));
  assert.deepEqual(r.spec, { ...GOOD, canonicalName: null, retry: false, sessionId: null });
  const min = parseSpec(b64({ v: 1, inbox: 'email', file: 'files/in/a.md', name: 'n', skill: 's' }));
  assert.deepEqual(min.spec, {
    v: 1, inbox: 'email', file: 'files/in/a.md', name: 'n', skill: 's', once: false, retry: false,
    processedDir: 'processed', duplicatesDir: 'duplicates', canonicalName: null, sessionId: null, log: null,
  });
  assert.equal(parseSpec(b64(withField('canonicalName', 'yesterday-2026-12-05'))).spec.canonicalName, 'yesterday-2026-12-05');
  assert.equal(parseSpec(b64(withField('canonicalName', ''))).spec.canonicalName, null);
});

test('неизвестные поля игнорируются; имя файла с кириллицей и пробелом проходит', () => {
  const r = parseSpec(b64({ ...GOOD, future: { x: 1 }, file: 'files/in/Письмо 1.md' }));
  assert.equal(r.spec.file, 'files/in/Письмо 1.md');
  assert.equal('future' in r.spec, false);
});

test('не base64, не utf-8, не JSON, не объект', () => {
  for (const bad of [undefined, '', '!!!', 'abc$', 'a', 'YWJj\nZGVm', 'eyJ2IjoxfQ==x']) {
    assert.match(parseSpec(bad).error, /not base64/, String(bad));
  }
  let ok = b64(GOOD);
  for (let i = 0; !ok.endsWith('='); i++) ok = b64({ ...GOOD, pad: 'x'.repeat(i) }); // с паддингом
  assert.ok(parseSpec(ok.replace(/=+$/, '')).spec, 'без паддинга вовсе - можно');
  assert.match(parseSpec(ok.slice(0, -1)).error ?? 'OK', /not base64/, 'паддинг неполный');
  assert.match(parseSpec(Buffer.from([0xff, 0xfe, 0xfd]).toString('base64')).error, /not utf-8/);
  assert.match(parseSpec(b64('{oops')).error, /not JSON/);
  for (const j of ['[]', '1', 'null', '"x"']) assert.match(parseSpec(b64(j)).error, /must be a JSON object/, j);
});

test('версия: только 1', () => {
  for (const v of [2, 0, '1', null, undefined, 1.5]) {
    assert.match(parseSpec(b64({ ...GOOD, v })).error, /unsupported spec version/, String(v));
  }
});

test('file: абсолютный, .., диск Windows, пустые и . сегменты, без каталога, не inbox-файл', () => {
  const cases = {
    '/etc/passwd.md': /relative/,
    'C:/x/a.md': /relative/,
    '../a/b.md': /\.\./,
    'files/../../a.md': /\.\./,
    'files/in/../a.md': /\.\./,
    'files//a.md': /empty/,
    './files/a.md': /empty|\./,
    'files/./a.md': /\./,
    'a.md': /<fileDir>/,
    'files/in/.hidden.md': /hidden/,
    'files/in/~syncthing~a.md': /syncthing/,
    'files/in/a.sync-conflict-1.md': /conflict/,
    'files/in/a.txt': /\.md/,
    'files/in/a;b.md': /cannot carry/,
    'files/in/a$b.md': /cannot carry/,
    "files/in/a'b.md": /cannot carry/,
    'files\\in\\a.md': /cannot carry/,
    'files/in/a\nb.md': /cannot carry/,
    'files/in/a\u0085b.md': /cannot carry/,
    'files/in/': /\.md|empty/,
  };
  for (const [file, re] of Object.entries(cases)) {
    const r = parseSpec(b64(withField('file', file)));
    assert.match(r.error ?? 'OK', re, JSON.stringify(file));
    assert.match(r.error, /^spec\.file /, file);
  }
  for (const v of [undefined, '', 5, null, ['a/b.md']]) assert.match(parseSpec(b64(withField('file', v))).error, /^spec\.file /);
});

test('name, inbox, canonicalName: UNSAFE_NAME, управляющие, флаг, пробелы по краям', () => {
  for (const field of ['name', 'inbox', 'canonicalName']) {
    for (const v of ['a;b', 'a"b', "a'b", 'a`b', 'a$b', 'a\\b', 'a\nb', 'a\u0000b', '-x', ' x', 'x ']) {
      assert.match(parseSpec(b64(withField(field, v))).error ?? 'OK', new RegExp(`^spec\\.${field} `), `${field} ${JSON.stringify(v)}`);
    }
  }
  assert.match(parseSpec(b64(withField('name', 5))).error, /^spec\.name /);
  assert.match(parseSpec(b64(withField('name', ''))).error, /^spec\.name /);
  assert.match(parseSpec(b64({ ...GOOD, name: undefined })).error, /^spec\.name /);
  assert.match(parseSpec(b64(withField('canonicalName', 5))).error, /^spec\.canonicalName /);
  assert.ok(parseSpec(b64(withField('name', 'планфикс-934164-2026-12-06'))).spec);
});

test('skill: UNSAFE_NAME, пробелы, косая черта (скилл без /)', () => {
  for (const v of ['a;b', 'a b', '/yesterday-analyze', 'a/b', '$(x)', '', 3]) {
    assert.match(parseSpec(b64(withField('skill', v))).error, /^spec\.skill /, JSON.stringify(v));
  }
  assert.ok(parseSpec(b64(withField('skill', 'plugin:skill_1.x'))).spec);
});

test('once: только boolean; каталоги: одно имя, не совпадают', () => {
  for (const v of ['true', 1, null]) assert.match(parseSpec(b64(withField('once', v))).error, /^spec\.once /, String(v));
  for (const v of ['true', 1, null]) assert.match(parseSpec(b64(withField('retry', v))).error, /^spec\.retry /, String(v));
  assert.equal(parseSpec(b64(withField('retry', true))).spec.retry, true);
  for (const f of ['processedDir', 'duplicatesDir']) {
    for (const v of ['..', '.', 'a/b', '/abs', '', 'a\\b', 'a;b', 5, '../x']) {
      assert.match(parseSpec(b64(withField(f, v))).error ?? 'OK', new RegExp(`^spec\\.${f} `), `${f} ${JSON.stringify(v)}`);
    }
  }
  assert.match(parseSpec(b64({ ...GOOD, processedDir: 'x', duplicatesDir: 'x' })).error, /must differ/);
  assert.match(parseSpec(b64({ ...GOOD, processedDir: 'duplicates' })).error, /must differ/);
});

test('sessionId: UUID как есть; нет, null и пустая строка - null; прочее - отказ', () => {
  const id = '1403F37A-f764-46d0-af7a-9690750d25d2';
  assert.equal(parseSpec(b64(withField('sessionId', id))).spec.sessionId, id);
  for (const v of [undefined, null, '']) assert.equal(parseSpec(b64(withField('sessionId', v))).spec.sessionId, null, String(v));
  for (const v of [5, false, [id], 'x', '-x', ` ${id}`, `${id}\n`, id.slice(1), `${id}; rm`]) {
    assert.equal(parseSpec(b64(withField('sessionId', v))).error, 'spec.sessionId must be a UUID', JSON.stringify(v));
  }
});

test('log: абсолютный или ~/', () => {
  for (const v of ['inbox.log', '~', '~x/log', '../log', '', 4, '/a\nb']) {
    assert.match(parseSpec(b64(withField('log', v))).error ?? 'OK', /^spec\.log /, JSON.stringify(v));
  }
  assert.equal(parseSpec(b64(withField('log', '/var/log/inbox.log'))).spec.log, '/var/log/inbox.log');
});

test('inboxSkipReason совпадает с менеджером', () => {
  assert.equal(inboxSkipReason('2026-12-05.md'), null);
  assert.equal(inboxSkipReason('A.MD'), null);
  assert.equal(inboxSkipReason(''), 'empty name');
  assert.match(inboxSkipReason('.a.md'), /hidden/);
  assert.match(inboxSkipReason('a.txt'), /not a \.md/);
});
