// Один детектор живого интерактивного agy по fd .../presence/<sid>.lock: им пользуются session end и deploy.
import './bus-guard.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './bus-guard.mjs';
import { agyPresencePid } from '../../cli/lib/agy-presence.mjs';
import { procOf } from '../../cli/lib/bus/proc.mjs';

const SID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function procDir(entries) {
  const root = tempDir('claude-wt-presence-');
  mkdirSync(join(root, 'self'), { recursive: true });
  mkdirSync(join(root, 'sys', 'kernel', 'random'), { recursive: true });
  writeFileSync(join(root, 'sys', 'kernel', 'random', 'boot_id'), 'boot\n');
  for (const { pid, argv = ['agy'], comm = 'agy', lock = SID } of entries) {
    mkdirSync(join(root, String(pid), 'fd'), { recursive: true });
    writeFileSync(join(root, String(pid), 'stat'), `${pid} (${comm}) S 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${1000 + pid} 0 0\n`);
    writeFileSync(join(root, String(pid), 'cmdline'), `${argv.join('\0')}\0`);
    symlinkSync(`/x/presence/${lock}.lock`, join(root, String(pid), 'fd', '7'));
  }
  return root;
}

test('интерактивный agy с замком (регистр id любой) - его pid; из двух - меньший', () => {
  const root = procDir([{ pid: 502, lock: SID.toUpperCase() }, { pid: 501, comm: 'python3', argv: ['/bin/agy', '-i', 'hi'] }]);
  assert.equal(agyPresencePid(SID, { procDir: root }), 501);
  assert.equal(agyPresencePid(SID.toUpperCase(), { procDir: procDir([{ pid: 502 }]) }), 502);
});

test('неинтерактивный agy -p, чужой процесс и чужой замок - не найден', () => {
  const root = procDir([
    { pid: 601, argv: ['agy', '-p', 'x'] },
    { pid: 602, comm: 'bash', argv: ['bash'] },
    { pid: 603, lock: 'other' },
  ]);
  assert.equal(agyPresencePid(SID, { procDir: root }), null);
});

test('pid переиспользован между чтениями - не найден', () => {
  const root = procDir([{ pid: 701 }]);
  let reads = 0;
  const reused = (pid, dir) => {
    const p = procOf(pid, dir);
    reads += 1;
    return reads === 1 ? p : { ...p, started: p.started + 1 };
  };
  assert.equal(agyPresencePid(SID, { procDir: root, procOf: reused }), null);
  assert.equal(reads, 2);
});

test('/proc не прочитать - unreadable, не null', () => {
  assert.equal(agyPresencePid(SID, { procDir: join(tempDir('claude-wt-presence-'), 'no') }), 'unreadable');
});
