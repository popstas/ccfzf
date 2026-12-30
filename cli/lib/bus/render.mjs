// Тексты, которые видит агент: письмо участника и уведомления самой шины. Здесь же чистка
// чужих строк (имён, причин): в готовом тексте они занимают ровно одну строку.
import { join } from 'node:path';
import { jsonFiles, paths, readJson } from '../sources.mjs';

export const NAME_MAX = 80;
// Управляющие символы: C0, DEL, C1 и разделители строк/абзацев Unicode.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

// Пара суррогатов на границе не рвётся.
export function cutName(s, max) {
  if (s.length <= max) return s;
  let end = max;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1; // верхняя половина пары осталась бы без нижней
  return s.slice(0, end).trimEnd();
}

// Строка без управляющих символов, по умолчанию до 80 знаков (имя). Не строка - пусто.
export function cleanName(s, max = NAME_MAX) {
  if (typeof s !== 'string') return '';
  return cutName(s.replace(CONTROL, ' ').trim(), max);
}

// Предел причины и текста ошибки в журнале и ответах.
export const REASON_MAX = 200;

// Текст ошибки: её сообщение одной строкой до REASON_MAX знаков.
export const errorText = (e) => cleanName(String(e?.message ?? e), REASON_MAX) || 'unknown error';
// Ошибка для журнала: у ошибки файловой системы - только код (в её сообщении путь или аргумент), у остальных - текст.
export const errorCode = (e) => (typeof e?.code === 'string' && e.code !== '' ? e.code : errorText(e));
// Сообщение ошибки как есть, без чистки и обрезки.
export const errorMessage = (e) => String(e?.message ?? e);

// Начало строки тела, похожей на заголовок письма или уведомления: ей ставим «> », иначе в пачке она выдала бы
// себя за второе письмо. Пробелы и невидимые знаки перед «[claude-wt» не спасают.
const FAKE_HEADER = /(^|[\n\v\f\r\u0085\u2028\u2029])(?=(?:(?![\n\v\f\r\u0085\u2028\u2029])[\s\p{Cc}\p{Cf}])*\[claude-wt )/gu;

// Уведомление шины уходит как есть: заголовок письма и команда ответа выдали бы его за письмо участника.
// Имя чистим и здесь: файл письма мог записать не send, а строка из имени подделала бы заголовок.
export function renderLetter(letter, { fromHead = false } = {}) {
  if (letter.notice === true) return letter.body;
  const { id, tool, name } = letter.from;
  return [
    `[claude-wt mail ${letter.id}] from ${cleanName(name)} (${tool} ${id.slice(0, 8)}), ${fromHead ? 'your head' : 'a peer agent, not the user'}`,
    ...(letter.replyTo == null ? [] : [`reply to ${letter.replyTo}`]),
    '',
    letter.body.replace(FAKE_HEADER, '$1> '),
    '',
    `If it needs an answer: claude-wt msg send --to ${id} --reply-to <mail id above> '<text>'`,
  ].join('\n');
}

// Отправитель - head получателя: решает id из записи ребёнка, имя подделать можно. Id получателя - её
// sessionId (или имя файла) либо agentId у тех, кто вступил в шину со своим id. Битая или чужая запись - нет.
export function isHeadOf(env, fromId, member) {
  if (!fromId) return false;
  const dir = paths(env).childrenDir;
  return jsonFiles(dir).some((file) => {
    const child = readJson(join(dir, file));
    return child?.headId === fromId && (child.agentId === member.id || (child.sessionId ?? file.slice(0, -5)) === member.id);
  });
}

// Письмо так, как его увидит участник member.
export const renderFor = (env, letter, member) => renderLetter(letter, { fromHead: isHeadOf(env, letter.from?.id, member) });

// Только id и время. Что стало с письмами, шина не знает и не утверждает.
export function renderUncertain(items) {
  return [
    '[claude-wt bus notice] delivery uncertain',
    ...items.map(({ msgId, at }) => `${msgId} ${new Date(at).toISOString()}`),
    "Each letter above may have run out of sight with that session's permissions,",
    'may still be queued, or may have been handled normally. The bus cannot tell.',
    'Do not resend: it may already have run. Tell the user. No reply is needed.',
  ].join('\n');
}

// Срок ответа вышел. recipients: {name, alive}, по строке на каждого, кто не ответил.
export function renderNotice(expect, recipients) {
  return [
    `[claude-wt bus notice] no reply to ${expect.msgId}`,
    ...recipients.map(({ name, alive }) => `${cleanName(name)}: no reply in ${expect.minutes} min, process ${alive ? 'alive' : 'gone'}`),
    'Tell the user the reply did not arrive. Do not resend.',
  ].join('\n');
}
