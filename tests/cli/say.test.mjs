// say: текст на озвучку менеджеру машины. Менеджеры — моки на случайных портах.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { CLI, runCliAsync, world, mockManager, now } from './helpers.mjs';
import { join, dirname } from 'node:path';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { loadState, trackers, CHILDREN, HEADS, HEAD } from './fixtures.mjs';

// Синтез — фейковый скрипт на node: настоящий torch тесты не запускают.
const FAKE = { CLAUDE_WT_TTS_PYTHON: process.execPath, CLAUDE_WT_TTS_SCRIPT: join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-silero.mjs') };
const fakeAudio = (text) => Buffer.from(`FAKE-MP3:${text}`).toString('base64');

// box-a — мок m, box-b (если second) — мок m2; caller по умолчанию нет.
async function run(args, reply, { caller, env = {}, second = null, secondFields = {}, input } = {}) {
  const m = await mockManager(reply);
  const m2 = second ? await mockManager(second) : null;
  const t = trackers(now(), { port: m.port });
  if (m2) t['box-b'] = { host: 'box-b', generated: now(), http: { port: m2.port, host: '127.0.0.1' }, windows: {}, ...secondFields };
  const w = world({ state: loadState(), trackers: t, children: CHILDREN, heads: HEADS, caller });
  try {
    const all = [...args, '--json'];
    const e = { ...w.env, ...FAKE, ...env };
    const r = input === undefined ? await runCliAsync(all, e) : await withStdin(all, e, input);
    return { ...r, o: r.stdout ? JSON.parse(r.stdout) : null, requests: m.requests, requests2: m2?.requests ?? [], url: m.url };
  } finally {
    w.cleanup();
    await m.close();
    if (m2) await m2.close();
  }
}

function withStdin(args, env, input) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, LANG: 'C.UTF-8', ...env } });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (status) => resolve({ status, stdout, stderr }));
    p.stdin.end(input);
  });
}

const ok = (body) => () => ({ status: 200, body });
const QUEUED = ok({ ok: true, queued: true, position: 2 });

test('машина окна вызывающей сессии: POST /claude-wt/say {text, id}', async () => {
  const r = await run(['say', 'Сделай PR и задеплой на nb'], QUEUED, { caller: HEAD });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0].path, '/claude-wt/say');
  assert.deepEqual(r.requests[0].body, { text: 'Сделай PR и задеплой на nb', id: HEAD, audio: { format: 'mp3', data: fakeAudio('Сделай PR и задеплой на nb') } });
  assert.equal(r.o.host, 'box-a');
  assert.equal(r.o.via, 'window of this session');
  assert.equal(r.o.queued, true);
  assert.equal(r.o.position, 2);
});

test('машина окна вызывающей сессии из agy и codex (даже с протёкшим CLAUDE_CODE_SESSION_ID)', async () => {
  const leaked = 'ffffffff-0000-4000-8000-000000000099';
  const rAgy = await run(['say', 'привет'], QUEUED, {
    caller: leaked,
    second: QUEUED,
    env: { ANTIGRAVITY_CONVERSATION_ID: HEAD.toUpperCase() },
  });
  assert.equal(rAgy.status, 0, rAgy.stderr);
  assert.equal(rAgy.o.host, 'box-a');
  assert.equal(rAgy.o.via, 'window of this session');
  assert.equal(rAgy.requests[0].body.id, HEAD);

  const rCodex = await run(['say', 'привет'], QUEUED, {
    caller: leaked,
    second: QUEUED,
    env: { CODEX_THREAD_ID: HEAD },
  });
  assert.equal(rCodex.status, 0, rCodex.stderr);
  assert.equal(rCodex.o.host, 'box-a');
  assert.equal(rCodex.o.via, 'window of this session');
  assert.equal(rCodex.requests[0].body.id, HEAD);
});

test('слова склеиваются пробелом, регистр не меняется; --id перебивает id сессии', async () => {
  const r = await run(['say', 'Сделай', 'PR', 'на', 'NB', '--machine', 'box-a', '--id', 'bot-42'], QUEUED, { caller: HEAD });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.requests[0].body.text, 'Сделай PR на NB');
  assert.equal(r.requests[0].body.id, 'bot-42');
  assert.equal(r.o.via, '--machine');
});

