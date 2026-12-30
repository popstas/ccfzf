// «Свои» сессии: вызывающая (agy > codex > claude, с учётом CLAUDE_WT_AGENT) и все её потомки
// по записям ~/.ccfzf/children. Обход — в lineage.mjs.
import { AGENTS, agentOfEnv } from './agents.mjs';
import { descendants } from './lineage.mjs';

const rawIdOf = (env, agent) => {
  if (!agent?.envId) return null;
  const raw = env[agent.envId];
  if (!raw) return null;
  return agent.key === AGENTS.agy.key ? raw.toLowerCase() : raw;
};

export function callerSessionId(env = process.env) {
  if (!env) return null;
  const agent = agentOfEnv(env);
  if (agent?.envId) return rawIdOf(env, agent);
  if (agent?.key === AGENTS.unknown.key) {
    for (const a of [AGENTS.agy, AGENTS.codex, AGENTS.claude]) {
      const id = rawIdOf(env, a);
      if (id) return id;
    }
  }
  return null;
}

export function ownSet(callerId, childrenDir, children) {
  if (!callerId) return new Set();
  return new Set([callerId, ...descendants(callerId, childrenDir, children)]);
}
