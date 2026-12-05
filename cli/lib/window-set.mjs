// Общее у window icon|badge и window taskbar: настройку окна сохраняет менеджер каждой машины окон сессии
// и отвечает, встала ли она (`applied`, `reason`).
import { EXIT } from './out.mjs';
import { manager } from './act.mjs';
import { post, answer, timeoutMs } from './manager.mjs';
import { windowHosts, worst } from './hosts.mjs';

// Одна машина: POST route с body; key - поле настройки в ответе менеджера.
export async function setOnHost({
  route, key, body, host, trackers, opts, env,
}) {
  const mg = manager(host, trackers, opts);
  if (mg.fail) return { host, ...mg.fail };
  const { url } = mg.m;
  const r = await post(url, route, body, { timeoutMs: timeoutMs(env) });
  const res = answer(r);
  const out = { host: mg.m.host ?? host, url };
  if (res.code !== EXIT.OK) {
    const error = r.status === 404 && !res.body?.reason ? `manager has no ${route} (old manager?)` : res.error;
    return { ...out, code: res.code, error };
  }
  const b = res.body;
  return {
    ...out,
    code: EXIT.OK,
    [key]: typeof b[key] === 'string' ? b[key] : null,
    applied: b.applied === true,
    ...(b.applied === true ? {} : { reason: b.reason || 'not applied' }),
  };
}

// Цели - машины всех окон сессии, а с --machine/--url - названная. Каждая машина - своя попытка
// one(host, trackers), независимо от исхода соседних. Готовый ответ об ошибке - {fail}, иначе {out, results}:
// текст успеха у каждой команды свой.
export async function setOnHosts({
  ctx, s, base, opts, one,
}) {
  const trackers = ctx.trackers();
  const hosts = opts.url !== undefined || opts.machine !== undefined
    ? [opts.machine ?? s.window?.host ?? null]
    : windowHosts(ctx.pic.state, s.id);
  if (!hosts.length) return { fail: { ...base, code: EXIT.NOT_FOUND, error: 'no window' } };

  const results = [];
  for (const host of hosts) results.push(await one(host, trackers));

  const code = worst(results.map((r) => r.code));
  const out = { ...base, code, results };
  const failed = results.filter((r) => r.code !== EXIT.OK);
  if (failed.length) {
    const why = failed.map((r) => `${r.host ?? '?'}: ${r.error}`).join('; ');
    return { fail: { ...out, error: results.length > 1 ? why : failed[0].error } };
  }
  return { out, results };
}

// Машины, где заданное сохранено, но ещё не встало: «host: причина; ...», или null, если встало везде.
export function notApplied(results) {
  const pending = results.filter((r) => !r.applied);
  return pending.length ? pending.map((r) => `${r.host}: ${r.reason}`).join('; ') : null;
}
