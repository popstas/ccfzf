import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { listDir, readOnce, writeJson, checkId } from './store.mjs';
import { letterIds } from './mailbox.mjs';
import { currentMember } from './members.mjs';
import { claimHookMail, deliver } from './core.mjs';
import { renderFor } from '../from-head.mjs';
import { cleanName } from './render.mjs';

const generation = (bus, member) => bus.adapters[member.tool].mailGeneration(member);
const file = (bus, member) => join(bus.dir, 'mail-hooks', checkId(member.id) + '.json');

// Вывод хука больше ~2500 токенов окно заменяет началом и концом с путём к файлу. Для additionalContext предел
// снимает additionalContextLimit: 0 в hooks.json, для reason у Stop его не снять.
const CONTEXT_BYTES = 32 * 1024;
const STOP_BYTES = 8000;
export function fit(bus, member, letters, kind) {
  let left = kind === 'Stop' ? STOP_BYTES : CONTEXT_BYTES;
  const render = renderFor(bus, member.id);
  const count = letters.findIndex((l) => (left -= Buffer.byteLength(render(l), 'utf8') + 2) < 0);
  if (count === -1) return letters;
  return letters.slice(0, kind === 'Stop' ? count : Math.max(count, 1));
}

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

// Новое поколение: прежнее состояние, в том числе битое, ему не мешает.
export function dropHookState(bus, member) {
  rmSync(file(bus, member), { force: true });
}

export function saveHookState(bus, member, state) {
  writeJson(file(bus, member), { ...state, generation: generation(bus, member) }, { fsync: true });
}

// Под members, после проверки процесса и ящика. Истёкшую резервацию
// подбирает и обычный deliver, если отдельный процесс повтора не выжил.
export async function reserveWake(bus, member, previous = null) {
  const state = hookState(bus, member);
  if (!state) return null;
  // Stop не приходит при Esc и лимите, а убитый по таймауту хук простой не записал.
  if (!state.idle && (previous || !await bus.adapters[member.tool].turnEnded?.(bus, member, state.turn))) return null;
  if (previous ? state.wake?.token !== previous : state.wake?.until > bus.now()) return null;
  // Принятый сигнал ещё ждёт в очереди окна: он принесёт и новое письмо.
  if (!previous && state.wake?.queued && await bus.adapters[member.tool].queuePending?.(bus, member, state.wake.queued)) return null;
  const token = '[claude-wt wake ' + randomUUID() + ']';
  saveHookState(bus, member, { turn: state.turn, idle: true, wake: { token, until: bus.now() + 90000 } });
  return token;
}

// Обход раз в минуту из бота: окна, чей ход кончился без Stop, и брошенные резервации. Живой сигнал не трогает,
// после исчерпанных повторов (failed) ждёт конца следующего хода. Доставка - отдельным процессом: запуск очереди
// блокирующий и держал бы бота. Ответ - сколько доставок запущено.
export async function sweepHookMail(bus) {
  let started = 0;
  for (const name of listDir(bus, join(bus.dir, 'mail'), { strict: true }).sort()) {
    try {
      checkId(name);
      if (!letterIds(bus, name).length) continue;
      const member = currentMember(bus, name);
      const adapter = member && bus.adapters[member.tool];
      const state = adapter?.hookState?.(bus, member);
      if (!state || state.wake?.until > bus.now()) continue;
      if (!state.idle && !await adapter.turnEnded(bus, member, state.turn)) continue;
      if (state.failed && await adapter.queuePending(bus, member, state.failed) !== false) continue;
      if (state.wake?.queued && await adapter.queuePending(bus, member, state.wake.queued)) continue;
      if (adapter.deliverLater(bus, name)) started += 1;
    } catch { /* одно битое окно не держит остальные */ }
  }
  return started;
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
    const box = read();
    const letters = fit(bus, current, box, kind);
    if (token && !letters.length) {
      saveHookState(bus, current, { turn: state.turn, idle: true });
      return blocked;
    }
    // Письмо не влезло в reason: окно засыпает, а сигнал принесёт письмо через UserPromptSubmit.
    const idle = kind === 'Stop' && !letters.length;
    const accept = () => saveHookState(bus, current, { turn, idle });
    // При EPIPE оставляем резерв и idle, чтобы повтор дошёл до хука.
    if (token) return { letters, idle, accept };
    if (state?.turn !== turn || state.idle !== idle) accept();
    return { letters, idle, rewake: idle && box.length > 0 };
  };
  let result;
  let emitted = false;
  try {
    result = await claimHookMail(bus, member, select, kind === 'Stop' && emit ? async (letters) => {
      await emit(letters);
      emitted = true;
    } : emit);
  } catch (error) {
    if (kind === 'Stop' && !emitted) {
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
  if (result.rewake) await deliver(bus, member);
  return { letters: result.letters, idle: result.idle, ...(result.blocked && { blocked: true }) };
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
