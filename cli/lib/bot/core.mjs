// Ядро бота claude-wt (docs/adr/0001-claude-wt-bot.md): апдейт Telegram →
// ответ Стаса в поле ввода сессии. Сеть, печать, файлы и время — зависимости
// (deps), чтобы тесты подменяли их фейками.
//
// Главный риск — чужой или не тот ввод в сессии, поэтому:
//   - первым делом проверяется отправитель: from.id и чат — оба user id Стаса
//     (личный чат). Иначе апдейт молча отбрасывается: ни ответа, ни
//     answerCallbackQuery, ни печати; в лог — без текста;
//   - по кнопке печатается только собранное из записи сообщения (message.mjs);
//   - кнопки ответа одноразовые: запись помечается до печати;
//   - offset пишется до обработки апдейта (bot.mjs): упавший после печати
//     бот не напечатает тот же апдейт второй раз;
//   - повтор — только после отказов, когда в панель ничего не ушло (RETRY);
//     исход «неизвестно» не повторяется никогда.
import { rmSync } from 'node:fs';
import { RETRY } from '../type-session.mjs';
import { ANSWER, answerOf, hasOption, keyboard, parseData } from './message.mjs';
import { publicConfig } from './config.mjs';

export const RETRY_EVERY_MS = 30 * 1000;
export const RETRY_FOR_MS = 10 * 60 * 1000;
export const STALE_MS = 10 * 60 * 1000;
export const VOICE_MAX_SEC = 120;
export const STT_TIMEOUT_MS = 120 * 1000;
export const RC_TEXT = '/remote-control';

const BUSY = {
  'not-idle': 'работает',
  question: 'ждёт ответа в диалоге',
  dialog: 'на экране диалог',
  'input-busy': 'в поле ввода уже есть текст',
};

// Пометка распознанного голосового в начале напечатанного: head в окне
// отличает голос от набранного (решение Стаса 05.12).
export const VOICE_MARK = '🎤 ';

export const TEXTS = {
  help: 'Отвечаю на вопросы сессий claude-wt.\n'
    + '- Кнопка под уведомлением - ответ в его сессию.\n'
    + '- Ответ (reply) текстом на сообщение - в его сессию; текст без reply - в сессию последнего уведомления.\n'
    + '- Голосовое - так же, после распознавания.\n'
    + '- /rc [имя] - включить Remote Control у head (без имени - head последнего уведомления).',
  onlyText: 'Понимаю текст, голосовые и кнопки.',
  noLast: 'Уведомлений ещё не было: не знаю, в какую сессию отправить. Ответь на сообщение бота (reply).',
  unknownReply: 'Не знаю, к какой сессии это сообщение. Не отправил.',
  stale: (min) => `Сообщение пришло ${min} мин назад, пока бот был выключен. Не отправил: напиши заново.`,
  backlog: 'Кнопку нажали, пока бот был выключен. Нажми ещё раз.',
  oldButton: 'Кнопка устарела',
  noOption: 'Нет такого варианта',
  already: (t) => `Уже отправлено: ${t}`,
  picked: (t) => `Отмечено: ${t}`,
  unpicked: (t) => `Снято: ${t}`,
  missing: (ns) => `Не отмечены вопросы: ${ns.join(', ')}`,
  sending: (t) => `Отправляю ${t}`,
  vetoSent: 'Вето уже отправлено',
  rcBusy: 'Уже включаю',
  sent: (name, t) => `Отправил в ${name}: ${t}`,
  busy: (name, why) => `${name} занята (${why}), повторю.`,
  gaveUp: (name, why) => `Не удалось отправить в ${name}: за 10 мин так и не освободилась (${why}).`,
  failed: (name, err) => `Не удалось отправить в ${name}: ${err}`,
  unknown: (name, err) => `Не знаю, дошло ли до ${name}: ${err}. Посмотри окно, сам не повторяю.`,
  rcOn: (name) => `Включаю Remote Control в ${name}: смотри приложение Claude, вкладка Code.`,
  rcNoHead: 'Не нашёл head для /rc. Не отправил.',
  rcNotHead: (name) => `${name} - не head (нет метки head). Не отправил.`,
  rcNotFound: (err) => `Не нашёл head: ${err}`,
  voiceLong: (sec) => `Голосовое длиннее 2 минут (${sec} с): не распознаю, запиши короче.`,
  voiceOff: 'Голос пока не подключён.',
  voiceWait: 'Распознаю…',
  voiceFail: (err) => `Распознавание недоступно: ${err}`,
  voiceEmpty: 'Ничего не распознал. Не отправил.',
  voiceText: (t) => `Распознал: «${t}»`,
};

