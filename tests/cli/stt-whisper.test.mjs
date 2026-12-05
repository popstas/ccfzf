// stt-whisper: клиент whisper-asr-webservice. Сервис — фейковый HTTP на случайном порту.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { transcribe, asrUrl, DEFAULT_URL, DEFAULT_PROMPT } from '../../cli/lib/stt-whisper.mjs';
import { TEST_TMP } from './tmp.mjs';

async function fake(reply) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({ method: req.method, url: new URL(req.url, 'http://x'), type: req.headers['content-type'], body: Buffer.concat(chunks) });
      const r = reply(req);
      if (r === 'hang') return;
      res.writeHead(r.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(r.raw ?? JSON.stringify(r.body ?? {}));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => { server.closeAllConnections?.(); return new Promise((r) => server.close(r)); },
  };
}

function audio() {
  const dir = mkdtempSync(join(TEST_TMP, 'stt-'));
  const file = join(dir, 'voice.ogg');
  writeFileSync(file, Buffer.from('OggS-fake-opus-bytes'));
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function withFake(reply, fn) {
  const s = await fake(reply);
  const a = audio();
  try { return await fn(s, a); } finally { a.cleanup(); await s.close(); }
}

test('успех: POST /asr, multipart audio_file с байтами файла, текст из JSON', () => withFake(
  () => ({ body: { text: ' Сделай PR и задеплой на nb. ', language: 'ru', segments: [] } }),
  async (s, a) => {
    const r = await transcribe(a.file, { config: { STT_URL: `${s.url}/` } });
    assert.deepEqual(r, { ok: true, text: 'Сделай PR и задеплой на nb.', language: 'ru' });
    const q = s.requests[0];
    assert.equal(q.method, 'POST');
    assert.equal(q.url.pathname, '/asr');
    assert.equal(q.url.searchParams.get('task'), 'transcribe');
    assert.equal(q.url.searchParams.get('encode'), 'true');
    assert.equal(q.url.searchParams.get('output'), 'json');
    assert.equal(q.url.searchParams.get('language'), 'ru');
    assert.equal(q.url.searchParams.get('initial_prompt'), DEFAULT_PROMPT);
    for (const term of ['head-session', 'coord', 'worktree', 'ADR']) assert.ok(DEFAULT_PROMPT.includes(term), term);
    assert.match(q.type, /^multipart\/form-data; boundary=/);
    const body = q.body.toString('latin1');
    assert.match(body, /name="audio_file"; filename="voice\.ogg"/);
    assert.ok(body.includes('OggS-fake-opus-bytes'));
  },
));

test('без text — текст из segments', () => withFake(
  () => ({ body: { language: 'ru', segments: [{ text: ' открой' }, { text: ' PR' }] } }),
  async (s, a) => {
    const r = await transcribe(a.file, { config: { STT_URL: s.url } });
    assert.equal(r.text, 'открой PR');
  },
));

test('500 — короткая причина без тела ответа', () => withFake(
  () => ({ status: 500, raw: 'Traceback (most recent call last): ... very long body ...' }),
  async (s, a) => {
    const r = await transcribe(a.file, { config: { STT_URL: s.url } });
    assert.deepEqual(r, { ok: false, error: 'STT HTTP 500' });
  },
));

test('пустой текст — no speech recognized', () => withFake(
  () => ({ body: { text: '  ', language: 'ru', segments: [] } }),
  async (s, a) => {
    assert.deepEqual(await transcribe(a.file, { config: { STT_URL: s.url } }), { ok: false, error: 'no speech recognized' });
  },
));

test('таймаут', () => withFake(() => 'hang', async (s, a) => {
  const t0 = Date.now();
  const r = await transcribe(a.file, { config: { STT_URL: s.url, STT_TIMEOUT_MS: '300' } });
  assert.equal(r.ok, false);
  assert.match(r.error, /^STT timeout after/);
  assert.ok(Date.now() - t0 < 5000);
}));

test('abort через signal', () => withFake(() => 'hang', async (s, a) => {
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 100);
  const r = await transcribe(a.file, { signal: ctl.signal, config: { STT_URL: s.url } });
  assert.deepEqual(r, { ok: false, error: 'aborted' });
  const pre = new AbortController();
  pre.abort();
  assert.deepEqual(await transcribe(a.file, { signal: pre.signal, config: { STT_URL: s.url } }), { ok: false, error: 'aborted' });
}));

test('сервис недоступен, файла нет, кривой адрес — ok:false с причиной', async () => {
  const s = await fake(() => ({ body: {} }));
  const url = s.url;
  await s.close();
  const a = audio();
  try {
    const r = await transcribe(a.file, { config: { STT_URL: url } });
    assert.equal(r.ok, false);
    assert.match(r.error, /^STT unreachable: ECONNREFUSED/);
    const nf = await transcribe(join(TEST_TMP, 'no-such-voice.ogg'), { config: { STT_URL: url } });
    assert.match(nf.error, /^cannot read .*ENOENT/);
    const bad = await transcribe(a.file, { config: { STT_URL: 'not a url' } });
    assert.match(bad.error, /^bad STT_URL/);
  } finally {
    a.cleanup();
  }
});

test('умолчания и переопределения адреса, языка, подсказки', () => {
  assert.ok(asrUrl().startsWith(`${DEFAULT_URL}/asr?`));
  const auto = new URL(asrUrl({ STT_LANGUAGE: 'auto', STT_PROMPT: '' }));
  assert.equal(auto.searchParams.has('language'), false);
  assert.equal(auto.searchParams.has('initial_prompt'), false);
  assert.equal(new URL(asrUrl({ STT_LANGUAGE: 'en' })).searchParams.get('language'), 'en');
});
