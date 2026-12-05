// Провайдер распознавания голосовых для бота claude-wt.
//
// Провайдер — ESM-модуль с
//   export async function transcribe(filePath, { signal, config } = {})
//     → { ok: true, text } | { ok: false, error }
// filePath — скачанное из Telegram голосовое (ogg/opus); config — конфиг бота
// без токена (publicConfig): адрес сервиса провайдер берёт сам (STT_URL).
//
// Ключ STT конфига: none (по умолчанию) — голос не подключён; whisper —
// cli/lib/stt-whisper.mjs. Модуль грузится при первом голосовом: нет его —
// понятная ошибка Стасу, бот не падает. CLAUDE_WT_BOT_STT_MODULE — другой путь
// к модулю (тесты).
import { pathToFileURL } from 'node:url';

export const PROVIDERS = { whisper: new URL('../stt-whisper.mjs', import.meta.url).href };

export function sttLoader(config, env) {
  let cached = null;
  return async () => {
    if (cached?.ok) return cached;
    if (config.stt === 'none') return { ok: false, error: 'STT=none' };
    const href = env.CLAUDE_WT_BOT_STT_MODULE ? pathToFileURL(env.CLAUDE_WT_BOT_STT_MODULE).href : PROVIDERS[config.stt];
    if (!href) return { ok: false, error: `unknown STT provider ${config.stt}` };
    try {
      const mod = await import(href);
      if (typeof mod.transcribe !== 'function') return { ok: false, error: `STT=${config.stt}: the module has no transcribe()` };
      cached = { ok: true, transcribe: mod.transcribe };
      return cached;
    } catch (e) {
      const missing = e?.code === 'ERR_MODULE_NOT_FOUND';
      return { ok: false, error: missing ? `STT=${config.stt}: provider module is not installed (cli/lib/stt-${config.stt}.mjs)` : `STT=${config.stt}: provider failed to load (${e?.message ?? e})` };
    }
  };
}
