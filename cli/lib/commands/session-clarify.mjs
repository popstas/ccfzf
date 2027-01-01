// claude-wt session clarify --session-id <uuid>: человек отвечает на вопрос сессии и не понимает его - фоновый форк
// этой сессии (lib/fork-ask.mjs) поясняет. Зовёт пикер по ssh, клавиша `?` в кадре ответов.
// Вход - JSON в stdin: {n, question, options:[{letter,text}], ask, earlier:[{ask,text}]}. Ответ - одна строка:
// {ok:true, text, costUsd, cacheRead, cacheWrite, ms} - 0; {ok:false, error, why} - 1, error: usage, unknown-session,
// unsupported-agent, failed, empty; timeout - 3.
import { UUID } from '../sources.mjs';
import { parseLegacyArgs } from '../args.mjs';
import { exit } from '../legacy.mjs';
import { forkAsk, usageOf } from '../fork-ask.mjs';
import { readCapped } from './msg-hook.mjs';

const TEXT_MAX = 8 * 1024;

const no = (code, error, why) => exit(code, { ok: false, error, why });

function prompt({ n, question, options = [], ask, earlier = [] }) {
  const more = 'объясни подробнее';
  return [
    `Ты форк сессии. Тебя запустили только затем, чтобы пояснить вопрос ${n ?? ''} человеку, который сейчас на него отвечает. Переписки этой сессии он не видел.`,
    `Вопрос ${n ?? ''}:\n${question}`,
    options.length && `Варианты:\n${options.map((o) => `${o.letter}) ${o.text}`).join('\n')}`,
    earlier.length && `Прошлые уточнения:\n${earlier.map((x) => `- Спросил: ${x.ask || more}\n  Ответ: ${x.text}`).join('\n')}`,
    `Что ему неясно: ${ask || more}`,
    'Объясни ему контекст и чем отличаются варианты для него, на языке вопроса, обычно 3-8 предложений. Имена, номера и термины расшифруй. Не хватает фактов - скажи, каких. Инструменты не вызывай, работу не продолжай, новых нумерованных вопросов не задавай.',
  ].filter(Boolean).join('\n\n');
}

// Не длиннее TEXT_MAX байт, без разрезанной буквы.
function clip(text) {
  const b = Buffer.from(text);
  return b.length <= TEXT_MAX ? text : `${b.subarray(0, TEXT_MAX - 3).toString('utf8').replace(/\uFFFD+$/, '')}…`;
}

function readBody() {
  try {
    const body = JSON.parse(readCapped(0, 1024 * 1024).toString('utf8'));
    const list = (v) => v === undefined || (Array.isArray(v) && v.every((x) => x && typeof x === 'object'));
    if (typeof body?.question === 'string' && body.question.trim() && list(body.options) && list(body.earlier)) return body;
  } catch { /* не JSON */ }
  return null;
}

export default async function sessionClarify(argv, env) {
  const sessionId = parseLegacyArgs(argv).flags['session-id'];
  const usage = 'usage: claude-wt session clarify --session-id <uuid>, stdin: {"n","question","options","ask","earlier"}';
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) no(1, 'usage', usage);
  const body = readBody();
  if (!body) no(1, 'usage', usage);

  const { res, ms } = await forkAsk(env, sessionId, { command: 'clarify', input: prompt(body), denyReason: 'clarification only, answer with text' });
  const text = typeof res.result === 'string' ? res.result.trim() : '';
  if (!text) no(1, 'empty', 'claude answered with no text');
  exit(0, { ok: true, text: clip(text), ...usageOf(res, ms) });
}
