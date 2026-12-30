// claude-wt say <text> | --stdin: озвучить текст на машине с менеджером окон.
// Синтез — здесь, Silero (cli/lib/tts-silero.mjs); менеджер только проигрывает:
// POST /claude-wt/say {text, id?, audio?: {format: mp3|wav, data: base64}}
//   → {ok: true, queued: true, position, fallback?: "sapi", why?} | {ok: false, error}.
// Синтез не удался — запрос без audio: менеджер читает text встроенным SAPI
// (запасной путь, помечен в выводе). Менеджер может и сам отказаться от аудио
// и прочитать SAPI — ответ с fallback: "sapi", это тоже в выводе.
// Окна у речи нет, машина выбирается так (первое, что есть):
//   --url > --machine > env CLAUDE_WT_MACHINE > машина окна вызывающей сессии >
//   единственная машина со свежим трекером с http и без openSession: false > код 2 со списком машин.
// id — для журнала менеджера: --id или CLAUDE_CODE_SESSION_ID вызывающей сессии.
// Текст уходит как есть: не режется, регистр не меняется.
// Голос: --voice (разовая проба) > env > ~/.config/claude-wt-voice.env > умолчание
// (cli/lib/voice-config.mjs). С --voice синтез обязан удаться: проба голоса
// не подменяется SAPI, неизвестное имя - ошибка со списком голосов.
import { readFileSync } from 'node:fs';
import { EXIT } from '../out.mjs';
import { callerSessionId } from '../own.mjs';
import { paths, readState, readTrackers } from '../sources.mjs';
import { managerFor, post, answer, timeoutMs } from '../manager.mjs';
import { windowHosts } from '../hosts.mjs';
import { synth as silero } from '../tts-silero.mjs';
import { voiceEnv } from '../voice-config.mjs';

// Лимит текста у менеджера (windows11-manager, /claude-wt/say): длиннее — отказ
// до синтеза, чтобы не синтезировать то, что не примут. Текст не режется.
export const MAX_TEXT = 2000;
// mp3 на 2000 символов — около 1,6 МБ (2,1 МБ в base64): 5 с общего таймаута на
// такое тело мало, без CLAUDE_WT_TIMEOUT_MS ждём столько.
export const AUDIO_POST_TIMEOUT_MS = 30000;

export function sayText(args, opts, readStdin = () => readFileSync(0, 'utf8')) {
  if (opts.stdin && args.length) return { error: 'give the text one way: <text> or --stdin' };
  let text;
  if (opts.stdin) {
    try { text = readStdin(); } catch (e) { return { error: `cannot read stdin: ${e.code ?? e.message}` }; }
    text = text.replace(/\r?\n$/, ''); // перевод строки от echo/heredoc — не часть речи
  } else {
    text = args.join(' ');
  }
  if (!text.trim()) return { error: 'nothing to say: pass <text> or --stdin' };
  if (text.length > MAX_TEXT) return { error: `text too long: ${text.length} chars, the manager takes ${MAX_TEXT} at most` };
  return { text };
}

// Машина и откуда она взялась; {host, source} | {error, code}.
export function pickMachine({ opts, env, trackers, callerHosts }) {
  if (opts.url !== undefined) return { host: opts.machine ?? null, source: '--url' };
  if (opts.machine !== undefined) return { host: opts.machine, source: '--machine' };
  if (env.CLAUDE_WT_MACHINE) return { host: env.CLAUDE_WT_MACHINE, source: 'CLAUDE_WT_MACHINE' };
  if (callerHosts.length) return { host: callerHosts[0], source: 'window of this session' };
  // shortcut: трекер не объявляет, умеет ли озвучивать; openSession: false - это мак, у него /claude-wt/say нет.
  // Появится озвучка на маке - нужен свой признак в трекере.
  const live = [...new Set(trackers.filter((t) => t.http && t.fresh && t.openSession).map((t) => t.host))];
  if (live.length === 1) return { host: live[0], source: 'the only live manager' };
  const all = [...new Set(trackers.map((t) => t.host))].sort();
  const known = all.length ? `; machines: ${all.join(', ')}` : '; no trackers found';
  const why = live.length ? `${live.length} live managers` : 'no live manager';
  return { code: EXIT.NOT_FOUND, error: `no machine to speak on (${why}): pass --machine HOST or --url, or set CLAUDE_WT_MACHINE${known}` };
}

