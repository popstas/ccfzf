// Общие отметки внешней почты шины (`<id>.mail.json` и `<id>.mailin`) для всех агентов.
// Извне — письмо не от своего предка и не от потомка (включая цепочки с agentId), либо notice от
// telegram-connect. Любая ошибка I/O подавляется: доставка и хук важнее отметок.
import { join } from 'node:path';
import { checkId, readJson, writeJson, writeText } from './store.mjs';
import { paths, readChildren } from '../sources.mjs';
import { descendants } from '../lineage.mjs';

export function markExternalMail(id, letters, env = process.env, handed = false) {
  try {
    if (!Array.isArray(letters) || letters.length === 0) return;
    const { childrenDir, stateDir } = paths(env ?? {});
    let children = null;
    const below = (root, other) => descendants(root, childrenDir, children ??= readChildren(childrenDir)).has(other);
    const times = letters
      .filter(({ from, body }) => (from
        ? !below(id, from.id) && !below(from.id, id)
        : typeof body === 'string' && body.startsWith('[telegram-connect]')))
      .map(({ ts }) => Math.floor(ts / 1000))
      .filter((t) => Number.isFinite(t) && t > 0);
    if (times.length === 0) return;
    const safeId = checkId(id);
    const file = join(stateDir, `${safeId}.mail.json`);
    const at = Math.max(...times);
    if (!(readJson(file)?.at >= at)) writeJson(file, { at });
    if (handed) writeText(join(stateDir, `${safeId}.mailin`), '');
  } catch { /* отметки почты вторичны, доставка и ход важнее */ }
}
