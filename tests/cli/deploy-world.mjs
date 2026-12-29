// Общее для deploy.test.mjs, deploy-check.test.mjs, deploy-wait.test.mjs, deploy-wait-holder.test.mjs, deploy-queue.test.mjs (не тест).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLI, runCli, runCliAsync, world } from './helpers.mjs';

export const A = 'eeeeeeee-0000-4000-8000-00000000000a';
export const B = 'eeeeeeee-0000-4000-8000-00000000000b';
export const DEAD = 'eeeeeeee-0000-4000-8000-0000000000dd';
export const HEAD = 'eeeeeeee-0000-4000-8000-000000000001';
export const KID = 'eeeeeeee-0000-4000-8000-000000000002';
export const GRANDKID = 'eeeeeeee-0000-4000-8000-000000000003';
export const KID2 = 'eeeeeeee-0000-4000-8000-000000000004';
export const T = 'mac:ccfzf-picker';

export const agent = (sessionId, name) => ({ pid: 1, cwd: '/w', kind: 'interactive', sessionId, name, status: 'idle' });

// Подставной /proc (CCFZF_PROC_DIR): родитель CLI — этот процесс теста, над ним init или окно codex.
export const BOOT = 'boot-deploy';
const statOf = (pid, comm, ppid) => `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${1000 + pid} 1000 100\n`;
function procRoot(dir) {
  const root = join(dir, 'proc');
  mkdirSync(join(root, 'self'), { recursive: true });
  mkdirSync(join(root, 'sys', 'kernel', 'random'), { recursive: true });
  writeFileSync(join(root, 'sys', 'kernel', 'random', 'boot_id'), `${BOOT}\n`);
  const set = (pid, comm, ppid, argv = [comm]) => {
    mkdirSync(join(root, String(pid)), { recursive: true });
    writeFileSync(join(root, String(pid), 'stat'), statOf(pid, comm, ppid));
    writeFileSync(join(root, String(pid), 'cmdline'), `${argv.join('\0')}\0`);
  };
  set(1, 'init', 0);
  set(process.pid, 'bash', 1);
  return {
    root,
    set,
    parent: (pid) => set(process.pid, 'bash', pid),
    codex: (pid) => set(pid, 'codex', 1, ['codex', '--no-daemon']), // окно, как его запускает claude-wt agent codex
    agy: (pid, sid, agyDir) => {
      set(pid, 'agy', 1, ['agy']);
      const fdDir = join(root, String(pid), 'fd');
      mkdirSync(fdDir, { recursive: true });
      const lockDir = join(agyDir, 'presence');
      mkdirSync(lockDir, { recursive: true });
      const lock = join(lockDir, `${sid}.lock`);
      writeFileSync(lock, '');
      symlinkSync(lock, join(fdDir, '19'));
    },
    gone: (pid) => rmSync(join(root, String(pid)), { recursive: true, force: true }),
    // stat не прочесть (каталог на месте файла): процесс есть, время запуска не узнать.
    blur: (pid) => { rmSync(join(root, String(pid), 'stat')); mkdirSync(join(root, String(pid), 'stat')); },
  };
}

