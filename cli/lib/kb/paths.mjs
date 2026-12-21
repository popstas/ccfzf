// Где лежат базы и кеш kb; без node:sqlite, чтобы список проектов не тянул его.
import { homedir } from 'node:os';
import { join } from 'node:path';

// Каталог баз не писаемый: песочница codex (EROFS) или права.
export const isReadOnly = (e) => ['EROFS', 'EACCES', 'EPERM'].includes(e?.code);

export const kbDir = (env = process.env) => env.CLAUDE_WT_KB_DIR || join(env.HOME || homedir(), '.ccfzf', 'kb');
