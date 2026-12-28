// Цель команды, меняющей запись своей сессии (wait, steps): вызывающая по
// умолчанию, иначе она же или её потомок. У Codex — после проверки по шине.
import { EXIT } from './out.mjs';
import { paths, readChildren } from './sources.mjs';
import { NO_CALLER, callerSessionId, ownTarget } from './act.mjs';
import { openBus } from './bus/adapters/index.mjs';
import { asSelf, SESSION_CHANGED, whoAmI } from './bus/identity.mjs';
import { listMembers } from './bus/members.mjs';
import { codexThreadIds } from './codex-lineage.mjs';
import { agentOf, inCodex } from './agents.mjs';
import { currentHead } from './current-head.mjs';
import { LegacyExit } from './legacy.mjs';
import { ownSet } from './own.mjs';
import { picture } from './commands/tree.mjs';

export const refuse = (error) => ({ code: EXIT.REFUSED, error });

// После /clear запись ребёнка может хранить старый id и своего, и родительского треда.
function codexOwn(callerId, childrenDir, children, currentId) {
  const lineage = children.map((child) => ({
    ...child,
    headId: currentId(child.headId),
    agentId: agentOf(child.agent).followsMovedTo ? currentId(child.agentId) : child.agentId,
  }));
  return ownSet(callerId, childrenDir, lineage);
}

function sameTarget(before, after) {
  if (!before || !after) return before === after;
  return before.tool === after.tool && before.pid === after.pid
    && before.pidStarted === after.pidStarted && before.boot === after.boot;
}

export async function withTarget(args, env = process.env, run) {
  const selector = args[0];
  if (!env || !inCodex(env)) {
    const callerId = callerSessionId(env);
    if (!callerId) return refuse(NO_CALLER);
    if (!selector) return run(callerId, callerId);
    const t = ownTarget(selector, picture(env));
    return t.fail ?? run(t.session.id, callerId);
  }

  let head;
  try {
    head = await currentHead(env);
  } catch (e) {
    if (!(e instanceof LegacyExit)) throw e;
    return { code: e.code, error: e.out.error };
  }
  const bus = openBus(env);
  const who = whoAmI(bus);
  if (who.error) return refuse(who.error);
  if (who.tool !== head.tool || who.id !== head.headId) return refuse('the calling process does not match CODEX_THREAD_ID');

  let targetId = who.id;
  let targetMember;
  const { childrenDir } = paths(env);
  if (selector) {
    // state и поиск по имени могут ждать внешние процессы. Под members остаётся
    // только проверка уже выбранного id и операция с файлом ожидания.
    const pic = picture(env, { callerId: who.id });
    const members = listMembers(bus);
    const own = codexOwn(who.id, childrenDir, pic.children, codexThreadIds(bus, members));
    const sessions = pic.sessions.map((s) => ({ ...s, own: own.has(s.id) }));
    const t = ownTarget(selector, { ...pic, own, sessions });
    if (t.fail) return t.fail;
    targetId = t.session.id;
    targetMember = members.find((m) => m.id === targetId);
  }

  const result = await asSelf(bus, who, ({ id }) => {
    // asSelf превращает исключения в текст отказа. Ошибку самой команды
    // передаём наружу, чтобы после освобождения блокировки бросить её как есть.
    try {
      if (selector) {
        const members = listMembers(bus);
        const currentId = codexThreadIds(bus, members);
        const currentMember = members.find((m) => m.id === targetId);
        const own = codexOwn(id, childrenDir, readChildren(childrenDir), currentId);
        if (currentId(targetId) !== targetId || !sameTarget(targetMember, currentMember) || !own.has(targetId)) {
          return { out: refuse(SESSION_CHANGED) };
        }
      }
      return { out: run(targetId, id) };
    } catch (cause) {
      return { cause };
    }
  });
  if (result.error !== undefined) return refuse(result.error || 'cannot validate the Codex caller');
  if ('cause' in result.value) throw result.value.cause;
  return result.value.out;
}
