// Статус по последнему ответу агента: вопрос типа choice к TypeSafe Jev.
import { readKey } from './jev-key.mjs';
import { attentionOf, QUESTION as ATTENTION } from './attention.mjs';

const URL_DEFAULT = 'https://api.typesafe.ai/v1/systemone';
const MODEL = 'jev-1.16.0'; // закреплена: пороги и тексты проверены на ней
const TIMEOUT_MS = 10000;
const INSTRUCTIONS = 'This is the last message an AI agent wrote at the end of its turn. {owner} is the user, the owner of the tasks. '
  + 'What is the next move on this task? If several fit, the option listed first wins.';

export class JevError extends Error {
  constructor(error, why) { super(why); this.error = error; }
}

// Токены и пароли не уходят наружу; кавычка после слова - это JSON ("password":"...").
export const mask = (text) => text
  .replace(/((?:token|токен|пароль|password|api[_-]?key|secret)["'`]?\s*[:=]\s*)\S+/giu, '$1***')
  .replace(/(\bbearer\s+)[\w.~+/=-]{6,}/giu, '$1***')
  .replace(/\b[A-Za-z0-9_\-]{32,}\b/g, '***');

const failed = (why) => new JevError('failed', why);

// Ни ответ сервера, ни e.message в причину не идут: в них может оказаться ключ.
async function post(env, key, body) {
  try {
    const res = await fetch(env.CLAUDE_WT_JEV_URL || URL_DEFAULT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(Number(env.CLAUDE_WT_JEV_TIMEOUT_MS) || TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) throw new JevError('key-refused', `TypeSafe refused the key (HTTP ${res.status})`);
    if (res.status === 402 || res.status === 429) throw new JevError('limit', `TypeSafe limit (HTTP ${res.status})`);
    if (!res.ok) throw failed(`TypeSafe answered HTTP ${res.status}`);
    return await res.json();
  } catch (e) {
    if (e instanceof JevError) throw e;
    if (e.name === 'TimeoutError') throw new JevError('timeout', 'TypeSafe did not answer in time');
    if (e.name === 'SyntaxError') throw failed('TypeSafe answer is not JSON');
    throw failed(`request to TypeSafe failed: ${e.cause?.code ?? e.name}`);
  }
}

// {id, confidence, top, tokens, ms}; confidence - вероятность выбранного статуса из probabilities (у согласного
// ответа она наибольшая; порог подобран по ней, не по полю confidence).
// attention: true - вторым вопросом того же запроса метка (attention.mjs), в ответе поле attention.
export async function detect(env, text, { owner, statuses, attention }) {
  const key = readKey(env);
  if (!key) throw new JevError('no-key', 'no TypeSafe key: claude-wt task jev-key --save');
  const named = (s) => s.replaceAll('{owner}', () => owner);
  const t0 = Date.now();
  const data = await post(env, key, {
    model: MODEL,
    state: mask(text),
    questions: {
      status: { type: 'choice', instructions: named(INSTRUCTIONS), criteria: Object.fromEntries(statuses.map((s) => [s.id, named(s.when)])) },
      ...(attention && {
        attention: {
          type: 'choice',
          instructions: named(ATTENTION.instructions),
          criteria: Object.fromEntries(Object.entries(ATTENTION.criteria).map(([id, when]) => [id, named(when)])),
        },
      }),
    },
  });
  const answer = data?.answers?.status;
  const known = new Set(statuses.map((s) => s.id));
  const top = Object.entries(answer?.probabilities ?? {})
    .filter(([id, p]) => known.has(id) && typeof p === 'number' && p >= 0 && p <= 1)
    .map(([id, p]) => ({ id, p }))
    .sort((a, b) => b.p - a.p);
  const chosen = top.find((t) => t.id === answer?.choice);
  if (!chosen) throw failed('unexpected answer from TypeSafe');
  return {
    id: chosen.id, confidence: chosen.p, top: top.slice(0, 3), tokens: data.usage?.input_tokens ?? null, ms: Date.now() - t0,
    ...(attention && { attention: attentionOf(data.answers.attention) }),
  };
}
