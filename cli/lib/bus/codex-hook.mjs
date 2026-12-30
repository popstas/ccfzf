import { randomUUID } from 'node:crypto';
import { join, relative } from 'node:path';
import { readOnce, writeJson, checkId } from './store.mjs';
import { claimHookMail, deliver } from './core.mjs';
import { renderFor } from '../from-head.mjs';
import { cleanName } from './render.mjs';

const generation = (bus, member) => bus.adapters[member.tool].mailGeneration(member);
const file = (bus, member) => join(bus.dir, 'mail-hooks', checkId(member.id) + '.json');

function validState(state) {
  if (!Number.isSafeInteger(state?.generation) || state.generation <= 0 ||
      typeof state.idle !== 'boolean' || typeof state.turn !== 'string' || !state.turn) return false;
  const { wake } = state;
  return wake === undefined || (state.idle && typeof wake?.token === 'string' && Number.isSafeInteger(wake.until) && wake.until > 0 &&
    wakeToken({ hook_event_name: 'UserPromptSubmit', prompt: wake.token }) === wake.token);
}

// Только под members. Битый файл оставляем на месте: после переименования
// следующий вызов принял бы отсутствие файла за разрешение на push.
export function hookState(bus, member) {
  const path = file(bus, member);
  const result = readOnce(bus, path, relative(bus.dir, path), validState);
  if (result.why === 'gone') return null;
  if (!result.ok) throw new Error('mail-hooks: ' + (result.reason ?? result.code));
  return result.value.generation === generation(bus, member) ? result.value : null;
}

export function saveHookState(bus, member, state) {
  writeJson(file(bus, member), { ...state, generation: generation(bus, member) }, { fsync: true });
}

// Под members, после проверки процесса и ящика. Истёкшую резервацию
// подбирает и обычный deliver, если отдельный процесс повтора не выжил.
export async function reserveWake(bus, member, previous = null) {
  const state = hookState(bus, member);
  if (!state?.idle) return null;
  if (previous ? state.wake?.token !== previous : state.wake?.until > bus.now()) return null;
  const token = '[claude-wt wake ' + randomUUID() + ']';
  saveHookState(bus, member, { ...state, wake: { token, until: bus.now() + 90000 } });
  return token;
}

// Резервирование (под members) хранит в wake.token первую строку целиком.
// Маркер подавления звонка, если есть, не меняет токен.
export function wakeToken(event) {
  if (event.hook_event_name !== 'UserPromptSubmit' || typeof event.prompt !== 'string') return null;
  return /^(\[claude-wt wake [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\])(?:\n\[claude-wt bell-mail [0-9a-f-]{36}\])?$/.exec(event.prompt)?.[1] ?? null;
}

export async function claimMail(bus, member, event, emit) {
  const kind = event?.hook_event_name;
  const turn = event?.turn_id;
  const empty = { letters: [], idle: false };
  const blocked = { ...empty, blocked: true };
  if (event?.session_id !== member.id || typeof turn !== 'string' || !turn
      || !['UserPromptSubmit', 'PostToolUse', 'Stop'].includes(kind)) return empty;
  const expected = generation(bus, member);
  const token = wakeToken(event);
  const select = (current, read) => {
    if (!expected || generation(bus, current) !== expected) return token ? blocked : empty;
    const state = hookState(bus, current);
    // Не заменяем turn: Stop заблокированного хода не должен завершить ручной.
    if (token && (!state?.idle || state.wake?.token !== token)) return blocked;
    if (kind !== 'UserPromptSubmit' && (!state || state.turn !== turn || state.idle)) return empty;
    const letters = read();
    if (token && !letters.length) {
      saveHookState(bus, current, { turn: state.turn, idle: true });
      return blocked;
    }
    const idle = kind === 'Stop' && !letters.length;
    const accept = () => saveHookState(bus, current, { turn, idle });
    // При EPIPE оставляем резерв и idle, чтобы повтор дошёл до хука.
    if (token) return { letters, idle, accept };
    if (state?.turn !== turn || state.idle !== idle) accept();
    return { letters, idle };
  };
  let result;
  let failedStop = false;
  try {
    result = await claimHookMail(bus, member, select, kind === 'Stop' && emit ? async (letters) => {
      try { await emit(letters); } catch (error) {
        failedStop = true;
        throw error;
      }
    } : emit);
  } catch (error) {
    if (failedStop) {
      // Пока возвращали блокировки, окно могло сменить ход или поколение.
      const recovered = await claimHookMail(bus, member, (current) => {
        if (generation(bus, current) !== expected) return empty;
        const state = hookState(bus, current);
        if (!state || state.idle || state.turn !== turn) return empty;
        saveHookState(bus, current, { turn, idle: true });
        return { letters: [], idle: true };
      });
      if (recovered.idle) await deliver(bus, member);
    }
    throw error;
  }
  if (token && !result.letters.length) return blocked;
  return result.accept ? { letters: result.letters, idle: result.idle } : result;
}

// Оставляем место под оформление TUI. Для широких символов берём верхнюю оценку.
const segments = new Intl.Segmenter('ru', { granularity: 'grapheme' });
function shorten(text, budget) {
  let result = '';
  for (const { segment } of segments.segment(text)) {
    const width = /^[\x20-\x7e\u0400-\u04ff]$/u.test(segment) ? 1 : 2;
    if (width > budget - 1) return result.trimEnd() + '…';
    budget -= width;
    result += segment;
  }
  return result;
}

export function preview(sender, body) {
  const name = shorten(cleanName(sender, Infinity), 20);
  const line = body.split(/[\r\n\u2028\u2029]/).map(s => cleanName(s, Infinity)).find(Boolean) ?? '';
  return name + ' → ' + shorten(line, 48);
}

export function mailOutput(bus, event, letters) {
  const full = letters.map(renderFor(bus, event.session_id)).join('\n\n');
  const hookEventName = event.hook_event_name;
  if (hookEventName === 'Stop') return { decision: 'block', reason: full };
  const output = { hookSpecificOutput: { hookEventName, additionalContext: full } };
  if (hookEventName === 'PostToolUse') {
    const first = letters[0];
    output.systemMessage = preview(first.from?.name ?? 'claude-wt', first.body);
  }
  return output;
}
