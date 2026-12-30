// Пометка «your head» в письме шины. Решают id из записи ребёнка (~/.ccfzf/children), а не имя: имя подделать
// можно. Вне cli/lib/bus: здесь нужны цепочки тредов и поле agent записи.
import { join } from 'node:path';
import { agentOf } from './agents.mjs';
import { codexThreadIds } from './codex-lineage.mjs';
import { listMembers } from './bus/members.mjs';
import { renderLetter } from './bus/render.mjs';
import { jsonFiles, paths, readJson } from './sources.mjs';

// Head ли отправитель для участника memberId: (fromId) => bool. Записи детей и участники читаются здесь, один раз.
// Битая запись и запись не под своим именем (<sessionId>.json) не в счёт.
export function headCheck(bus, memberId) {
  let cur = (id) => id;
  try { cur = codexThreadIds(bus, listMembers(bus)); } catch { /* шина стоит: без цепочек movedTo */ }
  const me = cur(memberId);
  const dir = paths(bus.env).childrenDir;
  const heads = new Set();
  for (const file of jsonFiles(dir)) {
    const child = readJson(join(dir, file));
    if (!child?.headId || file !== `${child.sessionId}.json`) continue;
    const agentId = agentOf(child.agent).followsMovedTo ? cur(child.agentId) : child.agentId;
    if (child.sessionId === memberId || (agentId && agentId === me)) heads.add(cur(child.headId));
  }
  heads.delete(null); // оборванная цепочка ни с кем не совпадает
  return (fromId) => Boolean(fromId) && heads.has(cur(fromId));
}

// Письма пачки так, как их увидит участник memberId: (letter) => текст. Читает только на первом письме участника.
export function renderFor(bus, memberId) {
  let isHead;
  return (letter) => renderLetter(letter, {
    fromHead: letter.notice !== true && (isHead ??= headCheck(bus, memberId))(letter.from?.id),
  });
}
