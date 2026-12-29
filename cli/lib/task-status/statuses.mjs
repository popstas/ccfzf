// Список статусов задач: ~/.config/claude-wt-statuses.json, файла нет - умолчания из кода.
// Порядок - приоритет: подходят два - побеждает тот, что выше.
import { readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeLines } from '../bus/store.mjs';

// Цвета ответственных и типов шагов - ключи палитры пикера; тот же список TURN_COLORS в ccfzf.
export const COLORS = ['project', 'grey', 'amber', 'orange', 'red', 'crimson', 'green', 'cyan', 'blue', 'purple'];
// Настройки определения (`task status --detect --auto`); atTurnEnd читает ещё и hooks/wt-progress.sh.
const SETTINGS = { atTurnEnd: false, onlyLinked: false, skipQuestions: true, autoWrite: false, minConfidence: 0.6 };

// Тексты `when` проверены пробой на ответах агентов: слова не менять без повторной пробы.
export const DEFAULTS = {
  owner: 'the user',
  settings: SETTINGS,
  // Чей ход; `done` в список не входит, его цвет всегда green.
  turns: [
    ['you', 'You', 'amber'], ['agent', 'Agent', 'project'], ['other', 'Other', 'purple'],
    ['nobody', 'Nobody', 'cyan'], ['unclear', 'Unclear', 'grey'],
  ].map(([id, name, color]) => ({ id, name, color })),
  statuses: [
    ['decide', 'Решить', 'you', null, '{owner} has to answer a question, approve something (ok) or review a finished result before work can continue. Any open numbered question with options a, b addressed to {owner}.', 'вопрос, ок или что посмотреть'],
    ['write', 'Написать человеку', 'you', null, '{owner} has to send a message to a person: a ready draft or a text for a colleague, client or vendor is waiting to be sent by {owner}.', 'кому и где текст'],
    ['hands', 'Сделать руками', 'you', null, '{owner} has to do a manual action that an agent cannot do: enter a token or password, log in, click something, show a document to someone.', 'токен, вход, действие, которое агент не может'],
    ['run', 'Можно запускать', 'agent', null, 'Everything is known and an agent could start, but nobody is working on it now.', 'что нужно от Стаса: ничего или ок в конце'],
    ['working', 'В работе', 'agent', null, 'An agent, executor or coordinator is working right now, or the session waits for its own child session, a pull request, tests, a deploy or an assignment from another session.', 'имя сессии'],
    ['wait_reply', 'Ждём ответа', 'other', 'detail', 'The question or request has ALREADY been sent to a person other than {owner}, and nothing can be done until that person replies.', '<кто> до YYYY-MM-DD'],
    ['check', 'Осталась проверка', 'nobody', 'detail', 'The work itself is done; the only thing left is a check on a set future date or after a future event.', 'бот до YYYY-MM-DD'],
    ['later', 'Отложена', 'nobody', 'name', 'Real work is still left, but it is postponed until a set date.', 'что делать в этот день'],
    ['unsorted', 'Не разобрана', 'unclear', null, 'It is unclear who should do it and what the first step is.', 'что неясно'],
    ['done', 'Готово', 'done', null, 'Everything is finished, nothing is left to do by anyone.', ''],
  ].map(([id, name, turn, date, when, detail]) => ({ id, name, turn, when, detail, date })),
};

const file = (env) => join(env.HOME || homedir(), '.config', 'claude-wt-statuses.json');
const str = (v) => (typeof v === 'string' ? v.trim() : '');

// Все пять ключей или ничего: в файле прежнего вида раздела нет - умолчания.
function settingsOf(data) {
  if (data === undefined) return { ...SETTINGS };
  return Object.fromEntries(Object.entries(SETTINGS).map(([key, def]) => {
    const v = data?.[key];
    const ok = key === 'minConfidence' ? typeof v === 'number' && v >= 0 && v <= 1 : typeof v === typeof def;
    if (!ok) throw new Error(`settings.${key}: ${key === 'minConfidence' ? 'a number from 0 to 1' : 'true or false'}`);
    return [key, v];
  }));
}

