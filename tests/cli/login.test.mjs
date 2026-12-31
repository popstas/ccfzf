// login: просьба о входе на сайт через POST /claude-wt/login и опрос до итога.
// Менеджер - мок на случайном порту.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLI, mockManager, now, runCliAsync, world } from './helpers.mjs';
import { agyHead, codexHead, legacyWorld } from './legacy-world.mjs';
import { procRoot, tail } from './bus-proc-world.mjs';
import { HOST } from '../../cli/lib/commands/notify-card.mjs';

const ME = 'eeeeeeee-0000-4000-8000-000000000001';
const REQ = '99999999-0000-4000-8000-000000000009';
const PID = 4243;

const pending = { status: 200, body: { ok: true, state: 'pending' } };
const done = (result) => ({ status: 200, body: { ok: true, state: 'done', result } });

// polls - ответы на опросы по порядку, последний повторяется.
function manager({ polls = [done('signed_in')], post, services = [], cancel } = {}) {
  let n = 0;
  return (path, body) => {
    if (path === '/claude-wt/login/services') return { status: 200, body: { ok: true, services } };
    if (path.startsWith('/claude-wt/login?')) {
      const r = polls[Math.min(n++, polls.length - 1)];
      return typeof r === 'function' ? r() : r;
    }
    if (body?.cancel) return cancel ?? { status: 200, body: { ok: true } };
    if (typeof post === 'function') return post();
    return post ?? { status: 200, body: { ok: true, request: REQ } };
  };
}

async function setup(t, mock = {}) {
  const m = await mockManager(manager(mock));
  const trackers = { [HOST]: { host: HOST, generated: now(), http: { host: '127.0.0.1', port: m.port }, windows: {} } };
  const w = world({ trackers, caller: ME });
  t.after(async () => { w.cleanup(); await m.close(); });
  mkdirSync(join(w.dir, '.claude', 'sessions'), { recursive: true });
  writeFileSync(join(w.dir, '.claude', 'sessions', `${PID}.json`), JSON.stringify({ sessionId: ME, cwd: '/p/web', name: 'fix-parser' }));
  const env = { ...w.env, CLAUDE_PID: String(PID), CLAUDE_WT_LOGIN_POLL_MS: '20' };
  const waitFile = join(w.dir, '.claude', 'claude-wt', `${ME}.wait.json`);
  const run = async (args, { json = true, env: e = env } = {}) => {
    const r = await runCliAsync(['login', ...args, ...(json ? ['--json'] : [])], e);
    return { ...r, o: json && r.stdout ? JSON.parse(r.stdout) : null };
  };
  return { m, w, env, run, waitFile };
}

const OK_ARGS = ['demo-admin', '--reason', 'check guest prices'];
const posts = (m) => m.requests.filter((q) => q.method === 'POST').map((q) => q.body);
const gets = (m) => m.requests.filter((q) => q.method === 'GET').map((q) => q.path);

test('тело по контракту, pending, потом signed_in - код 0 и строка', async (t) => {
  const { m, run } = await setup(t, { polls: [pending, done('signed_in')] });
  const r = await run(OK_ARGS, { json: false });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'signed in: demo-admin\n');
  assert.deepEqual(posts(m), [{ id: ME, who: 'fix-parser', service: 'demo-admin', reason: 'check guest prices' }]);
  assert.deepEqual(gets(m), [`/claude-wt/login?request=${REQ}`, `/claude-wt/login?request=${REQ}`]);
});

test('причина с переводами строк уходит одной строкой, ровно 200 знаков проходят', async (t) => {
  const { m, run } = await setup(t);
  assert.equal((await run(['demo-admin', '--reason', ' check\r\nprices\n'])).status, 0);
  assert.equal((await run(['demo-admin', `--reason=${'я'.repeat(200)}`])).status, 0);
  const [a, b] = posts(m);
  assert.equal(a.reason, 'check prices');
  assert.equal(b.reason.length, 200);
});

