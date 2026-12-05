// Настройки голоса claude-wt say: файл ~/.config/claude-wt-voice.env (без секретов,
// не env бота) - KEY=value, # - комментарий. Тот же файл читает tts/silero_say.py.
// Порядок: env процесса > файл > умолчание (умолчания - в silero_say.py).
// Путь файла - env CLAUDE_WT_VOICE_CONFIG (тесты). Образец: deploy/claude-wt-voice.env.example.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Из файла берутся только ключи голоса: PATH и прочее он не переопределяет.
const KEY = /^(SILERO_[A-Z0-9_]+|CLAUDE_WT_TTS)$/;

export function voiceConfigPath(env) {
  return env.CLAUDE_WT_VOICE_CONFIG || join(env.HOME || homedir(), '.config', 'claude-wt-voice.env');
}

// Текст файла → {KEY: value}. Кавычки снимаются; без кавычек « #» до конца строки - комментарий.
export function parseVoiceConfig(text) {
  const out = {};
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (line.startsWith('export ')) line = line.slice(7).trimStart();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const i = line.indexOf('=');
    const key = line.slice(0, i).trim();
    let val = line.slice(i + 1).trim();
    if (val.length >= 2 && val[0] === val.at(-1) && `"'`.includes(val[0])) val = val.slice(1, -1);
    else val = val.split(' #')[0].trim();
    out[key] = val;
  }
  return out;
}

// env для синтеза: ключи голоса из файла там, где в env их нет (или они пустые).
// Файла нет или он не читается - env как есть.
export function voiceEnv(env) {
  let file;
  try { file = parseVoiceConfig(readFileSync(voiceConfigPath(env), 'utf8')); } catch { return { ...env }; }
  const out = { ...env };
  for (const [k, v] of Object.entries(file)) if (KEY.test(k) && !env[k]) out[k] = v;
  return out;
}
