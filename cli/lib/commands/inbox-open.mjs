// claude-wt inbox open --spec <base64(JSON)>: открыть сессию на файл входящих (ADR 0004).
// Менеджер на nb следит за папкой и по ssh запускает эту команду в окне терминала с одним слотом `{specB64}`;
// поведение нынешних скриптов `*-incoming` собрано здесь: проверка spec (cli/lib/inbox-spec.mjs), `once`
// (дубль -> duplicates/), перенос в processed/, строка в лог, затем `claude -n <name> "/<skill> @<dest>"`.
// cwd - каталог вольта (cd делает шаблон менеджера), file - путь от него.
//
// Свои коды выхода, вывод - текст для окна, не JSON (дальше идёт интерактивный claude):
//   0  claude отработал (его код пробрасывается), дубль или once-файл уже обработан - сессии нет
//   1  spec отказан или перенос не удался: на диске ничего не тронуто, в лог не пишется (путь лога из spec)
//   2  файла нет ни в корне, ни в processed/
// На 1 и 2 в терминале окно ждёт Enter, иначе причина исчезла бы вместе с окном (решение 8a).
// Не `exec`: Node так не умеет, claude идёт дочерним процессом с тем же терминалом, код выхода - его.
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { parseSpec } from '../inbox-spec.mjs';
import { legacyPaths, liveAgents } from '../legacy.mjs';

const CODE = { OK: 0, REFUSED: 1, NOT_FOUND: 2 };
const DEFAULT_LOG = '~/log/inbox.log';

const pad = (n) => String(n).padStart(2, '0');
const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

function stamp(d, compact) {
  const date = `${d.getFullYear()}${compact ? '' : '-'}${pad(d.getMonth() + 1)}${compact ? '' : '-'}${pad(d.getDate())}`;
  const time = `${pad(d.getHours())}${compact ? '' : ':'}${pad(d.getMinutes())}${compact ? '' : ':'}${pad(d.getSeconds())}`;
  return compact ? `${date}-${time}` : `${date} ${time}`;
}

function logPath(spec, env) {
  const raw = env.CCFZF_INBOX_LOG || spec.log || DEFAULT_LOG;
  return raw.startsWith('~/') ? join(env.HOME || legacyPaths(env).home, raw.slice(2)) : raw;
}

// Живые сессии, как их видит `claude agents --json` (то же, что `session find`): имя -> есть ли процесс.
// Не ответил - сессий нет: потерять входящее хуже, чем открыть второе окно (поведение скрипта).
function defaultLiveNames(env) {
  return () => {
    const names = new Set();
    for (const s of liveAgents(legacyPaths(env), env, { pipe: true })) {
      if (typeof s?.name === 'string' && (s.pid ?? 0) > 0) names.add(s.name);
    }
    return names;
  };
}

function defaultHold() {
  return new Promise((resolve) => {
    process.stderr.write('Press Enter to close this window.\n');
    process.stdin.once('data', resolve);
    process.stdin.once('end', resolve);
    process.stdin.resume();
  });
}

function defaultSpawn(bin, args, env) {
  const run = (b) => spawnSync(b, args, { stdio: 'inherit', env });
  let r = run(bin);
  // `claude` не в PATH окна - как ставит его установщик.
  if (r.error?.code === 'ENOENT' && bin === 'claude' && env.HOME) r = run(join(env.HOME, '.local', 'bin', 'claude'));
  if (r.error) return { code: CODE.REFUSED, error: r.error.message };
  if (r.signal) return { code: 128 + (osConstants.signals[r.signal] ?? 0) };
  return { code: r.status ?? CODE.REFUSED };
}

function parseArgs(argv) {
  if (argv[0] === '-h' || argv[0] === '--help') return { help: true };
  if (argv[0] !== 'open') return { error: argv[0] ? `unknown command: inbox ${argv[0]}` : 'inbox needs an action: open' };
  let spec;
  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '-h' || a === '--help') return { help: true };
    if (spec !== undefined) return { error: `inbox open takes only --spec, got: ${a}` };
    if (a === '--spec') {
      spec = rest[++i];
      if (spec === undefined) return { error: '--spec needs a value' };
    } else if (a.startsWith('--spec=')) spec = a.slice('--spec='.length);
    else return { error: a.startsWith('-') ? `unknown option: ${a}` : `inbox open takes only --spec, got: ${a}` };
  }
  if (spec === undefined) return { error: 'inbox open needs --spec <base64-JSON>' };
  return { spec };
}

