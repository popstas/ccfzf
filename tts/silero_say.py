#!/usr/bin/env python3
"""Озвучить текст Silero TTS (CPU): текст из stdin → аудиофайл --out (mp3 через
ffmpeg; ffmpeg не сработал - wav рядом). Печатает одну строку JSON в stdout:
{"file", "format", "duration", "elapsed", "voices", "segments": [{lang, text, duration, rms}]}.
Ошибка - текст в stderr, код 1.

Модели не качает (это делает cli/scripts/voice-setup.sh): нет файла - ошибка.
Настройки - env:
  SILERO_DIR         каталог моделей (по умолчанию ~/.cache/claude-wt/silero)
  SILERO_RU_MODEL    файл ru-модели (v5_1_ru.pt)
  SILERO_EN_MODEL    файл en-модели (v3_en.pt)
  SILERO_RU_SPEAKER  голос ru (xenia)
  SILERO_EN_SPEAKER  голос en (en_44 - женский, ближайший к xenia по высоте тона)
"""
import json
import os
import subprocess
import sys
import time
import wave

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import segment  # noqa: E402

SAMPLE_RATE = 48000
PAUSE_SEC = 0.1
DEFAULTS = {
    "SILERO_DIR": os.path.join(os.path.expanduser("~"), ".cache", "claude-wt", "silero"),
    "SILERO_RU_MODEL": "v5_1_ru.pt",
    "SILERO_EN_MODEL": "v3_en.pt",
    "SILERO_RU_SPEAKER": "xenia",
    "SILERO_EN_SPEAKER": "en_44",
}
# Отрезок из 4+ букв, давший меньше этого на букву, - модель выбросила текст
# (так ru-модель молча теряет латиницу): синтез не удался, а не «тихо».
MIN_SEC_PER_LETTER = 0.03
MIN_RMS = 1e-3


def conf(key):
    return os.environ.get(key) or DEFAULTS[key]


def load_model(file):
    import torch

    path = os.path.join(conf("SILERO_DIR"), file)
    if not os.path.isfile(path):
        raise RuntimeError(f"no Silero model {path}: run cli/scripts/voice-setup.sh")
    torch.set_num_threads(max(1, (os.cpu_count() or 2) // 2))
    return torch.package.PackageImporter(path).load_pickle("tts_models", "model")


def write_audio(samples, out):
    """float32 → mp3 (ffmpeg) или wav. → (путь, формат)."""
    import numpy as np

    pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()
    try:
        p = subprocess.run(
            ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
             "-f", "s16le", "-ar", str(SAMPLE_RATE), "-ac", "1", "-i", "-",
             "-c:a", "libmp3lame", "-b:a", "64k", out],
            input=pcm, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, check=False,
        )
        if p.returncode == 0 and os.path.getsize(out) > 0:
            return out, "mp3"
        print(f"ffmpeg failed, writing wav: {p.stderr.decode(errors='replace').strip()}", file=sys.stderr)
    except OSError as e:
        print(f"ffmpeg failed, writing wav: {e}", file=sys.stderr)
    wav = os.path.splitext(out)[0] + ".wav"
    with wave.open(wav, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(pcm)
    return wav, "wav"


def main() -> int:
    import argparse

    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", required=True, help="куда писать (.mp3; при отказе ffmpeg - .wav рядом)")
    args = ap.parse_args()
    started = time.monotonic()
    text = sys.stdin.read()
    parts = segment.plan(text)
    if not parts:
        raise RuntimeError("nothing to synthesize: no letters or numbers in the text")

    import warnings

    warnings.filterwarnings("ignore")
    import numpy as np

    voices = {"ru": conf("SILERO_RU_SPEAKER"), "en": conf("SILERO_EN_SPEAKER")}
    files = {"ru": conf("SILERO_RU_MODEL"), "en": conf("SILERO_EN_MODEL")}
    models = {}
    pause = np.zeros(int(SAMPLE_RATE * PAUSE_SEC), dtype=np.float32)
    pieces, report = [], []
    for lang, chunk in parts:
        if lang not in models:
            models[lang] = load_model(files[lang])
        kw = {"put_accent": True, "put_yo": True} if lang == "ru" else {}
        try:
            audio = models[lang].apply_tts(text=chunk, speaker=voices[lang], sample_rate=SAMPLE_RATE, **kw)
        except Exception as e:  # noqa: BLE001
            raise RuntimeError(f"Silero {lang} failed on {chunk!r}: {type(e).__name__}: {e}") from e
        a = audio.numpy().astype(np.float32)
        dur = len(a) / SAMPLE_RATE
        rms = float(np.sqrt(np.mean(a ** 2))) if len(a) else 0.0
        letters = sum(1 for c in chunk if c.isalpha())
        if letters >= 4 and dur < MIN_SEC_PER_LETTER * letters:
            raise RuntimeError(f"Silero {lang} dropped text: {chunk!r} gave {dur:.2f}s")
        if rms < MIN_RMS:
            raise RuntimeError(f"Silero {lang} gave silence for {chunk!r}")
        if pieces:
            pieces.append(pause)
        pieces.append(a)
        report.append({"lang": lang, "text": chunk, "duration": round(dur, 2), "rms": round(rms, 4)})
    samples = np.concatenate(pieces)
    path, fmt = write_audio(samples, args.out)
    out = {
        "file": path,
        "format": fmt,
        "duration": round(len(samples) / SAMPLE_RATE, 2),
        "elapsed": round(time.monotonic() - started, 2),
        "voices": voices,
        "segments": report,
    }
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except Exception as e:  # noqa: BLE001 - причина в stderr, Node её покажет
        print(f"{type(e).__name__}: {e}", file=sys.stderr)
        sys.exit(1)
