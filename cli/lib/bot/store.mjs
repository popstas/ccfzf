// Состояние бота claude-wt в ~/.ccfzf/bot/ (CLAUDE_WT_BOT_DIR — другой путь):
//   msg/<message_id>.json — сообщение бота → сессия, вопросы, выбор, исход;
//   ops/<OP_ID>.json      — идемпотентность `claude-wt notify --op`;
//   last.json             — последнее уведомление: туда идёт текст без reply;
//   sessions/<id>.json    — последнее уведомление сессии: новое снимает его кнопки;
//   offset.json           — offset getUpdates и время последнего опроса;
//   held/<OP_ID>.json     — вопрос, придержанный `notify --when-away` до ухода Стаса от компа.
// notify и bot — разные процессы: каждый файл пишется атомарно (tmp + rename).
import { mkdirSync, renameSync, writeFileSync, openSync, closeSync, rmSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readJson as read, UUID } from '../sources.mjs';

export const botDir = (env) => env.CLAUDE_WT_BOT_DIR || join(env.HOME || homedir(), '.ccfzf', 'bot');

export const OP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const SESSION_ID = UUID;

export function createStore(dir) {
  const sub = (d) => { const p = join(dir, d); mkdirSync(p, { recursive: true, mode: 0o700 }); return p; };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const write = (p, o) => {
    const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, JSON.stringify(o), { mode: 0o600 });
    renameSync(tmp, p);
  };
  const msgPath = (id) => {
    if (!Number.isSafeInteger(Number(id)) || Number(id) <= 0) throw new Error(`bad message id ${id}`);
    return join(sub('msg'), `${Number(id)}.json`);
  };
  const opPath = (op) => {
    if (!OP_ID.test(op)) throw new Error(`bad op id: ${op}`);
    return join(sub('ops'), `${op}.json`);
  };
  const heldPath = (op) => {
    if (!OP_ID.test(op)) throw new Error(`bad op id: ${op}`);
    return join(sub('held'), `${op}.json`);
  };
  return {
    dir,
    getMessage: (id) => { try { return read(msgPath(id)); } catch { return null; } },
    putMessage: (rec) => write(msgPath(rec.messageId), rec),
    getOp: (op) => read(opPath(op)),
    // Занять OP_ID: true — занят нами, false — уже был.
    claimOp: (op, o) => {
      const p = opPath(op);
      let fd;
      try { fd = openSync(p, 'wx', 0o600); } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
      try { writeFileSync(fd, JSON.stringify(o)); } finally { closeSync(fd); }
      return true;
    },
    putOp: (op, o) => write(opPath(op), o),
    dropOp: (op) => rmSync(opPath(op), { force: true }),
    putHeld: (rec) => write(heldPath(rec.op), rec),
    // Битые файлы пропускаются: очередь не должна вставать из-за одного.
    listHeld: () => {
      let names;
      try { names = readdirSync(join(dir, 'held')); } catch { return []; }
      return names.filter((n) => n.endsWith('.json')).map((n) => read(join(dir, 'held', n))).filter((r) => r && OP_ID.test(r.op ?? ''));
    },
    dropHeld: (op) => rmSync(heldPath(op), { force: true }),
    getSessionLast: (id) => (SESSION_ID.test(id) ? read(join(sub('sessions'), `${id.toLowerCase()}.json`)) : null),
    putSessionLast: (id, o) => { if (!SESSION_ID.test(id)) throw new Error(`bad session id ${id}`); write(join(sub('sessions'), `${id.toLowerCase()}.json`), o); },
    getLast: () => read(join(dir, 'last.json')),
    putLast: (o) => write(join(dir, 'last.json'), o),
    getOffset: () => read(join(dir, 'offset.json')) ?? { offset: 0, polledAt: null },
    putOffset: (o) => write(join(dir, 'offset.json'), o),
    voicePath: (name) => join(sub('voice'), name),
  };
}
