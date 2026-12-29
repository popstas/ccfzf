// Конфиг бота claude-wt: ~/.config/claude-wt-bot.env (chmod 600), строки
// KEY=VALUE. Токен читается отсюда и только сюда: в process.env он не идёт —
// оттуда его унаследовали бы ssh и python3, которых зовёт бот.
//
// TELEGRAM_BOT_TOKEN        — токен @popstas_claude_wt_bot;
// TELEGRAM_ALLOWED_USER_ID  — user id Стаса: апдейты от других молча
//                             отбрасываются, уведомления идут в его личный чат;
// STT                       — none (по умолчанию) | whisper;
// STT_URL                   — адрес сервиса распознавания, его читает провайдер;
// AWAY_AFTER_SEC            — сколько секунд без ввода на компах считается «отошёл»
//                             (`notify --when-away`), целое > 0, по умолчанию 120;
// AWAY_WITHIN_SEC           — сколько секунд живёт придержанное сообщение: был ввод
//                             позже - оно снимается, целое > 0, по умолчанию 300.
//
// CLAUDE_WT_BOT_CONFIG — другой путь (тесты).
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const configPath = (env) => env.CLAUDE_WT_BOT_CONFIG || join(env.HOME || homedir(), '.config', 'claude-wt-bot.env');

const TOKEN = /^\d+:[A-Za-z0-9_-]{20,}$/;
const USER_ID = /^\d{1,20}$/;
const STT = new Set(['none', 'whisper']);

export function parseEnv(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

// → {config} | {error}. Тексты ошибок значений не печатают: в файле токен.
export function loadConfig(env) {
  const path = configPath(env);
  let st;
  try { st = statSync(path); } catch {
    return { error: `no bot config ${path}: create it with chmod 600 and the lines TELEGRAM_BOT_TOKEN=... and TELEGRAM_ALLOWED_USER_ID=... (docs/claude-wt.md, "Telegram bot")` };
  }
  if ((st.mode & 0o077) !== 0) return { error: `bot config ${path} is readable by others (mode ${(st.mode & 0o777).toString(8)}): chmod 600 ${path}` };
  let raw;
  try { raw = readFileSync(path, 'utf8'); } catch (e) { return { error: `bot config ${path} not readable: ${e.code || 'error'}` }; }
  const kv = parseEnv(raw);
  const token = kv.TELEGRAM_BOT_TOKEN ?? '';
  const userId = kv.TELEGRAM_ALLOWED_USER_ID ?? '';
  if (!token) return { error: `bot config ${path}: TELEGRAM_BOT_TOKEN is missing` };
  if (!TOKEN.test(token)) return { error: `bot config ${path}: TELEGRAM_BOT_TOKEN does not look like a bot token (<digits>:<secret>)` };
  if (!userId) return { error: `bot config ${path}: TELEGRAM_ALLOWED_USER_ID is missing` };
  if (!USER_ID.test(userId)) return { error: `bot config ${path}: TELEGRAM_ALLOWED_USER_ID must be a numeric Telegram user id` };
  const stt = (kv.STT || 'none').toLowerCase();
  if (!STT.has(stt)) return { error: `bot config ${path}: STT must be none or whisper, not "${stt.slice(0, 20)}"` };
  const secs = {};
  for (const [key, field, fallback] of [['AWAY_AFTER_SEC', 'awayAfterSec', '120'], ['AWAY_WITHIN_SEC', 'awayWithinSec', '300']]) {
    const v = kv[key] || fallback;
    if (!/^[1-9]\d{0,8}$/.test(v)) return { error: `bot config ${path}: ${key} must be a whole number of seconds above 0, not "${v.slice(0, 20)}"` };
    secs[field] = Number(v);
  }
  return { config: { ...kv, token, userId, stt, ...secs, path } };
}

// Конфиг без токена — для провайдера STT и всего, что может попасть в лог.
export function publicConfig(config) {
  const { token: _t, TELEGRAM_BOT_TOKEN: _k, ...rest } = config;
  return rest;
}
