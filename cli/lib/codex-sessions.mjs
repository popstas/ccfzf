import { join } from 'node:path';
import { jsonFiles, readJson } from './sources.mjs';
import { openBus } from './bus/adapters/index.mjs';
import { chainEndIn, listMembers, visibleName } from './bus/members.mjs';
import { processState } from './bus/proc.mjs';

export const inCodex = env => Boolean(env.CODEX_THREAD_ID || env.CLAUDE_WT_AGENT === 'codex');

export function codexSessions(p, env) {
  const bus = openBus(env);
  const members = listMembers(bus);
  const byId = new Map(members.map(m => [m.id, m]));
  const children = new Map();
  for (const file of jsonFiles(p.childrenDir)) {
    const child = readJson(join(p.childrenDir, file));
    if (child?.agent !== 'codex' || !child.agentId || file !== child.sessionId + '.json') continue;
    const m = chainEndIn(bus, members, byId.get(child.agentId));
    if (m?.tool === 'codex') children.set(m.id, child);
  }
  return members.filter(m => m.tool === 'codex' && !m.movedTo && processState(m, bus.procOf) === 'alive')
    .map(m => ({
      agentId: m.id, sessionId: children.get(m.id)?.sessionId ?? m.id, child: children.get(m.id),
      name: visibleName(bus, m), cwd: m.cwd, pid: m.pid, kind: 'codex', status: 'alive',
    }));
}