export default async function say(args, opts, env, { readStdin, synth = silero } = {}) {
  const t = sayText(args, opts, readStdin);
  if (t.error) return { code: EXIT.REFUSED, error: t.error };
  if (opts.voice !== undefined && !/^[\w-]+$/.test(opts.voice)) return { code: EXIT.REFUSED, error: `bad --voice: ${JSON.stringify(opts.voice)}` };
  const venv = voiceEnv(env);
  if (opts.voice !== undefined) venv.SILERO_RU_SPEAKER = opts.voice;
  const p = paths(env);
  const trackers = opts.url !== undefined ? [] : readTrackers(p.windowsDir);
  const warnings = [];
  // Предупреждения на момент ответа: список дополняется по ходу.
  const warn = () => (warnings.length ? warnings : undefined);
  let callerHosts = [];
  const caller = callerSessionId(env);
  const needCaller = opts.url === undefined && opts.machine === undefined && !env.CLAUDE_WT_MACHINE && caller;
  if (needCaller) {
    try {
      callerHosts = windowHosts(readState({ bin: p.ccfzfBin }), caller);
    } catch (e) {
      warnings.push(`cannot see this session's window: ${e.message}`);
    }
  }
  const pick = pickMachine({ opts, env, trackers, callerHosts });
  if (pick.error) return { code: pick.code, error: pick.error, warnings: warn() };
  const m = managerFor({ host: pick.host, trackers, url: opts.url });
  const base = { host: m.host ?? pick.host, via: pick.source };
  if (m.error) return { ...base, code: m.code, error: m.error, warnings: warn() };
  // Машина известна — теперь синтез (долгий): «нет машины» отвечает сразу.
  const body = { text: t.text };
  const id = opts.id ?? caller;
  if (id) body.id = id;
  const a = await synth(t.text, { env: venv });
  if (!a.ok && opts.voice !== undefined) {
    return { ...base, code: EXIT.REFUSED, error: `voice ${opts.voice}: Silero failed, nothing sent: ${a.error}`, warnings: warn() };
  }
  let audio = null;
  if (a.ok) {
    body.audio = { format: a.format, data: a.data };
    audio = { format: a.format, bytes: a.bytes, duration: a.duration, synth: a.elapsed, voices: a.voices };
  } else {
    warnings.push(`Silero failed, the manager will read the text with SAPI: ${a.error}`);
  }
  // Заданный CLAUDE_WT_TIMEOUT_MS действует и здесь; без него аудио ждём дольше.
  const ms = body.audio && !(Number(env.CLAUDE_WT_TIMEOUT_MS) > 0) ? AUDIO_POST_TIMEOUT_MS : timeoutMs(env);
  const r = await post(m.url, '/claude-wt/say', body, { timeoutMs: ms });
  const res = answer(r);
  const out = { ...base, url: m.url, audio, warnings: warn() };
  if (res.code !== EXIT.OK) {
    const error = r.status === 404 && !res.body?.error && !res.body?.reason ? 'manager has no /claude-wt/say (old manager?)' : res.error;
    return { ...out, code: res.code, error };
  }
  const position = Number.isInteger(res.body.position) ? res.body.position : null;
  const queued = res.body.queued !== false;
  // SAPI вместо Silero: синтез здесь не удался или менеджер не принял аудио.
  const fallback = !a.ok ? 'sapi' : (res.body.fallback ?? null);
  const why = !a.ok ? a.error : (res.body.fallback ? (res.body.why ?? null) : null);
  const at = position === null ? '' : position === 1 ? ' (playing now)' : ` (position ${position})`;
  const voice = fallback ? `SAPI fallback${why ? `: ${why}` : ''}` : `Silero ${audio.format}, ${audio.duration ?? '?'} s`;
  return { ...out, code: EXIT.OK, queued, position, fallback, why, text: `queued on ${base.host ?? m.url}${at}, ${voice}` };
}
