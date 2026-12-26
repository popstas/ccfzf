// За компом ли Стас: трекеры машин пишут `lastInputAt` (целое, секунды Unix, по
// часам машины) в ~/.ccfzf/windows/<машина>.json. Берётся самая поздняя отметка
// по всем файлам. Свежесть `generated` не проверяется: у спящей машины отметка
// стареет сама. Нет данных (старый файл, нет каталога, битый JSON) - «отошёл»:
// лучше прислать лишнее, чем держать вопрос вечно.
import { join } from 'node:path';
import { jsonFiles, readJson } from '../sources.mjs';

// Часы машины могут спешить: отметка дальше этого в будущем - мусор, а не «только что».
export const FUTURE_SKEW_SEC = 300;

// -> секунды Unix самой поздней отметки или null. `now` - секунды.
export function lastInputAt(windowsDir, now) {
  let best = null;
  for (const name of jsonFiles(windowsDir)) {
    const at = readJson(join(windowsDir, name))?.lastInputAt;
    if (!Number.isInteger(at) || at <= 0 || at > now + FUTURE_SKEW_SEC) continue;
    if (best === null || at > best) best = at;
  }
  return best;
}

export function isAway(windowsDir, afterSec, now) {
  const at = lastInputAt(windowsDir, now);
  return at === null || now - at >= afterSec;
}
