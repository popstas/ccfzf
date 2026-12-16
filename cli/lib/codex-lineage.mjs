import { chainEnd } from './bus/members.mjs';

// Текущий id того же треда после /clear. Сломанная цепочка не даёт нового id.
export function codexThreadIds(bus, members) {
  const byId = new Map(members.filter((m) => m.tool === 'codex').map((m) => [m.id, m]));
  return (id) => {
    const member = byId.get(id);
    if (member?.movedTo == null) return id;
    return chainEnd(bus, member, (next) => byId.get(next))?.id ?? null;
  };
}