test('любой другой итог - код 1; незнакомый итог - error, его текст не печатается', async (t) => {
  for (const result of ['denied', 'timeout', 'unknown_service', 'no_tab', 'several_tabs', 'wrong_origin', 'form_not_found', 'rejected', 'phone_pending', 'vault_locked', 'busy', 'error']) {
    const { run } = await setup(t, { polls: [done(result)] });
    const r = await run(OK_ARGS);
    assert.equal(r.status, 1, result);
    assert.equal(r.o.result, result);
    assert.match(r.stderr, new RegExp(`demo-admin: ${result}`));
  }
  const { run } = await setup(t, { polls: [done('hunter2')] });
  const r = await run(OK_ARGS);
  assert.equal(r.status, 1);
  assert.equal(r.o.result, 'error');
  assert.doesNotMatch(r.stdout + r.stderr, /hunter2/);
});

test('плохие аргументы - код 2, запроса нет', async (t) => {
  const { m, run } = await setup(t);
  for (const [args, want] of [
    [['demo-admin'], /--reason/],
    [['demo-admin', '--reason', '   '], /--reason/],
    [['demo-admin', '--reason'], /--reason needs a value/],
    [['demo-admin', '--reason', 'я'.repeat(201)], /201 chars.*200/],
    [['--reason', 'x'], /service/],
    [['demo-admin', 'other', '--reason', 'x'], /one service/],
    [['x'.repeat(101), '--reason', 'x'], /one service/],
    [['demo-admin', '--reason', 'x', '--timeout', '2d'], /bad --timeout/],
    [['demo-admin', '--reason', 'x', '--timeout', '31m'], /bad --timeout/],
    [['demo-admin', '--reason', 'x', '--machine', 'box-a'], new RegExp(`${HOST} only`)],
    [['demo-admin', '--reason', 'x', '--bogus'], /unknown option/],
    [['--list', 'demo-admin'], /--list takes no/],
    [['--list', '--reason', 'x'], /--list takes no/],
  ]) {
    const r = await run(args, { json: false });
    assert.equal(r.status, 2, `${args}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, want);
  }
  assert.deepEqual(m.requests, []);
});

test('пока ждём - wait decision, после итога и после отказа снят', async (t) => {
  let seen = null;
  let file;
  const peek = (next) => () => { seen = JSON.parse(readFileSync(file, 'utf8')); return next; };
  for (const [next, status] of [
    [done('signed_in'), 0],
    [done('denied'), 1],
    [{ status: 404, body: { error: 'Not found' } }, 1],
  ]) {
    seen = null;
    const s = await setup(t, { polls: [peek(next)] });
    file = s.waitFile;
    const r = await s.run(OK_ARGS);
    assert.equal(r.status, status, r.stderr);
    assert.equal(seen.kind, 'decision');
    assert.equal(seen.ask, 'Sign-in to demo-admin: approve in the picker');
    assert.equal(existsSync(file), false);
  }
});

test('ожидание, объявленное заново во время входа, не снимается', async (t) => {
  let file;
  const s = await setup(t, { polls: [() => {
    writeFileSync(file, JSON.stringify({ sessionId: ME, kind: 'external', ask: 'my own', setAt: 1 }));
    return done('signed_in');
  }] });
  file = s.waitFile;
  assert.equal((await s.run(OK_ARGS)).status, 0);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).ask, 'my own');
});

test('--timeout вышел: код 1, result timeout, в менеджер ушёл cancel, ожидание снято', async (t) => {
  const { m, run, waitFile } = await setup(t, { polls: [pending] });
  const started = Date.now();
  const r = await run([...OK_ARGS, '--timeout', '1s']);
  assert.equal(r.status, 1, r.stdout);
  assert.equal(r.o.result, 'timeout');
  assert.ok(Date.now() - started < 8000);
  assert.deepEqual(posts(m).at(-1), { id: ME, cancel: REQ });
  assert.equal(existsSync(waitFile), false);
});

test('менеджер пропал посреди ожидания: код 1 не дольше --timeout, cancel послан', async (t) => {
  for (const lost of ['destroy', 'hang', { status: 500, body: { error: 'Internal error' } }]) {
    const { m, env, run } = await setup(t, { polls: [pending, () => lost] });
    const started = Date.now();
    const r = await run([...OK_ARGS, '--timeout', '1s'], { env: { ...env, CLAUDE_WT_TIMEOUT_MS: '300' } });
    assert.equal(r.status, 1, r.stdout);
    assert.equal(r.o.result, 'error');
    assert.match(r.o.error, /manager lost/);
    assert.ok(Date.now() - started < 8000);
    assert.deepEqual(posts(m).at(-1), { id: ME, cancel: REQ });
  }
});

test('короткий сбой связи переживается: следующий опрос даёт итог', async (t) => {
  const { run } = await setup(t, { polls: ['destroy', done('signed_in')] });
  assert.equal((await run(OK_ARGS)).status, 0);
});

test('на просьбу нет ответа (замер, обрыв): уходит второй раз, вход идёт дальше', async (t) => {
  for (const first of ['hang', 'destroy']) {
    let n = 0;
    const { m, env, run } = await setup(t, { post: () => (n++ === 0 ? first : { status: 200, body: { ok: true, request: REQ } }) });
    const r = await run(OK_ARGS, { env: { ...env, CLAUDE_WT_TIMEOUT_MS: '500' } });
    assert.equal(r.status, 0, `${first}: ${r.stderr}`);
    const [a, b, ...rest] = posts(m);
    assert.deepEqual(a, b);
    assert.deepEqual(rest, []);
  }
});

test('нет ответа и на повтор: код 1, третьей просьбы нет', async (t) => {
  const { m, env, run } = await setup(t, { post: () => 'hang' });
  assert.equal((await run(OK_ARGS, { env: { ...env, CLAUDE_WT_TIMEOUT_MS: '300' } })).status, 1);
  assert.equal(posts(m).length, 2);
});

test('сигнал во время ожидания шлёт cancel и снимает ожидание', async (t) => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    let polled;
    const first = new Promise((resolve) => { polled = resolve; });
    const { m, env, waitFile } = await setup(t, { polls: [() => { polled(); return pending; }] });
    // Опрос редкий: сигнал должен будить сон, а не ждать его конца.
    const p = spawn(process.execPath, [CLI, 'login', ...OK_ARGS], {
      env: { PATH: process.env.PATH, ...env, CLAUDE_WT_LOGIN_POLL_MS: '60000' },
    });
    let stderr = '';
    p.stderr.on('data', (d) => { stderr += d; });
    const closed = new Promise((resolve) => p.on('close', resolve));
    // Вышел раньше первого опроса - тест падает, а не висит.
    assert.equal(await Promise.race([first.then(() => 'polled'), closed]), 'polled', stderr);
    const started = Date.now();
    p.kill(signal);
    assert.equal(await closed, 1, `${signal}: ${stderr}`);
    assert.ok(Date.now() - started < 5000, signal);
    assert.match(stderr, /interrupted/);
    assert.deepEqual(posts(m).at(-1), { id: ME, cancel: REQ });
    assert.equal(existsSync(waitFile), false, signal);
  }
});

test('менеджер не принял просьбу: старый (404), недоступен - код 1, ожидания нет', async (t) => {
  const old = await setup(t, { post: { status: 404, body: { error: 'Not found' } } });
  const r = await old.run(OK_ARGS);
  assert.equal(r.status, 1);
  assert.equal(r.o.error, 'manager has no /claude-wt/login (old manager?)');
  assert.equal(existsSync(old.waitFile), false);
  assert.deepEqual(gets(old.m), []);

  const down = await old.run([...OK_ARGS, '--url', 'http://127.0.0.1:1']);
  assert.equal(down.status, 1);
  assert.match(down.o.error, /unreachable|bad port|fetch failed/);

  const noId = await setup(t, { post: { status: 200, body: { ok: true } } });
  const n = await noId.run(OK_ARGS);
  assert.equal(n.status, 1);
  assert.match(n.o.error, /no request id/);
});

test('текст ошибки менеджера не пересказывается - только код ответа', async (t) => {
  const refused = { status: 400, body: { ok: false, reason: 'hunter2', error: 'hunter2' } };
  for (const [mock, args] of [[{ post: refused }, OK_ARGS], [{ polls: [refused] }, OK_ARGS]]) {
    const { run } = await setup(t, mock);
    const r = await run(args);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /manager refused: HTTP 400/);
    assert.doesNotMatch(r.stdout + r.stderr, /hunter2/);
  }
});

test('отмена не подтверждена - сказано, что окно может остаться', async (t) => {
  const { run } = await setup(t, { polls: [pending], cancel: { status: 500, body: { error: 'x' } } });
  const r = await run([...OK_ARGS, '--timeout', '1s']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cancel not confirmed/);
  const ok = await setup(t, { polls: [pending] });
  assert.doesNotMatch((await ok.run([...OK_ARGS, '--timeout', '1s'])).stderr, /cancel not confirmed/);
});

test('--list печатает только имена и названия', async (t) => {
  const services = [{ name: 'demo-admin', title: 'Demo admin', item: 'uuid-1', origins: ['https://admin.example.com'] }, { name: 'demo-mail', title: 'Demo mail' }];
  const { m, run } = await setup(t, { services });
  const r = await run(['--list'], { json: false });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'demo-admin\tDemo admin\ndemo-mail\tDemo mail\n');
  assert.deepEqual(gets(m), ['/claude-wt/login/services']);
  const j = await run(['--list']);
  assert.deepEqual(j.o.services, [{ name: 'demo-admin', title: 'Demo admin' }, { name: 'demo-mail', title: 'Demo mail' }]);
  assert.doesNotMatch(j.stdout, /uuid-1|example\.com/);
});

test('--list: пусто - сказано почему; вне сессии агента работает', async (t) => {
  const { env, run } = await setup(t);
  const { CLAUDE_CODE_SESSION_ID, CLAUDE_PID, ...bare } = env;
  const r = await run(['--list'], { json: false, env: bare });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^no services/);
});

test('сессия не опознана - отказ, запроса нет', async (t) => {
  const { m, env, run } = await setup(t);
  const { CLAUDE_CODE_SESSION_ID, CLAUDE_PID, ...bare } = env;
  const r = await run(OK_ARGS, { env: bare });
  assert.equal(r.status, 1);
  assert.match(r.o.error, /session not identified/);
  assert.deepEqual(m.requests, []);
});

// wait у codex проверяет вызывающего по дереву процессов: над тестом - подставное окно codex.
function codexProc() {
  const proc = procRoot();
  const HEAD = 2 ** 24;
  proc.add(HEAD, { comm: 'codex' });
  writeFileSync(proc.at(HEAD, 'cmdline'), ['codex', '--no-daemon', ''].join('\0'));
  proc.add(process.pid, { comm: 'bash' });
  writeFileSync(proc.at(process.pid, 'stat'), `${process.pid} (bash) ${tail(process.pid).replace(/^S 1 /, `S ${HEAD} `)}`);
  const { started: pidStarted, boot } = proc.of(HEAD);
  return { root: proc.root, record: { pid: HEAD, pidStarted, boot } };
}

test('codex и agy на шине: свой id и имя участника, ожидание ставится и снимается', async (t) => {
  for (const tool of ['codex', 'agy']) {
    const bus = legacyWorld();
    let waited = null;
    let file;
    const m = await mockManager(manager({ polls: [() => { waited = existsSync(file); return done('signed_in'); }] }));
    t.after(async () => { bus.cleanup(); await m.close(); });
    const proc = tool === 'codex' ? codexProc() : null;
    const env = proc
      ? codexHead({ ...bus, env: { ...bus.env, CCFZF_PROC_DIR: proc.root } }, proc.record)
      : agyHead(bus);
    const id = env.CODEX_THREAD_ID ?? env.ANTIGRAVITY_CONVERSATION_ID;
    file = join(env.HOME, '.claude', 'claude-wt', `${id}.wait.json`);
    const r = await runCliAsync(['login', ...OK_ARGS, '--url', m.url], { ...env, CLAUDE_WT_LOGIN_POLL_MS: '20' });
    assert.equal(r.status, 0, `${tool}: ${r.stderr}`);
    assert.equal(r.stderr, '', tool);
    assert.equal(posts(m)[0].id, id);
    assert.equal(posts(m)[0].who, `home-${tool}`);
    assert.equal(waited, true, tool);
    assert.equal(existsSync(file), false, tool);
  }
});
