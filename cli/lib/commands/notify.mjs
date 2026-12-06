// claude-wt notify --session <sessionId> --op <OP_ID> (--stdin | --file <f>):
// сообщение Стасу через бота claude-wt (docs/adr/0001-claude-wt-bot.md).
//
// Идемпотентно по OP_ID, как `morning-time.sh --send`: повтор печатает
// `replayed` и ничего не шлёт. OP_ID занимается до отправки (ops/<OP_ID>.json,
// O_EXCL): Telegram ответил отказом — метка снимается, можно повторить; ответа
// нет (сеть) — метка остаётся с исходом unknown, код 3: сообщение могло уйти,
// повтор того же OP_ID его не продублирует.
//
// Шапка `[имя сессии]` (по sessionId из реестра, агент её не задаёт): Стас
// видит, куда уйдёт ответ. Пронумерованные вопросы (hooks/choices.py
// --questions, по исходному тексту) — кнопки `1a`, `1b`…; первая строка с
// `ADR NNNN` — «Вето». Remote Control head — командой боту `/rc [имя]`, кнопки
// нет; метка head (~/.ccfzf/heads/<id>.json) пишется в запись для старых кнопок.
//
// Текст — markdown агента, уходит HTML (parse_mode HTML, bot/format.mjs).
// Telegram не разобрал HTML (400 can't parse entities) — та же часть уходит
// исходным текстом без parse_mode.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT } from '../out.mjs';
import { paths, readJson } from '../sources.mjs';
import { registryRecord } from '../type.mjs';
import { loadConfig } from '../bot/config.mjs';
import { apiBase, createApi } from '../bot/api.mjs';
import { botDir, createStore, OP_ID, SESSION_ID } from '../bot/store.mjs';
import { headerOf, keyboard, storeQuestions, vetoOf } from '../bot/message.mjs';
import { isParseError, renderParts } from '../bot/format.mjs';
import { adrOfOp, appendDecisions, decisionRow, decisionsFile, readTree } from '../decisions.mjs';

const USAGE = 'usage: notify --session <sessionId> --op <OP_ID> (--stdin | --file <path>)';
const CHOICES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'hooks', 'choices.py');
const MAX_INPUT = 64 * 1024;

const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

// Вопросы текста — тем же разбором, что кнопки доски (второго парсера нет).
export function questionsOf(text, env = process.env) {
  const r = spawnSync(env.CLAUDE_WT_PYTHON || 'python3', ['-I', CHOICES, '--questions'], {
    input: text, encoding: 'utf8', timeout: 10000, env: { PATH: env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8' },
  });
  if (r.status !== 0) return { error: `choices.py: ${r.error?.code || (r.stderr || '').trim().split('\n').pop() || `exit ${r.status}`}` };
  try { return { questions: storeQuestions(JSON.parse(r.stdout)) }; } catch { return { error: 'choices.py: bad JSON' }; }
}

export default async function notify(args, opts, env) {
  const session = opts.session;
  const op = opts.op;
  const refuse = (error, code = EXIT.REFUSED) => ({ code, error });
  if (args.length) return refuse(`unexpected argument ${args[0]}; ${USAGE}`);
  if (typeof session !== 'string' || !SESSION_ID.test(session)) return refuse(`--session needs a session id (UUID); ${USAGE}`);
  if (typeof op !== 'string' || !OP_ID.test(op)) return refuse(`--op needs an id of letters, digits, ".", "_", "-" (up to 128); ${USAGE}`);
  const fromStdin = opts.stdin === true;
  if (fromStdin === (opts.file !== undefined)) return refuse(`give exactly one of --stdin and --file; ${USAGE}`);

  const store = createStore(botDir(env));
  const prev = store.getOp(op);
  if (prev) {
    if (prev.state === 'sent') return { code: EXIT.OK, result: 'replayed', op, messageId: prev.messageId, text: `replayed: message_id ${prev.messageId}` };
    return refuse(`op ${op} was sent before with an unknown outcome (${prev.state}): look in Telegram; use a new --op to send again`, EXIT.UNKNOWN);
  }

  let text;
  try {
    text = fromStdin ? readFileSync(0, 'utf8') : readFileSync(opts.file, 'utf8');
  } catch (e) {
    return refuse(`cannot read ${fromStdin ? 'stdin' : opts.file}: ${e.code || e.message}`);
  }
  if (!text.trim()) return refuse('empty text');
  if (text.length > MAX_INPUT) return refuse(`text too long: ${text.length} chars, max ${MAX_INPUT}`);
  text = text.replace(/\s+$/, '');

  const p = paths(env);
  const rec = registryRecord(p.sessionsDir, session);
  if (!rec || !alive(Number(rec.pid))) return refuse(`no live session ${session} in the Claude Code registry`, EXIT.NOT_FOUND);
  const name = rec.name || session.slice(0, 8);
  const head = readJson(join(p.headsDir, `${session}.json`))?.sessionId === session;

  const { config, error } = loadConfig(env);
  if (error) return refuse(error);

  const warnings = [];
  const q = questionsOf(text, env);
  if (q.error) warnings.push(`${q.error}; sent without answer buttons`);
  const record = {
    sessionId: session, sessionName: name, op, head,
    questions: q.questions ?? [], selected: {}, answer: null,
    veto: vetoOf(text), vetoSent: false,
  };
  const parts = renderParts(text, { header: headerOf(name, text) });

  if (!store.claimOp(op, { state: 'sending', sessionId: session, at: Date.now() })) {
    return refuse(`op ${op} is being sent by another call`, EXIT.UNKNOWN);
  }
  const api = createApi({ token: config.token, base: apiBase(env) });
  const ids = [];
  try {
    for (let i = 0; i < parts.length; i++) {
      const last = i === parts.length - 1;
      const kb = last ? keyboard(record) : null;
      const base = { chat_id: config.userId, ...(kb ? { reply_markup: kb } : {}) };
      const { html, plain } = parts[i];
      let m;
      try {
        m = await api.call('sendMessage', html === null ? { ...base, text: plain } : { ...base, text: html, parse_mode: 'HTML' });
      } catch (e) {
        if (html === null || !isParseError(e)) throw e;
        warnings.push(`part ${i + 1}: ${e.message}; sent as plain text`);
        m = await api.call('sendMessage', { ...base, text: plain });
      }
      ids.push(m.message_id);
    }
  } catch (e) {
    if (e.delivered === false && ids.length === 0) {
      store.dropOp(op);
      return refuse(e.message);
    }
    store.putOp(op, { state: 'unknown', sessionId: session, messageIds: ids, at: Date.now() });
    return refuse(`${e.message}; the message may have been sent: look in Telegram, use a new --op to send again`, EXIT.UNKNOWN);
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
      sessionId: session, cwd: rec.cwd ?? null, project: adr.repo, kind: 'adr', n: 1, by: 'autopilot',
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
