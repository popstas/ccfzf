// claude-wt session snooze --until HH:MM | --for 40m | --clear [<session>]: агент просит пикер отложить
// свою сессию. Запись - `<id>.snooze.json` `{until, at}` в каталоге состояний хуков: `ccfzf --state` отдаёт
// её полем `snooze`, пикер применяет каждую новую (`at`) один раз. `until: 0` - просьба снята. Файл стирает
// ещё и промпт человека (wt-progress.sh, agy-progress.py, codex-choices.py).
// Цель - своя сессия: вызывающая по умолчанию, иначе она же или её потомок (как у wait set).
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT } from '../out.mjs';
import { paths } from '../sources.mjs';
import { refuse, withTarget } from '../own-session.mjs';

const MIN_SEC = 60;
const MAX_SEC = 24 * 3600;
const two = (n) => String(n).padStart(2, '0');

// `40m`, `2h`, `1h30m` -> секунды; иначе null.
function durationSec(text) {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(text);
  return m && text ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 : null;
}

// `HH:MM` -> ближайшее такое местное время (секунды): прошедшее сегодня - завтра.
function clockSec(text, now) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
  if (!m) return null;
  const d = new Date(now * 1000);
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (d.getTime() <= now * 1000) d.setDate(d.getDate() + 1);
  return d.getTime() / 1000;
}

function describe(id, until, now) {
  if (!until) return `snooze cleared for ${id.slice(0, 8)}`;
  const d = new Date(until * 1000);
  const day = d.toDateString() === new Date(now * 1000).toDateString() ? '' : `${two(d.getDate())}.${two(d.getMonth() + 1)} `;
  const left = Math.round((until - now) / 60);
  const span = [left >= 60 && `${Math.floor(left / 60)}h`, left % 60 && `${left % 60}m`].filter(Boolean).join('');
  return `snoozed ${id.slice(0, 8)} until ${day}${two(d.getHours())}:${two(d.getMinutes())} (${span})`;
}

export async function run(args, opts, env) {
  if ([opts.until !== undefined, opts.for !== undefined, !!opts.clear].filter(Boolean).length !== 1) {
    return refuse('exactly one of --until HH:MM, --for <dur>, --clear is required');
  }
  const now = Math.floor(Date.now() / 1000);
  let until = 0;
  if (!opts.clear) {
    if (opts.for !== undefined) {
      const span = durationSec(opts.for);
      if (span === null) return refuse('--for takes 40m, 2h or 1h30m');
      until = now + span;
    } else {
      until = clockSec(opts.until, now);
      if (until === null) return refuse('--until takes HH:MM');
    }
    if (until - now < MIN_SEC || until - now > MAX_SEC) return refuse('snooze is from 1 minute to 24 hours');
  }
  return withTarget(args, env, (id, callerId) => {
    const file = join(paths(env).stateDir, `${id}.snooze.json`);
    const snooze = { until, at: now };
    try {
      mkdirSync(paths(env).stateDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ sessionId: id, ...snooze, setBy: callerId })}\n`);
      renameSync(tmp, file);
    } catch (e) {
      return refuse(`cannot write ${file}: ${e.message}`);
    }
    return { code: EXIT.OK, id, snooze, text: describe(id, until, now) };
  });
}
