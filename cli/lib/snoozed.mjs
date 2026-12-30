// Отложенные сессии: кого откладывали (просьба агента `<id>.snooze.json` и отсрочки из пикера, поле
// `snoozed` файла трекера) и когда это видели в последний раз. Пишет claude-wt-bot в hints/snoozed.json;
// читают hooks/divergence.py (пометка ответа) и hooks/away.py (ждущие сессии). Времена - секунды Unix.
import { join } from 'node:path';
import { jsonFiles, paths, readJson } from './sources.mjs';
import { writeJson } from './bus/store.mjs';
import { hintsDir } from './limits-sweep.mjs';

// Дольше ответ на вопрос не ждут: запись нужна, только чтобы пометить строку журнала.
const KEEP_SEC = 7 * 24 * 3600;
const ID = /^[0-9A-Za-z][0-9A-Za-z_-]{5,127}$/;
const SUFFIX = '.snooze.json';

export function createSnoozed(env, { now = () => Math.floor(Date.now() / 1000) } = {}) {
  const file = join(hintsDir(env), 'snoozed.json');
  const { stateDir, windowsDir } = paths(env);

  // Действующие сейчас: id -> самый поздний срок из всех источников.
  const current = (at) => {
    const out = new Map();
    const add = (id, until) => {
      if (ID.test(id) && Number.isFinite(until) && until > at) out.set(id, Math.max(until, out.get(id) ?? 0));
    };
    for (const name of jsonFiles(stateDir)) {
      if (name.endsWith(SUFFIX)) add(name.slice(0, -SUFFIX.length), readJson(join(stateDir, name))?.until);
    }
    // Свежесть файла трекера не проверяется: у спящей машины отсрочка всё равно действует до срока.
    for (const name of jsonFiles(windowsDir)) {
      const snoozed = readJson(join(windowsDir, name))?.snoozed;
      if (snoozed && !Array.isArray(snoozed)) for (const [id, until] of Object.entries(snoozed)) add(id, until);
    }
    return out;
  };

  return {
    async sweep() {
      const at = now();
      // Пропала из источников раньше срока - отсрочку сняли: действует не дольше, чем её видели.
      const kept = Object.entries(readJson(file) ?? {}).filter(([id, v]) => ID.test(id) && at - v?.seen <= KEEP_SEC)
        .map(([id, v]) => [id, v.until > at ? { ...v, until: v.seen } : v]);
      for (const [id, until] of current(at)) kept.push([id, { until, seen: at }]);
      writeJson(file, Object.fromEntries(kept));
    },
  };
}