function turnsOf(data) {
  if (data === undefined) return DEFAULTS.turns.map((t) => ({ ...t }));
  if (!Array.isArray(data) || !data.length) throw new Error('turns: at least one responsible');
  const names = new Set();
  const ids = new Set();
  return data.map((t, i) => {
    const name = str(t?.name);
    if (!name) throw new Error(`turn #${i + 1}: empty name`);
    const bad = (why) => { throw new Error(`turn "${name.replace(/\s/g, ' ')}": ${why}`); };
    if (/[\r\n|]/.test(name)) bad('line break or "|" in the name');
    if (names.has(name.toLowerCase())) bad('duplicate name');
    names.add(name.toLowerCase());
    const id = str(t.id);
    if (!/^[a-z0-9-]{1,40}$/.test(id) || id === 'done') bad('id is a-z, 0-9 and "-", up to 40, not done');
    if (ids.has(id)) bad(`duplicate id ${id}`);
    ids.add(id);
    if (!COLORS.includes(t.color)) bad(`unknown color, one of: ${COLORS.join(', ')}`);
    return { id, name, color: t.color };
  });
}

export const colorOf = (turns, turn) => (turn === 'done' ? 'green' : turns.find((t) => t.id === turn)?.color ?? null);

// Проверенная копия {owner, statuses, settings, turns}; ошибка называет статус или ответственного.
function validate(data) {
  const list = data?.statuses;
  if (!Array.isArray(list) || list.length < 2) throw new Error('need at least two statuses');
  const turns = turnsOf(data.turns);
  const turnIds = [...turns.map((t) => t.id), 'done'];
  const names = new Set();
  const ids = new Set();
  const statuses = list.map((s, i) => {
    const name = str(s?.name);
    if (!name) throw new Error(`status #${i + 1}: empty name`);
    const bad = (why) => { throw new Error(`status "${name.replace(/\s/g, ' ')}": ${why}`); };
    if (/[\r\n]/.test(name)) bad('line break in the name');
    if (name.includes(' - ')) bad('" - " in the name');
    if (names.has(name.toLowerCase())) bad('duplicate name');
    names.add(name.toLowerCase());
    if (!str(s.when)) bad('empty when');
    if (!turnIds.includes(s.turn)) bad(`unknown turn, one of: ${turnIds.join(', ')}`);
    const date = s.date ?? null;
    if (![null, 'name', 'detail'].includes(date)) bad('date is name, detail or null');
    const id = str(s.id);
    if (id && ids.has(id)) bad(`duplicate id ${id}`);
    if (id) ids.add(id);
    return { id, name, turn: s.turn, when: str(s.when), detail: str(s.detail), date };
  });
  if (statuses.filter((s) => s.turn === 'done').length !== 1) throw new Error('need exactly one status with turn done');
  let n = 0;
  for (const s of statuses) {
    if (s.id) continue;
    do n++; while (ids.has(`custom-${n}`));
    s.id = `custom-${n}`;
    ids.add(s.id);
  }
  return { owner: str(data.owner) || DEFAULTS.owner, statuses, settings: settingsOf(data.settings), turns };
}

// {owner, statuses, settings, turns, custom}. Битый файл - ошибка с путём: умолчания молча не подставляются.
export function loadStatuses(env) {
  const path = file(env);
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { ...DEFAULTS, custom: false };
    throw new Error(`cannot read ${path}: ${e.message}`);
  }
  try {
    return { ...validate(JSON.parse(raw)), custom: true };
  } catch (e) {
    throw new Error(`bad ${path}: ${e.message}`);
  }
}

// Без settings или turns в data прежние остаются; битый прежний файл - умолчания.
export function saveStatuses(env, data) {
  if (data && (data.settings === undefined || data.turns === undefined)) {
    try {
      const { settings, turns } = loadStatuses(env);
      data = { ...data, settings: data.settings === undefined ? settings : data.settings, turns: data.turns === undefined ? turns : data.turns };
    } catch { /* умолчания */ }
  }
  writeLines(file(env), [JSON.stringify(validate(data), null, 2)]);
}

export const resetStatuses = (env) => rmSync(file(env), { force: true });
