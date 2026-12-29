// Папка обмена с telegram-resender (claude-wt telegram, ADR 0009): задаётся только настройкой, умолчания нет.
// Файл ~/.config/claude-wt-telegram.env, ключ CLAUDE_WT_TELEGRAM_DIR; непустая переменная окружения главнее
// файла; путь файла - env CLAUDE_WT_TELEGRAM_CONFIG (тесты). `~/` в начале значения - домашний каталог.
// Образец: deploy/claude-wt-telegram.env.example. То же правило в ccfzf (telegram_dir).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseVoiceConfig } from './voice-config.mjs';

const homeOf = (env) => env.HOME || homedir();

export const telegramConfigPath = (env) => env.CLAUDE_WT_TELEGRAM_CONFIG
  || join(homeOf(env), '.config', 'claude-wt-telegram.env');

// Папка или null: не настроено или файл не читается.
export function telegramDir(env = process.env) {
  let dir = env.CLAUDE_WT_TELEGRAM_DIR;
  if (!dir) {
    try { dir = parseVoiceConfig(readFileSync(telegramConfigPath(env), 'utf8')).CLAUDE_WT_TELEGRAM_DIR; } catch { return null; }
  }
  if (!dir) return null;
  return dir.startsWith('~/') ? join(homeOf(env), dir.slice(2)) : dir;
}
