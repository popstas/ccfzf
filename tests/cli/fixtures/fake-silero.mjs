// Фейковый tts/silero_say.py для тестов say: CLAUDE_WT_TTS_PYTHON=node,
// CLAUDE_WT_TTS_SCRIPT=этот файл. Режим — FAKE_SILERO: ok (по умолчанию) | fail | hang.
// ok: пишет в --out байты FAKE-MP3:<текст из stdin> и печатает JSON как настоящий
// (длинной строкой, как у настоящего на длинной фразе: обрезать её нельзя).
// Голос — SILERO_RU_SPEAKER (aidar), в voices.ru; неизвестный голос — ошибка, как у настоящего.
import { readFileSync, writeFileSync } from 'node:fs';

const mode = process.env.FAKE_SILERO || 'ok';
const out = process.argv[process.argv.indexOf('--out') + 1];
const text = readFileSync(0, 'utf8');
const voice = process.env.SILERO_RU_SPEAKER || 'aidar';
const VOICES = ['aidar', 'baya', 'kseniya', 'eugene', 'xenia'];
if (mode === 'fail') {
  process.stderr.write('Traceback ...\nRuntimeError: no Silero model /x/v5_1_ru.pt: run cli/scripts/voice-setup.sh\n');
  process.exit(1);
}
if (!VOICES.includes(voice)) {
  process.stderr.write(`RuntimeError: unknown voice '${voice}' in v5_1_ru.pt; available: ${VOICES.join(', ')}\n`);
  process.exit(1);
}
if (mode === 'hang') setInterval(() => {}, 1000);
else {
  writeFileSync(out, `FAKE-MP3:${text}`);
  process.stdout.write(`${JSON.stringify({ file: out, format: 'mp3', duration: 1.5, elapsed: 0.2, voices: { ru: voice }, segments: [{ lang: 'ru', text: 'x'.repeat(1000), duration: 1.5, rms: 0.1 }] })}\n`);
}
