// claude-wt agent codex: запустить codex в этом терминале участником шины. Метка шины и имя - в окружении
// (их увидит SessionStart-хук codex), --no-daemon (окно без общего сервера), первый промпт без задачи:
// SessionStart приходит только после первого промпта. Код выхода - код codex.
import { fileURLToPath } from 'node:url';
import { terminalTitle } from '../codex-title.mjs';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { basename } from 'node:path';
import { EXIT } from '../out.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { liveClaudeNames } from '../bus/adapters/claude.mjs';
import {
  AGENT_ENV, cleanEnv, codex, codexBinary, FIRST_PROMPT, NAME_ENV, SPAWN_ENV,
} from '../bus/adapters/codex.mjs';
import {
  agy, agyBinary, agyDirOf, cleanAgyEnv, readAnnotationTitle,
} from '../bus/adapters/agy.mjs';
import { FLAGS_ENV } from '../bus/adapters/codex-sessions.mjs';
import { getMember, predictName } from '../bus/members.mjs';
import { busDir, checkId } from '../bus/store.mjs';
import { cleanName } from '../bus/render.mjs';
import { paths } from '../sources.mjs';

const AGY_PTY = fileURLToPath(new URL('../bus/adapters/agy-pty.py', import.meta.url));

const refused = (error) => ({ code: EXIT.REFUSED, error });

// Собственный заголовок codex выключен: окно называется именем в шине, по нему менеджер привязывает окно к сессии.
// Проба 02.12 (codex 0.172, pty): с этим значением codex не пишет OSC 0/1/2 ни при старте, ни при ходе, ни после
// /clear; без него перебивает заголовок спиннером и темой разговора.
export const NO_TITLE = ['-c', 'tui.terminal_title=[]'];

// Итоговое имя в шине: если запрошенное занято живым участником шины или живой сессией Claude,
// добавится номер. Заголовок ставится до запуска, поэтому номер считаем здесь, тем же правилом.
// Шину не прочитать - имя как есть (хук решит сам).
function finalName(env, name, id) {
  try {
    const bus = openBus(env);
    return predictName(bus, name, id ?? null, liveClaudeNames(env, bus.procOf));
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

function resumedAgyName(env, id) {
  return resumedName(env, id) ?? (cleanName(readAnnotationTitle(agyDirOf(env), id) ?? '') || null);
}

function runWrapped(bin, args, runEnv, name, label) {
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
  if (r.error) return refused(`cannot run ${label}: ${typeof r.error.code === 'string' ? r.error.code : 'error'}`);
  if (r.signal) return { code: 128 + (constants.signals[r.signal] ?? 0) };
  return { code: Number.isInteger(r.status) ? r.status : EXIT.REFUSED };
}

function runAgy(flags, opts, env, ctx) {
  if (opts.resume !== undefined) {
    try { checkId(opts.resume); } catch { return refused('--resume needs an agy session id'); }
  }
  if (opts.name !== undefined && cleanName(opts.name) === '') return refused('--name must not be empty');
  // Ручной запуск (без --prompt-file) идёт без -i (решение 4a); дети от session-spawn передают --prompt-file.
  let prompt = null;
  if (opts['prompt-file'] !== undefined) {
    try { prompt = readFileSync(opts['prompt-file'], 'utf8'); } catch (e) {
      return refused(`--prompt-file: cannot read ${opts['prompt-file']}: ${typeof e?.code === 'string' ? e.code : 'error'}`);
    }
    if (prompt.trim() === '') return refused(`--prompt-file: ${opts['prompt-file']} is empty`);
  }
  const asked = cleanName(opts.name ?? (opts.resume === undefined ? null : resumedAgyName(env, opts.resume))
    ?? (basename(ctx.cwd ?? process.cwd()) || 'agy')) || 'agy';
  const name = finalName(env, asked, opts.resume);
  const spawnId = typeof env[SPAWN_ENV] === 'string' && env[SPAWN_ENV] !== '' ? env[SPAWN_ENV] : null;
  const runEnv = {
    ...cleanAgyEnv(env),
    [AGENT_ENV]: 'agy',
    [NAME_ENV]: name,
    CCFZF_AGY_NAME: name,
    ...(spawnId !== null && { [SPAWN_ENV]: spawnId }),
  };
  const bin = agyBinary(null, env);
  const agyArgs = [
    ...(opts.resume === undefined ? [] : ['-r', opts.resume]),
    ...flags,
    ...(prompt === null ? [] : ['-i', prompt]),
  ];
  if (agy.matchProcess({ comm: 'agy', argv: ['agy', ...agyArgs] }) !== 'interactive') {
    return refused(`with these agy flags the window would not join the bus: ${flags.join(' ')}`);
  }
  const ptyArgs = [
    AGY_PTY,
    '--bus-dir', busDir(env),
    '--state-dir', paths(env).stateDir,
    '--', bin, ...agyArgs,
  ];
  return runWrapped('python3', ptyArgs, runEnv, name, 'agy');
}

// rest: [tool, ...флаги агента] (флаги агента - после --). ctx (тесты): cwd.
export default async function agent(rest, opts, env, ctx = {}) {
  const [tool, ...flags] = rest;
  if (tool === undefined) return refused('agent needs a tool: claude-wt agent codex|agy');
  if (tool === 'agy') return runAgy(flags, opts, env, ctx);
  if (tool !== 'codex') return refused(`unknown agent tool: ${tool} (only codex, agy)`);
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
    ?? (basename(ctx.cwd ?? process.cwd()) || 'codex')) || 'codex';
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
  return runWrapped(bin, args, runEnv, name, 'codex');
}
