// claude-wt session compact <session> [--min-idle <мин>] [--dry-run]: набрать
// `/compact` в поле ввода простаивающей сессии — просьба таймера автокомпакта
// пикера (решения Стаса 27.11, 2a): сжать контекст, пока кеш промпта ещё тёплый.
//
// Механика session type (готовность по реестру и state.json хуков, проба окна
// WezTerm, пустое поле `❯`, вставка, Enter после повторной проверки, журнал
// ~/.ccfzf/typed.jsonl), но текст фиксирован, вызывающая сессия не нужна и
// проверки «только дети» нет: зовёт пикер по ssh, сам он не сессия. Узость
// команды и есть ограничение — произвольный текст сюда не проходит, а
// session type остаётся только для детей.
//
// Отказы машинно различимы: поле `reason` (slug), `error` — текст для
// человека. Пикер пишет их в свой журнал. --min-idle меряется от `cacheAt`
// (последний ответ с кешем, `agent.cacheAt` в --state), а не от `updated`:
// idle-уведомление и хук fail двигают `updated` без запроса к API (решение
// coord 27.11). Верхнюю границу (кеш уже мёртв) проверяет пикер.
//
// Строка-намерение перед Enter (`command: "compact"`, `step: "enter"`,
// `atSec`) — маркер для хука wt-progress.sh: по ней PreCompact отличает
// автокомпакт от набранного руками и не меняет состояние просмотра.
import { EXIT } from '../out.mjs';
import { typeSession } from '../type-session.mjs';

export const TEXT = '/compact';
const USAGE = 'usage: session compact <session> [--min-idle <min>] [--dry-run]';
// Флаги общего разбора, которых у команды нет.
const FOREIGN = ['url', 'machine', 'enter', 'check', 'clear', 'tree', 'sessions', 'zone', 'kind', 'ask', 'clear-by'];

// Сам набор — общий с ботом claude-wt (type-session.mjs); здесь — разбор
// аргументов и проверки таймера: автокомпакт выключен, мало простоя.
export default async function sessionCompact(args, opts, env) {
  const dry = opts['dry-run'] === true;
  const minIdleRaw = opts['min-idle'];
  const minIdle = minIdleRaw === undefined ? null : Number(minIdleRaw);
  const refuse = (error) => ({ id: null, name: null, host: null, code: EXIT.REFUSED, ok: false, result: 'refused', reason: 'usage', error });

  if (args.length !== 1) return refuse(USAGE);
  const foreign = FOREIGN.find((k) => opts[k] !== undefined);
  if (foreign) return refuse(`--${foreign} is not an option of session compact; ${USAGE}`);
  if (minIdle !== null && !(Number.isFinite(minIdle) && minIdle >= 0 && /^\d+(\.\d+)?$/.test(minIdleRaw))) {
    return refuse(`--min-idle needs minutes, a number >= 0: ${minIdleRaw}`);
  }

  const entry = { command: 'compact', ...(minIdleRaw !== undefined ? { minIdle } : {}) };
  return typeSession(env, args[0], TEXT, {
    entry,
    dry,
    before: (row) => (row.autoCompact === false
      ? { reason: 'disabled', error: `auto-compact is turned off for ${row.title ?? row.id} (ccfzf --auto-compact ${row.id} on)` }
      : null),
    afterReady: (row) => {
      if (minIdle === null) return null;
      const cacheAt = Number(row.agent?.cacheAt) || 0;
      if (!cacheAt) return { reason: 'min-idle', error: 'no cacheAt for the session: idle time unknown, --min-idle cannot be checked' };
      const idle = (Date.now() / 1000 - cacheAt) / 60;
      if (idle < minIdle) return { reason: 'min-idle', error: `idle ${idle.toFixed(1)} min since cacheAt, less than --min-idle ${minIdle}` };
      return null;
    },
  });
}
