// claude-wt agent codex: запустить codex в этом терминале участником шины. Метка шины и имя - в окружении
// (их увидит SessionStart-хук codex), --no-daemon (окно без общего сервера), первый промпт без задачи:
// SessionStart приходит только после первого промпта. Код выхода - код codex.
import { terminalTitle } from '../codex-title.mjs';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { basename } from 'node:path';
import { EXIT } from '../out.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import {
  AGENT_ENV, cleanEnv, codex, codexBinary, FIRST_PROMPT, NAME_ENV, SPAWN_ENV,
} from '../bus/adapters/codex.mjs';
import { FLAGS_ENV } from '../bus/adapters/codex-sessions.mjs';
import { getMember, predictName } from '../bus/members.mjs';
import { checkId } from '../bus/store.mjs';
import { cleanName } from '../bus/render.mjs';

const refused = (error) => ({ code: EXIT.REFUSED, error });

// Собственный заголовок codex выключен: окно называется именем в шине, по нему менеджер привязывает окно к сессии.
// Проба 02.12 (codex 0.172, pty): с этим значением codex не пишет OSC 0/1/2 ни при старте, ни при ходе, ни после
// /clear; без него перебивает заголовок спиннером и темой разговора.
export const NO_TITLE = ['-c', 'tui.terminal_title=[]'];

// Итоговое имя в шине: если запрошенное занято живым участником, регистрация добавит номер. Заголовок ставится до
// запуска, поэтому номер считаем здесь, тем же правилом. Шину не прочитать - имя как есть (хук решит сам).
function finalName(env, name, id) {
  try {
    return predictName(openBus(env), name, id ?? null);
  } catch {
    return name;
  }
}

// Имя возобновлённого разговора - из его записи в шине (без блокировки, только чтение). Записи нет или её не
// прочитать - null: тогда имя по каталогу, как у нового окна.
function resumedName(env, id) {
  try {
    return cleanName(getMember(openBus(env), id)?.name) || null;
  } catch {
    return null;
  }
}

// rest: [tool, ...флаги codex] (флаги codex - после --). ctx (тесты): cwd.
export default async function agent(rest, opts, env, ctx = {}) {
  const [tool, ...flags] = rest;
  if (tool === undefined) return refused('agent needs a tool: claude-wt agent codex');
  if (tool !== 'codex') return refused(`unknown agent tool: ${tool} (only codex)`);
  if (opts.resume !== undefined) {
    try { checkId(opts.resume); } catch { return refused('--resume needs a codex session id'); }
  }
  if (opts.name !== undefined && cleanName(opts.name) === '') return refused('--name must not be empty');
  // Первый промпт из файла: вступление codex-ребёнку от session spawn (claude-wt-new передаёт <sid>.md). Он должен
  // сам просить ответ READY: SessionStart приходит только после первого промпта.
  let prompt = FIRST_PROMPT;
  if (opts['prompt-file'] !== undefined) {
    try { prompt = readFileSync(opts['prompt-file'], 'utf8'); } catch (e) {
      return refused(`--prompt-file: cannot read ${opts['prompt-file']}: ${typeof e?.code === 'string' ? e.code : 'error'}`);
    }
    if (prompt.trim() === '') return refused(`--prompt-file: ${opts['prompt-file']} is empty`);
  }
  const asked = cleanName(opts.name ?? (opts.resume === undefined ? null : resumedName(env, opts.resume))
    ?? `${basename(ctx.cwd ?? process.cwd()) || 'codex'}-codex`) || 'codex';
  const name = finalName(env, asked, opts.resume);
  // Имя и метка ставятся всегда: унаследованные от внешней сессии в codex не пройдут.
  // Без входных данных повтора хука (cleanEnv); бинарник - CODEX_BIN, иначе codex (процесса codex ещё нет).
  // spawn-id окна от claude-wt-new (session spawn --agent codex) cleanEnv снимает: его возвращаем, хук codex по нему
  // свяжет запись ребёнка со своим id.
  const spawnId = typeof env[SPAWN_ENV] === 'string' && env[SPAWN_ENV] !== '' ? env[SPAWN_ENV] : null;
  const runEnv = {
    ...cleanEnv(env),
    [AGENT_ENV]: 'codex',
    [NAME_ENV]: name,
    // Флаги запуска (после --) - в журнал codex-сессий: закрытый codex продолжается с ними же.
    [FLAGS_ENV]: JSON.stringify(flags),
    ...(spawnId !== null && { [SPAWN_ENV]: spawnId }),
  };
  const bin = codexBinary(null, env);
  const args = [...(opts.resume === undefined ? [] : ['resume', opts.resume]), '--no-daemon', ...NO_TITLE, ...flags, prompt];
  // Окно, которое хук не признает окном (флаги сделали из него подкоманду), в шину не вступило бы молча.
  if (codex.matchProcess({ comm: 'codex', argv: ['codex', ...args] }) !== 'interactive') {
    return refused(`with these codex flags the window would not join the bus: ${flags.join(' ')} (give a flag value as --flag=value)`);
  }
  // Как system(3): пока codex работает, Ctrl-C и Ctrl-\ в терминале (вне сырого режима) не убивают обёртку,
  // иначе codex остался бы читать терминал без неё. Сигнал получает и сам codex. Обработчик JS ловит сигнал и
  // во время spawnSync: снимаем его после.
  // Заголовок окна (OSC 0) - итоговое имя в шине; cleanName уже убрал управляющие символы.
  try { process.stdout.write(terminalTitle(name)); } catch { /* stdout закрыт: окну заголовок не нужен */ }
  const ignore = () => {};
  process.on('SIGINT', ignore);
  process.on('SIGQUIT', ignore);
  let r;
  try {
    r = spawnSync(bin, args, { stdio: 'inherit', env: runEnv, shell: false });
  } finally {
    process.off('SIGINT', ignore);
    process.off('SIGQUIT', ignore);
  }
  if (r.error) return refused(`cannot run codex: ${typeof r.error.code === 'string' ? r.error.code : 'error'}`);
  if (r.signal) return { code: 128 + (constants.signals[r.signal] ?? 0) };
  return { code: Number.isInteger(r.status) ? r.status : EXIT.REFUSED };
}
