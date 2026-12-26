// claude-wt task statuses [--table | --save | --reset]: список статусов задач. Зовут пикер (настройки) и агенты
// (--table вместо таблиц в правилах вольтов). --save берёт {owner, statuses, turns?, settings?} из stdin.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseLegacyArgs } from '../args.mjs';
import { exit } from '../legacy.mjs';
import { vaultList } from '../durations.mjs';
import { DEFAULTS, loadStatuses, saveStatuses, resetStatuses } from '../task-status/statuses.mjs';
import { readKey, keyTail } from '../task-status/jev-key.mjs';
import { readTasks, statusSub, parseStatus } from '../task-status/task-file.mjs';
import { withLock } from '../bus/store.mjs';
import { readCapped } from './msg-hook.mjs';

// Перевод имени по умолчанию для --table; у `you` - owner. Переименованный ответственный - как назван.
const TURN_LABEL = { agent: 'Агент', other: 'Другой', nobody: 'Никто', unclear: 'Неясно' };
const no = (error, why) => exit(1, { ok: false, error, why });

// Названия из строк Статус открытых задач, которых нет в списке (переименованные, удалённые).
function orphans(env, statuses) {
  const known = new Set(statuses.map((s) => s.name.toLowerCase()));
  const count = new Map();
  for (const task of readTasks(vaultList(env, env.HOME || homedir()))) {
    const sub = statusSub(task);
    const name = sub && parseStatus(sub.body).name;
    if (name && !known.has(name.toLowerCase())) count.set(name, (count.get(name) ?? 0) + 1);
  }
  return [...count].map(([name, n]) => ({ name, count: n }));
}

export default async function taskStatuses(argv, env) {
  const { flags } = parseLegacyArgs(argv, { bool: ['table', 'save', 'reset'] });
  if (Object.keys(flags).length > 1) no('usage', 'usage: claude-wt task statuses [--table | --save | --reset]');
  if (flags.save || flags.reset) {
    // stdin - до замка. Без замка запись по устаревшему чтению затирает чужие turns и settings.
    try {
      const data = flags.save ? JSON.parse(readCapped(0, 1024 * 1024).toString('utf8')) : null;
      await withLock({ dir: join(env.HOME || homedir(), '.ccfzf'), env }, 'task-statuses',
        () => (flags.save ? saveStatuses(env, data) : resetStatuses(env)));
    } catch (e) { no(e.message === 'lock timeout' ? 'busy' : 'invalid', e.message); }
  }
  const { owner, statuses, settings, turns, custom } = loadStatuses(env);
  if (flags.table) {
    const label = (id) => {
      const { name } = turns.find((t) => t.id === id);
      return name === DEFAULTS.turns.find((t) => t.id === id)?.name ? TURN_LABEL[id] ?? owner : name;
    };
    const rows = statuses.filter((s) => s.turn !== 'done')
      .map((s) => `| ${label(s.turn)} | \`${s.name}\` | ${s.detail} |`);
    process.stdout.write(`| Чей ход | Название | Что писать после тире |\n|---|---|---|\n${rows.join('\n')}\n`);
    return { code: 0 };
  }
  const key = readKey(env);
  return { code: 0, out: { ok: true, owner, statuses, turns, settings, custom, keyTail: key && keyTail(key), orphans: orphans(env, statuses) } };
}
