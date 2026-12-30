// claude-wt mark important: «итог этого хода — значимый». Пишет `<id>.mark.json`
// своей сессии; на stop хук (answers.py / agy-progress.py / codex-choices.py)
// кладёт текст хода в историю ответов (`<id>.answers.json`) и пометку стирает.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT } from '../out.mjs';
import { paths, UUID } from '../sources.mjs';
import { NO_CALLER } from '../act.mjs';
import { AGENTS, agentOfEnv, perAgent } from '../agents.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { currentMember } from '../bus/members.mjs';

const RESOLVE_ID = perAgent({
  claude: (env) => {
    const raw = env[AGENTS.claude.envId] ?? '';
    return UUID.test(raw) ? { id: raw } : { error: NO_CALLER };
  },
  agy: (env) => {
    const raw = env[AGENTS.agy.envId] ?? '';
    if (!UUID.test(raw)) return { error: `${AGENTS.agy.envId} missing: mark important needs a valid conversation id` };
    const id = raw.toLowerCase();
    const rootId = env.ANTIGRAVITY_ROOT_CONVERSATION_ID?.trim();
    if (rootId && rootId.toLowerCase() !== id) return { error: 'subagent cannot mark important' };
    return { id };
  },
  codex: (env) => {
    const raw = env[AGENTS.codex.envId] ?? '';
    if (!UUID.test(raw)) return { error: `${AGENTS.codex.envId} missing: mark important needs a valid thread id` };
    let id = raw;
    try {
      const m = currentMember(openBus(env), raw);
      if (m?.tool === AGENTS.codex.key && m.id) id = m.id;
    } catch { /* шина недоступна — помечаем исходный id */ }
    return { id };
  },
});

export async function important(args, _opts, env = process.env) {
  const refuse = (error) => ({ code: EXIT.REFUSED, error });
  const kind = agentOfEnv(env);
  if (!kind) return refuse(NO_CALLER);
  if (kind.key === 'unknown') return refuse(`unknown agent: ${kind.word}`);
  const resolved = RESOLVE_ID[kind.key](env);
  if (resolved.error) return refuse(resolved.error);
  if (args.length) return refuse('mark important takes no arguments: it marks your own session');
  const { id } = resolved;
  const { stateDir } = paths(env);
  const file = join(stateDir, `${id}.mark.json`);
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(`${file}.${process.pid}.tmp`, `${JSON.stringify({ at: Math.floor(Date.now() / 1000) })}\n`);
    renameSync(`${file}.${process.pid}.tmp`, file);
  } catch (e) {
    return refuse(`cannot write ${file}: ${e.message}`);
  }
  return { code: EXIT.OK, ok: true, sessionId: id, ...(kind.wire && { agent: kind.key }) };
}
