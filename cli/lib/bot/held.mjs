// Очередь придержанных сообщений (`notify --when-away`, held/<OP_ID>.json): когда
// слать, когда ждать, когда снять. Решает чистая heldVerdict; sweepHeld обходит
// очередь, ходит по диску только через зависимости (тесты подменяют их).
//
// Сообщение живёт окно AWAY_WITHIN_SEC: был ввод на компе позже heldAt + окно -
// Стас прочитает в пикере, запись снимается (`seen`), даже если он снова отошёл.
// Вопрос (questions > 0) снимается и вместе с сессией; уведомление без номеров от
// сессии не зависит и конца хода не ждёт: отчёт перед self-close должен дойти.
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
// inputAt - секунды самого позднего ввода на компах или null, withinSec - окно.
export function heldVerdict({ rec, state, asked, live, away, inputAt = null, withinSec }) {
  const question = rec.questions > 0;
  if (question && !live) return { action: 'drop', reason: 'closed' };
  if (question && live === 'unknown') return { action: 'wait' };
  // Без файла состояния (нет хуков) о ходах судить нечем.
  if (state) {
    // У agy `question` - подтверждение инструмента посреди хода (hooks/agy-title.py), ход не кончен.
    const active = state.state === 'active' || (AGENTS[rec.tool]?.questionMidTurn && state.state === 'question');
    // Новый ход от Стаса или head - вопрос получил ответ, даже если head ещё работает над ним.
    if (state.turnAt !== rec.turnAt && OWN.has(state.turnFrom)) return { action: 'drop', reason: 'answered' };
    // notify зовут до конца хода, asked.json появляется после него.
    if (question && !asked) return active ? { action: 'wait' } : { action: 'drop', reason: 'answered' };
  }
  if (inputAt !== null && inputAt * 1000 > rec.heldAt + withinSec * 1000) return { action: 'drop', reason: 'seen' };
  return { action: away ? 'send' : 'wait' };
}

// Один обход. read: {state(id), asked(id), live(id, rec)}; away() и inputAt() - лениво, раз за обход;
// send(rec) -> результат sendNotification; retryAt - Map op → время (мс) следующей попытки.
export async function sweepHeld({ store, read, away, inputAt = () => null, withinSec, send, log, now = Date.now, retryAt = new Map(), stopping = () => false }) {
  const recs = store.listHeld();
  let isAway;
  let lastInput;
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
    if (lastInput === undefined) lastInput = inputAt();
    const v = heldVerdict({
      rec, state: read.state(rec.sessionId), asked: read.asked(rec.sessionId), live: read.live(rec.sessionId, rec),
      away: isAway, inputAt: lastInput, withinSec,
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
