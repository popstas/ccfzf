// Синтез речи Silero для claude-wt say: Python-скрипт tts/silero_say.py из .venv
// корня репо (пути — от этого файла, не от cwd). Текст — в stdin скрипта, аудио —
// во временный файл, сюда — base64.
//   synth(text, {env, signal}) → {ok: true, format, data, bytes, duration, elapsed, voices, segments}
//                              | {ok: false, error}
// Никогда не бросает: отказ синтеза — запасной путь (менеджер читает SAPI).
// Переопределения (тесты, выкатка):
//   CLAUDE_WT_TTS=off           не синтезировать (сразу отказ, без запуска Python)
//   CLAUDE_WT_TTS_PYTHON        интерпретатор (<repo>/.venv/bin/python)
//   CLAUDE_WT_TTS_SCRIPT        скрипт (<repo>/tts/silero_say.py)
//   CLAUDE_WT_TTS_TIMEOUT_MS    таймаут (60000)
// SILERO_* (голоса, модели) доходят до скрипта через env.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEFAULT_PYTHON = join(ROOT, '.venv', 'bin', 'python');
export const DEFAULT_SCRIPT = join(ROOT, 'tts', 'silero_say.py');
export const DEFAULT_TIMEOUT_MS = 60000;
const KILL_GRACE_MS = 2000;
const STDERR_TAIL = 500;

const lastLine = (s) => s.trim().split('\n').filter(Boolean).pop() ?? '';
// Причина из stderr — последняя строка, не длиннее STDERR_TAIL.
const reason = (s) => {
  const l = lastLine(s);
  return l.length > STDERR_TAIL ? `…${l.slice(-STDERR_TAIL)}` : l;
};

export async function synth(text, { env = process.env, signal } = {}) {
  if (env.CLAUDE_WT_TTS === 'off') return { ok: false, error: 'synthesis off (CLAUDE_WT_TTS=off)' };
  const python = env.CLAUDE_WT_TTS_PYTHON || DEFAULT_PYTHON;
  const script = env.CLAUDE_WT_TTS_SCRIPT || DEFAULT_SCRIPT;
  const envMs = Number(env.CLAUDE_WT_TTS_TIMEOUT_MS);
  const ms = Number.isFinite(envMs) && envMs > 0 ? envMs : DEFAULT_TIMEOUT_MS;
  const dir = mkdtempSync(join(tmpdir(), 'claude-wt-say-'));
  const out = join(dir, 'say.mp3');
  try {
    return await new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let why = null;
      let killTimer = null;
      let timer = null;
      let child;
      const onAbort = () => stop('aborted');
      const finish = (r) => {
        clearTimeout(timer);
        clearTimeout(killTimer);
        signal?.removeEventListener('abort', onAbort);
        resolve(r);
      };
      try {
        child = spawn(python, [script, '--out', out], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        resolve({ ok: false, error: `cannot start ${python}: ${e.message}` });
        return;
      }
      function stop(reason) {
        if (why) return;
        why = reason;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      }
      timer = setTimeout(() => stop('timeout'), ms);
      if (signal?.aborted) stop('aborted');
      else signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.stdin.on('error', () => {}); // скрипт умер до чтения stdin — причина придёт с close
      child.stdin.end(text);
      child.on('error', (e) => finish({ ok: false, error: `cannot start ${python}: ${e.code ?? e.message}` }));
      child.on('close', (code, sig) => {
        if (why === 'timeout') return finish({ ok: false, error: `Silero timeout after ${Math.round(ms / 1000)} s` });
        if (why === 'aborted') return finish({ ok: false, error: 'aborted' });
        const err = reason(stderr);
        if (code !== 0) return finish({ ok: false, error: `Silero failed (exit ${code ?? sig})${err ? `: ${err}` : ''}` });
        let o;
        try { o = JSON.parse(lastLine(stdout)); } catch { o = null; }
        if (!o || !['mp3', 'wav'].includes(o.format) || typeof o.file !== 'string') return finish({ ok: false, error: 'Silero gave no result JSON' });
        let bytes;
        try { bytes = readFileSync(o.file); } catch (e) { return finish({ ok: false, error: `cannot read Silero output: ${e.code ?? e.message}` }); }
        if (!bytes.length) return finish({ ok: false, error: 'Silero wrote an empty file' });
        finish({
          ok: true, format: o.format, data: bytes.toString('base64'), bytes: bytes.length,
          duration: o.duration ?? null, elapsed: o.elapsed ?? null, voices: o.voices ?? null, segments: o.segments ?? null,
        });
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