test('без вызывающей сессии id нет; единственный живой менеджер — он', async () => {
  const r = await run(['say', 'привет'], QUEUED);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.requests[0].body.text, 'привет');
  assert.equal('id' in r.requests[0].body, false);
  assert.equal(r.o.host, 'box-a');
  assert.equal(r.o.via, 'the only live manager');
});

test('два живых менеджера, нет ни флага, ни env, ни сессии — код 2 со списком машин', async () => {
  const r = await run(['say', 'привет'], QUEUED, { second: QUEUED });
  assert.equal(r.status, 2);
  assert.match(r.o.error, /no machine to speak on \(2 live managers\)/);
  assert.match(r.o.error, /machines: box-a, box-b, box-m/);
  assert.equal(r.requests.length + r.requests2.length, 0);
});

test('менеджер мака (openSession: false) не озвучивает: он не в счёте живых', async () => {
  const r = await run(['say', 'привет'], QUEUED, { second: QUEUED, secondFields: { openSession: false } });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.o.host, 'box-a');
  assert.equal(r.o.via, 'the only live manager');
  assert.equal(r.requests2.length, 0);
});

test('CLAUDE_WT_MACHINE перебивает окно сессии, --machine перебивает env', async () => {
  const e = await run(['say', 'привет'], QUEUED, { caller: HEAD, second: QUEUED, env: { CLAUDE_WT_MACHINE: 'box-b' } });
  assert.equal(e.status, 0, e.stderr);
  assert.equal(e.requests.length, 0);
  assert.equal(e.requests2.length, 1);
  assert.equal(e.o.via, 'CLAUDE_WT_MACHINE');
  const m = await run(['say', 'привет', '--machine', 'box-a'], QUEUED, { second: QUEUED, env: { CLAUDE_WT_MACHINE: 'box-b' } });
  assert.equal(m.status, 0, m.stderr);
  assert.equal(m.requests.length, 1);
  assert.equal(m.requests2.length, 0);
});

test('--url — прямо туда, трекеры не нужны', async () => {
  const m = await mockManager(QUEUED);
  try {
    const r = await runCliAsync(['say', 'hello', '--url', `${m.url}/`, '--json'], FAKE);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(m.requests[0].path, '/claude-wt/say');
    assert.equal(JSON.parse(r.stdout).via, '--url');
  } finally {
    await m.close();
  }
});

test('неизвестная машина — код 2, запроса нет', async () => {
  const r = await run(['say', 'привет', '--machine', 'nope'], QUEUED);
  assert.equal(r.status, 2);
  assert.match(r.o.error, /no tracker for nope/);
  assert.equal(r.requests.length, 0);
});

test('отказ менеджера — код 1, причина в error', async () => {
  const r = await run(['say', 'привет', '--machine', 'box-a'], () => ({ status: 503, body: { ok: false, error: 'tts unavailable' } }));
  assert.equal(r.status, 1);
  assert.equal(r.o.error, 'tts unavailable');
});

test('старый менеджер без маршрута — понятная ошибка', async () => {
  const r = await run(['say', 'привет', '--machine', 'box-a'], () => ({ status: 404, body: {} }));
  assert.equal(r.status, 1);
  assert.match(r.o.error, /no \/claude-wt\/say \(old manager\?\)/);
});

test('нет ответа — код 3 (текст мог уже встать в очередь)', async () => {
  const r = await run(['say', 'привет', '--machine', 'box-a'], () => 'hang', { env: { CLAUDE_WT_TIMEOUT_MS: '300' } });
  assert.equal(r.status, 3);
  assert.equal(r.o.error, 'timeout');
});

