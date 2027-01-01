// Запуск дочернего процесса в своей группе с потолком по времени: по таймауту и по сигналу убивается вся группа,
// вместе с тем, что процесс запустил сам. watchCaller - убить и тогда, когда вызывающий умер (оборвался ssh без
// pty - сигнала нет, только смена ppid). Итог: {code, stopped, spawnError, stdout, stderr}; spawnError - процесс
// не запустился.
import { spawn } from 'node:child_process';

export function runGroup(bin, args, {
  cwd, env, input = '', timeoutMs, watchCaller = false,
}) {
  return new Promise((done) => {
    const out = [];
    const err = [];
    let stopped = null;
    let spawnError = null;
    const child = spawn(bin, args, { cwd, env, detached: true, stdio: 'pipe' });
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* группы уже нет */ } };
    const stop = (reason) => {
      stopped ??= reason;
      kill();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const parent = process.ppid;
    const deadline = setTimeout(() => stop('timeout'), timeoutMs);
    const orphan = watchCaller ? setInterval(() => { if (process.ppid !== parent) stop('the caller is gone'); }, 500) : null;
    const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const onSignal = (sig) => stop(`interrupted by ${sig}`);
    for (const s of SIGNALS) process.on(s, onSignal);
    child.on('error', (e) => { spawnError = e; });
    child.on('exit', kill); // то, что процесс оставил за собой, держало бы его stdout
    child.on('close', (code) => {
      clearTimeout(deadline);
      clearInterval(orphan);
      for (const s of SIGNALS) process.off(s, onSignal);
      done({ code, stopped, spawnError, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.stdin.on('error', () => { /* процесс умер, не дочитав: причина придёт из close */ });
    child.stdin.end(input);
  });
}