// Мир: живые сессии, дерево head → дети, свой каталог состояния, фейковый ssh, свой /proc и шина.
export function env({ live = [A, B, HEAD, KID, GRANDKID, KID2], children = [] } = {}) {
  const names = { [A]: 'alpha', [B]: 'beta', [HEAD]: 'coord', [KID]: 'kid', [GRANDKID]: 'grandkid', [KID2]: 'kid2' };
  const w = world({ agents: live.map((id) => agent(id, names[id])), children });
  const proc = procRoot(w.dir);
  const bus = join(w.dir, 'bus');
  const ssh = join(w.dir, 'bin', 'fake-ssh');
  writeFileSync(ssh, `#!/bin/sh
printf '%s\\n' "$@" > '${join(w.dir, 'ssh-args')}'
if [ -n "$FAKE_SSH_HOOK" ]; then sh -c "$FAKE_SSH_HOOK"; fi
case "$*" in *"\${FAKE_SSH_DOWN:-(never)}"*) echo "ssh: down" >&2; exit 255;; esac
if [ -n "$FAKE_SSH_FAIL" ]; then echo "ssh: connect to host mac.popstas.pro port 22: Operation timed out" >&2; exit 255; fi
case "$*" in *qwinsta) if [ -n "$FAKE_QWINSTA_FAIL" ]; then echo "qwinsta: denied" >&2; exit 1; fi; printf '%s' "$FAKE_QWINSTA"; exit 0;; esac
if [ -n "$FAKE_SSH_GIT_FAIL" ]; then echo "fatal: not a git repository" >&2; exit 128; fi
if [ -n "$FAKE_SSH_OUT" ]; then printf '%s' "$FAKE_SSH_OUT"; exit 0; fi
printf '%s\\r\\n' "$FAKE_BRANCH"
`);
  chmodSync(ssh, 0o755);
  const dir = join(w.dir, 'deploy');
  const e = { ...w.env, CCFZF_DEPLOY_DIR: dir, CLAUDE_WT_SSH: ssh, CCFZF_PROC_DIR: proc.root, CCFZF_BUS_DIR: bus };
  return {
    w,
    dir,
    proc,
    bus,
    env: e,
    as: (id, extra = {}) => ({ ...e, ...(id ? { CLAUDE_CODE_SESSION_ID: id } : {}), ...extra }),
    record: (target = T) => JSON.parse(readFileSync(join(dir, `${target}.json`), 'utf8')),
    put: (rec, target = T) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${target}.json`), JSON.stringify({ target, ...rec })); },
    sshArgs: () => readFileSync(join(w.dir, 'ssh-args'), 'utf8').trim().split('\n'),
  };
}
export const dep = (args, e) => {
  const r = runCli(['deploy', ...args], e);
  let json = null;
  try { json = JSON.parse(r.stdout); } catch {}
  return { ...r, json };
};
export const OLD = '2026-12-01T00:00:00.000Z';

// --- Очередь к занятой цели: claim --wait (ADR 0003) ---
// Ждущий — настоящий процесс CLI: его живость по /proc, поэтому без подставного CCFZF_PROC_DIR.
export function qenv(opts) {
  const x = env(opts);
  delete x.env.CCFZF_PROC_DIR;
  x.env.CCFZF_DEPLOY_POLL_MS = '100';
  x.agents = (ids) => writeFileSync(join(x.w.dir, 'agents.json'), JSON.stringify(ids.map((id) => agent(id, { [A]: 'alpha', [B]: 'beta', [HEAD]: 'coord', [KID]: 'kid', [KID2]: 'kid2', [GRANDKID]: 'grandkid' }[id]))));
  x.queueFile = join(x.dir, `${T}.queue.json`);
  const cleanup = x.w.cleanup;
  x.w.cleanup = () => { for (const p of spawned) p.kill('SIGKILL'); cleanup(); };
  return x;
}

// Фоновый claim --wait: {p, done} — done resolve-ится {status, signal, json} по выходу.
// Страховочный --timeout 20: сломанная очередь роняет тест, а не вешает его; процессы убивает уборка.
const spawned = new Set();
export function waiter(x, id, branch, extra = [], envExtra = {}) {
  const guard = extra.includes('--timeout') ? [] : ['--timeout', '20'];
  const p = spawn(process.execPath, [CLI, 'deploy', 'claim', '--target', T, '--branch', branch, '--wait', ...guard, ...extra], {
    env: { PATH: process.env.PATH, LANG: 'C.UTF-8', ...x.as(id, envExtra) },
  });
  let stdout = '';
  let stderr = '';
  p.stdout.on('data', (d) => { stdout += d; });
  p.stderr.on('data', (d) => { stderr += d; });
  spawned.add(p);
  const done = new Promise((resolve) => p.on('close', (status, signal) => {
    spawned.delete(p);
    let json = null;
    try { json = JSON.parse(stdout); } catch {}
    resolve({ status, signal, json, stdout, stderr });
  }));
  return { p, done };
}

const statusOf = async (x) => JSON.parse((await runCliAsync(['deploy', 'status', '--target', T], x.as(A))).stdout).targets[0];

export const SLOW = { CCFZF_DEPLOY_POLL_MS: '1500' };
export const FAST = { CCFZF_DEPLOY_POLL_MS: '50' };

// Ждать, пока status покажет очередь из этих сессий (по порядку).
export async function untilQueue(x, ids, ms = 10000) {
  const end = Date.now() + ms;
  let row;
  while (Date.now() < end) {
    row = await statusOf(x);
    if (JSON.stringify(row.queue.map((e) => e.sessionId)) === JSON.stringify(ids)) return row;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`очередь ${JSON.stringify(row?.queue?.map((e) => e.sessionId))}, ждали ${JSON.stringify(ids)}`);
}

// Запись очереди от имени этого процесса теста (живой pid) — для отказа обычного claim.
export function selfEntry(sessionId, branch) {
  const stat = readFileSync('/proc/self/stat', 'utf8');
  const started = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19]);
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  let pidNs = null;
  try { pidNs = readlinkSync('/proc/self/ns/pid'); } catch {}
  return { sessionId, name: null, branch, pr: null, pid: process.pid, pidStarted: started, boot, pidNs, since: new Date().toISOString(), updated: new Date().toISOString(), renewed: new Date().toISOString(), pollMs: 5000 };
}
