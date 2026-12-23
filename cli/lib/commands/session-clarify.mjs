// claude-wt session clarify --session-id <uuid>: человек отвечает на вопрос сессии и не понимает его - фоновый форк
// этой сессии (`claude -p --resume --fork-session`) поясняет. Зовёт пикер по ssh, клавиша `?` в кадре ответов.
// Вход - JSON в stdin: {n, question, options:[{letter,text}], ask, earlier:[{ask,text}]}. Ответ - одна строка:
// {ok:true, text, costUsd, cacheRead, cacheWrite, ms} - 0; {ok:false, error, why} - 1, error: usage, unknown-session,
// unsupported-agent, failed, empty; timeout - 3.
// Форк идёт в кеш промпта исходной сессии: та же модель и effort, те же инструменты. --tools, --disallowedTools
// и permissions.deny меняют запрос и сбивают кеш, поэтому инструменты запрещает хук PreToolUse.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { UUID } from '../sources.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { exit, legacyPaths } from '../legacy.mjs';
import { readCapped } from './msg-hook.mjs';
import { hasAgyHistory, hasCodexHistory } from './session-end.mjs';

const TIMEOUT_MS = 120000;
const TEXT_MAX = 8 * 1024;
const CHUNK = 256 * 1024;

const DENY = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'clarification only, answer with text',
  },
});
const SETTINGS = JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `printf '%s' '${DENY}'` }] }] } });

const no = (code, error, why) => exit(code, { ok: false, error, why });

function records(fd, from, len) {
  const buf = Buffer.alloc(len);
  readSync(fd, buf, 0, len, from);
  return buf.toString('utf8').split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

// Модель, effort и cwd сессии по её транскрипту; null - транскрипта нет. cwd - тот, чей каталог проекта держит
// файл: `claude --resume` ищет транскрипт по нему, а сессия могла уйти по cd. Файл читается с хвоста кусками.
function sessionFacts(home, sid) {
  const root = join(home, '.claude', 'projects');
  let dirs = [];
  try { dirs = readdirSync(root); } catch { /* проектов нет */ }
  const dir = dirs.find((d) => existsSync(join(root, d, `${sid}.jsonl`)));
  if (!dir) return null;
  const inDir = (r) => typeof r.cwd === 'string' && r.cwd.replace(/[^a-zA-Z0-9]/g, '-') === dir;
  const fd = openSync(join(root, dir, `${sid}.jsonl`), 'r');
  try {
    const size = fstatSync(fd).size;
    for (let chunk = CHUNK; ; chunk *= 4) {
      const len = Math.min(chunk, size);
      const tail = records(fd, size - len, len).reverse();
      const last = tail.find((r) => r.type === 'assistant' && !r.isSidechain && r.message?.model && r.message.model !== '<synthetic>');
      if (!last) { if (len === size) return {}; continue; }
      const at = tail.find(inDir) ?? records(fd, 0, Math.min(CHUNK, size)).find(inDir) ?? last;
      return { model: last.message.model, effort: last.effort, cwd: at.cwd };
    }
  } finally { closeSync(fd); }
}

function prompt({ n, question, options = [], ask, earlier = [] }) {
  const more = 'объясни подробнее';
  return [
    `Ты форк сессии. Тебя запустили только затем, чтобы пояснить вопрос ${n ?? ''} человеку, который сейчас на него отвечает. Переписки этой сессии он не видел.`,
    `Вопрос ${n ?? ''}:\n${question}`,
    options.length && `Варианты:\n${options.map((o) => `${o.letter}) ${o.text}`).join('\n')}`,
    earlier.length && `Прошлые уточнения:\n${earlier.map((x) => `- Спросил: ${x.ask || more}\n  Ответ: ${x.text}`).join('\n')}`,
    `Что ему неясно: ${ask || more}`,
    'Объясни ему контекст и чем отличаются варианты для него, на языке вопроса, обычно 3-8 предложений. Имена, номера и термины расшифруй. Не хватает фактов - скажи, каких. Инструменты не вызывай, работу не продолжай, новых нумерованных вопросов не задавай.',
  ].filter(Boolean).join('\n\n');
}

