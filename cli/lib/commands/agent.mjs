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
import { AGENTS, perAgent } from '../agents.mjs';
import { openBus } from '../bus/adapters/index.mjs';
import { liveClaudeNames } from '../bus/adapters/claude.mjs';
import {
  AGENT_ENV, cleanEnv, codex, codexBinary, FIRST_PROMPT, NAME_ENV, RESUME_PROMPT, SPAWN_ENV,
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

// Возобновление разговора по агенту: отказ на неверный id и откуда взять имя.
const RESUME = perAgent({
  codex: { needsId: '--resume needs a codex session id', name: resumedName },
  agy: { needsId: '--resume needs an agy session id', name: resumedAgyName },
}, (r) => r.spawnable);

// Общее начало запуска: --resume, --name, --prompt-file, имя в шине (без --name - из разговора, каталога или ключа
// агента) и spawn-id окна. {refusal} или {prompt, name, spawnId}; prompt - null без --prompt-file.
function prelude(tool, opts, env, ctx) {
  const resume = RESUME[tool];
  if (opts.resume !== undefined) {
    try { checkId(opts.resume); } catch { return { refusal: refused(resume.needsId) }; }
  }
  if (opts.name !== undefined && cleanName(opts.name) === '') return { refusal: refused('--name must not be empty') };
  let prompt = null;
  if (opts['prompt-file'] !== undefined) {
    try { prompt = readFileSync(opts['prompt-file'], 'utf8'); } catch (e) {
      return { refusal: refused(`--prompt-file: cannot read ${opts['prompt-file']}: ${typeof e?.code === 'string' ? e.code : 'error'}`) };
    }
    if (prompt.trim() === '') return { refusal: refused(`--prompt-file: ${opts['prompt-file']} is empty`) };
  }
  const asked = cleanName(opts.name ?? (opts.resume === undefined ? null : resume.name(env, opts.resume))
    ?? (basename(ctx.cwd ?? process.cwd()) || tool)) || tool;
  const spawnId = typeof env[SPAWN_ENV] === 'string' && env[SPAWN_ENV] !== '' ? env[SPAWN_ENV] : null;
  return { prompt, name: finalName(env, asked, opts.resume), spawnId };
}

function runAgy(flags, opts, env, ctx) {
  // Ручной запуск (без --prompt-file) идёт без -i (решение 4a); дети от session-spawn передают --prompt-file.
  const { refusal, prompt, name, spawnId } = prelude('agy', opts, env, ctx);
  if (refusal) return refusal;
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

// codex 0.180 не поднимает выгруженный разговор с --add-dir («Cannot confirm --add-dir in the current workspace
// before resuming»). Каталоги первого запуска он при --sandbox берёт из самого разговора.
function withoutAddDir(flags) {
  return flags.filter((f, i) => f !== '--add-dir' && flags[i - 1] !== '--add-dir' && !f.startsWith('--add-dir='));
}

function runCodex(flags, opts, env, ctx) {
  // Первый промпт из файла: вступление codex-ребёнку от session spawn (claude-wt-new передаёт <sid>.md). Он должен
  // сам просить ответ READY: SessionStart приходит только после первого промпта.
  const start = prelude('codex', opts, env, ctx);
  if (start.refusal) return start.refusal;
  const { name, spawnId } = start;
  const prompt = start.prompt ?? (opts.resume === undefined ? FIRST_PROMPT : RESUME_PROMPT);
  // Имя и метка ставятся всегда: унаследованные от внешней сессии в codex не пройдут.
  // Без входных данных повтора хука (cleanEnv); бинарник - CODEX_BIN, иначе codex (процесса codex ещё нет).
  // spawn-id окна от claude-wt-new (session spawn --agent codex) cleanEnv снимает: его возвращаем, хук codex по нему
  // свяжет запись ребёнка со своим id.
  const runEnv = {
    ...cleanEnv(env),
    [AGENT_ENV]: 'codex',
    [NAME_ENV]: name,
    // Флаги запуска (после --) - в журнал codex-сессий: закрытый codex продолжается с ними же.
    [FLAGS_ENV]: JSON.stringify(flags),
    ...(spawnId !== null && { [SPAWN_ENV]: spawnId }),
  };
  const bin = codexBinary(null, env);
  // Промпт из файла - после `--`: начатый с `-` codex читает флагом, а одно слово (`review`) - подкомандой.
  const tail = start.prompt === null ? [prompt] : ['--', prompt];
  const args = [
    ...(opts.resume === undefined ? [] : ['resume', opts.resume]),
    '--no-daemon', ...NO_TITLE, ...(opts.resume === undefined ? flags : withoutAddDir(flags)), ...tail,
  ];
  // Окно, которое хук не признает окном (флаги сделали из него подкоманду), в шину не вступило бы молча.
  if (codex.matchProcess({ comm: 'codex', argv: ['codex', ...args] }) !== 'interactive') {
    return refused(`with these codex flags the window would not join the bus: ${flags.join(' ')} (give a flag value as --flag=value)`);
  }
  return runWrapped(bin, args, runEnv, name, 'codex');
}

const RUN = perAgent({ codex: runCodex, agy: runAgy }, (r) => r.spawnable);

// rest: [tool, ...флаги агента] (флаги агента - после --). ctx (тесты): cwd.
export default async function agent(rest, opts, env, ctx = {}) {
  const [tool, ...flags] = rest;
  if (tool === undefined) return refused('agent needs a tool: claude-wt agent codex|agy');
  if (!AGENTS[tool]?.spawnable) return refused(`unknown agent tool: ${tool} (only codex, agy)`);
  return RUN[tool](flags, opts, env, ctx);
}
