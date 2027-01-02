// claude-wt neighbors: соседи этой сессии. С --hook - записка для head: полный список, дальше только
// изменения против снимка ~/.ccfzf/neighbors/<sessionId>.json. Хук при любой ошибке молчит с кодом 0.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { agentOfEnv } from '../agents.mjs';
import { EXIT } from '../out.mjs';
import { buildNeighbors, diffNeighbors, render, renderDiff } from '../neighbors.mjs';
import { OWN_CCFZF, paths, readChildren, readJson, UUID } from '../sources.mjs';

// Без CCFZF_SHOW_HIDDEN: скрытые служебные сессии не соседи, и так отвечает служба состояния, а не полный расчёт.
function collect(env, selfId) {
  let state;
  try {
    state = JSON.parse(execFileSync(env.CCFZF_BIN || OWN_CCFZF, ['--state'], {
      env, encoding: 'utf8', timeout: 8000, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    }));
  } catch (e) {
    throw new Error(`ccfzf --state failed: ${e.message}`);
  }
  if (!Array.isArray(state.sessions)) throw new Error('ccfzf --state failed: no sessions');
  return buildNeighbors({ sessions: state.sessions, children: readChildren(paths(env).childrenDir), selfId, home: env.HOME || homedir() });
}

// Записка - только сессии с меткой head; субагенту ничего.
function hook(env) {
  let quiet = agentOfEnv(env)?.hookQuietStdout ?? '';
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    if (!input || typeof input !== 'object') return quiet;
    const isAgy = Object.hasOwn(input, 'hookEventName') || Object.hasOwn(input, 'conversationId');
    if (isAgy) quiet = '{}';
    const rawId = isAgy ? (input.conversationId || env.ANTIGRAVITY_CONVERSATION_ID) : input.session_id;
    const id = typeof rawId === 'string' ? rawId : '';
    const event = isAgy ? input.hookEventName : input.hook_event_name;
    const subagent = isAgy
      ? Boolean(env.ANTIGRAVITY_ROOT_CONVERSATION_ID && env.ANTIGRAVITY_ROOT_CONVERSATION_ID.toLowerCase() !== id.toLowerCase())
      : Boolean(input.agent_id);
    if (!UUID.test(id) || subagent) return quiet;
    const dir = join(env.HOME || homedir(), '.ccfzf', 'neighbors');
    const file = join(dir, `${id}.json`);
    // Начало, /clear, resume и compact: список из контекста пропал, следующий придёт полным.
    if (event === 'SessionStart') { rmSync(file, { force: true }); return quiet; }
    if (isAgy ? event !== 'PreInvocation' : (event !== 'UserPromptSubmit' && event !== 'PostToolUse')) return quiet;
    if (readJson(join(paths(env).headsDir, `${id}.json`))?.sessionId !== id) return quiet;
    const rows = collect(env, id);
    const prev = readJson(file)?.rows;
    const text = Array.isArray(prev) ? renderDiff(diffNeighbors(prev, rows)) : (rows.length ? render(rows) : '');
    mkdirSync(dir, { recursive: true });
    const tmp = join(dir, `.${id}.${process.pid}.tmp`);
    writeFileSync(tmp, `${JSON.stringify({ at: Math.floor(Date.now() / 1000), rows })}\n`);
    renameSync(tmp, file);
    if (!text) return quiet;
    return isAgy
      ? JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] })
      : JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
  } catch {
    return quiet;
  }
}

export default async function neighbors(args, opts, env) {
  if (opts.hook) {
    return { code: EXIT.OK, text: hook(env) };
  }
  if (args.length) return { code: EXIT.REFUSED, error: `neighbors takes no arguments: ${args.join(' ')}` };
  // Своя сессия - по переменной своего агента: id Claude протекает в окружение codex и agy.
  const self = env[agentOfEnv(env)?.envId]?.toLowerCase() ?? null;
  const rows = collect(env, self);
  return { code: EXIT.OK, rows, text: render(rows) };
}