test('--stdin: многострочный текст как есть, без последнего перевода строки', async () => {
  const r = await run(['say', '--stdin', '--machine', 'box-a'], QUEUED, { input: 'Первая строка.\nВторая, с PR и CI.\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.requests[0].body.text, 'Первая строка.\nВторая, с PR и CI.');
});

test('пустой текст и два источника сразу — отказ до запроса', async () => {
  const e = await run(['say', '--machine', 'box-a'], QUEUED);
  assert.equal(e.status, 1);
  assert.match(e.o.error, /nothing to say/);
  const s = await run(['say', '--stdin', 'текст', '--machine', 'box-a'], QUEUED, { input: 'ещё' });
  assert.equal(s.status, 1);
  assert.match(s.o.error, /one way/);
  const w = await run(['say', '--stdin', '--machine', 'box-a'], QUEUED, { input: '  \n' });
  assert.equal(w.status, 1);
  assert.equal(e.requests.length + s.requests.length + w.requests.length, 0);
});

test('аудио Silero уходит в теле, в --json — только сводка без base64', async () => {
  const r = await run(['say', 'привет', '--machine', 'box-a'], QUEUED);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.requests[0].body.audio, { format: 'mp3', data: fakeAudio('привет') });
  assert.equal(r.stdout.includes(fakeAudio('привет')), false);
  assert.deepEqual(r.o.audio, { format: 'mp3', bytes: Buffer.from('FAKE-MP3:привет').length, duration: 1.5, synth: 0.2, voices: { ru: 'aidar' } });
  assert.equal(r.o.fallback, null);
});

test('текст для человека: очередь и голос', async () => {
  const one = await mockManager(ok({ ok: true, queued: true, position: 1 }));
  try {
    const r = await runCliAsync(['say', 'привет', '--url', one.url], FAKE);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout.trim(), /^queued on .* \(playing now\), Silero mp3, 1\.5 s$/);
  } finally {
    await one.close();
  }
});

