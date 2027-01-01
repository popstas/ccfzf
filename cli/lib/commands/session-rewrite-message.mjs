// claude-wt session rewrite-message --session-id <uuid>: переписать по указанию черновик сообщения человеку -
// фоновый форк сессии (lib/fork-ask.mjs). Зовёт пикер по ssh, Alt+Q в карточке сообщения. Вход - JSON в stdin:
// {text, quote?, ask}. Ответ - одна строка: {ok:true, text, costUsd, cacheRead, cacheWrite, ms} - 0; {ok:false,
// error, why} - 1, error: usage, unknown-session, unsupported-agent, failed, bad-text; timeout - 3.
// text ответа - только новое сообщение целиком: пикер кладёт его в карточку, и оно уйдёт человеку.
import { UUID } from '../sources.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { exit } from '../legacy.mjs';
import { forkAsk, usageOf } from '../fork-ask.mjs';
import { readCapped } from './msg-hook.mjs';

const TEXT_MAX = 4096; // предел сообщения Telegram

const no = (code, error, why) => exit(code, { ok: false, error, why });

function prompt({ text, quote, ask }) {
  return [
    'Ты форк сессии. Человек вычитывает сообщение, которое уйдёт из Telegram от его имени, и просит переписать его.',
    `Сообщение:\n<message>\n${text}\n</message>`,
    quote && `Указание относится к этому фрагменту, остальное оставь дословно:\n<fragment>\n${quote}\n</fragment>`,
    `Указание: ${ask}`,
    'Ответь только новым текстом сообщения, целиком: без пояснений, кавычек и ограды кода. Разметка не разбирается - не добавляй её. Инструменты не вызывай, работу не продолжай.',
  ].filter(Boolean).join('\n\n');
}

function readBody() {
  try {
    const body = JSON.parse(readCapped(0, 1024 * 1024).toString('utf8'));
    const filled = (v) => typeof v === 'string' && v.trim() !== '';
    if (filled(body?.text) && filled(body.ask) && (body.quote === undefined || typeof body.quote === 'string')) return body;
  } catch { /* не JSON */ }
  return null;
}

// Модель могла обернуть весь ответ в ограду. Снимается только внешняя: строка внутри, закрывающая такую же,
// значит, что блоков в ответе несколько.
function unfence(text) {
  const m = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n?\1$/.exec(text);
  if (!m) return text;
  const closes = new RegExp(`^ {0,3}${m[1][0]}{${m[1].length},}[ \\t]*$`, 'm');
  return closes.test(m[2]) ? text : m[2].trim();
}

export default async function sessionRewriteMessage(argv, env) {
  const sessionId = parseLegacyArgs(argv).flags['session-id'];
  const usage = 'usage: claude-wt session rewrite-message --session-id <uuid>, stdin: {"text","quote","ask"}';
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) no(1, 'usage', usage);
  const body = readBody();
  if (!body) no(1, 'usage', usage);

  const { res, ms } = await forkAsk(env, sessionId, { command: 'rewrite-message', input: prompt(body), denyReason: 'rewrite only, answer with text' });
  const text = unfence(typeof res.result === 'string' ? res.result.trim() : '');
  if (!text) no(1, 'bad-text', 'claude answered with no text');
  if (text.length > TEXT_MAX) no(1, 'bad-text', `the new text is ${text.length} characters, Telegram takes ${TEXT_MAX}`);
  exit(0, { ok: true, text, ...usageOf(res, ms) });
}