// Запуск в своей группе процессов: по таймауту, по сигналу и когда вызывающий умер (оборвался ssh без pty -
// сигнала нет, только смена ppid) убивается вся группа, с MCP-серверами форка.
function runFork(bin, args, { cwd, env, input, timeoutMs }) {
  return new Promise((done) => {
    const out = [];
    const err = [];
    let stopped = null;
    let spawnError = null;
    const child = spawn(bin, args, { cwd, env, detached: true, stdio: 'pipe' });
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* группы уже нет */ } };
    const stop = (reason) => {
      stopped ??= reason;
      kill();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const parent = process.ppid;
    const deadline = setTimeout(() => stop('timeout'), timeoutMs);
    const orphan = setInterval(() => { if (process.ppid !== parent) stop('the caller is gone'); }, 500);
    const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const onSignal = (sig) => stop(`interrupted by ${sig}`);
    for (const s of SIGNALS) process.on(s, onSignal);
    child.on('error', (e) => { spawnError = e.message; });
    child.on('exit', kill); // то, что форк оставил за собой, держало бы его stdout
    child.on('close', (code) => {
      clearTimeout(deadline);
      clearInterval(orphan);
      for (const s of SIGNALS) process.off(s, onSignal);
      done({ code, stopped, spawnError, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.stdin.on('error', () => { /* форк умер, не дочитав: причина придёт из close */ });
    child.stdin.end(input);
  });
}

// Не длиннее TEXT_MAX байт, без разрезанной буквы.
function clip(text) {
  const b = Buffer.from(text);
  return b.length <= TEXT_MAX ? text : `${b.subarray(0, TEXT_MAX - 3).toString('utf8').replace(/\uFFFD+$/, '')}…`;
}

function readBody() {
  try {
    const body = JSON.parse(readCapped(0, 1024 * 1024).toString('utf8'));
    const list = (v) => v === undefined || (Array.isArray(v) && v.every((x) => x && typeof x === 'object'));
    if (typeof body?.question === 'string' && body.question.trim() && list(body.options) && list(body.earlier)) return body;
  } catch { /* не JSON */ }
  return null;
}

export default async function sessionClarify(argv, env) {
  const sessionId = parseLegacyArgs(argv).flags['session-id'];
  const usage = 'usage: claude-wt session clarify --session-id <uuid>, stdin: {"n","question","options","ask","earlier"}';
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) no(1, 'usage', usage);
  const body = readBody();
  if (!body) no(1, 'usage', usage);
  const p = legacyPaths(env);

  const facts = sessionFacts(p.home, sessionId);
  if (!facts) {
    const sid = sessionId.toLowerCase();
    if (hasCodexHistory(env, sid) || hasAgyHistory(env, sid)) no(1, 'unsupported-agent', 'clarify works with Claude Code sessions only');
    no(1, 'unknown-session', 'no transcript for this session');
  }
  const { model, effort, cwd } = facts;
  if (!model) no(1, 'failed', 'the session has no answer yet: model unknown');
  if (!cwd || !existsSync(cwd)) no(1, 'failed', `session directory is gone: ${cwd}`);

  const childEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('CLAUDE')));
  childEnv.CLAUDE_WT_CLARIFY = '1'; // хуки на форке молчат (docs/hooks.md)
  const t0 = Date.now();
  const r = await runFork(p.claudeBin, [
    '-p', '--resume', sessionId, '--fork-session', '--no-session-persistence', '--model', model,
    ...(effort ? ['--effort', effort] : []), '--max-turns', '3', '--output-format', 'json', '--settings', SETTINGS,
  ], {
    cwd, env: childEnv, input: prompt(body),
    timeoutMs: Number(env.SESSION_CLARIFY_TIMEOUT_MS) || TIMEOUT_MS, // shortcut: подмена только для тестов
  });
  const ms = Date.now() - t0;
  if (r.stopped === 'timeout') no(3, 'timeout', `no answer in ${Math.round(ms / 1000)} s`);

  let res = null;
  try {
    const parsed = JSON.parse(r.stdout);
    res = Array.isArray(parsed) ? parsed.find((x) => x.type === 'result') : parsed;
  } catch { /* не JSON - failed ниже */ }
  if (r.stopped || r.spawnError || res?.subtype !== 'success' || res.is_error) {
    const why = r.stopped ?? r.spawnError ?? (res?.result || res?.subtype
      || r.stderr.trim().split('\n').pop() || `claude exited with ${r.code}`);
    no(1, 'failed', String(why).slice(0, 500));
  }
  const text = typeof res.result === 'string' ? res.result.trim() : '';
  if (!text) no(1, 'empty', 'claude answered with no text');
  exit(0, {
    ok: true, text: clip(text), costUsd: res.total_cost_usd ?? null,
    cacheRead: res.usage?.cache_read_input_tokens ?? null, cacheWrite: res.usage?.cache_creation_input_tokens ?? null, ms,
  });
}
