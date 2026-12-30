// claude-wt msg hook <tool>: тонкий вход хука. Он идёт на каждый Stop и SessionStart каждой сессии Claude, поэтому
// для claude без шины и для Stop сессии, которая не участник, отвечает сам: без графа шины и без цепочки процессов.
// Остальное - hook из msg.mjs с тем же stdin и тем же временем начала. Граф шины отсюда только динамическим импортом.
import { lstatSync, readSync } from 'node:fs';
import { EXIT } from '../out.mjs';
import { AGENTS } from '../agents.mjs';
import { busDir, checkId, memberFile } from '../bus/store.mjs';

// Вход хука целиком: в Stop есть последний ответ модели, он бывает больше письма.
export const HOOK_INPUT_MAX = 64 * 1024 * 1024;

// Прочитать из fd не больше max + 1 байт: больше max - уже отказ. Неблокирующий вход ждём понемногу.
export function readCapped(fd, max) {
  const chunks = [];
  let total = 0;
  const buf = Buffer.alloc(65536);
  for (;;) {
    let n;
    try {
      n = readSync(fd, buf, 0, Math.min(buf.length, max + 1 - total), null);
    } catch (e) {
      if (e.code === 'EAGAIN') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); continue; }
      if (e.code === 'EOF') break;
      throw e;
    }
    if (n === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
    total += n;
    if (total > max) break;
  }
  return Buffer.concat(chunks);
}

// Код ошибки lstat пути или null, если путь есть.
function lstatCode(path) {
  try { lstatSync(path); return null; } catch (e) { return e.code ?? 'unknown'; }
}

// Только для claude и только без подставной шины (её адаптеры могут быть другими). Время начала - до чтения stdin,
// stdin читается здесь один раз и уходит дальше как ctx.readStdin (ошибка чтения - тоже: адаптер запишет
// hook-failed). Каталога шины нет (ENOENT или ENOTDIR, как busExists адаптера) - код 0. Stop с годным session_id,
// у которого нет файла участника (ENOENT), - код 0: адаптер ответил бы так же, ничего не записав. Битый вход,
// SessionStart (там регистрация) и любой другой ответ lstat - дальше, в msg.mjs. codex сюда не попадает: его хук
// регистрирует и создаёт каталог шины сам.
export async function hook(rest, opts, env, ctx = {}) {
  const quiet = { code: EXIT.OK, text: (rest.length === 1 ? AGENTS[rest[0]]?.hookQuietStdout : null) ?? '' };
  // Форк-уточнение (`claude-wt session clarify`): ни участника шины, ни писем родителя.
  if (env.CLAUDE_WT_CLARIFY === '1') return quiet;
  try {
    let next = ctx;
    if (!ctx.bus && rest.length === 1 && rest[0] === 'claude') {
      const at = Date.now();
      let input;
      let failure = null;
      try {
        input = String((ctx.readStdin ?? (() => readCapped(0, HOOK_INPUT_MAX).toString('utf8')))());
      } catch (e) {
        failure = e;
      }
      const dir = busDir(env);
      const busCode = lstatCode(dir);
      if (busCode === 'ENOENT' || busCode === 'ENOTDIR') return quiet;
      if (!failure) {
        let event = null;
        try { event = JSON.parse(input); } catch { /* битый вход: решает адаптер */ }
        let id = null;
        if (event?.hook_event_name === 'Stop') {
          try { id = checkId(event.session_id); } catch { /* решает адаптер */ }
        }
        if (id && lstatCode(memberFile({ dir }, id)) === 'ENOENT') return quiet;
      }
      next = {
        ...ctx,
        at,
        readStdin: () => {
          if (failure) throw failure;
          return input;
        },
      };
    }
    // Сначала реестр адаптеров через msg: прямой вход через claude замыкает цикл импорта.
    const { hook: full } = await import('./msg.mjs');
    // При ошибке stdout письмо должно остаться в ящике. В тестах с подставной
    // шиной можно получить JSON через text или передать свой писатель.
    if (!ctx.bus && rest.length === 1 && AGENTS[rest[0]]?.hookMailStdout) {
      const { writeAll } = await import('../bus/adapters/claude.mjs');
      // Не держать members бесконечно, если читатель перестал разбирать канал.
      const writeMail = (value) => {
        const until = Date.now() + 1000;
        return writeAll(1, value + '\n', {
          pause(ms) {
            if (Date.now() >= until) throw new Error('hook stdout timeout');
            return new Promise(resolve => setTimeout(resolve, ms));
          },
        });
      };
      next = { ...ctx, writeMail };
    }
    return await full(rest, opts, env, next);
  } catch {
    return quiet;
  }
}
