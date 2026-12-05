#!/usr/bin/env bash
# Подготовка озвучки claude-wt say на pc-virt: .venv в корне репо (есть - не
# пересоздаётся: там же живёт pytest), torch CPU, зависимости tts/requirements.txt,
# модели Silero в SILERO_DIR (~/.cache/claude-wt/silero). Повторный запуск ничего
# не ломает: скачанное не качается заново. Синтез (tts/silero_say.py) сам не качает.
#   cli/scripts/voice-setup.sh [--check]   --check: только синтез пробной фразы
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
VENV="$ROOT/.venv"
PY="$VENV/bin/python"
SILERO_DIR="${SILERO_DIR:-$HOME/.cache/claude-wt/silero}"
TORCH_INDEX="https://download.pytorch.org/whl/cpu"
# файл → URL; имена - умолчания tts/silero_say.py
MODELS=(
  "v5_1_ru.pt https://models.silero.ai/models/tts/ru/v5_1_ru.pt"
  "v3_en.pt https://models.silero.ai/models/tts/en/v3_en.pt"
)

check() {
  local out
  out="$(mktemp -d)"
  trap 'rm -rf "$out"' RETURN
  echo "Запускаю deploy на production, проверь pull request в GitHub, ADR 0001" \
    | SILERO_DIR="$SILERO_DIR" "$PY" "$ROOT/tts/silero_say.py" --out "$out/check.mp3"
}

if [[ "${1:-}" == "--check" ]]; then check; exit; fi

command -v ffmpeg >/dev/null || echo "warning: no ffmpeg - say will send wav instead of mp3" >&2
if [[ ! -x "$PY" ]]; then
  echo "creating $VENV"
  python3 -m venv "$VENV"
fi
"$PY" -m pip install -q --upgrade pip
if ! "$PY" -c 'import torch' 2>/dev/null; then
  echo "installing torch (CPU)"
  "$PY" -m pip install -q torch --index-url "$TORCH_INDEX"
fi
"$PY" -m pip install -q -r "$ROOT/tts/requirements.txt"

mkdir -p "$SILERO_DIR"
for m in "${MODELS[@]}"; do
  read -r file url <<<"$m"
  if [[ -s "$SILERO_DIR/$file" ]]; then
    echo "model $file: already there"
    continue
  fi
  echo "downloading $file"
  curl -fsSL --retry 3 -o "$SILERO_DIR/$file.part" "$url"
  mv "$SILERO_DIR/$file.part" "$SILERO_DIR/$file"
done

echo "check:"
check
