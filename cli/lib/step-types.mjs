// Типы шагов: ~/.config/claude-wt-step-types.json, файла нет - исходный список step-types.json рядом.
// Оба файла читает и ccfzf (step_types): там тип шага определяется по словам. Порядок - порядок в настройках.
import { readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeLines } from './bus/store.mjs';
import { COLORS } from './task-status/statuses.mjs';

const DEFAULTS_FILE = fileURLToPath(new URL('./step-types.json', import.meta.url));
const file = (env) => join(env.HOME || homedir(), '.config', 'claude-wt-step-types.json');
const str = (v) => (typeof v === 'string' ? v.trim() : '');

// Проверенная копия списка; ошибка называет тип.
function validate(data) {
  const list = data?.types;
  if (!Array.isArray(list) || !list.length) throw new Error('types: a non-empty list is required');
  const ids = new Set();
  const types = list.map((t, i) => {
    const name = str(t?.name);
    if (!name) throw new Error(`type #${i + 1}: empty name`);
    const bad = (why) => { throw new Error(`type "${name.replace(/\s/g, ' ')}": ${why}`); };
    const id = str(t.id);
    if (!/^[a-z0-9-]{1,40}$/.test(id)) bad('id is a-z, 0-9 and "-", up to 40');
    if (ids.has(id)) bad(`duplicate id ${id}`);
    ids.add(id);
    if (!COLORS.includes(t.color)) bad(`unknown color, one of: ${COLORS.join(', ')}`);
    const words = t.words ?? [];
    if (!Array.isArray(words) || !words.every((w) => typeof w === 'string')) bad('words is a list of strings');
    const kept = words.map((w) => w.trim()).filter(Boolean);
    if (id === 'other' && kept.length) bad('"other" takes no words');
    return { id, name, color: t.color, words: kept };
  });
  if (!ids.has('other')) throw new Error('the type "other" cannot be removed');
  return types;
}

// {types, custom}. Битый файл - ошибка с путём: исходный список молча не подставляется.
export function loadTypes(env) {
  let path = file(env);
  let custom = true;
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`cannot read ${path}: ${e.message}`);
    path = DEFAULTS_FILE;
    custom = false;
    raw = readFileSync(path, 'utf8');
  }
  try {
    return { types: validate(JSON.parse(raw)), custom };
  } catch (e) {
    throw new Error(`bad ${path}: ${e.message}`);
  }
}

export function saveTypes(env, data) {
  writeLines(file(env), [JSON.stringify({ types: validate(data) }, null, 2)]);
}

export const resetTypes = (env) => rmSync(file(env), { force: true });
