// claude-wt inbox open --spec <base64(JSON)>: открыть сессию на файл входящих (ADR 0004).
// Менеджер на nb следит за папкой и по ssh запускает эту команду в окне терминала с одним слотом `{specB64}`;
// поведение нынешних скриптов `*-incoming` собрано здесь: проверка spec (cli/lib/inbox-spec.mjs), `once`
// (дубль -> duplicates/), перенос в processed/, строка в лог, затем `claude -n <name> [--session-id <id>] "/<skill> @<dest>"`.
// cwd - каталог вольта (cd делает шаблон менеджера), file - путь от него.
//
// Свои коды выхода, вывод - текст для окна, не JSON (дальше идёт интерактивный claude):
//   0  claude отработал (его код пробрасывается, кроме 129/130/143), дубль или once-файл уже обработан - сессии нет
//   1  spec отказан или перенос не удался: на диске ничего не тронуто, в лог не пишется (путь лога из spec)
//   2  файла нет ни в корне, ни в processed/
// На 1 и 2 в терминале окно ждёт Enter, иначе причина исчезла бы вместе с окном (решение 8a).
// Не `exec`: Node так не умеет, claude идёт дочерним процессом с тем же терминалом, код выхода - его. Исключение -
// закрытие по HUP, INT, TERM (129/130/143, `session close` шлёт SIGTERM): это 0, как у `claude-wt-new`, иначе
// терминал на nb оставляет окно с `Exited with code 143`.
import { appendFileSync, existsSync, linkSync, lstatSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { parseSpec } from '../inbox-spec.mjs';
import { legacyPaths, liveAgents } from '../legacy.mjs';

const CODE = { OK: 0, REFUSED: 1, NOT_FOUND: 2 };
const DEFAULT_LOG = '~/log/inbox.log';
const CLOSED_CODES = new Set([129, 130, 143]);

const pad = (n) => String(n).padStart(2, '0');

// Что лежит по пути: 'file' (обычный файл), 'other' (симлинк, каталог: переносить нельзя), null (нет).
// Ошибка доступа - не «нет файла»: бросается и кончается отказом 1, а не ложным кодом 2.
function probe(p) {
  try {
    return lstatSync(p).isFile() ? 'file' : 'other';
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * Перенос без замены: link + unlink. Назначение уже есть - 'exists', файл-источник пропал (его взял параллельный
 * запуск) - 'gone'. Одно имя назначения достаётся ровно одному запуску, второй не затирает архив.
 */
export function moveNoReplace(src, dest) {
  try {
    linkSync(src, dest);
  } catch (e) {
    if (e.code === 'EEXIST') return 'exists';
    // ENOENT и когда источника нет, и когда нет каталога назначения: источник на месте - это сбой переноса.
    if (e.code === 'ENOENT' && probe(src) === null) return 'gone';
    throw e;
  }
  // Что стало с именем источника после link. Новый файл на его месте (syncthing довёз) - не наш, его не трогаем,
  // а наш лежит в dest. Симлинк на месте источника подменили до link - свою ссылку убираем и отказываем. Не вышло
  // удалить источник - откат ссылки, иначе повтор сочтёт файл дублем и сессии не будет.
  let s;
  try { s = lstatSync(src); } catch (e) { if (e.code === 'ENOENT') return 'moved'; throw e; }
  if (s.ino !== lstatSync(dest).ino) return 'moved';
  if (!s.isFile()) {
    unlinkSync(dest);
    throw new Error(`${src} is not a regular file`);
  }
  try {
    unlinkSync(src);
  } catch (e) {
    if (e.code === 'ENOENT') return 'moved';
    try { unlinkSync(dest); } catch { /* уже нет */ }
    throw e;
  }
  return 'moved';
}

// Исполняемый claude: CLAUDE_BIN, иначе там, куда его ставит установщик (как умолчание старых скриптов; в окне ssh
// каталога может не быть в PATH), иначе `claude` из PATH. Одно имя и для запуска, и для `claude agents --json`.
function claudeBin(env) {
  if (env.CLAUDE_BIN) return env.CLAUDE_BIN;
  const own = env.HOME ? join(env.HOME, '.local', 'bin', 'claude') : '';
  return own && existsSync(own) ? own : 'claude';
}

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
    const withBin = { ...env, CLAUDE_BIN: claudeBin(env) };
    for (const s of liveAgents(legacyPaths(withBin), withBin, { pipe: true })) {
      if (typeof s?.name === 'string' && (s.pid ?? 0) > 0) names.add(s.name);
    }
    return names;
  };
}

function defaultHold() {
  return new Promise((resolve) => {
    process.stderr.write('Press Enter to close this window.\n');
    const done = () => {
      process.stdin.removeListener('data', done);
      process.stdin.removeListener('end', done);
      process.stdin.pause(); // иначе открытый stdin держит процесс, и окно не закроется
      resolve();
    };
    process.stdin.on('data', done);
    process.stdin.on('end', done);
    process.stdin.resume();
  });
}

function defaultSpawn(bin, args, env) {
  const r = spawnSync(bin, args, { stdio: 'inherit', env });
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

  let srcKind; let destKind;
  try {
    srcKind = probe(spec.file);
    destKind = probe(dest);
  } catch (e) {
    return fail(CODE.REFUSED, `cannot look at ${spec.file} or ${dest}: ${e.message}`);
  }
  // Симлинк или каталог: перенос сдвинул бы саму ссылку, и @<dest> не прочитался бы.
  for (const [kind, path] of [[srcKind, spec.file], [destKind, dest]]) {
    if (kind === 'other') return fail(CODE.REFUSED, `${path} is not a regular file (a symlink or a directory), not touching it`);
  }

  // Дубль: файл уходит в duplicates/ без замены (link + unlink), имя - с меткой времени и, при занятом, -2, -3.
  const duplicate = (why) => {
    const dupDir = posix.join(fileDir, spec.duplicatesDir);
    try {
      mkdirSync(dupDir, { recursive: true });
      for (let n = 1; n < 1000; n++) {
        const dup = posix.join(dupDir, `${key}.${stamp(now(), true)}${n > 1 ? `-${n}` : ''}.md`);
        const r = moveNoReplace(spec.file, dup);
        if (r === 'exists') continue;
        if (r === 'gone') return taken();
        note(`duplicate: ${spec.file} -> ${dup}, ${why}, no session`);
        process.stdout.write(`${who}: ${base} is a duplicate - ${why}; moved to ${dup}, no session\n`);
        return CODE.OK;
      }
      return fail(CODE.REFUSED, `no free name for a duplicate of ${spec.file} in ${dupDir}`);
    } catch (e) {
      return fail(CODE.REFUSED, `cannot move ${spec.file} to ${dupDir}: ${e.message}`);
    }
  };
  // Файл только что взял параллельный запуск: он и откроет сессию (once).
  const taken = () => {
    // Исчез и в архиве не появился (никто не переносил) - это потеря файла, а не параллельный запуск.
    let archived = false;
    try { archived = probe(dest) === 'file'; } catch { /* как нет */ }
    if (!archived) {
      note(`missing: ${spec.file}`);
      return fail(CODE.NOT_FOUND, `file not found: ${spec.file} (gone while checking, not in ${posix.join(fileDir, spec.processedDir)}/)`);
    }
    note(`skip: ${spec.file} was taken by a parallel run, no new session`);
    process.stdout.write(`${who}: ${base} was taken by a parallel run, no new session\n`);
    return CODE.OK;
  };

  if (srcKind === null) {
    if (destKind === null) {
      note(`missing: ${spec.file}`);
      return fail(CODE.NOT_FOUND, `file not found: ${spec.file} (and not in ${posix.join(fileDir, spec.processedDir)}/)`);
    }
    if (spec.retry) {
      // Повтор потерянного окна: файл уже унесён в processed/ (syncthing на nb отстал) - окно было, второго не нужно.
      note(`retry skipped: ${spec.file} already processed (${dest}), no new session`);
      process.stdout.write(`${who}: ${base} was already processed (${dest}), retry: no new session\n`);
      return CODE.OK;
    }
    if (spec.once) {
      note(`skip: ${spec.file} already processed, no new session`);
      process.stdout.write(`${who}: ${base} was already processed (${dest}), no new session\n`);
      return CODE.OK;
    }
    // once: false - сессия открывается снова из processed/ (повторный запуск потерянного окна).
  } else {
    if (spec.once) {
      let why = destKind ? `already processed (${dest})` : '';
      if (!why) {
        let live = new Set();
        try { live = liveNames(); } catch (e) {
          process.stderr.write(`claude-wt: inbox open: cannot list live sessions (${e.message}), taking none\n`);
        }
        const running = [spec.canonicalName, spec.name].find((n) => n && live.has(n));
        if (running) why = `session ${running} is live`;
      }
      if (why) return duplicate(why);
    }
    try {
      mkdirSync(posix.dirname(dest), { recursive: true });
      if (spec.once) {
        // Без замены: два запуска на один ключ не затрут архив, второй получит дубль.
        const r = moveNoReplace(spec.file, dest);
        if (r === 'exists') return duplicate(`already processed (${dest})`);
        if (r === 'gone') return taken();
      } else {
        try {
          renameSync(spec.file, dest);
        } catch (e) {
          // Параллельный запуск успел раньше: файл уже в processed/ - открываем оттуда.
          if (!(e.code === 'ENOENT' && probe(spec.file) === null && probe(dest) === 'file')) throw e;
        }
      }
    } catch (e) {
      return fail(CODE.REFUSED, `cannot move ${spec.file} to ${dest}: ${e.message}`);
    }
  }

  note(`open: ${dest} as ${spec.name} (${spec.skill})`);
  const bin = claudeBin(env);
  const id = spec.sessionId ? ['--session-id', spec.sessionId] : [];
  const r = spawn(bin, ['-n', spec.name, ...id, `/${spec.skill} @${dest}`], env);
  if (r.error) return fail(r.code, `cannot start ${bin}: ${r.error}`);
  return CLOSED_CODES.has(r.code) ? CODE.OK : r.code;
}
