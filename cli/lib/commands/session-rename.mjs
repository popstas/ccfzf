import { updateCodexTitle } from '../codex-title.mjs';
import { renameCodexSession } from '../bus/adapters/codex-sessions.mjs';
import { inCodex } from '../codex-sessions.mjs';
import { inAgy, persistAgyTitle, updateAgyTitle } from '../agy-sessions.mjs';
import { busSessions } from '../bus-sessions.mjs';
import { busKinds, perAgent } from '../agents.mjs';
import { currentHead } from '../current-head.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { renameMember } from '../bus/members.mjs';
// claude-wt session rename: поставить в очередь новое имя живой сессии Claude Code;
// pending-title-hook.sh применит его на следующем промпте цели (хватит SendMessage).
//   session rename --session-id <uuid> --to <new name> [--settings <file>]
//   session rename --session-id <uuid> --cancel
// Вывод и коды — как у rename.mjs скилла session-rename: 0 — в очереди, 1 — ошибка.
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseLegacyArgs } from '../args.mjs';
import { exit, legacyPaths, liveAgents } from '../legacy.mjs';

// Хук ищем по имени файла: путь к скиллу в настройках бывает любым.
const HOOK = 'pending-title-hook';
const fail = (error, extra = {}) => exit(1, { ok: false, error, ...extra });

// Подключён ли хук хоть в одном файле настроек, который читает Claude Code? Без него очередь не читают.
function hookRegistered(p, args) {
  const files = [join(p.home, '.claude', 'settings.json'), join(p.home, '.claude', 'settings.local.json')];
  if (typeof args.settings === 'string') files.push(args.settings);
  return files.some((f) => { try { const t = readFileSync(f, 'utf8'); return t.includes(HOOK); } catch { return false; } });
}

// Переименование участника шины по агенту: где сохранить имя и как обновить заголовок окна.
const RENAME = perAgent({
  codex: {
    persist: (env, bus, id, to) => renameCodexSession(bus, id, to),
    title: (member, to) => updateCodexTitle(member, to),
    notChild: 'expected yourself or a live Codex child',
  },
  agy: {
    persist: (env, bus, id, to) => persistAgyTitle(env, id, to),
    title: (member, to, bus) => updateAgyTitle(member, to, { bus }),
    notChild: 'expected yourself or a live agy child',
  },
}, (r) => r.liveFrom === 'bus');
const CANCEL_REFUSED = perAgent({
  codex: 'Codex bus renames are immediate',
  agy: 'agy bus renames are immediate',
}, (r) => r.liveFrom === 'bus');

// Участник шины любого вида по id запуска или треда.
const findVendor = (p, env, id) => busKinds().flatMap((k) => busSessions(p, env, k))
  .find((s) => s.sessionId === id || s.agentId === id);

// Имя в шине меняется сразу: target - строка busSessions.
async function renameBus(kind, env, target, to) {
  const rename = RENAME[kind];
  const bus = openBus(env);
  let titleUpdated = false;
  const error = await renameMember(bus, kind, target.agentId, to, async (member) => {
    await rename.persist(env, bus, target.agentId, to);
    titleUpdated = await rename.title(member, to, bus);
  });
  if (error) fail(error);
  return {
    code: 0,
    out: {
      ok: true,
      sessionId: target.sessionId,
      agentId: target.agentId,
      name: to,
      scope: 'bus',
      persisted: true,
      titleUpdated,
    },
  };
}

export default async function sessionRename(argv, env) {
  const args = parseLegacyArgs(argv).flags;
  const p = legacyPaths(env);
  const dir = env.SESSION_RENAME_DIR || join(p.home, '.claude', 'hooks', 'state', 'session-rename');

  const id = args['session-id'];
  if (typeof id !== 'string') fail('usage: claude-wt session rename --session-id <uuid> --to <new name> | --cancel');
  if (inCodex(env) && args.cancel) fail(CANCEL_REFUSED.codex);
  if (inAgy(env) && args.cancel) fail(CANCEL_REFUSED.agy);
  const file = join(dir, id);

  if (args.cancel) { rmSync(file, { force: true }); return { code: 0, out: { ok: true, cancelled: true, sessionId: id } }; }

  const to = typeof args.to === 'string' ? args.to.trim() : '';
  if (!to || /[\x00-\x1f]/.test(to)) fail('--to <new name> is required, one line');

  // Вызывающий из шины: agy раньше codex (оболочка agy несёт и чужие id).
  let kind = null;
  if (inAgy(env)) kind = 'agy';
  else if (inCodex(env)) kind = 'codex';
  if (kind) {
    const me = await currentHead(env);
    const target = findVendor(p, env, id);
    if (!target || (target.agentId !== me.headId && target.child?.headId !== me.headId)) fail(RENAME[kind].notChild);
    return renameBus(target.kind, env, target, to);
  }

  const live = liveAgents(p, env);
  const target = live.find((s) => s.sessionId === id);
  if (!target) {
    // codex/agy-ребёнка среди сессий Claude нет: переименовать может только его head.
    let vendor;
    try { vendor = findVendor(p, env, id); } catch { /* шина не читается - как не найден */ }
    if (vendor) {
      const headId = env.CLAUDE_CODE_SESSION_ID;
      if (!headId || vendor.child?.headId !== headId) fail('expected a live child of this session');
      return renameBus(vendor.kind, env, vendor, to);
    }
    fail('session is not live', { sessionId: id });
  }
  const clash = live.find((s) => s.name === to && s.sessionId !== id);
  if (clash) fail('name is taken by another live session', { name: to, takenBy: clash.sessionId });

  // Без хука имя пролежало бы в очереди и сработало много позже, когда хук кто-то подключит.
  if (!hookRegistered(p, args)) {
    fail('pending-title-hook.sh is not registered in settings (hooks.UserPromptSubmit): nothing queued', {
      hookRegistered: false,
      sessionId: id,
    });
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, `${to}\n`, { mode: 0o600 });
  return {
    code: 0,
    out: {
      ok: true,
      queued: true,
      sessionId: id,
      from: target.name,
      to,
      hookRegistered: true,
      next: `SendMessage to "${target.name}" (any short message), then session-find --session-id ${id}`,
    },
  };
}
