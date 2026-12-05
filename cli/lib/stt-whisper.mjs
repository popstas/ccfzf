// Распознавание голосовых сервисом whisper-asr-webservice (faster_whisper, small)
// по HTTP: POST <STT_URL>/asr, multipart поле audio_file; ffmpeg — на стороне
// сервиса (encode=true), ogg/opus из Telegram идёт как есть.
// Интерфейс для бота (STT=whisper):
//   transcribe(filePath, {signal, config}) → {ok: true, text, language} | {ok: false, error}
// config — разобранный env-файл бота: STT_URL (по умолчанию DEFAULT_URL),
// STT_LANGUAGE (ru; "auto" — автоопределение), STT_PROMPT (подсказка с терминами;
// "" — без неё), STT_TIMEOUT_MS (60000). Никогда не бросает.
// Сервис чужой: запрос за раз один, повторов здесь нет.
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

export const DEFAULT_URL = 'http://home.popstas.ru:5773';
export const DEFAULT_TIMEOUT_MS = 60000;
export const DEFAULT_LANGUAGE = 'ru';
// Термины, которые Стас вставляет в русскую речь. Замер 05.12 на смешанной фразе:
// с подсказкой Head, worktree, coord, «задеплой» распознаются верно, без неё —
// «Хэд», «Org-3», «каорд», «задеплена». language=ru и автоопределение дали одно и то же;
// ru зафиксирован, чтобы фраза, начатая английским словом, не ушла в en.
export const DEFAULT_PROMPT = 'head-session, head и coord: сделай worktree, открой PR (pull request), задеплой на nb, запиши ADR 0001.';

const pick = (config, key, dflt) => (config && typeof config[key] === 'string' ? config[key] : dflt);

export function asrUrl(config = {}) {
  const base = (pick(config, 'STT_URL', '') || DEFAULT_URL).replace(/\/+$/, '');
  const q = new URLSearchParams({ task: 'transcribe', encode: 'true', output: 'json', vad_filter: 'true' });
  const lang = pick(config, 'STT_LANGUAGE', DEFAULT_LANGUAGE);
  if (lang && lang !== 'auto') q.set('language', lang);
  const prompt = pick(config, 'STT_PROMPT', DEFAULT_PROMPT);
  if (prompt) q.set('initial_prompt', prompt);
  return `${base}/asr?${q}`;
}

export async function transcribe(filePath, { signal, config = {} } = {}) {
  if (!filePath) return { ok: false, error: 'no audio file' };
  if (signal?.aborted) return { ok: false, error: 'aborted' };
  const envMs = Number(pick(config, 'STT_TIMEOUT_MS', ''));
  const ms = Number.isFinite(envMs) && envMs > 0 ? envMs : DEFAULT_TIMEOUT_MS;
  let bytes;
  try {
    bytes = await readFile(filePath);
  } catch (e) {
    return { ok: false, error: `cannot read ${filePath}: ${e.code ?? e.message}` };
  }
  let url;
  try {
    url = asrUrl(config);
    new URL(url); // eslint-disable-line no-new
  } catch {
    return { ok: false, error: `bad STT_URL: ${pick(config, 'STT_URL', '')}` };
  }
  const form = new FormData();
  form.append('audio_file', new Blob([bytes]), basename(filePath));
  const timeout = AbortSignal.timeout(ms);
  const both = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const why = () => (signal?.aborted ? 'aborted' : `STT timeout after ${Math.round(ms / 1000)} s`);
  let res;
  try {
    res = await fetch(url, { method: 'POST', body: form, signal: both });
  } catch (e) {
    if (both.aborted) return { ok: false, error: why() };
    return { ok: false, error: `STT unreachable: ${e.cause?.code || e.cause?.message || e.message}` };
  }
  let raw;
  try {
    raw = await res.text();
  } catch (e) {
    if (both.aborted) return { ok: false, error: why() };
    return { ok: false, error: `STT answer cut off: ${e.cause?.code || e.message}` };
  }
  if (res.status < 200 || res.status >= 300) return { ok: false, error: `STT HTTP ${res.status}` };
  let o;
  try { o = JSON.parse(raw); } catch { o = null; }
  if (!o || typeof o !== 'object') return { ok: false, error: 'STT gave no JSON' };
  const text = typeof o.text === 'string'
    ? o.text.trim()
    : (Array.isArray(o.segments) ? o.segments.map((s) => s?.text ?? '').join('').trim() : '');
  if (!text) return { ok: false, error: 'no speech recognized' };
  return { ok: true, text, language: typeof o.language === 'string' ? o.language : null };
}
