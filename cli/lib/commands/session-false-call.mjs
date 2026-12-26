// claude-wt session false-call --session-id <uuid>: человек отметил в пикере (Shift+Q в Answer), что сессия
// позвала его зря. Зовёт пикер по ssh. stdin - {kind: review|choices|dialog|none, text} (text до 64 КБ).
// Строка - в ~/.ccfzf/stats/false-calls.jsonl (0600, наружу не уходит): текст целиком и то, что решало тишину.
// Ответ - одна строка: {ok:true} или {ok:true, duplicate:true} - 0; {ok:false, error: usage|failed, why} - 1.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { UUID, paths, readJson } from '../sources.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { exit } from '../legacy.mjs';
import { appendJsonl } from '../journal.mjs';
import { readJsonl, readTree } from '../decisions.mjs';
import { projectOf } from '../stats.mjs';
import { withLock } from '../bus/store.mjs';
import { sessionInfo } from '../task-status/task-file.mjs';
import { readCapped } from './msg-hook.mjs';

const TEXT_MAX = 64 * 1024;
const KINDS = ['review', 'choices', 'dialog', 'none'];
const USAGE = 'usage: claude-wt session false-call --session-id <uuid>, stdin: {"kind":"review|choices|dialog|none","text"} (text up to 64 KB)';

const no = (error, why) => exit(1, { ok: false, error, why });

function readBody() {
  try {
    const body = JSON.parse(readCapped(0, 1024 * 1024).toString('utf8'));
    const { kind, text } = body;
    if (KINDS.includes(kind) && typeof text === 'string' && text.trim() && Buffer.byteLength(text) <= TEXT_MAX) return { kind, text };
  } catch { /* не JSON */ }
  return no('usage', USAGE);
}

function row(env, sid, { kind, text }) {
  const read = (name) => readJson(join(paths(env).stateDir, `${sid}.${name}.json`));
  const state = read('state');
  const info = sessionInfo(env, sid);
  const cwd = state?.cwd || info.cwd;
  const tree = readTree(env);
  const role = tree.roleOf(sid, info.current) !== 'executor' ? 'head' : tree.headOf(sid) ? 'child' : 'plain';
  return {
    at: new Date().toISOString(), sid, name: info.current, project: cwd ? projectOf(cwd) : null, cwd: cwd ?? null, role,
    kind, text, turnFrom: state?.turnFrom ?? null, wait: read('wait')?.kind ?? null, attention: read('attention'),
  };
}

export default async function sessionFalseCall(argv, env) {
  const sid = parseLegacyArgs(argv).flags['session-id'];
  if (typeof sid !== 'string' || !UUID.test(sid)) no('usage', USAGE);
  const body = readBody();
  const dir = join(env.HOME || homedir(), '.ccfzf');
  const file = join(dir, 'stats', 'false-calls.jsonl');
  let out;
  try {
    // Замок - на «прочитать и дописать»: два нажатия подряд не дают двух строк.
    out = await withLock({ dir, env }, 'false-call', async () => {
      if (readJsonl(file).rows.some((r) => r.sid === sid && r.text === body.text)) return { ok: true, duplicate: true };
      const written = await appendJsonl(file, row(env, sid, body));
      return written.ok ? { ok: true } : { ok: false, error: 'failed', why: written.warning };
    });
  } catch (e) {
    no('failed', e.message); // пикер читает только JSON
  }
  exit(out.ok ? 0 : 1, out);
}
