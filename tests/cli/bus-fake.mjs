// Помощник тестов шины (не тест): шина во временном каталоге и полноценный адаптер fake.
// procs - таблица «процессов» для procOf, calls - вызовы deliver.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Процесс с полями из procOf; по умолчанию живой интерактивный процесс fake.
export function fakeProc(pid, over = {}) {
  return {
    pid, ppid: 1, comm: 'fake', argv: ['fake'], exe: '/usr/bin/fake', started: 1000 + pid, boot: 'boot-1', ...over,
  };
}

// wake - режим доставки адаптера; overrides заменяют поля адаптера (в том числе deliver).
export function fakeBus({ wake = 'push', ...overrides } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bus-fake-'));
  const procs = new Map();
  const calls = [];
  const adapter = {
    tool: 'fake',
    wake,
    deadlines: wake !== 'none',
    nativePeer: null,
    matchProcess: (proc) => (proc.comm === 'fake' ? 'interactive' : null),
    session: ({ event }) => (event?.id
      ? {
        id: event.id, name: event.name ?? null, cwd: event.cwd ?? null, reason: event.reason ?? 'unknown',
      }
      : null),
    liveName: () => null,
    hold: () => null,
    deliver: (member, text, ctx) => { calls.push({ member, text, ...ctx }); return { ok: true }; },
    hook: async () => ({ code: 0 }),
    ...overrides,
  };
  const bus = {
    dir,
    adapters: { fake: adapter },
    env: { CCFZF_BUS_DIR: dir },
    now: () => 1_700_000_000_000,
    procOf: (pid) => procs.get(pid) ?? null,
  };
  return { bus, procs, calls, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
