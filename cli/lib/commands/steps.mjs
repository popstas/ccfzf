// claude-wt steps set|add|done|undo|forecast|show|clear: шаги выполнения задачи у сессии.
// Запись — `<id>.steps.json` рядом с `<id>.wait.json` в каталоге состояний хуков:
// оттуда `ccfzf --state` отдаёт список полем `steps`, а его время — `stepsTime`. Цель — своя сессия, другая —
// через --session: позиционные слова заняты шагами.
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { withLock } from '../bus/store.mjs';
import { EXIT } from '../out.mjs';
import { paths, readJson } from '../sources.mjs';
import { logSteps, piecesOf, withPlans } from '../steps-log.mjs';
import { loadTypes } from '../step-types.mjs';
import { refuse, withTarget } from '../own-session.mjs';

const STEPS_MAX = 12;
const NAME_MAX = 40;
const FORECAST_MAX = 6000;
// План-факт: расхождение - больше чем в OFF_RATIO раз в любую сторону и от OFF_SEC секунд.
const OFF_RATIO = 2;
const OFF_SEC = 300;
const ASK = 'off by more than 2x: add a line to estimate_errors.md';

const fileOf = (env, id) => join(paths(env).stateDir, `${id}.steps.json`);
const nowSec = () => Math.floor(Date.now() / 1000);
// Явный тип - приставкой, как при вводе; тип по словам не пишется и здесь не виден: его считает ccfzf.
const describe = (steps) => steps.map((s, i) => `[${s.done ? 'x' : ' '}] ${i + 1}. ${s.type ? `${s.type}: ` : ''}${s.name} - ${s.percent}%`).join('\n');

export function parseStep(text, typeIds = []) {
  // (?!%) - "30 %" это доля без названия, а не шаг с названием "%".
  const m = /^\s*(\d{1,6})(?:\s*%)?\s+(?!%\s*$)(\S[\s\S]*)$/.exec(text);
  if (!m) return { error: `a step is "<percent> <name>" with a whole-number percent, not "${text}"` };
  const percent = Number(m[1]);
  let name = m[2].replace(/\s+/g, ' ').trim();
  // Приставка до двоеточия - тип, только если это id из списка: «ccfzf: команды» остаётся названием.
  const [, prefix, rest] = /^([a-z0-9-]+):(.*)$/i.exec(name) ?? [];
  const type = prefix && typeIds.includes(prefix.toLowerCase()) ? prefix.toLowerCase() : null;
  if (type) name = rest.trim();
  if (!percent) return { error: `the share must be above 0: "${text}"` };
  if (!name) return { error: `a step with a type needs a name: "${text}"` };
  if ([...name].length > NAME_MAX) return { error: `step name is longer than ${NAME_MAX} characters: "${name}"` };
  return { name, percent, ...(type && { type }) };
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
  const steps = list.map(({ name, percent, done, type, doneAt, planMin, added }) => ({
    name, percent, done, ...(typeof type === 'string' && { type }), ...(done && isTime(doneAt) && { doneAt }),
    ...(planMin > 0 && { planMin }), ...(added === true && { added }),
  }));
  // Список до planMin получает планы здесь, пока его прогноз и доли прежние.
  return withPlans(steps, readTime(env, id) ?? {});
}

const planned = (percent, forecastMin) => (forecastMin ? { planMin: (percent * forecastMin) / 100 } : {});

const isTime = (v) => Number.isInteger(v) && v > 0;

// Время записи: без начала его нет вовсе. firstForecastMin - первый прогноз этого отсчёта, ни в ccfzf,
// ни в `time` не идёт; у записи без него первым считается сам forecastMin.
function readTime(env, id) {
  const { startedAt, forecastMin, firstForecastMin, finishedAt } = readJson(fileOf(env, id)) ?? {};
  if (!isTime(startedAt)) return null;
  const first = isTime(firstForecastMin) ? firstForecastMin : forecastMin;
  return {
    startedAt,
    ...(isTime(forecastMin) && { forecastMin }),
    ...(isTime(first) && { firstForecastMin: first }),
    ...(isTime(finishedAt) && { finishedAt }),
  };
}