test('синтез упал — запрос без audio, код 0, пометка SAPI и причина', async () => {
  const r = await run(['say', 'привет', '--machine', 'box-a'], QUEUED, { env: { FAKE_SILERO: 'fail' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal('audio' in r.requests[0].body, false);
  assert.equal(r.o.fallback, 'sapi');
  assert.match(r.o.why, /no Silero model .*voice-setup\.sh/);
  assert.match(r.stderr, /warning: Silero failed, the manager will read the text with SAPI/);
});

test('синтез завис — таймаут, запрос без audio', async () => {
  const r = await run(['say', 'привет', '--machine', 'box-a'], QUEUED, { env: { FAKE_SILERO: 'hang', CLAUDE_WT_TTS_TIMEOUT_MS: '300' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal('audio' in r.requests[0].body, false);
  assert.equal(r.o.fallback, 'sapi');
  assert.match(r.o.why, /Silero timeout after/);
});

test('нет .venv (Python не найден) — SAPI с причиной', async () => {
  const r = await run(['say', 'привет', '--machine', 'box-a'], QUEUED, { env: { CLAUDE_WT_TTS_PYTHON: '/nonexistent/.venv/bin/python' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal('audio' in r.requests[0].body, false);
  assert.equal(r.o.fallback, 'sapi');
  assert.match(r.o.why, /cannot start \/nonexistent\/\.venv\/bin\/python: ENOENT/);
});

test('CLAUDE_WT_TTS=off — без синтеза, SAPI', async () => {
  const r = await run(['say', 'привет', '--machine', 'box-a'], QUEUED, { env: { CLAUDE_WT_TTS: 'off' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal('audio' in r.requests[0].body, false);
  assert.equal(r.o.fallback, 'sapi');
});

test('менеджер не принял аудио и прочитал SAPI — это в выводе', async () => {
  const r = await run(['say', 'привет', '--machine', 'box-a'], ok({ ok: true, queued: true, position: 3, fallback: 'sapi', why: 'audio decode failed' }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.o.fallback, 'sapi');
  assert.equal(r.o.why, 'audio decode failed');
});

test('нет машины — синтез не запускается (ответ сразу)', async () => {
  const t0 = Date.now();
  const r = await run(['say', 'привет'], QUEUED, { second: QUEUED, env: { FAKE_SILERO: 'hang', CLAUDE_WT_TTS_TIMEOUT_MS: '5000' } });
  assert.equal(r.status, 2);
  assert.ok(Date.now() - t0 < 4000);
});

test('слишком длинный текст — отказ до синтеза и запроса; 413 менеджера — отказ', async () => {
  const long = await run(['say', 'а'.repeat(2001), '--machine', 'box-a'], QUEUED);
  assert.equal(long.status, 1);
  assert.match(long.o.error, /text too long: 2001 chars/);
  assert.equal(long.requests.length, 0);
  const big = await run(['say', 'привет', '--machine', 'box-a'], () => ({ status: 413, body: { ok: false, error: 'too large' } }));
  assert.equal(big.status, 1);
  assert.equal(big.o.error, 'too large');
});

// Файл настроек голоса во временном каталоге; путь — через CLAUDE_WT_VOICE_CONFIG.
function voiceFile(text) {
  const dir = mkdtempSync(join(tmpdir(), 'claude-wt-voice-'));
  const file = join(dir, 'claude-wt-voice.env');
  writeFileSync(file, text);
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('голос из файла настроек; env процесса перебивает файл', async () => {
  const v = voiceFile('# голос\nSILERO_RU_SPEAKER=baya  # женский\nPATH=/nowhere\n');
  try {
    const fromFile = await run(['say', 'привет', '--machine', 'box-a'], QUEUED, { env: { CLAUDE_WT_VOICE_CONFIG: v.file } });
    assert.equal(fromFile.status, 0, fromFile.stderr);
    assert.deepEqual(fromFile.o.audio.voices, { ru: 'baya' });
    const fromEnv = await run(['say', 'привет', '--machine', 'box-a'], QUEUED, { env: { CLAUDE_WT_VOICE_CONFIG: v.file, SILERO_RU_SPEAKER: 'eugene' } });
    assert.deepEqual(fromEnv.o.audio.voices, { ru: 'eugene' });
  } finally {
    v.cleanup();
  }
});

test('нет файла настроек — умолчание скрипта', async () => {
  const r = await run(['say', 'привет', '--machine', 'box-a'], QUEUED, { env: { CLAUDE_WT_VOICE_CONFIG: '/nonexistent/claude-wt-voice.env' } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.o.audio.voices, { ru: 'aidar' });
});

test('CLAUDE_WT_TTS=off в файле настроек — SAPI', async () => {
  const v = voiceFile('CLAUDE_WT_TTS=off\n');
  try {
    const r = await run(['say', 'привет', '--machine', 'box-a'], QUEUED, { env: { CLAUDE_WT_VOICE_CONFIG: v.file } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal('audio' in r.requests[0].body, false);
    assert.equal(r.o.fallback, 'sapi');
  } finally {
    v.cleanup();
  }
});

test('--voice — разовая проба, перебивает env и файл', async () => {
  const v = voiceFile('SILERO_RU_SPEAKER=baya\n');
  try {
    const r = await run(['say', 'привет', '--machine', 'box-a', '--voice', 'kseniya'], QUEUED, { env: { CLAUDE_WT_VOICE_CONFIG: v.file, SILERO_RU_SPEAKER: 'eugene' } });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.o.audio.voices, { ru: 'kseniya' });
    assert.ok(r.requests[0].body.audio);
  } finally {
    v.cleanup();
  }
});

test('--voice с неизвестным голосом — код 1, список голосов, ничего не отправлено', async () => {
  const r = await run(['say', 'привет', '--machine', 'box-a', '--voice', 'nobody'], QUEUED);
  assert.equal(r.status, 1);
  assert.equal(r.requests.length, 0);
  assert.match(r.stderr, /voice nobody: .*unknown voice 'nobody'.*available: aidar, baya, kseniya, eugene, xenia/);
});

test('--voice с плохим именем — отказ до синтеза', async () => {
  const r = await run(['say', 'привет', '--machine', 'box-a', '--voice', 'a b'], QUEUED);
  assert.equal(r.status, 1);
  assert.equal(r.requests.length, 0);
  assert.match(r.stderr, /bad --voice/);
});
