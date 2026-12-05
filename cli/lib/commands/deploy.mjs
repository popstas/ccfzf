// claude-wt deploy claim|release|check|status: захват цели выкатки (ADR 0002).
// Ветку выкатывают на живую рабочую копию и держат там до проверки и мержа; пока
// захват держит одна живая сессия, другая туда не выкатывает и получает отказ с
// именем держателя. Состояние — ~/.ccfzf/deploy/<цель>.json на pc-virt (CCFZF_DEPLOY_DIR).
//
// Захват — {target, sessionId, name, branch, pr, since, updated}. Без сессии (Стас
// из терминала) держатель `manual`: живой всегда, снимает его только release --force.
// Живость — `claude agents --json`, как у session find/close; не ответил — живой
// (лучше отказать, чем затереть). Захват потомка (по записям children) предок берёт
// без --force: ветку выкатывает исполнитель, а мерж и выкатку master делает coord.
//
// Чтение-решение-запись — под flock на цель (withLock шины: снимается и смертью
// процесса), запись — temp + rename, поэтому читатели без блокировки (status, check
// после решения) полу-записи не видят. Из двух одновременных claim выигрывает один.
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { EXIT } from '../out.mjs';
import { paths, readJson } from '../sources.mjs';
import { liveAgents } from '../legacy.mjs';
import { descendants } from '../lineage.mjs';
import { withLock } from '../bus/store.mjs';

// Цели: <машина>:<репо>. Пути — из скриптов выкатки (deploy-pc.sh, deploy-win.sh, deploy-mac.sh).
export const TARGETS = {
  'pc-virt:ccfzf': { host: null, os: 'local', path: '~/projects/shell/ccfzf' },
  'nb:windows11-manager': { host: 'nb.popstas.pro', os: 'win', path: 'C:\\projects\\js\\windows11-manager' },
  'nb:ccfzf-picker': { host: 'nb.popstas.pro', os: 'win', path: 'C:\\projects\\js\\ccfzf-picker' },
  'mac:ccfzf-picker': { host: 'mac.popstas.pro', os: 'posix', path: '~/projects/ccfzf-picker' },
  'mac:macos-windows-manager': { host: 'mac.popstas.pro', os: 'posix', path: '~/projects/js/macos-windows-manager' },
};
export const MANUAL = 'manual';
const SSH_TIMEOUT_MS = 15000;

const dirOf = (env) => env.CCFZF_DEPLOY_DIR || join(env.HOME || homedir(), '.ccfzf', 'deploy');
const fileOf = (env, target) => join(dirOf(env), `${target}.json`);
const lockName = (target) => `deploy-${target.replace(/:/g, '.')}`;
const readClaim = (env, target) => {
  const o = readJson(fileOf(env, target));
  return o && typeof o === 'object' && typeof o.sessionId === 'string' ? o : null;
};

function writeClaim(env, rec) {
  const dir = dirOf(env);
  mkdirSync(dir, { recursive: true });
  const file = fileOf(env, rec.target);
  const tmp = join(dir, `.${rec.target}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(rec)}\n`);
  renameSync(tmp, file);
}

// Под блокировкой цели; каталог блокировок — <dir>/locks, файлы блокировок не удаляются (см. withLock).
const locked = (env, target, fn) => withLock({ dir: dirOf(env), env }, lockName(target), fn);

// Кто вызывает: --session, иначе CLAUDE_CODE_SESSION_ID, иначе manual.
function caller(opts, env) {
  if (typeof opts.session === 'string' && opts.session.trim()) return opts.session.trim();
  return env.CLAUDE_CODE_SESSION_ID || MANUAL;
}

// Живые сессии один раз на вызов: список или null (claude agents не ответил — живость не определить).
function snapshot(env) {
  const at = Date.now();
  try {
    const list = liveAgents(paths(env), env, { pipe: true });
    return { at, agents: Array.isArray(list) ? list : null };
  } catch {
    return { at, agents: null };
  }
}

// Жив ли держатель. Захват моложе снимка — держатель только что был жив, не судим.
function liveness(rec, snap) {
  if (rec.sessionId === MANUAL) return { alive: true };
  if (!snap.agents) return { alive: true, aliveUnknown: true };
  const a = snap.agents.find((x) => x.sessionId === rec.sessionId);
  if (a) return { alive: true, name: a.name ?? rec.name };
  if (Date.parse(rec.updated) >= snap.at) return { alive: true };
  return { alive: false };
}

const holderOf = (rec, live = {}) => ({
  name: live.name ?? rec.name ?? null,
  sessionId: rec.sessionId,
  branch: rec.branch ?? null,
  pr: rec.pr ?? null,
  since: rec.since ?? null,
  ...(live.alive !== undefined ? { alive: live.alive } : {}),
  ...(live.aliveUnknown ? { aliveUnknown: true } : {}),
});

