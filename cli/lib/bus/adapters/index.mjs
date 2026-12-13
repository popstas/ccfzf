// Реестр адаптеров и шина для команд CLI.
import { procOf } from '../proc.mjs';
import { busDir } from '../store.mjs';
import { claude } from './claude.mjs';
import { codex } from './codex.mjs';
import { agy } from './agy.mjs';

export const ADAPTERS = { claude, codex, agy };

// Шина с настоящими адаптерами и /proc. CCFZF_PROC_DIR подменяет корень /proc (тесты), как остальные пути
// окружения; в таком корне должны быть self и stat, оканчивающиеся переводом строки. Ответ procOf уходит как
// есть: PROC_UNKNOWN (false) не становится null, а объект не копируется (processState узнаёт его по ссылке).
export function openBus(env = process.env) {
  const root = env.CCFZF_PROC_DIR;
  return {
    dir: busDir(env),
    adapters: ADAPTERS,
    env,
    now: () => Date.now(),
    procOf: root ? (pid) => procOf(pid, root) : procOf,
  };
}
