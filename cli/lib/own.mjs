// «Свои» сессии: вызывающая (CLAUDE_CODE_SESSION_ID или ANTIGRAVITY_CONVERSATION_ID) и все её потомки
// по записям ~/.ccfzf/children. Обход — в lineage.mjs.
import { descendants } from './lineage.mjs';

export function callerSessionId(env = process.env) {
  return env?.CLAUDE_CODE_SESSION_ID || env?.ANTIGRAVITY_CONVERSATION_ID?.toLowerCase() || null;
}

export function ownSet(callerId, childrenDir, children) {
  if (!callerId) return new Set();
  return new Set([callerId, ...descendants(callerId, childrenDir, children)]);
}