// Потомки вызывающего по записям children; у manual потомков нет.
const descendantsOf = (me, env) => (me === MANUAL ? new Set() : descendants(me, paths(env).childrenDir));

const heldBy = (h) => `${h.name ?? '?'} (${h.sessionId})${h.branch ? `, branch ${h.branch}` : ''}${h.pr ? `, PR #${h.pr}` : ''}${h.since ? `, since ${h.since}` : ''}`;

// Общий разбор: цель обязательна и известна.
function targetOf(opts) {
  const list = Object.keys(TARGETS);
  if (typeof opts.target !== 'string' || !opts.target) return { fail: { code: EXIT.REFUSED, error: '--target <target> is required', targets: list } };
  if (!Object.hasOwn(TARGETS, opts.target)) return { fail: { code: EXIT.NOT_FOUND, error: `unknown target ${opts.target}; known: ${list.join(', ')}`, targets: list } };
  return { target: opts.target };
}

function branchOf(opts) {
  return typeof opts.branch === 'string' && opts.branch.trim() ? opts.branch.trim() : null;
}

export async function claim(_args, opts, env) {
  const t = targetOf(opts);
  if (t.fail) return t.fail;
  const { target } = t;
  const branch = branchOf(opts);
  if (!branch) return { code: EXIT.REFUSED, error: '--branch <branch> is required', target };
  let pr = null;
  if (opts.pr !== undefined) {
    if (!/^[0-9]+$/.test(String(opts.pr)) || Number(opts.pr) < 1) return { code: EXIT.REFUSED, error: '--pr must be a PR number', target };
    pr = Number(opts.pr);
  }
  const me = caller(opts, env);
  const snap = snapshot(env);
  const myName = me === MANUAL ? MANUAL : (snap.agents?.find((a) => a.sessionId === me)?.name ?? null);
  const kids = descendantsOf(me, env);

  return locked(env, target, () => {
    const cur = readClaim(env, target);
    const now = new Date().toISOString();
    const rec = { target, sessionId: me, name: myName, branch, pr, since: now, updated: now };
    const extra = {};
    if (cur && cur.sessionId === me) {
      rec.since = cur.since ?? now;
      if (!rec.name) rec.name = cur.name ?? null;
      extra.updated = true;
    } else if (cur && kids.has(cur.sessionId)) {
      extra.takenFrom = holderOf(cur, liveness(cur, snap));
    } else if (cur) {
      const live = liveness(cur, snap);
      const holder = holderOf(cur, live);
      if (live.alive) return { code: EXIT.REFUSED, error: `${target} is held by ${heldBy(holder)}`, target, holder };
      extra.replaced = { ...holder, reason: 'holder session is not live' };
    } else {
      extra.created = true;
    }
    writeClaim(env, rec);
    return { code: EXIT.OK, target, claim: rec, ...extra, text: `${target}: claimed by ${rec.name ?? me} for ${branch}` };
  });
}

export async function release(_args, opts, env) {
  const t = targetOf(opts);
  if (t.fail) return t.fail;
  const { target } = t;
  const me = caller(opts, env);
  const force = opts.force === true;
  const kids = descendantsOf(me, env);
  // Живость нужна только для ответа об отказе; снимок — до блокировки.
  const snap = snapshot(env);

  return locked(env, target, () => {
    const cur = readClaim(env, target);
    if (!cur) return { code: EXIT.OK, target, released: null, text: `${target}: not claimed, nothing to release` };
    const holder = holderOf(cur, liveness(cur, snap));
    const drop = () => rmSync(fileOf(env, target), { force: true });
    if (cur.sessionId === me) {
      drop();
      return { code: EXIT.OK, target, released: holder, text: `${target}: released` };
    }
    if (kids.has(cur.sessionId)) {
      drop();
      return { code: EXIT.OK, target, released: holder, takenFrom: holder, text: `${target}: released (taken from ${holder.name ?? holder.sessionId})` };
    }
    if (force) {
      drop();
      return { code: EXIT.OK, target, released: holder, forced: true, text: `${target}: released by force, holder was ${heldBy(holder)}` };
    }
    return { code: EXIT.REFUSED, error: `${target} is held by ${heldBy(holder)}; only the holder releases it (--force for a manual release)`, target, holder };
  });
}