/**
 * @param {string[]} argv после `inbox`
 * @param {object} env
 * @param {{usage?: string, deps?: {liveNames?: () => Set<string>, hold?: () => Promise<void>, tty?: boolean,
 *   spawn?: (bin: string, args: string[], env: object) => {code: number, error?: string}, now?: () => Date}}} [opts]
 * @returns {Promise<number>} код выхода
 */
export default async function inboxOpen(argv, env, { usage = '', deps = {} } = {}) {
  const liveNames = deps.liveNames ?? defaultLiveNames(env);
  const hold = deps.hold ?? defaultHold;
  const tty = deps.tty ?? Boolean(process.stdin.isTTY && process.stderr.isTTY);
  const spawn = deps.spawn ?? defaultSpawn;
  const now = deps.now ?? (() => new Date());

  // Отказ: причина на stderr, в терминале - ждать Enter.
  const fail = async (code, message) => {
    process.stderr.write(`claude-wt: inbox open: ${message}\n`);
    if (tty) await hold();
    return code;
  };

  const args = parseArgs(argv);
  if (args.help) { process.stdout.write(usage); return CODE.OK; }
  if (args.error) return fail(CODE.REFUSED, args.error);
  const parsed = parseSpec(args.spec);
  if (parsed.error) return fail(CODE.REFUSED, parsed.error);
  const spec = parsed.spec;

  const log = logPath(spec, env);
  const note = (line) => {
    try {
      mkdirSync(dirname(log), { recursive: true });
      appendFileSync(log, `${stamp(now(), false)} [${spec.inbox}] ${line}\n`);
    } catch (e) {
      process.stderr.write(`claude-wt: inbox open: cannot write the log ${log}: ${e.message}\n`);
    }
  };

  const base = posix.basename(spec.file);
  const key = base.replace(/\.md$/i, '');
  const fileDir = posix.dirname(spec.file);
  const dest = posix.join(fileDir, spec.processedDir, base);
  const who = `inbox open [${spec.inbox}]`;

  if (!isFile(spec.file)) {
    if (!isFile(dest)) {
      note(`missing: ${spec.file}`);
      return fail(CODE.NOT_FOUND, `file not found: ${spec.file} (and not in ${posix.join(fileDir, spec.processedDir)}/)`);
    }
    if (spec.once) {
      note(`skip: ${spec.file} already processed, no new session`);
      process.stdout.write(`${who}: ${base} was already processed (${dest}), no new session\n`);
      return CODE.OK;
    }
    // once: false - сессия открывается снова из processed/ (повторный запуск потерянного окна).
  } else {
    if (spec.once) {
      let why = '';
      if (isFile(dest)) why = `already processed (${dest})`;
      else {
        let live = new Set();
        try { live = liveNames(); } catch (e) {
          process.stderr.write(`claude-wt: inbox open: cannot list live sessions (${e.message}), taking none\n`);
        }
        const running = [spec.canonicalName, spec.name].find((n) => n && live.has(n));
        if (running) why = `session ${running} is live`;
      }
      if (why) {
        const dupDir = posix.join(fileDir, spec.duplicatesDir);
        let dup = posix.join(dupDir, `${key}.${stamp(now(), true)}.md`);
        for (let n = 2; existsSync(dup); n++) dup = posix.join(dupDir, `${key}.${stamp(now(), true)}-${n}.md`);
        try {
          mkdirSync(dupDir, { recursive: true });
          renameSync(spec.file, dup);
        } catch (e) {
          return fail(CODE.REFUSED, `cannot move ${spec.file} to ${dup}: ${e.message}`);
        }
        note(`duplicate: ${spec.file} -> ${dup}, ${why}, no session`);
        process.stdout.write(`${who}: ${base} is a duplicate - ${why}; moved to ${dup}, no session\n`);
        return CODE.OK;
      }
    }
    try {
      mkdirSync(posix.dirname(dest), { recursive: true });
      renameSync(spec.file, dest);
    } catch (e) {
      return fail(CODE.REFUSED, `cannot move ${spec.file} to ${dest}: ${e.message}`);
    }
  }

  note(`open: ${dest} as ${spec.name} (${spec.skill})`);
  const claudeBin = env.CLAUDE_BIN || 'claude';
  const r = spawn(claudeBin, ['-n', spec.name, `/${spec.skill} @${dest}`], env);
  if (r.error) return fail(r.code, `cannot start ${claudeBin}: ${r.error}`);
  return r.code;
}
