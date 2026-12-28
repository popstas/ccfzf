// claude-wt steps set|add|done|undo|show|clear: шаги выполнения задачи у сессии.
// Запись — `<id>.steps.json` рядом с `<id>.wait.json` в каталоге состояний хуков:
// оттуда её отдаёт `ccfzf --state` полем `steps`. Цель — своя сессия, другая —
// через --session: позиционные слова заняты шагами.
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { withLock } from '../bus/store.mjs';
import { EXIT } from '../out.mjs';
import { paths, readJson } from '../sources.mjs';
import { refuse, withTarget } from '../own-session.mjs';

const STEPS_MAX = 12;
const NAME_MAX = 40;

const fileOf = (env, id) => join(paths(env).stateDir, `${id}.steps.json`);
const describe = (steps) => steps.map((s, i) => `[${s.done ? 'x' : ' '}] ${i + 1}. ${s.name} - ${s.percent}%`).join('\n');

export function parseStep(text) {
  // (?!%) - "30 %" это доля без названия, а не шаг с названием "%".
  const m = /^\s*(\d{1,6})(?:\s*%)?\s+(?!%\s*$)(\S[\s\S]*)$/.exec(text);
  if (!m) return { error: `a step is "<percent> <name>" with a whole-number percent, not "${text}"` };
  const percent = Number(m[1]);
  const name = m[2].replace(/\s+/g, ' ').trim();
  if (!percent) return { error: `the share must be above 0: "${text}"` };
  if ([...name].length > NAME_MAX) return { error: `step name is longer than ${NAME_MAX} characters: "${name}"` };
  return { name, percent };
}

// Доли шагов — веса: целые проценты с суммой total, методом наибольших остатков,
// каждому не меньше 1. total не меньше числа шагов.
export function scaleTo(steps, total) {
  const percents = steps.map(() => 1);
  let free = steps.map((_, i) => i);
  let left = total;
  let weight;
  // Кому по доле выходит меньше 1%, получает 1, остальное делится заново.
  for (;;) {
    weight = free.reduce((n, i) => n + steps[i].percent, 0);
    const small = free.filter((i) => steps[i].percent * left < weight);
    if (!small.length) break;
    free = free.filter((i) => !small.includes(i));
    left -= small.length;
  }
  for (const i of free) percents[i] = Math.floor((steps[i].percent * left) / weight);
  const rest = left - free.reduce((n, i) => n + percents[i], 0);
  const remainder = (i) => (steps[i].percent * left) % weight;
  for (const i of [...free].sort((a, b) => remainder(b) - remainder(a)).slice(0, rest)) percents[i] += 1;
  return steps.map((s, i) => ({ ...s, percent: percents[i] }));
}

const isStep = (s) => typeof s?.name === 'string' && s.name.trim() !== ''
  && Number.isInteger(s.percent) && s.percent >= 1 && typeof s.done === 'boolean';

// Запись с диска в том виде, в каком её отдаёт ccfzf (steps_all): один негодный шаг — списка нет.
export function readSteps(env, id) {
  const list = readJson(fileOf(env, id))?.steps;
  if (!Array.isArray(list) || !list.length || !list.every(isStep)) return null;
  return list.map(({ name, percent, done }) => ({ name, percent, done }));
}

function write(env, id, steps, callerId) {
  const file = fileOf(env, id);
  try {
    mkdirSync(paths(env).stateDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ sessionId: id, steps, updatedAt: Math.floor(Date.now() / 1000), setBy: callerId })}\n`);
    renameSync(tmp, file);
  } catch (e) {
    return refuse(`cannot write ${file}: ${e.message}`);
  }
  return { code: EXIT.OK, id, steps, text: describe(steps) };
}

function onTarget(opts, env, run) {
  // Пустой --session (незаданная переменная) не должен молча стать своей сессией.
  if (opts.session === '') return refuse('--session is empty');
  return withTarget(opts.session ? [opts.session] : [], env, run);
}

// Пишущие команды идут по одной: без блокировки параллельные вызовы (агент шлёт
// их разом, head и ребёнок пишут один список) молча теряют отметки. Берётся
// снаружи onTarget: run под asSelf обязан оставаться синхронным.
async function locked(env, run) {
  try {
    return await withLock({ dir: join(env.HOME || homedir(), '.ccfzf'), env }, 'steps', run);
  } catch (e) {
    if (e.message !== 'lock timeout') throw e;
    return refuse('another steps call is still running');
  }
}

const tooMany = (n) => (n > STEPS_MAX ? refuse(`more than ${STEPS_MAX} steps: ${n}`) : null);

function parseAll(action, args) {
  if (!args.length) return refuse(`steps ${action} needs "<percent> <name>" words`);
  const parsed = args.map(parseStep);
  const bad = parsed.find((s) => s.error);
  return bad ? refuse(bad.error) : { steps: parsed.map((s) => ({ ...s, done: false })) };
}

export function set(args, opts, env) {
  const { steps, ...refused } = parseAll('set', args);
  if (!steps) return refused;
  return tooMany(steps.length)
    ?? locked(env, () => onTarget(opts, env, (id, callerId) => write(env, id, scaleTo(steps, 100), callerId)));
}

export function add(args, opts, env) {
  const { steps, ...refused } = parseAll('add', args);
  if (!steps) return refused;
  return locked(env, () => onTarget(opts, env, (id, callerId) => {
    const old = readSteps(env, id);
    const many = tooMany((old?.length ?? 0) + steps.length);
    if (many) return many;
    if (!old) return write(env, id, scaleTo(steps, 100), callerId);
    // Доли новых остаются как есть, прежние ужимаются до остатка.
    const taken = steps.reduce((n, s) => n + s.percent, 0);
    if (taken > 99) return refuse(`shares of added steps must add up to 1 to 99, not ${taken}`);
    if (100 - taken < old.length) return refuse(`no room: ${old.length} earlier steps need at least 1% each, the added ones take ${taken}%`);
    return write(env, id, [...scaleTo(old, 100 - taken), ...steps], callerId);
  }));
}

const mark = (action, done) => (args, opts, env) => {
  if (!args.length) return refuse(`steps ${action} needs step numbers`);
  return locked(env, () => onTarget(opts, env, (id, callerId) => {
    const steps = readSteps(env, id);
    if (!steps) return refuse(`no steps for ${id.slice(0, 8)}`);
    const bad = args.find((a) => !/^\d+$/.test(a) || !steps[a - 1]);
    if (bad !== undefined) return refuse(`no step ${bad}: the list has ${steps.length}`);
    for (const a of args) steps[a - 1].done = done;
    return write(env, id, steps, callerId);
  }));
};

export const done = mark('done', true);
export const undo = mark('undo', false);

export function show(args, opts, env) {
  if (args.length) return refuse('steps show takes no arguments; another session is --session <s>');
  return onTarget(opts, env, (id) => {
    const steps = readSteps(env, id);
    return { code: EXIT.OK, id, steps, text: steps ? describe(steps) : 'no steps' };
  });
}

export function clear(args, opts, env) {
  if (args.length) return refuse('steps clear takes no arguments; another session is --session <s>');
  return locked(env, () => onTarget(opts, env, (id) => {
    const file = fileOf(env, id);
    const had = existsSync(file);
    try { rmSync(file, { force: true }); } catch (e) { return refuse(`cannot remove ${file}: ${e.message}`); }
    return { code: EXIT.OK, id, cleared: had, text: had ? `steps cleared for ${id.slice(0, 8)}` : 'no steps' };
  }));
}