// Ветка рабочей копии на цели: {branch} или {warning} (не дошли, не прочли).
function remoteHead(target, env) {
  const t = TARGETS[target];
  let bin;
  let argv;
  if (t.os === 'local') {
    const home = env.HOME || homedir();
    const path = t.path.replace(/^~(?=\/|$)/, home);
    bin = 'git';
    argv = ['-C', path, 'rev-parse', '--abbrev-ref', 'HEAD'];
  } else {
    const cmd = t.os === 'win'
      ? `cd /d ${t.path} && git rev-parse --abbrev-ref HEAD`
      : `git -C ${t.path} rev-parse --abbrev-ref HEAD`;
    bin = env.CLAUDE_WT_SSH || 'ssh';
    argv = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', t.host, cmd];
  }
  const r = spawnSync(bin, argv, { encoding: 'utf8', timeout: SSH_TIMEOUT_MS, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const where = t.host ? `${t.host}:${t.path}` : t.path;
  const why = String(r.stderr ?? '').trim().split(/\r?\n/).slice(-1)[0] || r.error?.message || (r.signal ? `killed by ${r.signal}` : `exit code ${r.status}`);
  if (r.error || r.signal || (t.os !== 'local' && r.status === 255)) {
    return { warning: `${where} is not reachable (${why}): the working copy's branch is not verified` };
  }
  if (r.status !== 0) return { warning: `cannot read the branch of ${where} (${why}): not verified` };
  const branch = String(r.stdout).trim().split(/\r?\n/).pop()?.trim();
  return branch ? { branch } : { warning: `empty answer from ${where}: not verified` };
}

export async function check(_args, opts, env) {
  const t = targetOf(opts);
  if (t.fail) return t.fail;
  const { target } = t;
  const branch = branchOf(opts);
  if (!branch) return { code: EXIT.REFUSED, error: '--branch <branch> is required', target };
  const me = caller(opts, env);
  const kids = descendantsOf(me, env);
  const snap = snapshot(env);

  const r = await locked(env, target, () => {
    const cur = readClaim(env, target);
    if (!cur) return { code: EXIT.REFUSED, error: `${target} is not claimed: run deploy claim first`, target, holder: null };
    const holder = holderOf(cur, liveness(cur, snap));
    const mineOrKid = cur.sessionId === me || kids.has(cur.sessionId);
    if (!mineOrKid) return { code: EXIT.REFUSED, error: `${target} is held by ${heldBy(holder)}, not by you`, target, holder };
    if (cur.branch !== branch) return { code: EXIT.REFUSED, error: `${target} is claimed for branch ${cur.branch}, not ${branch}`, target, holder };
    if (cur.sessionId === me) return { claim: cur };
    // Захват потомка: предок становится держателем.
    const now = new Date().toISOString();
    const myName = me === MANUAL ? MANUAL : (snap.agents?.find((a) => a.sessionId === me)?.name ?? null);
    const rec = { ...cur, sessionId: me, name: myName, since: now, updated: now };
    writeClaim(env, rec);
    return { claim: rec, takenFrom: holder };
  });
  if (r.code !== undefined) return r;

  const out = { code: EXIT.OK, target, claim: r.claim, ...(r.takenFrom ? { takenFrom: r.takenFrom } : {}) };
  if (opts['no-remote'] === true) return { ...out, headVerified: false, remote: 'skipped', text: `${target}: claimed by you for ${branch} (working copy not checked)` };
  const h = remoteHead(target, env);
  if (h.warning) return { ...out, headVerified: false, head: null, warnings: [h.warning], text: `${target}: claimed by you for ${branch}; ${h.warning}` };
  if (h.branch !== branch) {
    return { code: EXIT.REFUSED, error: `${target}: the working copy is on ${h.branch}, not ${branch}`, target, claim: r.claim, headVerified: true, head: h.branch, ...(r.takenFrom ? { takenFrom: r.takenFrom } : {}) };
  }
  return { ...out, headVerified: true, head: h.branch, text: `${target}: claimed by you, working copy on ${branch}` };
}

export async function status(_args, opts, env) {
  let list = Object.keys(TARGETS);
  if (opts.target !== undefined) {
    const t = targetOf(opts);
    if (t.fail) return t.fail;
    list = [t.target];
  }
  const claims = list.map((target) => ({ target, rec: readClaim(env, target) }));
  const snap = claims.some((c) => c.rec && c.rec.sessionId !== MANUAL) ? snapshot(env) : { at: Date.now(), agents: [] };
  const rows = claims.map(({ target, rec }) => ({ target, holder: rec ? holderOf(rec, liveness(rec, snap)) : null }));
  const warnings = snap.agents === null ? ['claude agents --json failed: holders count as alive'] : undefined;
  const text = rows.map((r) => `${r.target}: ${r.holder ? `${heldBy(r.holder)}${r.holder.alive ? '' : ' [not live]'}` : 'free'}`).join('\n');
  return { code: EXIT.OK, targets: rows, ...(warnings ? { warnings } : {}), text };
}
