// Уход закрытой сессии из шины (session close). Лёгкий модуль: граф шины (адаптеры, участники, ящики)
// грузится, только если у сессии есть запись участника или ящик.
import { existsSync, lstatSync } from 'node:fs';
import {
  busDir, journal, mailDir, memberFile,
} from './store.mjs';
import { errorText } from './render.mjs';

// Пути точно нет (ENOENT). Любая другая ошибка - «не знаем», то есть не нет.
function absent(path) {
  try { lstatSync(path); return false; } catch (e) { return e.code === 'ENOENT'; }
}

// Как по msg leave: запись участника, ящик, запись приёмника, свои сроки ответа и записи handed, где сессия
// получатель или отправитель. Каталога шины нет - ничего не создаём. Никогда не бросает. О сбое после
// открытия шины - строка close-failed в журнале (код ошибки или короткая причина, без путей).
export async function forgetSession(env, id) {
  let bus = null;
  try {
    const dir = busDir(env);
    if (!existsSync(dir)) return;
    // Сессия в шину не вступала (ни записи, ни ящика): без блокировок и без графа шины уходим. Иначе каждый
    // close оставлял бы файлы блокировок, а голова закрывает сотни детей. Любой другой ответ lstat - удаление,
    // как обычно. Вступила ровно в эту секунду - её уберёт чистка через 7 дней после закрытия процесса.
    if (absent(memberFile({ dir }, id)) && absent(mailDir({ dir }, id))) return;
    const { openBus } = await import('./adapters/index.mjs');
    bus = openBus(env);
    const { removeMember } = await import('./members.mjs');
    await removeMember(bus, id);
  } catch (e) {
    if (!bus) return;
    try {
      journal(bus, { ev: 'close-failed', id, error: typeof e?.code === 'string' ? e.code : errorText(e) });
    } catch {}
  }
}
