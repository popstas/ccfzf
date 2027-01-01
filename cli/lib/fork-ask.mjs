// Фоновый форк сессии Claude Code (`claude -p --resume --fork-session`) с одним вопросом: session clarify и
// session rewrite-message.
// Форк идёт в кеш промпта исходной сессии: та же модель и effort, те же инструменты. --tools, --disallowedTools
// и permissions.deny меняют запрос и сбивают кеш, поэтому инструменты запрещает хук PreToolUse.
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { exit, legacyPaths } from './legacy.mjs';
import { runGroup } from './run-group.mjs';
import { hasAgyHistory, hasCodexHistory, transcriptDir } from './commands/session-end.mjs';

const TIMEOUT_MS = 120000;
const CHUNK = 256 * 1024;

const settings = (reason) => {
  const deny = JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  });
  return JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `printf '%s' '${deny}'` }] }] } });
};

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
  const dir = transcriptDir(home, sid);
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

// Ответ форка: {res, ms}, res - итог `--output-format json` с непустым или пустым res.result. Отказы выходят
// сами: unknown-session, unsupported-agent, failed - 1; timeout - 3. command - имя для человека, denyReason -
// что хук отвечает форку на вызов инструмента.
export async function forkAsk(env, sessionId, { command, input, denyReason }) {
  const p = legacyPaths(env);
  const facts = sessionFacts(p.home, sessionId);
  if (!facts) {
    const sid = sessionId.toLowerCase();
    if (hasCodexHistory(env, sid) || hasAgyHistory(env, sid)) no(1, 'unsupported-agent', `${command} works with Claude Code sessions only`);
    no(1, 'unknown-session', 'no transcript for this session');
  }
  const { model, effort, cwd } = facts;
  if (!model) no(1, 'failed', 'the session has no answer yet: model unknown');
  if (!cwd || !existsSync(cwd)) no(1, 'failed', `session directory is gone: ${cwd}`);

  const childEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('CLAUDE')));
  childEnv.CLAUDE_WT_CLARIFY = '1'; // хуки на форке молчат (docs/hooks.md)
  const t0 = Date.now();
  const r = await runGroup(p.claudeBin, [
    '-p', '--resume', sessionId, '--fork-session', '--no-session-persistence', '--model', model,
    ...(effort ? ['--effort', effort] : []), '--max-turns', '3', '--output-format', 'json', '--settings', settings(denyReason),
  ], {
    cwd, env: childEnv, input, watchCaller: true,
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
    const why = r.stopped ?? r.spawnError?.message ?? (res?.result || res?.subtype
      || r.stderr.trim().split('\n').pop() || `claude exited with ${r.code}`);
    no(1, 'failed', String(why).slice(0, 500));
  }
  return { res, ms };
}

// Поля ответа о расходе, общие обеим командам.
export const usageOf = (res, ms) => ({
  costUsd: res.total_cost_usd ?? null,
  cacheRead: res.usage?.cache_read_input_tokens ?? null,
  cacheWrite: res.usage?.cache_creation_input_tokens ?? null,
  ms,
});
