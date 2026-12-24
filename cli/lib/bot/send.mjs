// Отправка уведомления Стасу: всё, что `notify` делает после занятия OP_ID, и то же
// самое делает бот, когда досылает вопрос из очереди (bot/held.mjs). Один путь на
// оба случая: шапка, кнопки, Rich Message, снятие кнопок прошлого уведомления.
//
// Вызывающий уже занял `ops/<OP_ID>.json` (notify - `sending`, бот - `held` →
// `sending`). Исход пишется сюда: `sent`, `unknown`. Отказ Telegram до первой
// части (delivered === false) - `release(op)`: notify снимает метку (можно
// повторить), бот возвращает её в `held`.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT } from '../out.mjs';
import { headerOf, keyboard, splitText, storeQuestions, vetoOf } from './message.mjs';
import { isRefusal, renderParts } from './format.mjs';
import { adrOfOp, appendDecisions, decisionRow, decisionsFile, readTree } from '../decisions.mjs';

const CHOICES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'hooks', 'choices.py');

// Вопросы текста — тем же разбором, что кнопки доски (второго парсера нет).
export function questionsOf(text, env = process.env) {
  const r = spawnSync(env.CLAUDE_WT_PYTHON || 'python3', ['-I', CHOICES, '--questions'], {
    input: text, encoding: 'utf8', timeout: 10000, env: { PATH: env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' },
  });
  if (r.status !== 0) return { error: `choices.py: ${r.error?.code || (r.stderr || '').trim().split('\n').pop() || `exit ${r.status}`}` };
  try { return { questions: storeQuestions(JSON.parse(r.stdout)) }; } catch { return { error: 'choices.py: bad JSON' }; }
}

// -> {code: 0, result: 'sent', ...} | {code, error, delivered?: false}
export async function sendNotification({ api, store, config, env, op, session, name, head, text, cwd, release = (o) => store.dropOp(o) }) {
  const warnings = [];
  const q = questionsOf(text, env);
  if (q.error) warnings.push(`${q.error}; sent without answer buttons`);
  const record = {
    sessionId: session, sessionName: name, op, head,
    questions: q.questions ?? [], selected: {}, answer: null,
    veto: vetoOf(text), vetoSent: false,
  };
  const parts = renderParts(text, { header: headerOf(name, text) });

  const ids = [];
  try {
    for (let i = 0; i < parts.length; i++) {
      const kb = i === parts.length - 1 ? keyboard(record) : null;
      const send = async (method, body, buttons) => {
        const m = await api.call(method, { chat_id: config.userId, ...body, ...(buttons ? { reply_markup: buttons } : {}) });
        ids.push(m.message_id);
      };
      const { html, plain } = parts[i];
      if (html !== null) {
        try {
          await send('sendRichMessage', { rich_message: { html } }, kb);
          continue;
        } catch (e) {
          if (!isRefusal(e)) throw e;
          warnings.push(`part ${i + 1}: ${e.message}; sent as plain text`);
        }
      }
      // Простой текст: у sendMessage свой предел (4096), кнопки - у последнего куска.
      const texts = splitText(plain).filter((t) => t.trim());
      for (let j = 0; j < texts.length; j++) await send('sendMessage', { text: texts[j] }, j === texts.length - 1 ? kb : null);
    }
  } catch (e) {
    if (e.delivered === false && ids.length === 0) {
      release(op);
      return { code: EXIT.REFUSED, error: e.message, delivered: false };
    }
    store.putOp(op, { state: 'unknown', sessionId: session, messageIds: ids, at: Date.now() });
    return { code: EXIT.UNKNOWN, error: `${e.message}; the message may have been sent: look in Telegram, use a new --op to send again` };
  }
  const main = ids[ids.length - 1];
  const at = Date.now();
  for (const id of ids) {
    store.putMessage(id === main ? { ...record, messageId: id, at } : { messageId: id, sessionId: session, alias: true, at });
  }
  store.putLast({ sessionId: session, messageId: main, at });
  store.putOp(op, { state: 'sent', sessionId: session, messageId: main, messageIds: ids, at });

  // ADR автопилота (OP_ID autopilot-<sid8>-<repo>-<NNNN>) - строка журнала решений, только на свежую
  // отправку: replayed выше уже вернулся. Сбой журнала - предупреждение, сообщение ушло.
  const adr = adrOfOp(op);
  if (adr) {
    const row = decisionRow(readTree(env), {
      sessionId: session, cwd: cwd ?? null, project: adr.repo, kind: 'adr', n: 1, by: 'autopilot',
      source: 'ops', at: new Date(at).toISOString(), op, adr: adr.adr,
    });
    const w = appendDecisions(decisionsFile(env), [row]);
    if (w) warnings.push(w);
  }

  // Прошлое уведомление этой сессии — старый контекст: его кнопки ответа на
  // вопросы снимаются, поздний `1a` не уйдёт в новый вопрос. «Вето» остаётся
  // (keyboard).
  const prevId = store.getSessionLast(session)?.messageId;
  store.putSessionLast(session, { messageId: main, at });
  const old = prevId && prevId !== main ? store.getMessage(prevId) : null;
  if (old && !old.alias && old.sessionId === session && !old.retired) {
    const retired = { ...old, retired: true, retiredBy: main };
    store.putMessage(retired);
    if (JSON.stringify(keyboard(old)) !== JSON.stringify(keyboard(retired))) {
      try {
        await api.call('editMessageReplyMarkup', { chat_id: config.userId, message_id: prevId, reply_markup: keyboard(retired) ?? { inline_keyboard: [] } });
      } catch (e) {
        warnings.push(`buttons of the previous message ${prevId} not removed: ${e.message}`);
      }
    }
  }
  return {
    code: EXIT.OK, result: 'sent', op, messageId: main, messageIds: ids, sessionId: session, name,
    questions: record.questions.length, veto: record.veto, head, warnings, ...(old ? { retired: prevId } : {}),
    text: `sent: message_id ${main}`,
  };
}
