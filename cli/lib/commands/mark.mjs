// claude-wt mark important: «итог этого хода — значимый». Пишет `<id>.mark.json`
// своей сессии; на stop хук (hooks/answers.py) кладёт самый длинный текст хода в
// историю ответов и пометку стирает.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT } from '../out.mjs';
import { paths } from '../sources.mjs';
import { NO_CALLER, callerSessionId } from '../act.mjs';
import { inAgy, inCodex } from '../agents.mjs';

export async function important(args, _opts, env = process.env) {
  const refuse = (error) => ({ code: EXIT.REFUSED, error });
  if (inCodex(env) || inAgy(env)) return refuse('only Claude Code sessions keep an answers history');
  const id = callerSessionId(env);
  if (!id) return refuse(NO_CALLER);
  if (args.length) return refuse('mark important takes no arguments: it marks your own session');
  const file = join(paths(env).stateDir, `${id}.mark.json`);
  try {
    mkdirSync(paths(env).stateDir, { recursive: true });
    writeFileSync(`${file}.${process.pid}.tmp`, `${JSON.stringify({ at: Math.floor(Date.now() / 1000) })}\n`);
    renameSync(`${file}.${process.pid}.tmp`, file);
  } catch (e) {
    return refuse(`cannot write ${file}: ${e.message}`);
  }
  return { code: EXIT.OK, ok: true, sessionId: id };
}
