import { AGENTS } from './agents.mjs';
import { busSessions } from './bus-sessions.mjs';

export const inCodex = env => Boolean(env[AGENTS.codex.envId] || env.CLAUDE_WT_AGENT === AGENTS.codex.key);

export const codexSessions = (p, env) => busSessions(p, env, 'codex');