// Пишет всю запись. finishedAt считается здесь: все сделаны - прежний или «сейчас», не все - снят.
function write(env, id, steps, callerId, { startedAt, forecastMin, firstForecastMin, finishedAt } = {}) {
  const file = fileOf(env, id);
  const now = nowSec();
  const prev = readTime(env, id);
  // Прогноз задан впервые после шагов - планы ставятся сейчас.
  steps = withPlans(steps, { forecastMin, firstForecastMin });
  const record = {
    sessionId: id,
    steps,
    ...(startedAt && { startedAt }),
    ...(forecastMin && { forecastMin, firstForecastMin: firstForecastMin ?? forecastMin }),
    ...(startedAt && steps.every((s) => s.done) && { finishedAt: finishedAt ?? now }),
    updatedAt: now,
    setBy: callerId,
  };
  try {
    mkdirSync(paths(env).stateDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(record)}\n`);
    renameSync(tmp, file);
  } catch (e) {
    return refuse(`cannot write ${file}: ${e.message}`);
  }
  // Законченный список - в журнал; снова открытый (undo, add) - отменяющая строка того же startedAt.
  const reopened = prev?.finishedAt && prev.startedAt === record.startedAt;
  const warning = (record.finishedAt || reopened) ? logSteps(env, {
    sessionId: id, startedAt: record.startedAt, finishedAt: record.finishedAt ?? null,
    forecastMin: record.firstForecastMin ?? null, count: steps.length,
    ...(record.finishedAt && { steps: steps.map(({ name, planMin, doneAt, added }) => ({ name, planMin, doneAt, added })) }),
  }) : undefined;
  return { code: EXIT.OK, id, steps, text: describe(steps), ...(warning && { warnings: [warning] }) };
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

// --forecast: минуты на всё выполнение от начала; без флага - undefined.
function minutes(text) {
  if (text === undefined) return {};
  const min = /^\d+$/.test(text) ? Number(text) : 0;
  if (min < 1 || min > FORECAST_MAX) return { error: `the forecast is whole minutes from 1 to ${FORECAST_MAX}, not "${text}"` };
  return { min };
}

const noForecast = (opts) => (opts.forecast === undefined ? null : refuse('--forecast goes with steps set and add'));

const tooMany = (n) => (n > STEPS_MAX ? refuse(`more than ${STEPS_MAX} steps: ${n}`) : null);

function parseAll(action, args, env) {
  if (!args.length) return refuse(`steps ${action} needs "<percent> <name>" words`);
  // Список типов нужен только названию с двоеточием: битый файл не мешает остальным шагам.
  let ids = [];
  try {
    if (args.some((a) => a.includes(':'))) ids = loadTypes(env).types.map((t) => t.id);
  } catch (e) {
    return refuse(e.message);
  }
  const parsed = args.map((a) => parseStep(a, ids));
  const bad = parsed.find((s) => s.error);
  return bad ? refuse(bad.error) : { steps: parsed.map((s) => ({ ...s, done: false })) };
}

export function set(args, opts, env) {
  const { steps, ...refused } = parseAll('set', args, env);
  if (!steps) return refused;
  const { min, error } = minutes(opts.forecast);
  if (error) return refuse(error);
  return tooMany(steps.length) ?? locked(env, () => onTarget(opts, env, (id, callerId) => {
    // Незаконченный список заменяют посреди задачи: начало и прогноз остаются, шаг с прежним названием
    // сохраняет свои план и тип (названный заново тип главнее), новый - added.
    const old = readSteps(env, id);
    const unfinished = old?.some((s) => !s.done) ? old : null;
    const kept = unfinished ? readTime(env, id) : null;
    const forecastMin = min ?? kept?.forecastMin;
    const list = scaleTo(steps, 100).map((s) => {
      const same = unfinished?.find((o) => o.name === s.name);
      if (same) {
        const type = s.type ?? same.type;
        return { ...s, ...(type && { type }), ...(same.planMin && { planMin: same.planMin }), ...(same.added && { added: true }) };
      }
      return { ...s, ...planned(s.percent, forecastMin), ...(unfinished && { added: true }) };
    });
    return write(env, id, list, callerId,
      { startedAt: kept?.startedAt ?? nowSec(), forecastMin, firstForecastMin: kept?.firstForecastMin });
  }));
}

export function add(args, opts, env) {
  const { steps, ...refused } = parseAll('add', args, env);
  if (!steps) return refused;
  const { min, error } = minutes(opts.forecast);
  if (error) return refuse(error);
  return locked(env, () => onTarget(opts, env, (id, callerId) => {
    const old = readSteps(env, id);
    const many = tooMany((old?.length ?? 0) + steps.length);
    if (many) return many;
    if (!old) return write(env, id, scaleTo(steps, 100), callerId, { startedAt: nowSec(), forecastMin: min });
    // Доли новых остаются как есть, прежние ужимаются до остатка.
    const taken = steps.reduce((n, s) => n + s.percent, 0);
    if (taken > 99) return refuse(`shares of added steps must add up to 1 to 99, not ${taken}`);
    if (100 - taken < old.length) return refuse(`no room: ${old.length} earlier steps need at least 1% each, the added ones take ${taken}%`);
    const time = readTime(env, id);
    // Списку без начала (записан до stepsTime) его даёт только прогноз: без начала он не виден.
    const forecastMin = min ?? time?.forecastMin;
    const added = steps.map((s) => ({ ...s, ...planned(s.percent, forecastMin), added: true }));
    return write(env, id, [...scaleTo(old, 100 - taken), ...added], callerId,
      { startedAt: time?.startedAt ?? (min && nowSec()), forecastMin, firstForecastMin: time?.firstForecastMin });
  }));
}

const ratio = (a, b) => Math.max(a, b) / Math.max(60, Math.min(a, b));
const isOff = (a, b) => ratio(a, b) > OFF_RATIO && Math.abs(a - b) >= OFF_SEC;
const percentOf = (list) => list.reduce((n, s) => n + s.percent, 0);

// Кусок этого вызова - последний из piecesOf: отмеченные сейчас и сделанные прямо перед ними. Без doneAt у
// любого сделанного раньше начало куска неизвестно. План - первые планы шагов (planMin), как на карточке
// task summary; нет его хоть у одного шага куска - плана нет.
function pieceOf(steps, { startedAt }, fresh, now) {
  const picked = new Set(fresh);
  const done = steps.map((s, i) => ({ n: i + 1, done: s.done, doneAt: picked.has(i + 1) ? now : s.doneAt }))
    .filter((s) => s.done || picked.has(s.n));
  if (done.some((s) => !s.doneAt)) return null;
  const last = piecesOf(done, startedAt).at(-1);
  const numbers = last.steps.map((s) => s.n).sort((a, b) => a - b);
  const sec = Math.max(0, now - last.start);
  const mine = numbers.map((n) => steps[n - 1]);
  const plan = mine.every((s) => s.planMin > 0) ? mine.reduce((sum, s) => sum + s.planMin, 0) : 0;
  return { steps: numbers, factMin: sec / 60, ...(plan && { planMin: plan }), off: plan ? isOff(plan * 60, sec) : false };
}

// Всё выполнение. Пока есть несделанные, прогноз сверяется с темпом, после последнего - первый прогноз с фактом.
function totalOf(steps, { startedAt, forecastMin, firstForecastMin }, now) {
  if (!forecastMin) return null;
  const donePercent = percentOf(steps.filter((s) => s.done));
  const sec = Math.max(0, now - startedAt);
  const open = steps.some((s) => !s.done);
  const min = open ? forecastMin : firstForecastMin ?? forecastMin;
  const pace = (sec * 100) / donePercent;
  const off = isOff(min * 60, open ? pace : sec);
  const paceMin = Math.min(FORECAST_MAX, Math.max(1, Math.round(pace / 60)));
  return { donePercent, factMin: sec / 60, forecastMin: min, off, ...(open && off && { paceMin }) };
}

// fresh - номера (с 1) шагов, отмеченных этим вызовом.
export function planFact(steps, time, fresh, now) {
  if (!fresh.length || !time?.startedAt) return { piece: null, total: null };
  return { piece: pieceOf(steps, time, fresh, now), total: totalOf(steps, time, now) };
}

const faster = (planMin, factMin) => `${ratio(planMin * 60, factMin * 60).toFixed(1)}x ${factMin < planMin ? 'faster' : 'slower'}`;

function factLines(steps, time, { piece, total }) {
  const open = steps.some((s) => !s.done);
  // Расхождение итога в конце: просьба записать одна на вызов и идёт последней.
  const last = Boolean(total?.off) && !open;
  const lines = [];
  if (piece) {
    const { steps: numbers, factMin, planMin, off } = piece;
    const run = numbers.at(-1) - numbers[0] === numbers.length - 1;
    const label = numbers.length === 1 ? `step ${numbers[0]}`
      : `steps ${run ? `${numbers[0]}-${numbers.at(-1)}` : numbers.join(', ')}`;
    const fact = `fact ${Math.round(factMin)} min`;
    lines.push(`${label} ${numbers.map((n) => steps[n - 1].name).join(', ')}: ${planMin
      ? `plan ${Math.round(planMin)} min, ${fact}${off ? `, ${faster(planMin, factMin)}` : ''}` : fact}`);
    if (off && !last) lines.push(ASK);
  }
  if (!total) return lines;
  const { donePercent, factMin, forecastMin, off, paceMin } = total;
  const fact = Math.round(factMin);
  if (open) {
    const spent = Math.round((factMin * 100) / forecastMin);
    lines.push(`total: ${donePercent}% done in ${spent}% of the forecast (${fact} of ${forecastMin} min)`);
    if (off) lines.push(`the forecast looks wrong: about ${paceMin} min at this pace - claude-wt steps forecast ${paceMin}`);
  } else {
    const first = forecastMin === time.forecastMin ? '' : 'first ';
    lines.push(`total: ${fact} min, ${first}forecast ${forecastMin} min${off ? `, ${faster(forecastMin, factMin)}` : ''}`);
    if (last) lines.push(ASK);
  }
  return lines;
}

const mark = (action, done) => (args, opts, env) => {
  const flag = noForecast(opts);
  if (flag) return flag;
  if (!args.length) return refuse(`steps ${action} needs step numbers`);
  return locked(env, () => onTarget(opts, env, (id, callerId) => {
    const steps = readSteps(env, id);
    if (!steps) return refuse(`no steps for ${id.slice(0, 8)}`);
    const bad = args.find((a) => !/^\d+$/.test(a) || !steps[a - 1]);
    if (bad !== undefined) return refuse(`no step ${bad}: the list has ${steps.length}`);
    const now = nowSec();
    const fresh = [];
    for (const a of args) {
      const step = steps[a - 1];
      if (!done) delete step.doneAt;
      else if (!step.done) { step.doneAt = now; fresh.push(Number(a)); }
      step.done = done;
    }
    const time = readTime(env, id);
    const written = write(env, id, steps, callerId, time ?? {});
    if (!done || written.code !== EXIT.OK) return written;
    const fact = planFact(steps, time, fresh, now);
    return { ...written, ...fact, text: [written.text, ...factLines(steps, time, fact)].join('\n') };
  }));
};

export const done = mark('done', true);
export const undo = mark('undo', false);

export function forecast(args, opts, env) {
  const flag = noForecast(opts);
  if (flag) return flag;
  if (args.length !== 1) return refuse('steps forecast needs one number of minutes');
  const { min, error } = minutes(args[0]);
  if (error) return refuse(error);
  return locked(env, () => onTarget(opts, env, (id, callerId) => {
    const steps = readSteps(env, id);
    if (!steps) return refuse(`no steps for ${id.slice(0, 8)}`);
    const time = readTime(env, id);
    return write(env, id, steps, callerId, { ...time, startedAt: time?.startedAt ?? nowSec(), forecastMin: min });
  }));
}

function elapsed({ startedAt, forecastMin, finishedAt }) {
  const min = Math.max(0, Math.floor(((finishedAt ?? nowSec()) - startedAt) / 60));
  return `time: ${min}${forecastMin ? ` of ${forecastMin}` : ''} min`;
}

export function show(args, opts, env) {
  const flag = noForecast(opts);
  if (flag) return flag;
  if (args.length) return refuse('steps show takes no arguments; another session is --session <s>');
  return onTarget(opts, env, (id) => {
    const steps = readSteps(env, id);
    const record = steps && readTime(env, id);
    // Наружу - три ключа stepsTime, первый прогноз остаётся внутри.
    const { firstForecastMin, ...time } = record ?? {};
    const text = [steps ? describe(steps) : 'no steps', ...(record ? [elapsed(record)] : [])].join('\n');
    return { code: EXIT.OK, id, steps, time: record && time, text };
  });
}

export function clear(args, opts, env) {
  const flag = noForecast(opts);
  if (flag) return flag;
  if (args.length) return refuse('steps clear takes no arguments; another session is --session <s>');
  return locked(env, () => onTarget(opts, env, (id) => {
    const file = fileOf(env, id);
    const had = existsSync(file);
    try { rmSync(file, { force: true }); } catch (e) { return refuse(`cannot remove ${file}: ${e.message}`); }
    return { code: EXIT.OK, id, cleared: had, text: had ? `steps cleared for ${id.slice(0, 8)}` : 'no steps' };
  }));
}