const brief = (t) => (t.length > 60 ? `${t.slice(0, 60)}…` : t);

export function createBot(deps) {
  const {
    api, store, config, typeInto, sessionName = () => null, isHead = () => false, headOf = () => null,
    findHead = () => ({ error: 'not found' }), loadStt = async () => ({ ok: false, error: 'not configured' }),
    now = () => Date.now(), setTimer = setTimeout, log = () => {},
    retryEveryMs = RETRY_EVERY_MS, retryForMs = RETRY_FOR_MS, staleMs = STALE_MS,
  } = deps;
  const userId = String(config.userId);
  const queues = new Map(); // sessionId → [job]
  const running = new Set(); // sessionId: печать идёт или ждёт таймер
  const voices = [];
  let voiceBusy = false;
  const pending = new Set(); // промисы фоновой работы — для idle()

  // Фоновая работа: сбой — в лог, не unhandled rejection (он уронил бы процесс).
  const track = (p) => {
    const t = Promise.resolve(p).catch((e) => log({ event: 'background-failed', error: e?.message ?? String(e) }));
    pending.add(t);
    t.finally(() => pending.delete(t));
    return t;
  };
  const nameOf = (id, fallback) => fallback || sessionName(id) || id.slice(0, 8);

  // Сообщение Стасу. sessionId — запомнить его как сообщение этой сессии:
  // reply на него уйдёт туда же.
  async function say(text, { replyTo = null, sessionId = null } = {}) {
    const params = { chat_id: userId, text };
    if (replyTo) params.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
    try {
      const m = await api.call('sendMessage', params);
      if (sessionId && m?.message_id) store.putMessage({ messageId: m.message_id, sessionId, alias: true, at: now() });
      return m;
    } catch (e) {
      log({ event: 'send-failed', error: e.message });
      return null;
    }
  }
  const toast = (cq, text) => api.call('answerCallbackQuery', { callback_query_id: cq.id, ...(text ? { text } : {}) })
    .catch((e) => log({ event: 'answer-failed', error: e.message }));
  const redraw = (rec) => api.call('editMessageReplyMarkup', {
    chat_id: userId, message_id: rec.messageId, reply_markup: keyboard(rec) ?? { inline_keyboard: [] },
  }).catch((e) => log({ event: 'edit-failed', error: e.message }));
  // Печать не удалась: вернуть кнопки - снять пометку с самой свежей записи сообщения.
  const undo = (rec, patch) => {
    const cur = store.getMessage(rec.messageId) ?? rec;
    Object.assign(cur, patch);
    store.putMessage(cur);
    return redraw(cur);
  };

  // --- очередь печати: по сессии, по порядку ---

  function enqueue(sessionId, text, { replyTo = null, kind = 'text', name = null, onOk = null, onFail = null } = {}) {
    const job = { sessionId, text, replyTo, kind, name, onOk, onFail, startedAt: now(), told: false };
    if (!queues.has(sessionId)) queues.set(sessionId, []);
    queues.get(sessionId).push(job);
    if (!running.has(sessionId)) track(drain(sessionId));
    return job;
  }

  async function drain(sessionId) {
    running.add(sessionId);
    try {
      await drainJobs(sessionId, queues.get(sessionId) ?? []);
    } catch (e) {
      log({ event: 'queue-failed', sessionId, error: e?.message ?? String(e) });
    } finally {
      queues.delete(sessionId);
      running.delete(sessionId);
    }
  }

  async function drainJobs(sessionId, q) {
    while (q.length) {
      const job = q[0];
      let r;
      try {
        r = await typeInto(sessionId, job.text, { kind: job.kind });
      } catch (e) {
        // Сбой посреди печати: могло уйти — как исход «неизвестно».
        r = { ok: false, code: 3, result: 'unknown', reason: 'unknown', error: e?.message ?? String(e) };
      }
      const name = nameOf(sessionId, r?.name || job.name);
      log({ event: 'typed', sessionId, kind: job.kind, result: r?.result ?? (r?.ok ? 'ok' : 'refused'), reason: r?.reason ?? null });
      if (r?.ok) {
        q.shift();
        await say(job.kind === 'rc' ? TEXTS.rcOn(name) : TEXTS.sent(name, brief(job.text)), { replyTo: job.replyTo, sessionId });
        await job.onOk?.();
        continue;
      }
      if (RETRY.has(r?.reason) && r?.code !== 3) {
        const why = BUSY[r.reason];
        if (now() - job.startedAt + retryEveryMs <= retryForMs) {
          if (!job.told) {
            job.told = true;
            await say(TEXTS.busy(name, why), { replyTo: job.replyTo, sessionId });
          }
          // Таймер, а не цикл: остальные апдейты идут своим чередом.
          await new Promise((res) => setTimer(res, retryEveryMs));
          continue;
        }
        q.shift();
        await say(TEXTS.gaveUp(name, why), { replyTo: job.replyTo, sessionId });
        await job.onFail?.();
        continue;
      }
      q.shift();
      if (r?.code === 3 || r?.reason === 'unknown') {
        // Могло дойти: кнопки не возвращаются, повтора нет.
        await say(TEXTS.unknown(name, r.error ?? 'outcome unknown'), { replyTo: job.replyTo, sessionId });
      } else {
        await say(TEXTS.failed(name, r?.error ?? 'refused'), { replyTo: job.replyTo, sessionId });
        await job.onFail?.();
      }
    }
  }

  // --- куда идёт текст ---

  function route(message) {
    const to = message.reply_to_message;
    if (to) {
      const rec = store.getMessage(to.message_id);
      return rec?.sessionId ? { sessionId: rec.sessionId } : { error: TEXTS.unknownReply };
    }
    const last = store.getLast();
    return last?.sessionId ? { sessionId: last.sessionId } : { error: TEXTS.noLast };
  }

  function rc(target, replyTo) {
    if (!target) return say(TEXTS.rcNoHead, { replyTo });
    if (!isHead(target)) return say(TEXTS.rcNotHead(nameOf(target)), { replyTo });
    const busy = (queues.get(target) ?? []).some((j) => j.kind === 'rc');
    if (busy) return say(TEXTS.rcBusy, { replyTo });
    enqueue(target, RC_TEXT, { replyTo, kind: 'rc' });
    return null;
  }

  // --- голос ---

  async function voiceWorker() {
    if (voiceBusy) return;
    voiceBusy = true;
    try {
      while (voices.length) {
        const v = voices.shift();
        await transcribeOne(v);
      }
    } finally {
      voiceBusy = false;
    }
  }

  async function transcribeOne({ message, sessionId, updateId }) {
    const replyTo = message.message_id;
    const stt = await loadStt();
    if (!stt?.ok) return say(TEXTS.voiceFail(stt?.error ?? 'no provider'), { replyTo });
    const file = store.voicePath(`${updateId}.oga`);
    let res;
    try {
      const f = await api.call('getFile', { file_id: message.voice.file_id });
      await api.download(f?.file_path, file);
      res = await stt.transcribe(file, { signal: AbortSignal.timeout(STT_TIMEOUT_MS), config: publicConfig(config) });
    } catch (e) {
      res = { ok: false, error: e?.message ?? String(e) };
    } finally {
      rmSync(file, { force: true });
    }
    if (!res?.ok) return say(TEXTS.voiceFail(res?.error ?? 'error'), { replyTo });
    const text = String(res.text ?? '').trim();
    if (!text) return say(TEXTS.voiceEmpty, { replyTo });
    await say(TEXTS.voiceText(text), { replyTo, sessionId });
    enqueue(sessionId, VOICE_MARK + text, { replyTo, kind: 'voice' });
    return null;
  }

  // --- апдейты ---

  async function onMessage(m, updateId) {
    const age = now() - (Number(m.date) || 0) * 1000;
    if (age > staleMs) return say(TEXTS.stale(Math.round(age / 60000)), { replyTo: m.message_id });

    if (m.voice) {
      const sec = Number(m.voice.duration) || 0;
      if (sec > VOICE_MAX_SEC) return say(TEXTS.voiceLong(sec), { replyTo: m.message_id });
      if (config.stt === 'none') return say(TEXTS.voiceOff, { replyTo: m.message_id });
      const r = route(m);
      if (r.error) return say(r.error, { replyTo: m.message_id });
      await say(TEXTS.voiceWait, { replyTo: m.message_id });
      voices.push({ message: m, sessionId: r.sessionId, updateId });
      track(voiceWorker());
      return null;
    }
    if (typeof m.text !== 'string') return say(TEXTS.onlyText, { replyTo: m.message_id });

    const cmd = m.text.match(/^\/([A-Za-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/);
    if (cmd) {
      const c = cmd[1].toLowerCase();
      const arg = (cmd[2] ?? '').trim();
      if (c === 'start' || c === 'help') return say(TEXTS.help);
      if (c === 'rc') {
        if (arg) {
          const h = await findHead(arg);
          if (h.error) return say(TEXTS.rcNotFound(h.error), { replyTo: m.message_id });
          return rc(h.id, m.message_id);
        }
        const last = store.getLast();
        return rc(last?.sessionId ? headOf(last.sessionId) : null, m.message_id);
      }
      // Остальные /команды — Стаса для сессии (`/compact`): как текст.
    }
    const r = route(m);
    if (r.error) return say(r.error, { replyTo: m.message_id });
    enqueue(r.sessionId, m.text, { replyTo: m.message_id, kind: 'text' });
    return null;
  }

  async function onCallback(cq, { backlogStale }) {
    const act = parseData(cq.data);
    const msgId = cq.message?.message_id;
    const rec = act && msgId ? store.getMessage(msgId) : null;
    if (!rec || rec.alias || !rec.sessionId) return toast(cq, TEXTS.oldButton);
    // Вопросы прошлого уведомления сняты новым — ответ на них не печатается.
    if (rec.retired && (act.kind === 'pick' || act.kind === 'send')) return toast(cq, TEXTS.oldButton);
    if (backlogStale) return toast(cq, TEXTS.backlog);

    if (act.kind === 'pick') {
      if (rec.answer) return toast(cq, TEXTS.already(rec.answer.text));
      if (!hasOption(rec, act.n, act.letter)) return toast(cq, TEXTS.noOption);
      const label = `${act.n}${act.letter}`;
      if ((rec.questions ?? []).length === 1) return answer(cq, rec, label);
      rec.selected = { ...(rec.selected ?? {}) };
      const off = rec.selected[act.n] === act.letter;
      if (off) delete rec.selected[act.n]; else rec.selected[act.n] = act.letter;
      store.putMessage(rec);
      await redraw(rec);
      return toast(cq, off ? TEXTS.unpicked(label) : TEXTS.picked(label));
    }
    if (act.kind === 'send') {
      if (rec.answer) return toast(cq, TEXTS.already(rec.answer.text));
      if ((rec.questions ?? []).length < 2) return toast(cq, TEXTS.oldButton);
      const a = answerOf(rec);
      if (a.missing) return toast(cq, TEXTS.missing(a.missing));
      return answer(cq, rec, a.text);
    }
    if (act.kind === 'veto') {
      if (!/^\d{4}$/.test(rec.veto ?? '')) return toast(cq, TEXTS.oldButton);
      if (rec.vetoSent) return toast(cq, TEXTS.vetoSent);
      rec.vetoSent = true;
      store.putMessage(rec);
      await redraw(rec);
      await toast(cq, TEXTS.sending(`вето ${rec.veto}`));
      enqueue(rec.sessionId, `вето ${rec.veto}`, {
        replyTo: rec.messageId, kind: 'veto', name: rec.sessionName,
        onFail: () => undo(rec, { vetoSent: false }),
      });
      return null;
    }
    if (act.kind === 'rc') {
      if (!rec.head) return toast(cq, TEXTS.oldButton);
      await toast(cq);
      return rc(rec.sessionId, rec.messageId);
    }
    return toast(cq, TEXTS.oldButton);
  }

  // Ответ на вопросы: запись помечается до печати (вторая кнопка не напечатает
  // второй раз), при отказе кнопки возвращаются.
  async function answer(cq, rec, text) {
    if (!ANSWER.test(text)) return toast(cq, TEXTS.oldButton);
    rec.answer = { text, at: now() };
    store.putMessage(rec);
    await redraw(rec);
    await toast(cq, TEXTS.sending(text));
    enqueue(rec.sessionId, text, {
      replyTo: rec.messageId, kind: 'answer', name: rec.sessionName,
      onFail: () => undo(rec, { answer: null }),
    });
    return null;
  }

  // Апдейт → действие. Первым делом — отправитель.
  async function handleUpdate(u, { backlogStale = false } = {}) {
    const m = u?.message;
    const cq = u?.callback_query;
    const kind = m ? 'message' : cq ? 'callback_query' : Object.keys(u ?? {}).find((k) => k !== 'update_id') ?? 'unknown';
    const from = m ? m.from?.id : cq ? cq.from?.id : undefined;
    const chat = m ? m.chat?.id : cq ? cq.message?.chat?.id : undefined;
    const allowed = from !== undefined && from !== null && String(from) === userId
      && chat !== undefined && chat !== null && String(chat) === userId;
    if (!allowed) {
      log({ event: 'ignored', updateId: u?.update_id ?? null, kind, from: from ?? null, reason: 'sender' });
      return;
    }
    if (m) await onMessage(m, u.update_id);
    else if (cq) await onCallback(cq, { backlogStale });
  }

  // Вся фоновая работа (печать, повторы, голос) закончилась — для тестов.
  async function idle() {
    while (pending.size) await Promise.allSettled([...pending]);
  }

  return { handleUpdate, idle, say, enqueue };
}
