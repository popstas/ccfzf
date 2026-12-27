// claude-wt notify-desktop <text> | --stdin: уведомление на рабочий стол nb.
// Публикует `mqtt <topic> <json>` из PATH (адрес и пароль брокера - в нём), показывает windows-mqtt.
// Заголовок - «проект - имя сессии», wait: true - висит до OK. Иконка: окна сессии,
// иначе проекта (ближайший предок cwd) из трекера nb; нет - поля нет, её даст app.
// Claude, Codex, agy: имя и cwd - как у head (currentHead); не опознана сессия (не на шине,
// нет имени) - заголовок из одного проекта по текущему каталогу, это не отказ.
import { execFile } from 'node:child_process';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { EXIT } from '../out.mjs';
import { agentOfEnv } from '../agents.mjs';
import { currentHead } from '../current-head.mjs';
import { paths, readJson } from '../sources.mjs';
import { sayText } from './say.mjs';

export const TOPIC = 'home/room/nb/notify/notify';

// Трекер nb и проект сессии в нём: ближайший предок cwd; имя - его name, иначе имя каталога.
export function nbProject(env, cwd) {
  const tracker = readJson(join(paths(env).windowsDir, 'popstas-nb.json'));
  const [project] = (Array.isArray(tracker?.projects) ? tracker.projects : [])
    .filter((p) => p?.cwd && (cwd === p.cwd || cwd.startsWith(`${p.cwd}/`)))
    .sort((a, b) => b.cwd.length - a.cwd.length);
  return { tracker, project, name: project?.name || basename(cwd) };
}

export default async function notifyDesktop(args, opts, env) {
  const t = sayText(args, opts);
  if (t.error) return { code: EXIT.REFUSED, error: t.error };
  let who = null;
  try { who = await currentHead(env); } catch { /* не опознана - без имени */ }
  // Ключи окон в трекере - строчные UUID, а agy отдаёт свой id любым регистром.
  const id = (who?.headId ?? env[agentOfEnv(env)?.envId])?.toLowerCase();
  const cwd = who?.cwd ?? process.cwd();
  const { tracker, project, name } = nbProject(env, cwd);
  const title = [name, who?.name].filter(Boolean).join(' - ');
  const icon = tracker?.windows?.[id]?.icon || project?.icon || undefined;
  try {
    // Свой таймаут mqtt - 15 с (код 124); запас сверху - на случай другого mqtt в PATH.
    await promisify(execFile)('mqtt', [TOPIC, JSON.stringify({ title, msg: t.text, app: 'Obsidian', wait: true, icon })], { env, timeout: 20000 });
  } catch (e) {
    const why = e.code === 'ENOENT' ? 'mqtt not found in PATH'
      : e.killed || e.code === 124 ? 'mqtt timed out'
        : `mqtt failed (exit ${e.code ?? e.signal}): ${String(e.stderr ?? '').trim()}`;
    return { code: EXIT.REFUSED, error: `notification not sent: ${why}` };
  }
  return { code: EXIT.OK, title, icon, text: `sent to nb: ${title}` };
}
