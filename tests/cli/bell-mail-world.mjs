// Общее для bell-mail.test.mjs, bell-mail-slow.test.mjs, bell-mail-down.test.mjs, bell-mail-retire.test.mjs, bell-mail-act.test.mjs (не тест).
import './bus-guard.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { codex } from '../../cli/lib/bus/adapters/codex.mjs';
import { renderLetter } from '../../cli/lib/bus/render.mjs';
import { tempDir } from './bus-guard.mjs';
import { mockManager, now } from './helpers.mjs';

export const SID = '11111111-1111-4111-8111-111111111111';
export const OLD = '22222222-2222-4222-8222-222222222222';
export const LETTER = {
  id: '44444444-4444-4444-8444-444444444444',
  from: { id: '55555555-5555-4555-8555-555555555555', tool: 'codex', name: 'worker' },
  body: 'Юникод\r\nс NUL\0\nи строками',
};
export const TURN = '66666666-6666-4666-8666-666666666666';
const helper = new URL('../../cli/lib/bus/adapters/codex-bell-mail.mjs', import.meta.url);
export const hash = (message) => createHash('sha256').update(message).digest('hex');
export const ack = (request) => ({ ok: true, applied: true, ...request });
// Боевой бюджет 1000 мс тратится на 3-4 запуска node: под нагрузкой они не укладываются. Здесь бюджет и окна
// внутри него растянуты в SCALE раз, и на столько же - задержки и пороги проверок времени.
const SCALE = 5;
export const scaled = (ms) => ms * SCALE;
const BUDGET_MS = scaled(1000);

export function world({ exit = 0 } = {}) {
  const home = tempDir('bell-mail-');
  const env = {
    HOME: home, PATH: process.env.PATH,
    CCFZF_WINDOWS_DIR: join(home, 'windows'),
    CLAUDE_WT_STATE_DIR: join(home, 'state'),
    CCFZF_BUS_DIR: join(home, 'bus'),
    CCFZF_CODEX_SESSIONS_FILE: join(home, 'sessions.jsonl'),
    CODEX_BIN: join(home, 'codex'),
    CLAUDE_WT_BELL_MAIL_BUDGET_MS: String(BUDGET_MS),
  };
  const members = join(env.CCFZF_BUS_DIR, 'members');
  mkdirSync(members, { recursive: true });
  mkdirSync(env.CCFZF_WINDOWS_DIR);
  const registry = (sid = SID) => join(env.CLAUDE_WT_STATE_DIR, sid + '.bell-mail.json');
  function member(id, movedTo) {
    writeFileSync(join(members, id + '.json'), JSON.stringify({ id, tool: 'codex', registeredAt: 123, pid: 42, movedTo }));
  }
  function journal(records) {
    writeFileSync(env.CCFZF_CODEX_SESSIONS_FILE, records.map((r) => JSON.stringify(r) + '\n').join(''));
  }
  const calls = join(home, 'calls.jsonl');
  writeFileSync(env.CODEX_BIN,
    `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nprocess.exit(${exit});\n`,
    { mode: 0o700 });
  member(SID);
  journal([{ id: SID }]);
  return {
    env, calls, registry, member, journal,
    tracker(name, port, windows = { [SID]: { pid: 42, title: 'same title' } }, generated = now(), extra = {}) {
      writeFileSync(join(env.CCFZF_WINDOWS_DIR, name + '.json'), JSON.stringify({
        host: name, generated, http: { host: '127.0.0.1', port }, windows, ...extra,
      }));
    },
    readQueue() {
      if (!existsSync(calls)) return [];
      return readFileSync(calls, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l));
    },
    deliver(letter = LETTER, extraEnv = {}, sid = SID) {
      return codex.deliver({ id: sid, tool: 'codex' }, renderLetter(letter), {
        env: { ...env, ...extraEnv }, letter,
      });
    },
    hook(request) {
      return new Promise((resolve, reject) => {
        const deadline = process.hrtime.bigint() + BigInt(BUDGET_MS) * 1_000_000n;
        const child = spawn(process.execPath, [helper.pathname, String(deadline)], {
          env, stdio: ['pipe', 'pipe', 'inherit'],
        });
        let output = '';
        child.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
        child.once('error', reject);
        child.once('close', (code) => {
          try { assert.equal(code, 0); resolve(JSON.parse(output)); } catch (e) { reject(e); }
        });
        child.stdin.end(JSON.stringify(request));
      });
    },
  };
}

export async function manager(t, reply = (_path, req) => ({ body: ack(req) })) {
  const m = await mockManager(reply);
  t.after(m.close);
  return m;
}

export async function gatedManager(t, handler) {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    res.end(JSON.stringify(await handler(body)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
}
