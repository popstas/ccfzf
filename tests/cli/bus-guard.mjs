// Сторож тестов шины (не тест). Достаточно импортировать, лучше первым:
// - процесс заканчивается сам, когда умирает тот, кто его запустил (например, node --test убит SIGKILL,
//   а тест ждёт вечно);
// - каталоги из tempDir убираются при любом конце процесса, кроме SIGKILL: после него убрать некому;
// - процессы из spawnChild заканчиваются вместе с тестом. После SIGKILL теста дочерний node замечает это
//   сам: сторож загружается и в него.
// Чего сторож не видит: таймер работает в цикле событий, и процесс, застрявший в синхронном коде, заметит
// смерть родителя, только когда выйдет из этого кода. Файл теста помнит родителя с момента загрузки сторожа:
// если тот умер раньше, этого не заметит никто.
import { spawn } from 'node:child_process';
import {
  chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync,
} from 'node:fs';
import { TEST_TMP } from './tmp.mjs';
import { join } from 'node:path';

const CHECK_MS = 500;
const KILL_WAIT_MS = 2000;
// Метка для процессов теста: pid и время запуска того, кто их запустил.
const STARTER = 'BUS_GUARD_STARTER';
// Этот аргумент загружает сторожа в дочерний node. В окружение его не кладём: он достался бы всем потомкам.
export const GUARD_ARG = `--import=${import.meta.url}`;

const dirs = new Set();
const children = new Set();
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Состояние, родитель и время запуска процесса, null - процесса нет. Имя в скобках может содержать
// пробелы и скобки. Другая ошибка чтения (например, нет свободных дескрипторов) - исключение: «не узнали»
// не значит «процесса нет».
export function procStat(pid) {
  let text;
  try {
    text = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ESRCH') return null;
    throw e;
  }
  const rest = text.slice(text.lastIndexOf(')') + 2).split(' ');
  return { state: rest[0], ppid: Number(rest[1]), started: Number(rest[19]) };
}

// Закончился ли именно этот процесс: pid могли отдать другому, а зомби уже ничего не делает.
export function hasEnded({ pid, started }) {
  let s;
  try { s = procStat(pid); } catch { return false; }
  return s === null || s.started !== started || s.state === 'Z';
}

// Каталог, который убирается сам: при конце процесса или раньше, через removeTree и removeTempDirs.
export function tempDir(prefix) {
  const dir = mkdtempSync(join(TEST_TMP, prefix));
  dirs.add(dir);
  return dir;
}

// Проверка могла оставить каталоги закрытыми, а в закрытом каталоге ничего не удалить.
function openUp(dir) {
  if (!lstatSync(dir).isDirectory()) return;
  chmodSync(dir, 0o700);
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) openUp(join(dir, ent.name)); // по ссылкам не ходим
  }
}

// Из списка каталог не убираем: после упавшей проверки её незаконченная работа может создать его снова.
export function removeTree(dir) {
  const options = { recursive: true, force: true, maxRetries: 3, retryDelay: 50 };
  try {
    rmSync(dir, options);
  } catch {
    openUp(dir);
    rmSync(dir, options);
  }
}

export function removeTempDirs() {
  for (const dir of dirs) {
    try { removeTree(dir); } catch (e) { process.stderr.write(`каталог не убран: ${dir}: ${e.message}\n`); }
  }
}

// Как spawn, но процесс закончится вместе с этим. В node сторож загружается сам. Для node --test это
// бесполезно (он загружает --import только в свои тесты), а через sh аргумент GUARD_ARG передают явно.
export function spawnChild(cmd, args, options = {}) {
  const guarded = cmd === process.execPath && !args.includes('--test') ? [GUARD_ARG, ...args] : args;
  const p = spawn(cmd, guarded, {
    ...options,
    env: { ...(options.env ?? process.env), [STARTER]: `${process.pid}:${procStat(process.pid).started}` },
  });
  if (p.pid === undefined) return p; // не запустился, дальше будет событие error
  children.add(p);
  p.once('exit', () => children.delete(p));
  return p;
}

// Уборка без цикла событий: её зовут и при выходе. Сначала добиваем свои процессы и ждём их конца:
// живой процесс мог бы создать уже убранный каталог заново.
function cleanUp() {
  const killed = [...children].filter((p) => p.exitCode === null && p.signalCode === null);
  for (const p of killed) p.kill('SIGKILL');
  const end = Date.now() + KILL_WAIT_MS;
  // Своих детей без цикла событий не дождаться: убитый остаётся зомби, поэтому pid ещё никому не отдали.
  const running = (p) => { try { const s = procStat(p.pid); return s !== null && s.state !== 'Z'; } catch { return true; } };
  while (killed.some(running) && Date.now() < end) pause(10);
  removeTempDirs();
}

process.on('exit', cleanUp);

// По умолчанию сигнал заканчивает процесс без события exit, и каталоги остались бы.
for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => process.exit(code));
}

// За кем следим:
// - за родителем: новый родитель сироты - не всегда pid 1, поэтому сравниваем с тем, что был при загрузке;
// - за тестом, который запустил этот процесс, даже если между ними есть другой (например, node --test).
//   Метка заодно закрывает случай, когда тест умер раньше, чем здесь загрузился сторож.
const parent = process.ppid;
const [pid, started] = (process.env[STARTER] ?? '').split(':').map(Number);
const starter = pid > 0 && started > 0 ? { pid, started } : null;

// Выходим через SIGKILL: обычный выход прошёл бы через чужие обработчики, а они могут писать в закрытый вывод.
function checkAlive() {
  if (process.ppid === parent && !(starter && hasEnded(starter))) return;
  try { cleanUp(); } finally { process.kill(process.pid, 'SIGKILL'); }
}
checkAlive();
// unref: закончившийся тест таймер не держит.
setInterval(checkAlive, CHECK_MS).unref();
