// Очередь придержанных вопросов (`notify --when-away`, held/<OP_ID>.json): когда
// слать, когда ждать, когда снять. Решает чистая heldVerdict; sweepHeld обходит
// очередь, ходит по диску только через зависимости (тесты подменяют их).
//
// Порядок записи при отправке: op `held` → `sending` → sendNotification пишет
// `sent` (или `unknown`) → запись снимается. Упали на любом шаге - при следующем
// обходе у записи op уже не `held`, она снимается, второго сообщения нет:
// `sending` значит «могло уйти», сообщение лучше потерять, чем прислать дважды.
// Запись снимается и когда notify снял op (`dropped`, superseded) и не успел снять
// запись.
//
// asked.json и state.json пишет хук: wt-progress.sh кладёт asked.json (mv) раньше,
// чем state.json со state `review`, так что читатель, увидевший `review`, уже
// находит asked.json - правило 3 не ждёт лишнего такта.
import { AGENTS } from '../agents.mjs';

export const RETRY_AFTER_MS = 60 * 1000;

const OWN = new Set(['human', 'head']);

// -> { action: 'send' | 'wait' | 'drop', reason? }. asked - есть ли <id>.asked.json,
// live - жива ли сессия ('unknown' - узнать не удалось: ждать), away - Стас отошёл. state - <id>.state.json или null.
export function heldVerdict({ rec, state, asked, live, away }) {
  if (!live) return { action: 'drop', reason: 'closed' };
  if (live === 'unknown') return { action: 'wait' };
  // Без файла состояния (нет хуков) судить о ходах нечем: решают только live и away.
  if (state) {
    // У agy `question` - подтверждение инструмента посреди хода (hooks/agy-title.py), ход не кончен.
    const active = state.state === 'active' || (AGENTS[rec.tool]?.questionMidTurn && state.state === 'question');
    // Новый ход от Стаса или head - вопрос получил ответ, даже если head ещё работает над ним.
    if (state.turnAt !== rec.turnAt && OWN.has(state.turnFrom)) return { action: 'drop', reason: 'answered' };
    // notify зовут до конца хода, asked.json появляется после него.
    if (rec.questions > 0 && !asked) return active ? { action: 'wait' } : { action: 'drop', reason: 'answered' };
    if (rec.questions === 0 && state.turnAt === rec.turnAt && active) return { action: 'wait' };
  }
  return { action: away ? 'send' : 'wait' };
}

// Один обход. read: {state(id), asked(id), live(id, rec)}; away() - лениво, раз за обход;
// send(rec) -> результат sendNotification; retryAt - Map op → время (мс) следующей попытки.
export async function sweepHeld({ store, read, away, send, log, now = Date.now, retryAt = new Map(), stopping = () => false }) {
  const recs = store.listHeld();
  let isAway;
  const drop = (rec, reason, mark = false) => {
    if (mark) store.putOp(rec.op, { state: 'dropped', reason, sessionId: rec.sessionId, at: now() });
    store.dropHeld(rec.op);
    retryAt.delete(rec.op);
    log({ event: 'held-dropped', op: rec.op, reason });
  };
  for (const rec of recs) {
    if (stopping()) return;
    const op = store.getOp(rec.op);
    if (op?.state !== 'held') {
      drop(rec, !op ? 'op-missing' : op.state === 'sent' ? 'sent' : op.state === 'dropped' ? 'dropped' : 'interrupted');
      continue;
    }
    isAway ??= away();
    const v = heldVerdict({
      rec, state: read.state(rec.sessionId), asked: read.asked(rec.sessionId), live: read.live(rec.sessionId, rec), away: isAway,
    });
    if (v.action === 'drop') { drop(rec, v.reason, true); continue; }
    if (v.action === 'wait' || (retryAt.get(rec.op) ?? 0) > now()) continue;

    store.putOp(rec.op, { state: 'sending', sessionId: rec.sessionId, at: now() });
    let r;
    try {
      r = await send(rec);
    } catch (e) {
      // op остался `sending`: следующий обход снимет запись как interrupted.
      log({ event: 'held-failed', op: rec.op, error: e?.message ?? String(e) });
      continue;
    }
    if (r?.code === 0) {
      store.dropHeld(rec.op);
      retryAt.delete(rec.op);
      log({ event: 'held-sent', op: rec.op, sessionId: rec.sessionId });
    } else if (r?.delivered === false) {
      // Telegram отказал до первой части: ничего не ушло, можно повторить.
      store.putOp(rec.op, { state: 'held', sessionId: rec.sessionId, at: op.at });
      retryAt.set(rec.op, now() + RETRY_AFTER_MS);
      log({ event: 'held-retry', op: rec.op, error: r.error });
    } else {
      // Ответа нет: могло уйти (op `unknown`), второй раз не шлём.
      drop(rec, 'unknown');
    }
  }
}
