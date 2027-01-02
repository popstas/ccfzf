// Мир тестов `telegram send` и `telegram resolve`. Вместо telegram-assistant - скрипт, который пишет argv и stdin
// в файл и отвечает тем, что велел тест. Настоящая команда недостижима: в PATH нет ~/.local/bin, и задана
// TELEGRAM_ASSISTANT_BIN. Чаты и тексты выдуманы.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { legacyWorld } from './legacy-world.mjs';
import { CLI } from './helpers.mjs';

export const CHAT = -1001234567890;
export const TITLE = 'Анна Тестова';

// План вызова - по второму слову argv (send, lookup, …). Список - ответы по очереди, последний повторяется.
const FAKE = `#!${process.execPath}
const fs = require('node:fs');
const argv = process.argv.slice(2);
let marked = false;
try { marked = fs.readdirSync(process.env.FAKE_STATE).some((n) => n.endsWith('.tgsending')); } catch {}
const log = process.env.FAKE_TG_LOG;
const before = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const nth = before.filter((c) => c.argv[1] === argv[1]).length;
const stdin = argv[1] === 'lookup' ? fs.readFileSync(0, 'utf8') : '';
fs.appendFileSync(log, JSON.stringify({ argv, stdin, cwd: process.cwd(), marked }) + '\\n');
let plan = JSON.parse(process.env.FAKE_TG)[argv[1]] ?? { code: 99, stderr: 'unplanned call' };
if (Array.isArray(plan)) plan = plan[Math.min(nth, plan.length - 1)];
if (plan.write) fs.writeFileSync(...plan.write);
if (plan.breakMark) {
  for (const n of fs.readdirSync(process.env.FAKE_STATE).filter((x) => x.endsWith('.tgsending'))) {
    const file = process.env.FAKE_STATE + '/' + n;
    fs.rmSync(file);
    fs.mkdirSync(file);
  }
}
if (plan.hang) {
  fs.writeFileSync(log + '.pid', String(process.pid));
  setTimeout(() => {}, 30000);
} else {
  if (plan.stderr) process.stderr.write(plan.stderr + '\\n');
  if (plan.stdout !== undefined) process.stdout.write((typeof plan.stdout === 'string' ? plan.stdout : JSON.stringify(plan.stdout)) + '\\n');
  process.exitCode = plan.code ?? 0;
}
`;

export function telegramWorld() {
  const e = legacyWorld();
  const sid = randomUUID();
  const log = join(e.home, 'calls.jsonl');
  const bin = join(e.home, 'bin', 'telegram-assistant');
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  const env = {
    ...e.env,
    PATH: `${join(e.home, 'bin')}:/usr/bin:/bin`,
    TELEGRAM_ASSISTANT_BIN: bin,
    CLAUDE_WT_TELEGRAM_DIR: join(e.home, 'tg'),
    FAKE_TG_LOG: log,
    FAKE_STATE: join(e.home, '.claude', 'claude-wt'),
  };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_PID;

  const plan = (p) => { env.FAKE_TG = JSON.stringify(p); };
  plan({});
  const connect = ({ sub = {}, state = {}, id = sid } = {}) => {
    e.write(`tg/subs/${id}.json`, {
      v: 1, sessionId: id, chat: '@anna_test', topic: null, requestId: 'r1', ...sub,
    });
    e.write(`tg/state/${id}.json`, {
      v: 1, requestId: 'r1', ok: true, chatId: CHAT, title: TITLE, topic: null, ...state,
    });
  };
  // Команда `claude-wt telegram <sub> --session-id <sid>`; input - объект, строка или байты stdin.
  const run = (command, input, { args = [], vars = {}, session = sid } = {}) => new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, 'telegram', command, '--session-id', session, ...args], { env: { ...env, ...vars } });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    c.stdin.end(typeof input === 'string' || Buffer.isBuffer(input) ? input : JSON.stringify(input));
    c.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* не JSON */ }
      resolve({ code, stdout, stderr, json });
    });
  });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return {
    e, sid, env, log, plan, connect, run, calls,
  };
}
