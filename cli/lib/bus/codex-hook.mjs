import { join } from 'node:path';
import { readJson, writeJson, checkId } from './store.mjs';
import { claimHookMail } from './core.mjs';
import { cleanName, renderLetter } from './render.mjs';

const generation = (bus, member) => bus.adapters[member.tool].mailGeneration(member);
const file = (bus, member) => join(bus.dir, 'mail-hooks', checkId(member.id) + '.json');

// Только под members. При resume старый файл не включает выдачу новому окну.
export function hookState(bus, member) {
  const state = readJson(file(bus, member));
  return state?.generation && state.generation === generation(bus, member)
    && typeof state.idle === 'boolean' && typeof state.turn === 'string' ? state : null;
}

export function saveHookState(bus, member, state) {
  writeJson(file(bus, member), { ...state, generation: generation(bus, member) }, { fsync: true });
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
  return claimHookMail(bus, member, (current, read) => {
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
    if (state?.turn !== turn || state.idle !== idle) saveHookState(bus, current, { turn, idle });
    return { letters, idle };
  }, emit);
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

export function mailOutput(event, letters) {
  const full = letters.map(renderLetter).join('\n\n');
  const hookEventName = event.hook_event_name;
  if (hookEventName === 'Stop') return { decision: 'block', reason: full };
  const output = { hookSpecificOutput: { hookEventName, additionalContext: full } };
  if (hookEventName === 'PostToolUse') {
    const first = letters[0];
    output.systemMessage = preview(first.from?.name ?? 'claude-wt', first.body);
  }
  return output;
}
