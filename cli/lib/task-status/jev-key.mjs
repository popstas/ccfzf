// Ключ TypeSafe: ~/.config/claude-wt-jev.env, права 600. В argv, stdout, stderr и журнал не попадает.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeLines } from '../bus/store.mjs';

const file = (env) => join(env.HOME || homedir(), '.config', 'claude-wt-jev.env');

export function readKey(env) {
  let text;
  try { text = readFileSync(file(env), 'utf8'); } catch { return null; }
  return text.match(/^\s*TYPESAFE_API_KEY\s*=\s*["']?([^\s"']+)/m)?.[1] ?? null;
}

// Временный файл 0600 и rename: прежние права файла не переживают запись.
export function saveKey(env, key) {
  writeLines(file(env), [`TYPESAFE_API_KEY=${key}`]);
}

export const keyTail = (key) => key.slice(-4);
