#!/usr/bin/env bash
# Sets up the optional isolated Python 3.12 environment (.venv-score) and
# pre-caches the open-source models used by service/generate-score.py:
#   1. BS-RoFormer (vocals/instrumental) + Mel-Band RoFormer Karaoke (lead vocal)
#   2. Beat This! (final0) beat + downbeat tracker
#   3. faster-whisper large-v3 word timestamps (cached on first run or pre-fetched)
#   4. openvpi GAME-1.0-large vocal MIDI note transcription
#   5. torchaudio MMS_FA forced aligner (lyric words to the lead vocal, ~1.2 GB),
#      with SudachiPy (Japanese readings, as for furigana) and pypinyin (Chinese)
#   6. lv-chordia chord recognizer (MIT, Music X Lab; its 28 MB of weights
#      come inside the package)
#
# Needs uv (https://docs.astral.sh/uv/), which makes and fills the venv.
# Re-runnable; skips steps already present on disk, and installs nothing
# that is already there (beat_this is pinned to a commit, so a re-run does
# not fetch a newer one).

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENV="$ROOT/.venv-score"
CACHE_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/lyrics-overlay/models"
SEP_DIR="$CACHE_ROOT/audio-separator"
GAME_DIR="$CACHE_ROOT/game/large"
GAME_REPO="$VENV/GAME"

BEAT_THIS_COMMIT="b95c8ab0c58c2d9fcfd40508ae8dffbc05ac4f5c"

if ! command -v uv >/dev/null 2>&1; then
    echo "[score] uv is needed to make .venv-score: install it (https://docs.astral.sh/uv/getting-started/installation/) and run this again." >&2
    exit 1
fi
if [[ ! -x "$VENV/bin/python" ]]; then
    echo "[score] Creating $VENV (Python 3.12) ..."
    uv venv --python 3.12 "$VENV"
fi

echo "[score] Installing PyTorch + audio/MIDI pipeline packages ..."
uv pip install --python "$VENV/bin/python" \
    torch torchaudio \
    numpy scipy librosa audioread soundfile \
    "audio-separator[gpu]" \
    faster-whisper \
    sudachipy sudachidict-full pypinyin \
    nvidia-cublas-cu12 nvidia-cudnn-cu12 \
    einops rotary-embedding-torch soxr \
    lightning omegaconf click tqdm \
    lv-chordia==1.1.0 \
    "beat_this @ git+https://github.com/CPJKU/beat_this.git@$BEAT_THIS_COMMIT"

if [[ ! -d "$GAME_REPO/.git" ]]; then
    echo "[score] Cloning openvpi/GAME (v1.0.3) into $GAME_REPO ..."
    git clone --depth 1 --branch v1.0.3 https://github.com/openvpi/GAME.git "$GAME_REPO"
fi

mkdir -p "$SEP_DIR" "$GAME_DIR"

if [[ ! -d "$GAME_DIR/GAME-1.0-large" ]]; then
    echo "[score] Downloading GAME-1.0-large checkpoint ..."
    ARCHIVE="$GAME_DIR/GAME-1.0-large.zip"
    curl -L --fail --progress-bar \
        -o "$ARCHIVE" \
        "https://github.com/openvpi/GAME/releases/download/v1.0.0/GAME-1.0-large.zip"
    python3 -m zipfile -e "$ARCHIVE" "$GAME_DIR"
    rm -f "$ARCHIVE"
fi

echo "[score] Pre-caching audio-separator & Beat This! checkpoints ..."
# Downloads only: the GPU stays hidden (GPU work goes through the gate).
CUDA_VISIBLE_DEVICES="" "$VENV/bin/python" - <<'PY'
import os
import pathlib
from audio_separator.separator import Separator
from beat_this.inference import load_checkpoint

sep_dir = str(pathlib.Path(os.environ.get("XDG_CACHE_HOME", pathlib.Path.home() / ".cache")) / "lyrics-overlay/models/audio-separator")
os.makedirs(sep_dir, exist_ok=True)
sep = Separator(model_file_dir=sep_dir, output_dir="/tmp")
for model in [
    "model_bs_roformer_ep_317_sdr_12.9755.ckpt",
    "mel_band_roformer_karaoke_becruily.ckpt",
    "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt",
]:
    sep.download_model_files(model)
    print("Cached", model, flush=True)

load_checkpoint("final0", device="cpu")
print("Cached beat_this final0", flush=True)

from torchaudio.pipelines import MMS_FA
MMS_FA.get_model(with_star=True)
print("Cached MMS_FA forced aligner", flush=True)

# lv-chordia's weights come in the package; check they landed where it looks.
from lv_chordia.chord_recognition import MODEL_NAMES
from lv_chordia.mir.common import CACHE_DATA_PATH
missing = [name for name in MODEL_NAMES if not pathlib.Path(CACHE_DATA_PATH, f"{name}.sdict").is_file()]
if missing:
    raise SystemExit(f"lv-chordia weights missing from {CACHE_DATA_PATH}: {missing}")
print("Found lv-chordia weights", flush=True)
PY

echo "[score] Done! Configure scoreGenerator in settings.json to point at $VENV/bin/python and $ROOT/service/generate-score.py."
