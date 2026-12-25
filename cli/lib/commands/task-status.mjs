// claude-wt task status --session-id <uuid> [--detect [--force] [--write] [--min-confidence <0..1>] | --set | --undo]:
// статус задачи сессии по её последнему ответу. Зовёт пикер по ssh из окна Answer. stdin - {text}, у --set ещё name.
// Ответ - одна строка JSON. Текст ответа не хранится: в памяти и журнале только его sha256 (в журнале и его нет).
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseLegacyArgs } from '../args.mjs';
import { exit } from '../legacy.mjs';
import { UUID, readJson } from '../sources.mjs';
import { appendJsonl } from '../journal.mjs';
import { vaultList } from '../durations.mjs';
import { withLock, writeJson } from '../bus/store.mjs';
import { detect, JevError } from '../task-status/jev.mjs';
import { loadStatuses } from '../task-status/statuses.mjs';
import { findTask, futureDate, parseStatus, sessionInfo, statusLine, writeStatus } from '../task-status/task-file.mjs';
import { readCapped } from './msg-hook.mjs';

const MIN_CONFIDENCE = 0.6;
// Второй вызов по той же сессии ждёт, пока первый спросит Jev (до 10 с).
const LOCK_MS = 30000;
const USAGE = 'usage: claude-wt task status --session-id <uuid> [--detect [--force] [--write] [--min-confidence <0..1>] | --set | --undo], stdin: {"text"} (--set: {"text","name"})';

const no = (error, why, extra) => exit(1, { ok: false, error, why, ...extra });

function parse(argv) {
  const { flags } = parseLegacyArgs(argv, { bool: ['detect', 'force', 'write', 'set', 'undo'] });
  const modes = ['detect', 'set', 'undo'].filter((m) => flags[m]);
  const min = flags['min-confidence'] === undefined ? MIN_CONFIDENCE : Number(flags['min-confidence']);
  const detectOnly = flags.force || flags.write || flags['min-confidence'] !== undefined;
  const sid = flags['session-id'];
  if (typeof sid !== 'string' || !UUID.test(sid) || modes.length > 1 || (detectOnly && !flags.detect)
    || !(typeof flags['min-confidence'] !== 'boolean' && min >= 0 && min <= 1)) no('usage', USAGE);
  return { sid, mode: modes[0] ?? 'read', force: flags.force, write: flags.write, min };
}

function readBody() {
  try {
    const body = JSON.parse(readCapped(0, 1024 * 1024).toString('utf8'));
    if (typeof body?.text === 'string' && body.text.trim()) return body;
  } catch { /* не JSON */ }
  return no('usage', USAGE);
}

export default async function taskStatus(argv, env) {
  const args = parse(argv);
  const body = readBody();
  const run = () => status(env, args, body);
  if (args.mode === 'read') return run();
  try {
    return await withLock({ dir: join(env.HOME || homedir(), '.ccfzf'), env }, `task-status-${args.sid}`, run, { waitMs: LOCK_MS });
  } catch (e) {
    if (e.message === 'lock timeout') no('busy', 'another task status call for this session is still running');
    throw e;
  }
}

async function status(env, { sid, mode, force, write, min }, { text, name }) {
  const home = env.HOME || homedir();
  const info = sessionInfo(env, sid);
  if (!info.known) no('unknown-session', 'no process, bus member or transcript for this session');
  const { owner, statuses } = loadStatuses(env);
  const vaults = vaultList(env, home);
  const byId = (id) => statuses.find((s) => s.id === id);

  const memoryFile = join(home, '.ccfzf', 'task-status', `${sid}.json`);
  const hash = createHash('sha256').update(text).digest('hex');
  const saved = readJson(memoryFile);
  // Память - только о последнем сообщении; статус, удалённый из списка, спрашивается заново.
  let memory = saved?.hash === hash && byId(saved.id) ? saved : null;

  let found = findTask(vaults, info.names, statuses);
  const view = () => {
    const file = found.task?.status;
    const canUndo = Boolean(memory?.line && file && file.body === memory.line);
    const turn = (n) => statuses.find((s) => s.name.toLowerCase() === n.toLowerCase())?.turn ?? null;
    return {
      session: info.current,
      task: found.task && {
        title: found.task.title, vault: found.task.vault,
        status: file ? { name: file.name, turn: turn(file.name), detail: file.detail } : null,
      },
      taskWhy: found.why,
      detected: memory && {
        name: byId(memory.id).name, turn: byId(memory.id).turn, confidence: memory.confidence, manual: memory.manual,
        top: memory.top.filter((t) => byId(t.id)).map((t) => ({ name: byId(t.id).name, turn: byId(t.id).turn, p: t.p })),
      },
      written: false,
      canUndo,
      previous: canUndo && memory.previous ? parseStatus(memory.previous).name : null,
    };
  };

  // Названию в файле: то же - строку не трогаем (подробность, написанная агентом, остаётся).
  const differs = (s) => found.task.status?.name.toLowerCase() !== s.name.toLowerCase();
  const put = async (line, opts) => {
    try {
      return await writeStatus(found.task, info.names, line, { env, ...opts });
    } catch (e) {
      if (!['busy', 'changed', 'failed'].includes(e.code)) throw e;
      if (memory) writeJson(memoryFile, memory); // ответ Jev уже есть - второй раз не спрашивать
      found = findTask(vaults, info.names, statuses); // в ответе - то, что в файле сейчас
      return no(e.code, e.message, view());
    }
  };
  const record = async (s, opts) => {
    const at = new Date();
    const r = await put(statusLine(s, { session: info.current, at, date: futureDate(text, at) }), opts);
    memory = { ...memory, line: r.line, previous: r.previous };
  };

  const was = found.task?.status?.id ?? null;
  let written = false;
  let asked = false;

  if (mode === 'set') {
    const s = typeof name === 'string' && statuses.find((x) => x.name.toLowerCase() === name.trim().toLowerCase());
    if (!s || s.turn === 'done') no('usage', 'name must be a status of `claude-wt task statuses`, not the done one');
    if (!found.task) no('failed', `no single task for this session: ${found.why}`, view());
    memory = { hash, id: s.id, confidence: 1, top: memory?.top ?? [], at: new Date().toISOString(), manual: true, line: memory?.line ?? null, previous: memory?.previous ?? null };
    if (differs(s)) { await record(s); written = true; }
  } else if (mode === 'undo') {
    if (!memory?.line || !found.task) no('changed', 'nothing to undo for this message', view());
    await put(memory.previous, { expect: memory.line });
    // Откат - тоже ручная правка: это же сообщение больше не переписывает.
    memory = { ...memory, manual: true, line: null, previous: null };
    written = true;
  } else if (mode === 'detect') {
    if (!memory || (force && !memory.manual)) {
      let r;
      try {
        r = await detect(env, text, { owner, statuses });
      } catch (e) {
        if (!(e instanceof JevError)) throw e;
        no(e.error, e.message, view());
      }
      asked = true;
      memory = { hash, id: r.id, confidence: r.confidence, top: r.top, at: new Date().toISOString(), manual: false, line: memory?.line ?? null, previous: memory?.previous ?? null };
    }
    const s = byId(memory.id);
    if (write && !memory.manual && memory.confidence >= min && s.turn !== 'done' && found.task && differs(s)) {
      // Пока спрашивали Jev, строку могли править руками или агентом - тогда не пишем.
      await record(s, { expect: found.task.status?.body ?? null });
      written = true;
    }
  }

  if (mode !== 'read') {
    writeJson(memoryFile, memory);
    if (written) found = findTask(vaults, info.names, statuses);
    if (asked || written || mode !== 'detect') {
      const row = { at: new Date().toISOString(), sid, mode, id: memory.id, confidence: memory.confidence, top: memory.top, written, manual: memory.manual, was };
      // Сбой журнала не отменяет уже сделанное.
      try { await appendJsonl(join(home, '.ccfzf', 'stats', 'task-status.jsonl'), [row]); } catch { /* без строки */ }
    }
  }
  return { code: 0, out: { ok: true, ...view(), written } };
}
