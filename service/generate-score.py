#!/usr/bin/env python3
"""Acquires audio for a YouTube video (or local file) and extracts a compact
lead-vocal melody score JSON on stdout:
  1. Two-pass vocal isolation (BS-RoFormer vocals -> Mel-Band RoFormer karaoke lead vocal)
  2. Beat & downbeat tracking on the full mix (Beat This!)
  3. Clean word timestamps + language detection on the isolated lead vocal (faster-whisper)
  4. Discrete singing-note extraction (openvpi/GAME large)
  5. Global tuning offset, full-song key/scale detection, and beat-grid rhythm quantization

Never writes lyric text to stderr (logs only stage markers and concise errors).
Always deletes temporary downloaded audio and stems before exiting.
Optional --gpu-gate-json wraps ONLY the GPU analysis worker so downloading never holds GPU memory.
"""

from __future__ import annotations

import argparse
import ctypes
import gc
import json
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import sysconfig
import tempfile
import threading
from typing import NamedTuple
import time
import unicodedata
import urllib.error
import urllib.request
from pathlib import Path

_ACTIVE_CHILD: subprocess.Popen | None = None

_SYSTEM_BIN_DIRS = frozenset(
    ("/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin")
)
_AUTO_PRIMARY_AUDIO_FORMAT = "bestaudio[filesize<100M]/bestaudio"
_AUTO_FALLBACK_AUDIO_FORMAT = "bestaudio[protocol^=m3u8]/best[filesize<100M]/best"
_LARGE_PRIMARY_AUDIO_FORMAT = "bestaudio[abr<=160]/bestaudio"
_LARGE_FALLBACK_AUDIO_FORMAT = "bestaudio[protocol^=m3u8]/best"
_DL_PROGRESS_RE = re.compile(r"^DL:([^/]*)/(.*)$")
_GPU_WAIT_RE = re.compile(r"waits for the GPU:\s*(.+)$")

DEFAULT_VOCAL_MODEL = "model_bs_roformer_ep_317_sdr_12.9755.ckpt"
DEFAULT_KARAOKE_MODEL = "mel_band_roformer_karaoke_becruily.ckpt"
FALLBACK_KARAOKE_MODEL = "mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt"

# Krumhansl-Kessler major & minor profiles (same constants as shared/key-detect.js).
_MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
_MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]


def _emit_stage(stage: str) -> None:
    print(f"stage:{stage}", file=sys.stderr, flush=True)


def _augmented_env() -> dict[str, str]:
    env = os.environ.copy()
    local_bin = str(Path.home() / ".local" / "bin")
    parts = [p for p in env.get("PATH", "").split(os.pathsep) if p and p != local_bin]
    insert_at = next((i for i, p in enumerate(parts) if p in _SYSTEM_BIN_DIRS), len(parts))
    parts.insert(insert_at, local_bin)
    env["PATH"] = os.pathsep.join(parts)
    return env


def _install_signal_handlers() -> None:
    def _handle(signum: int, _frame) -> None:
        child = _ACTIVE_CHILD
        if child is not None and child.poll() is None:
            # The GPU gate holds the GPU until its worker has exited; it gets
            # the time for that (the service kills the group after 30 s).
            try:
                child.terminate()
                child.wait(timeout=15)
            except Exception:
                try:
                    child.kill()
                except Exception:
                    pass
        raise SystemExit(128 + signum)

    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, _handle)


def _run_cancellable(cmd: list[str], *, env: dict[str, str], capture_stdout: bool = False) -> tuple[int, str, str]:
    global _ACTIVE_CHILD
    proc = subprocess.Popen(
        cmd,
        env=env,
        stdout=subprocess.PIPE if capture_stdout else subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    _ACTIVE_CHILD = proc
    try:
        stdout, stderr = proc.communicate()
        return proc.returncode, stdout or "", stderr or ""
    finally:
        _ACTIVE_CHILD = None


def _fetch_ytarchive_audio(base_url: str, video_id: str, target: Path) -> bool:
    url = f"{base_url.rstrip('/')}/media/{video_id}/_condensed/soundtrack.mp3"
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            if resp.status != 200:
                return False
            written = 0
            with target.open("wb") as fh:
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    fh.write(chunk)
                    written += len(chunk)
            if written < 4096:
                target.unlink(missing_ok=True)
                return False
            return True
    except (urllib.error.URLError, TimeoutError, OSError):
        target.unlink(missing_ok=True)
        return False


def _is_http_403(stderr: str) -> bool:
    lower = stderr.lower()
    return "http error 403" in lower or "403: forbidden" in lower


def _last_error_line(stderr: str, code: int) -> str:
    return next((line.strip() for line in reversed(stderr.splitlines()) if line.strip()), f"exit {code}")


class VideoUnavailableError(RuntimeError):
    """The video cannot be had at all (removed, private, blocked, not in this
    country): that one video's fault, unlike a rate limit or a broken install,
    so a batch run may record it and go on (eval/extract-corpus.mjs)."""

    code = "video-unavailable"


_VIDEO_UNAVAILABLE = re.compile(
    r"Video unavailable|This video is unavailable|Private video|This video has been removed"
    r"|not made this video available in your country|not available from your location"
)


def _yt_dlp_error(stderr: str, code: int) -> str:
    # yt-dlp may print a hint ("You might want to use a VPN ...") after its ERROR line.
    return next(
        (line.strip() for line in reversed(stderr.splitlines()) if line.startswith("ERROR:")),
        _last_error_line(stderr, code),
    )


class NoSingingError(RuntimeError):
    """The recording has no singing to write down (an instrumental, game
    music): the run is skipped with this plain reason, not failed, and the
    service does not try it again on its own."""

    code = "no-singing"


# Uploads one search returns, for a song by name (core.js picks among them).
_SEARCH_RESULTS = 10


def _search_youtube(query: str, env: dict[str, str]) -> list[dict]:
    """A signed-out YouTube search (no cookies, whatever --cookies-from-browser
    says): each upload's id, title, channel and length. A result without
    all four (a live stream has no length; a channel or playlist is not an
    upload) is left out: it cannot be matched to the song."""
    yt_dlp = shutil.which("yt-dlp", path=env["PATH"])
    if not yt_dlp:
        raise RuntimeError("yt-dlp is not installed")
    cmd = [yt_dlp, "--ignore-config", "--no-warnings", "--flat-playlist", "--dump-single-json", f"ytsearch{_SEARCH_RESULTS}:{query}"]
    proc = subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=60)
    if proc.returncode != 0:
        raise RuntimeError(_yt_dlp_error(proc.stderr, proc.returncode)[:200])
    entries = json.loads(proc.stdout).get("entries")
    if not isinstance(entries, list):
        raise RuntimeError("yt-dlp's search answer has no list of results")
    results = []
    for entry in entries:
        video_id, title, channel, duration = (entry.get(k) for k in ("id", "title", "channel", "duration"))
        if not (isinstance(video_id, str) and isinstance(title, str) and isinstance(channel, str)
                and isinstance(duration, (int, float)) and duration > 0):
            continue
        results.append({"videoId": video_id, "title": title, "channel": channel, "duration": float(duration)})
    return results


def _error_payload(exc: Exception) -> dict:
    payload = {"ok": False, "error": str(exc)}
    if isinstance(exc, VideoUnavailableError):
        payload["code"] = exc.code
    if isinstance(exc, NoSingingError):
        payload.update(skip=True, code=exc.code)
    return payload


def _parse_int_field(raw: str) -> int:
    text = raw.strip()
    if not text or text.upper() == "NA":
        return 0
    try:
        return max(0, int(float(text)))
    except ValueError:
        return 0


def _clear_partial_downloads(tmpdir: Path) -> None:
    for p in tmpdir.glob("audio.*"):
        p.unlink(missing_ok=True)


def _run_yt_dlp_with_progress(cmd: list[str], *, env: dict[str, str]) -> tuple[int, str]:
    global _ACTIVE_CHILD
    proc = subprocess.Popen(
        cmd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    _ACTIVE_CHILD = proc
    stderr_chunks: list[str] = []

    def _drain_stderr() -> None:
        assert proc.stderr is not None
        try:
            stderr_chunks.append(proc.stderr.read())
        finally:
            proc.stderr.close()

    stderr_reader = threading.Thread(target=_drain_stderr, daemon=True)
    stderr_reader.start()
    last_done = 0
    try:
        assert proc.stdout is not None
        for line in proc.stdout:
            match = _DL_PROGRESS_RE.match(line.strip())
            if not match:
                continue
            done = _parse_int_field(match.group(1))
            total = _parse_int_field(match.group(2))
            if done <= 0:
                continue
            finished = total > 0 and done >= total and done != last_done
            step = max(500_000, int(total * 0.04)) if total > 0 else 500_000
            if last_done == 0 or done - last_done >= step or finished:
                last_done = done
                _emit_stage(f"audio:{done}/{total}")
        proc.stdout.close()
        stderr_reader.join()
        code = proc.wait()
        return code, "".join(stderr_chunks)
    finally:
        _ACTIVE_CHILD = None


def _download_youtube_audio(
    video_id: str,
    tmpdir: Path,
    env: dict[str, str],
    *,
    cookies_from_browser: str = "",
    allow_large: bool = False,
) -> Path:
    yt_dlp = shutil.which("yt-dlp", path=env["PATH"])
    if not yt_dlp:
        raise RuntimeError("yt-dlp is not installed")
    template = str(tmpdir / "audio.%(ext)s")
    base_cmd = [
        yt_dlp,
        "--no-playlist",
        "--ignore-config",
        "--no-warnings",
        "--newline",
        "--progress-delta",
        "0.5",
        "--progress-template",
        "download:DL:%(progress.downloaded_bytes)s/%(progress.total_bytes,progress.total_bytes_estimate)s",
    ]
    if not allow_large:
        base_cmd.extend(["--max-filesize", "100m"])
    if cookies_from_browser:
        base_cmd.extend(["--cookies-from-browser", cookies_from_browser])

    primary_fmt = _LARGE_PRIMARY_AUDIO_FORMAT if allow_large else _AUTO_PRIMARY_AUDIO_FORMAT
    fallback_fmt = _LARGE_FALLBACK_AUDIO_FORMAT if allow_large else _AUTO_FALLBACK_AUDIO_FORMAT

    def _try_format(fmt: str) -> tuple[Path | None, int, str]:
        _clear_partial_downloads(tmpdir)
        cmd = [*base_cmd, "-f", fmt, "-o", template, f"https://www.youtube.com/watch?v={video_id}"]
        code, stderr = _run_yt_dlp_with_progress(cmd, env=env)
        if code != 0:
            return None, code, stderr
        files = sorted(p for p in tmpdir.glob("audio.*") if p.is_file() and not p.name.endswith(".part"))
        if not files:
            raise RuntimeError("yt-dlp produced no audio file")
        return files[0], 0, stderr

    downloaded, code, stderr = _try_format(primary_fmt)
    if downloaded is not None:
        return downloaded
    if _is_http_403(stderr):
        downloaded, code, stderr = _try_format(fallback_fmt)
        if downloaded is not None:
            return downloaded
    detail = _yt_dlp_error(stderr, code)[:200]
    if _VIDEO_UNAVAILABLE.search(detail):
        raise VideoUnavailableError(f"audio download failed: {detail}")
    raise RuntimeError(f"audio download failed: {detail}")


def _probe_duration(audio_path: Path, env: dict[str, str]) -> float:
    ffprobe = shutil.which("ffprobe", path=env["PATH"])
    if not ffprobe:
        return 0.0
    code, stdout, _stderr = _run_cancellable(
        [
            ffprobe,
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(audio_path),
        ],
        env=env,
        capture_stdout=True,
    )
    if code != 0:
        return 0.0
    try:
        return float(stdout.strip())
    except ValueError:
        return 0.0


def _convert_wav(src: Path, dst: Path, env: dict[str, str], *, rate: int = 44100, channels: int = 2) -> Path:
    ffmpeg = shutil.which("ffmpeg", path=env["PATH"])
    if not ffmpeg:
        raise RuntimeError("ffmpeg is not installed")
    code, _out, err = _run_cancellable(
        [
            ffmpeg,
            "-nostdin",
            "-y",
            "-v",
            "error",
            "-i",
            str(src),
            "-ac",
            str(channels),
            "-ar",
            str(rate),
            "-c:a",
            "pcm_f32le",
            str(dst),
        ],
        env=env,
    )
    if code != 0:
        raise RuntimeError(f"ffmpeg decode failed: {_last_error_line(err, code)[:180]}")
    return dst


# The kept lead vocal: what the aligner reads, so the words can be timed again
# to other lyrics without a new extraction (docs/product.md, "Words are
# re-timed to the lyrics on screen"). 16 kHz mono FLAC, about 5 MB a song.
KEPT_LEAD_VOCAL_RATE = 16000


def _keep_lead_vocal(lead_wav: Path, target: Path, env: dict[str, str]) -> None:
    ffmpeg = shutil.which("ffmpeg", path=env["PATH"])
    if not ffmpeg:
        raise RuntimeError("ffmpeg is not installed")
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(f".{target.name}.partial.flac")
    try:
        code, _out, err = _run_cancellable(
            [ffmpeg, "-nostdin", "-y", "-v", "error", "-i", str(lead_wav), "-ac", "1",
             "-ar", str(KEPT_LEAD_VOCAL_RATE), "-sample_fmt", "s16", "-c:a", "flac", str(partial)],
            env=env,
        )
        if code != 0:
            raise RuntimeError(f"keeping the lead vocal failed: {_last_error_line(err, code)[:180]}")
        os.replace(partial, target)
    finally:
        partial.unlink(missing_ok=True)


def _decode_mono_float32(audio_path: Path, env: dict[str, str], rate: int):
    import numpy as np

    ffmpeg = shutil.which("ffmpeg", path=env["PATH"])
    if not ffmpeg:
        raise RuntimeError("ffmpeg is not installed")
    proc = subprocess.Popen(
        [
            ffmpeg,
            "-nostdin",
            "-v",
            "error",
            "-i",
            str(audio_path),
            "-f",
            "f32le",
            "-acodec",
            "pcm_f32le",
            "-ac",
            "1",
            "-ar",
            str(rate),
            "pipe:1",
        ],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    global _ACTIVE_CHILD
    _ACTIVE_CHILD = proc
    try:
        raw, err = proc.communicate()
    finally:
        _ACTIVE_CHILD = None
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg pcm decode failed: {err.decode('utf-8', errors='replace')[:180]}")
    return np.frombuffer(raw, dtype=np.float32)


def _activate_cuda_libraries() -> None:
    """Loads the CUDA 12 cuBLAS and cuDNN 9 libraries that CTranslate2
    (faster-whisper) opens by name; scripts/install-score.sh installs them
    into the environment as the nvidia-cublas-cu12 and nvidia-cudnn-cu12 wheels."""
    root = Path(sysconfig.get_paths()["purelib"]) / "nvidia"
    for path in (
        root / "cublas" / "lib" / "libcublasLt.so.12",
        root / "cublas" / "lib" / "libcublas.so.12",
        root / "cudnn" / "lib" / "libcudnn.so.9",
        root / "cudnn" / "lib" / "libcudnn_ops.so.9",
        root / "cudnn" / "lib" / "libcudnn_cnn.so.9",
    ):
        if not path.exists():
            raise RuntimeError(f"{path.name} is missing from the score environment; run scripts/install-score.sh")
        ctypes.CDLL(str(path), mode=ctypes.RTLD_GLOBAL)


def _release_gpu() -> None:
    import torch

    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


def _resolve_output_file(out_dir: Path, entry: str) -> Path:
    p = Path(entry)
    return p if p.is_absolute() else (out_dir / p)


# 1 s windows every 0.5 s: long enough to span a sung syllable's gaps.
_FRAME_HOP_SECONDS = 0.5
_FRAME_WINDOW_SECONDS = 1.0
# Below this a stem is silent (-80 dBFS).
_SILENCE_RMS = 1e-4
# Singing, on pass 1's stems: 0.1 s frames (so a burst counts for as long
# as it lasts) where the vocal stem is above _SINGING_FLOOR (-50 dBFS, over
# a near-silent band too) and within 20 dB of the instrumental over the
# second around the frame, _MIN_SINGING_SECONDS of them in all, anywhere in
# the recording (docs/benchmark.md, "No singing").
_SINGING_FRAME_SECONDS = 0.1
_SINGING_BED_FRAMES = 10
_SINGING_FLOOR = 10 ** (-50 / 20)
_SINGING_OVER_INSTRUMENTAL = 0.1
_MIN_SINGING_SECONDS = 8.0
# Sung frames this close together are one span of the answer's `singing`.
_SINGING_SPAN_GAP_SECONDS = 0.5


def _frame_rms(samples, sr: int):
    """RMS of each 1 s window, every 0.5 s, of (samples, channels) audio,
    over all its channels: a voice in opposite phase on the two channels
    counts, where their sum would cancel it."""
    import numpy as np

    hop = max(1, int(sr * _FRAME_HOP_SECONDS))
    win = max(1, int(sr * _FRAME_WINDOW_SECONDS))
    power = np.mean(np.square(samples, dtype=np.float64), axis=1)
    summed = np.concatenate(([0.0], np.cumsum(power)))
    starts = np.arange(0, samples.shape[0], hop)
    ends = np.minimum(samples.shape[0], starts + win)
    return np.sqrt((summed[ends] - summed[starts]) / (ends - starts)).astype(np.float32)


def _sung_frames(vocals_wav: Path, instrumental_wav: Path):
    """Whether each 0.1 s frame of pass 1's vocal stem is singing (see _SINGING_FLOOR)."""
    import numpy as np
    import soundfile as sf

    voc, sr = sf.read(str(vocals_wav), dtype="float32", always_2d=True)
    inst, sr_i = sf.read(str(instrumental_wav), dtype="float32", always_2d=True)
    if voc.shape[0] == 0 or inst.shape[0] == 0:
        raise RuntimeError("vocal separation pass 1 wrote an empty stem")
    if sr != sr_i:
        raise RuntimeError(f"vocal separation pass 1 wrote stems at different sample rates ({sr} and {sr_i})")
    if abs(voc.shape[0] - inst.shape[0]) > sr * _FRAME_HOP_SECONDS:
        raise RuntimeError(
            f"vocal separation pass 1 wrote stems of different lengths ({voc.shape[0] / sr:.1f} s and {inst.shape[0] / sr:.1f} s)"
        )
    frame = max(1, int(sr * _SINGING_FRAME_SECONDS))
    frames = min(voc.shape[0], inst.shape[0]) // frame

    def power(samples):
        # Mean power over each frame and all channels: a voice in opposite
        # phase on the two channels counts, where their sum would cancel it.
        return np.mean(
            np.square(samples[: frames * frame], dtype=np.float64).reshape(frames, frame, samples.shape[1]), axis=(1, 2)
        )

    voc_rms = np.sqrt(power(voc))
    # The instrumental's mean power over the second around each frame, over
    # the frames that exist: before the start and after the end is not
    # silence, which would lower the bar for bleed there.
    total = np.concatenate(([0.0], np.cumsum(power(inst))))
    index = np.arange(frames)
    lo = np.maximum(index - _SINGING_BED_FRAMES // 2, 0)
    hi = np.minimum(index + _SINGING_BED_FRAMES - _SINGING_BED_FRAMES // 2, frames)
    bed = (total[hi] - total[lo]) / (hi - lo)
    return (voc_rms >= _SINGING_FLOOR) & (voc_rms >= _SINGING_OVER_INSTRUMENTAL * np.sqrt(bed))


def _has_singing(sung) -> bool:
    return float(sung.sum()) * _SINGING_FRAME_SECONDS >= _MIN_SINGING_SECONDS


def _singing_spans(sung) -> list[list[float]]:
    """The sung frames as [start, end] seconds, gaps under _SINGING_SPAN_GAP_SECONDS bridged."""
    spans: list[list[float]] = []
    for idx in [int(i) for i in sung.nonzero()[0]]:
        start, end = idx * _SINGING_FRAME_SECONDS, (idx + 1) * _SINGING_FRAME_SECONDS
        if spans and start - spans[-1][1] < _SINGING_SPAN_GAP_SECONDS - 1e-9:
            spans[-1][1] = end
        else:
            spans.append([start, end])
    return [[round(a, 1), round(b, 1)] for a, b in spans]


def _blend_adaptive_lead_vocal(vocals_wav: Path, lead_wav: Path, out_wav: Path) -> Path:
    """Protects duets and soft verses from Karaoke over-suppression, then peak-normalizes."""
    import numpy as np
    import soundfile as sf

    voc, sr = sf.read(str(vocals_wav), dtype="float32", always_2d=True)
    lead, sr2 = sf.read(str(lead_wav), dtype="float32", always_2d=True)
    if voc.shape[0] == 0:
        raise RuntimeError("vocal stem is empty")
    if lead.shape[0] == 0:
        raise RuntimeError("lead vocal stem is empty")
    if sr != sr2:
        raise RuntimeError(f"lead vocal sample rate {sr2} does not match vocal stem rate {sr}")
    n = min(voc.shape[0], lead.shape[0])
    voc = voc[:n]
    lead = lead[:n]
    if lead.shape[1] != voc.shape[1]:
        lead = np.repeat(lead[:, :1], voc.shape[1], axis=1)

    # RMS envelopes to detect sections where Pass-2 karaoke cancelled a duet
    # or soft passage that Pass-1 still kept.
    hop = max(1, int(sr * _FRAME_HOP_SECONDS))
    # Over both channels, as the singing check measures: averaging them
    # first would cancel a voice in opposite phase and call it silence.
    voc_rms = _frame_rms(voc, sr)
    lead_rms = _frame_rms(lead, sr)
    n_frames = voc_rms.shape[0]

    # A karaoke model that returns silence where there is singing (checked
    # after pass 1) has failed: blending would hand back the whole vocal
    # stem as the lead (docs/product.md, "A failed lead-vocal split fails
    # the run").
    if np.any(voc_rms > _SILENCE_RMS) and not np.any(lead_rms > _SILENCE_RMS):
        raise RuntimeError("lead vocal stem is silent where the vocal stem has sound")
    global_voc_rms = float(np.percentile(voc_rms[voc_rms > 1e-4], 70)) if np.any(voc_rms > 1e-4) else 0.0
    # Weight = 1.0 uses lead (karaoke), 0.0 falls back to Pass-1 vocals when lead collapses.
    frame_w = np.ones(n_frames, dtype=np.float32)
    if global_voc_rms > 1e-4:
        for idx in range(n_frames):
            vr = voc_rms[idx]
            lr = lead_rms[idx]
            if vr >= global_voc_rms * 0.10 and lr < vr * 0.35:
                # Smooth transition between 0.15 (pure vocals) and 0.35 (pure lead).
                ratio = lr / max(vr, 1e-6)
                frame_w[idx] = float(np.clip((ratio - 0.15) / 0.20, 0.0, 1.0))

    # Interpolate frame weights smoothly to sample resolution.
    frame_centers = np.minimum(n - 1, np.arange(n_frames, dtype=np.float32) * hop + hop * 0.5)
    sample_w = np.interp(np.arange(n, dtype=np.float32), frame_centers, frame_w).astype(np.float32)
    blended = lead * sample_w[:, None] + voc * (1.0 - sample_w[:, None])

    peak = float(np.max(np.abs(blended)))
    if peak > 1e-5:
        blended = blended * (0.89 / peak)

    sf.write(str(out_wav), blended, sr, subtype="FLOAT")
    return out_wav


def _write_backing_residual(vocals_wav: Path, lead_wav: Path, out_wav: Path) -> Path | None:
    """Computes phase-aligned backing-vocal residual (Pass-1 vocals minus Pass-2 lead)."""
    import numpy as np
    import soundfile as sf

    voc, sr = sf.read(str(vocals_wav), dtype="float32")
    lead, sr_l = sf.read(str(lead_wav), dtype="float32")
    if sr != sr_l or voc.size == 0 or lead.size == 0:
        return None
    if voc.ndim == 1:
        voc = voc[:, None]
    if lead.ndim == 1:
        lead = lead[:, None]
    n = min(voc.shape[0], lead.shape[0])
    c = min(voc.shape[1], lead.shape[1])
    if n < sr:
        return None
    voc = voc[:n, :c]
    lead = lead[:n, :c]
    residual = voc - lead
    voc_rms = float(np.sqrt(np.mean(voc ** 2)))
    res_rms = float(np.sqrt(np.mean(residual ** 2)))
    if voc_rms < 1e-4 or res_rms < voc_rms * 0.16:
        return None
    peak = float(np.max(np.abs(residual)))
    if peak > 1e-5:
        residual = residual * (0.89 / peak)
    sf.write(str(out_wav), residual, sr, subtype="FLOAT")
    return out_wav


class SeparatedStems(NamedTuple):
    lead: Path
    # Pass 1's whole vocal stem: lead and backing singers.
    vocals: Path
    # Pass 1's mix minus its vocals. Not read by the extractor: kept with
    # --keep-stems so eval/chord-source.mjs can compare chords read from it
    # and from the mix (docs/benchmark.md, "Chords from the instrumental").
    instrumental: Path
    # Pass 1 vocals minus the lead; None without a karaoke split.
    backing: Path | None
    karaoke_errors: list[str]
    # Where pass 1's vocal stem holds singing, [start, end] seconds.
    singing: list[list[float]]


def _separate_lead_vocal(
    mix_wav: Path,
    work_dir: Path,
    model_dir: Path,
    *,
    vocal_model: str,
    karaoke_model: str,
    quality: str = "standard",
) -> SeparatedStems:
    """Pass 1 splits the mix into vocals and instrumental; pass 2 splits the
    lead singer from the vocals.

    The karaoke pass tries `karaoke_model`, then `FALLBACK_KARAOKE_MODEL`;
    a failed first model is reported in `karaoke_errors`. When both fail the
    run fails: the whole vocal stem would put backing singers into the
    melody (docs/product.md, "A failed lead-vocal split fails the run").
    """
    import logging
    from audio_separator.separator import Separator

    model_dir.mkdir(parents=True, exist_ok=True)
    stem_dir = work_dir / "stems"
    stem_dir.mkdir(parents=True, exist_ok=True)

    # Silence verbose third-party logs so stderr carries only clean stage markers.
    logging.getLogger().setLevel(logging.ERROR)

    overlap = 4 if quality == "high" else 2
    sep_common = {
        "log_level": logging.ERROR,
        "model_file_dir": str(model_dir),
        "output_format": "WAV",
        "output_single_stem": "Vocals",
        "use_autocast": True,
        "mdxc_params": {
            "segment_size": 256,
            "override_model_segment_size": False,
            "batch_size": 2,
            "overlap": overlap,
            "pitch_shift": 0,
        },
    }

    # Both stems: the model computes the instrumental (mix minus vocals) either way.
    sep1 = Separator(output_dir=str(stem_dir), **{**sep_common, "output_single_stem": None})
    sep1.load_model(model_filename=vocal_model)
    sep1.separate(str(mix_wav), custom_output_names={"Vocals": "pass1_vocals", "Instrumental": "pass1_instrumental"})
    del sep1
    _release_gpu()
    vocals_wav = stem_dir / "pass1_vocals.wav"
    instrumental_wav = stem_dir / "pass1_instrumental.wav"
    for stem in (vocals_wav, instrumental_wav):
        if not stem.is_file():
            raise RuntimeError(f"vocal separation pass 1 ({vocal_model}) wrote no {stem.stem.removeprefix('pass1_')} stem")
    # Before the karaoke pass: on bleed alone it either returns silence (a
    # failed split) or a faint lead that peak normalization raises into a
    # melody of noise.
    sung = _sung_frames(vocals_wav, instrumental_wav)
    if not _has_singing(sung):
        raise NoSingingError("No singing found in this recording")

    # Pass 2: split lead vocals from backing harmonies on the isolated vocal stem.
    lead_dir = work_dir / "lead"
    lead_dir.mkdir(parents=True, exist_ok=True)
    karaoke_errors: list[str] = []
    for attempt_model in dict.fromkeys((karaoke_model, FALLBACK_KARAOKE_MODEL)):
        try:
            sep2 = Separator(output_dir=str(lead_dir), **sep_common)
            sep2.load_model(model_filename=attempt_model)
            pass2_files = sep2.separate(str(vocals_wav))
            del sep2
        except Exception as exc:
            karaoke_errors.append(f"{attempt_model}: {type(exc).__name__}: {str(exc)[:200]}")
            print(f"karaoke model failed: {karaoke_errors[-1]}", file=sys.stderr, flush=True)
            continue
        finally:
            _release_gpu()
        if not pass2_files:
            karaoke_errors.append(f"{attempt_model}: produced no lead vocal stem")
            print(f"karaoke model failed: {karaoke_errors[-1]}", file=sys.stderr, flush=True)
            continue
        try:
            lead_wav = _resolve_output_file(lead_dir, pass2_files[0])
            adaptive_wav = _blend_adaptive_lead_vocal(vocals_wav, lead_wav, work_dir / "lead_adaptive.wav")
            backing_wav = _write_backing_residual(vocals_wav, lead_wav, work_dir / "backing_residual.wav")
        except Exception as exc:
            karaoke_errors.append(f"{attempt_model}: {type(exc).__name__}: {str(exc)[:200]}")
            print(f"karaoke model failed: {karaoke_errors[-1]}", file=sys.stderr, flush=True)
            continue
        return SeparatedStems(adaptive_wav, vocals_wav, instrumental_wav, backing_wav, karaoke_errors, _singing_spans(sung))
    raise RuntimeError(f"lead-vocal separation failed with every karaoke model ({'; '.join(karaoke_errors)})")


_BEAT_THIS_FPS = 50
# Mean downbeat-logit lead one half of a 2/4 bar pair needs over the other
# before the pair is written as one 4/4 bar.
_TWO_FOUR_MERGE_MARGIN = 2.0
# Choosing the run of beats (_regular_beats), each gap against the local
# beat period (_local_periods): a gap of about one or two periods costs
# _BEAT_GAP_COST times the squared log of its ratio to that span, plus
# _BEAT_SKIP_COST for a beat the tracker left out. The cost is steep enough
# that, at equal weights, a denser run (gaps of 0.67 or 0.75 periods, as
# sixteenths or swung off-beats offer) scores below the beat, while a beat
# heard a fifth early or late costs a fraction of its weight. Gaps under _BEAT_MIN_GAP
# periods, such as the half-beat step onto an off-beat, are never taken.
# _BEAT_FILL_FROM periods or more is beats the tracker left out, filled in
# afterwards. After _BEAT_RESTART_AFTER periods with no beat at all (a
# break) the run goes on at no cost; a run broken among beats restarts at
# _BEAT_RESTART_COST.
_BEAT_GAP_COST = 8.0
_BEAT_SKIP_COST = 0.3
_BEAT_MIN_GAP = 0.6
_BEAT_FILL_FROM = 1.65
_BEAT_RESTART_AFTER = 2.5
_BEAT_RESTART_COST = 2.0
# Seconds either side of a beat whose gaps give its local period, and the
# ratios by which a local period may be the song's: the tracker marking
# eighths, sixteenths, triplets, or every second beat.
_LOCAL_PERIOD_WINDOW = 4.0
_LOCAL_PERIOD_FOLDS = (1.0, 2.0, 0.5, 3.0, 1 / 3, 4.0, 0.25)
# Gaps counted towards a local period, as a ratio either way to the song's:
# closer marks are double detections, longer gaps are breaks.
_LOCAL_GAP_RANGE = 4.5
# A section 1.3 to 1.5 times faster or slower than the song keeps its own
# beats; past that it cannot be told from the tracker marking half or twice
# the beat in a section nearer the song's tempo, and is folded.
_LOCAL_PERIOD_FOLD_WITHIN = 1.3
# Shortest gap read as a beat gap; closer marks are double detections.
_BEAT_MIN_SECONDS = 0.08
# A gap where the tempo changes is measured against whichever of the
# periods before and after it fits it better; within this ratio the two fit
# alike, and the period before wins, so the beats filled into a break where
# either tempo fits keep the tempo the music stopped at.
_GAP_FIT_MARGIN = 1.01
# Lead-sheet tempo range (BPM) a song's beat is read in.
_TEMPO_RANGE = (62.0, 154.0)
# Beats in a bar, in order of preference: when Beat This! marks
# subdivisions throughout, the beat is the multiple of its gap that divides
# the bar (the middle gap between raw downbeats) into one of these, within
# _BAR_FIT as a ratio. Twelve triplet marks a bar read as 4/4, not 3/4 in
# sixteenths; six marks as 3/4 in eighths, not 2/4 in triplets.
_BAR_BEATS = (4, 3, 2)
_BAR_FIT = 1.1


def _track_beats(mix_wav: Path, device: str) -> tuple[list[float], list[float], float, list[int]]:
    from beat_this.inference import Audio2Frames, Postprocessor, load_audio

    frames = Audio2Frames(checkpoint_path="final0", device=device)
    signal, sr = load_audio(str(mix_wav))
    beat_logits, downbeat_logits = frames(signal, sr)
    beats_arr, downbeats_arr = Postprocessor(type="minimal")(beat_logits, downbeat_logits)
    downbeat_strength = [float(x) for x in downbeat_logits.float().cpu()]
    del frames, beat_logits, downbeat_logits
    _release_gpu()
    return _beat_grid([float(x) for x in beats_arr], [float(x) for x in downbeats_arr], downbeat_strength)


def _local_periods(beats: list[float], period: float) -> list[float]:
    """Each beat's local period: the median gap within _LOCAL_PERIOD_WINDOW
    seconds of it. When doubling, halving, tripling or quartering it lands
    within _LOCAL_PERIOD_FOLD_WITHIN of the song's period, the tracker was
    marking a subdivision or every second beat there, and the folded period
    is used; otherwise the song really is faster or slower there, and the
    median stands. A beat with no neighbour that near takes the song's
    period."""
    import bisect
    import math

    periods: list[float] = []
    for t in beats:
        lo = bisect.bisect_left(beats, t - _LOCAL_PERIOD_WINDOW)
        hi = bisect.bisect_right(beats, t + _LOCAL_PERIOD_WINDOW)
        gaps = sorted(
            b - a
            for a, b in zip(beats[lo : hi - 1], beats[lo + 1 : hi])
            if period / _LOCAL_GAP_RANGE <= b - a <= period * _LOCAL_GAP_RANGE
        )
        local = gaps[len(gaps) // 2] if gaps else period
        fold = min(_LOCAL_PERIOD_FOLDS, key=lambda f: abs(math.log(local * f / period)))
        if abs(math.log(local * fold / period)) <= math.log(_LOCAL_PERIOD_FOLD_WITHIN):
            local *= fold
        periods.append(local)
    return periods


def _gap_fit(gap: float, before: float, after: float) -> tuple[float, int]:
    """(cost, beats spanned) of a gap between two beats whose local periods
    are before and after: against the period that fits it better, the one
    before unless the one after fits it more than _GAP_FIT_MARGIN better."""
    import math

    def fit(period: float) -> tuple[float, int]:
        span = 1 if gap < _BEAT_FILL_FROM * period else max(2, round(gap / period))
        return abs(math.log(gap / (span * period))), span

    error, span = fit(before)
    error_after, span_after = fit(after)
    if error_after < error - math.log(_GAP_FIT_MARGIN):
        error, span = error_after, span_after
    return _BEAT_GAP_COST * error**2 + _BEAT_SKIP_COST * (span - 1), span


def _regular_beats(beats: list[float], periods: list[float], weights: list[float]) -> list[int]:
    """Indexes of the run of beats about one local period apart that carries
    the most weight (dynamic programming over Beat This!'s beats). Beat This!
    sometimes adds the off-beats between beats, for a few bars or a whole
    section; a beat list that steps onto them shifts every later bar line by
    half a beat. The run starts at the first beat and ends at the last,
    unless that beat is a mark closer than _BEAT_MIN_GAP periods to its
    neighbour (an off-beat or a double detection)."""
    import bisect
    import math

    score = [0.0] * len(beats)
    prev = [-1] * len(beats)
    best_upto: list[int] = []  # index of the best score among beats[0..k]
    for i, t in enumerate(beats):
        period = periods[i]
        first_near = bisect.bisect_left(beats, t - _BEAT_RESTART_AFTER * period, 0, i)
        starts = t - beats[0] < _BEAT_MIN_GAP * max(period, periods[0])
        best, arg = (weights[i], -1) if starts else (-math.inf, -1)
        if i > 0 and first_near == i:
            # A break: nothing to choose between, so the run goes on.
            best, arg = score[best_upto[i - 1]] + weights[i], best_upto[i - 1]
        elif first_near > 0:
            k = best_upto[first_near - 1]
            if score[k] - _BEAT_RESTART_COST + weights[i] > best:
                best, arg = score[k] - _BEAT_RESTART_COST + weights[i], k
        for j in range(first_near, i):
            gap = t - beats[j]
            if gap < _BEAT_MIN_GAP * max(period, periods[j]):
                continue
            cost = _gap_fit(gap, periods[j], period)[0]
            candidate = score[j] + weights[i] - cost
            if candidate > best:
                best, arg = candidate, j
        if best == -math.inf:
            raise RuntimeError(f"no run of beats reaches the beat at {t:.2f} s")
        score[i], prev[i] = best, arg
        best_upto.append(i if not best_upto or best > score[best_upto[-1]] else best_upto[-1])
    last = len(beats) - 1
    ends = [k for k in range(last, -1, -1) if beats[last] - beats[k] < _BEAT_MIN_GAP * max(periods[k], periods[last])]
    run: list[int] = []
    i = max(ends, key=lambda k: score[k])
    while i >= 0:
        run.append(i)
        i = prev[i]
    return run[::-1]


def _fold_fast_period(gap: float, raw_downbeats: list[float]) -> float:
    """The beat period from a gap between beats faster than _TEMPO_RANGE:
    the multiple of the gap (2, 3, 4, 6, 8 ...) in that range whose period
    divides the bar into _BAR_BEATS beats, the earlier in that list first;
    among equals, or with no bar to divide (fewer than two raw downbeats),
    the octave fold (a power of two)."""
    import math

    bar_gaps = sorted(b - a for a, b in zip(raw_downbeats, raw_downbeats[1:]))
    bar = bar_gaps[len(bar_gaps) // 2] if bar_gaps else None
    lo, hi = 60.0 / _TEMPO_RANGE[1], 60.0 / _TEMPO_RANGE[0]
    candidates = []
    for multiple in (2, 3, 4, 6, 8, 12, 16, 24, 32):
        period = gap * multiple
        if not lo <= period <= hi:
            continue
        meter_rank = 0
        if bar is not None:
            beats_in_bar = bar / period
            fits = [k for k in _BAR_BEATS if abs(math.log(beats_in_bar / k)) <= math.log(_BAR_FIT)]
            meter_rank = _BAR_BEATS.index(fits[0]) if fits else len(_BAR_BEATS)
        candidates.append((meter_rank, multiple & (multiple - 1) != 0, multiple, period))
    if not candidates:
        raise RuntimeError(f"no multiple of a {gap:.3f} s beat gap lies in {_TEMPO_RANGE} BPM")
    return min(candidates)[3]


def _beat_grid(
    beats: list[float], raw_downbeats: list[float], downbeat_logits: list[float]
) -> tuple[list[float], list[float], float, list[int]]:
    """Tempo-folded beats, a regular bar grid and the meter from Beat This!'s
    raw beats, downbeats and framewise downbeat logits (_BEAT_THIS_FPS)."""
    import numpy as np

    def downbeat_evidence(t: float) -> float:
        frame = int(round(t * _BEAT_THIS_FPS))
        window = downbeat_logits[max(0, frame - 2) : frame + 3]
        if not window:
            raise RuntimeError(f"beat at {t:.2f} s lies past the {len(downbeat_logits)} downbeat frames")
        return max(window)

    if len(beats) >= 2:
        diffs = np.diff(np.asarray(beats, dtype=np.float64))
        diffs = np.sort(diffs[(diffs >= _BEAT_MIN_SECONDS) & (diffs <= 2.2)])
        # The middle gap itself: when Beat This! marks off-beats too, the gaps
        # are a beat or half a beat, and the mean of the two middle ones
        # (numpy's median) can fall between them.
        bpm = float(60.0 / diffs[diffs.size // 2]) if diffs.size > 0 else 120.0
    else:
        bpm = 120.0

    # A beat faster than lead sheets are read at (double-time 188 BPM would
    # cram 4/4 bars into 1.28 s) is the tracker marking subdivisions.
    if bpm > _TEMPO_RANGE[1]:
        bpm = 60.0 / _fold_fast_period(60.0 / bpm, raw_downbeats)

    while bpm < 60.0 and len(beats) >= 3:
        doubled: list[float] = []
        for i in range(len(beats) - 1):
            doubled.append(beats[i])
            doubled.append((beats[i] + beats[i + 1]) * 0.5)
        doubled.append(beats[-1])
        beats = doubled
        bpm *= 2.0

    # One run of beats a period apart; a beat Beat This! also heard as a
    # downbeat weighs more, so the run keeps to the beats over the off-beats.
    # Beats the run skips (half-time passages, quiet intros, a beat heard
    # early, a break) are filled in evenly, so the bars after them keep count.
    if len(beats) >= 2:
        periods = _local_periods(beats, 60.0 / bpm)
        weights = [1.0 + 1.0 / (1.0 + float(np.exp(-downbeat_evidence(t)))) for t in beats]
        run = _regular_beats(beats, periods, weights)
        filled: list[float] = [beats[run[0]]]
        for a, b in zip(run, run[1:]):
            gap = beats[b] - beats[a]
            span = _gap_fit(gap, periods[a], periods[b])[1]
            filled.extend(beats[a] + gap * k / span for k in range(1, span))
            filled.append(beats[b])
        beats = filled
        if len(beats) >= 2:
            bpm = float(60.0 / np.median(np.diff(np.asarray(beats, dtype=np.float64))))

    # Infer meter from beat count between consecutive raw downbeats.
    meter = [4, 4]
    beats_per_bar = 4
    if len(raw_downbeats) >= 2 and len(beats) >= 4:
        b_arr = np.asarray(beats, dtype=np.float64)
        counts = []
        for i in range(len(raw_downbeats) - 1):
            c = int(np.sum((b_arr >= raw_downbeats[i] - 0.08) & (b_arr < raw_downbeats[i + 1] - 0.08)))
            if 2 <= c <= 7:
                counts.append(c)
        if counts:
            vals, freqs = np.unique(counts, return_counts=True)
            beats_per_bar = int(vals[int(np.argmax(freqs))])
            # Two-beat bars become 4/4 when the model hears one bar of each pair
            # as the stronger downbeat (docs/product.md, "4/4 over 2/4"). When the
            # halves sound alike, 2/4 stays: its bar lines include the true ones.
            if beats_per_bar == 2 and len(beats) >= 8:
                evidence = [downbeat_evidence(b) for b in beats]
                means = [float(np.mean(evidence[phase::4])) for phase in range(4)]
                best = max(range(4), key=lambda phase: means[phase])
                if means[best] - means[(best + 2) % 4] >= _TWO_FOUR_MERGE_MARGIN:
                    beats_per_bar = 4
            if beats_per_bar == 6:
                meter = [6, 8]
            elif beats_per_bar in (2, 3, 4, 5):
                meter = [beats_per_bar, 4]

    # Phase-lock downbeats to a regular beats_per_bar measure grid so every bar
    # has exact meter[0] beats; the phase is the one whose beats carry the most
    # downbeat evidence (mean logit), which weighs how sure the model is rather
    # than counting its peaks.
    if len(beats) >= beats_per_bar:
        evidence = [downbeat_evidence(b) for b in beats]
        best_phase = max(
            range(beats_per_bar),
            key=lambda phase: float(np.mean(evidence[phase::beats_per_bar])),
        )
        downbeats = [round(float(x), 4) for x in beats[best_phase::beats_per_bar]]
    else:
        downbeats = [round(float(x), 4) for x in raw_downbeats]

    beats = [round(float(x), 4) for x in beats]
    return beats, downbeats, round(bpm, 2), meter


def _transcribe_lead_words(
    lead_wav: Path,
    env: dict[str, str],
    *,
    whisper_model: str,
    device: str,
    initial_prompt: str = "",
) -> tuple[list[dict], list[dict], str, float | None]:
    from faster_whisper import WhisperModel
    from huggingface_hub.errors import LocalEntryNotFoundError

    if device == "cuda":
        _activate_cuda_libraries()
    samples = _decode_mono_float32(lead_wav, env, 16000)
    if samples.size == 0:
        return [], [], "", None

    def _run_whisper(dev: str, ctype: str) -> tuple[list[dict], list[dict], str, float | None]:
        try:
            model = WhisperModel(whisper_model, device=dev, compute_type=ctype, local_files_only=True)
        except LocalEntryNotFoundError:
            model = WhisperModel(whisper_model, device=dev, compute_type=ctype)
        try:
            kwargs: dict = {
                "word_timestamps": True,
                "vad_filter": True,
                "beam_size": 5,
                "condition_on_previous_text": False,
                "language_detection_segments": 4,
                "temperature": 0.0,
            }
            if initial_prompt:
                kwargs["initial_prompt"] = initial_prompt
            else:
                kwargs["max_new_tokens"] = 200
            segments_iter, info = model.transcribe(samples, **kwargs)
            flat_words: list[dict] = []
            rich_segments: list[dict] = []
            for seg in segments_iter:
                seg_words: list[dict] = []
                for w in seg.words or []:
                    text = str(w.word or "").strip()
                    if not text:
                        continue
                    w_start = round(float(w.start or 0.0), 3)
                    w_end = round(float(w.end or w.start or 0.0), 3)
                    prob = round(float(getattr(w, "probability", 0.6) or 0.0), 3)
                    flat_words.append({"start": w_start, "end": w_end, "word": text})
                    seg_words.append({"start": w_start, "end": w_end, "word": text, "probability": prob})
                seg_text = str(getattr(seg, "text", "") or "").strip()
                if seg_text or seg_words:
                    seg_item: dict = {
                        "start": round(float(seg.start or 0.0), 3),
                        "end": round(float(seg.end or seg.start or 0.0), 3),
                        "text": seg_text,
                        "no_speech_prob": round(float(getattr(seg, "no_speech_prob", 0.0) or 0.0), 3),
                        "words": seg_words,
                    }
                    for field in ("avg_logprob", "compression_ratio", "temperature"):
                        val = getattr(seg, field, None)
                        if val is not None:
                            seg_item[field] = round(float(val), 4)
                    rich_segments.append(seg_item)
            raw_lp = getattr(info, "language_probability", None)
            lang_prob = round(float(raw_lp), 4) if raw_lp is not None else None
            return flat_words, rich_segments, str(getattr(info, "language", "") or ""), lang_prob
        finally:
            del model
            _release_gpu()

    # A GPU failure stops the run: falling back to the CPU would hide it behind
    # a transcription ten times slower.
    return _run_whisper("cuda", "float16") if device == "cuda" else _run_whisper("cpu", "int8")


# Forced alignment of the known lyric lines to the isolated lead vocal with
# MMS_FA, a CTC aligner trained on romanized text of many languages. Whisper
# transcribes the song blind and misses or mistimes words (it starts a line's
# first word about 1 s early); the aligner times the words the lyrics say.
ALIGN_PAD_SECONDS = 1.0
ALIGN_LAST_LINE_SECONDS = 10.0
ALIGN_CHUNK_SECONDS = 30.0
ALIGN_CONTEXT_SECONDS = 1.0
# MMS_FA reads only a-z and the apostrophe: its training text was romanized.
# Other scripts are romanized here the common way (Hepburn, pinyin without
# tones, Revised Romanization, plain transliteration).
_TRANSLITERATION = {
    "ß": "ss", "æ": "ae", "œ": "oe", "ø": "o", "ł": "l", "đ": "d", "ð": "d", "þ": "th",
    # Cyrillic (Russian, Ukrainian, Belarusian, Serbian, Macedonian).
    "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "yo", "ж": "zh", "з": "z",
    "и": "i", "й": "y", "к": "k", "л": "l", "м": "m", "н": "n", "о": "o", "п": "p", "р": "r",
    "с": "s", "т": "t", "у": "u", "ф": "f", "х": "kh", "ц": "ts", "ч": "ch", "ш": "sh",
    "щ": "shch", "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya", "і": "i",
    "ї": "yi", "є": "ye", "ґ": "g", "ў": "u", "ђ": "dj", "ј": "j", "љ": "lj", "њ": "nj",
    "ћ": "c", "џ": "dz", "ѓ": "gj", "ќ": "kj", "ѕ": "dz",
    # Greek.
    "α": "a", "β": "v", "γ": "g", "δ": "d", "ε": "e", "ζ": "z", "η": "i", "θ": "th", "ι": "i",
    "κ": "k", "λ": "l", "μ": "m", "ν": "n", "ξ": "x", "ο": "o", "π": "p", "ρ": "r", "σ": "s",
    "ς": "s", "τ": "t", "υ": "y", "φ": "f", "χ": "ch", "ψ": "ps", "ω": "o",
}
_KANA_ROMAJI = dict(zip(
    "あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわゐゑをん"
    "がぎぐげござじずぜぞだぢづでどばびぶべぼぱぴぷぺぽゔゕゖ",
    "a i u e o ka ki ku ke ko sa shi su se so ta chi tsu te to na ni nu ne no ha hi fu he ho "
    "ma mi mu me mo ya yu yo ra ri ru re ro wa i e o n ga gi gu ge go za ji zu ze zo da ji zu "
    "de do ba bi bu be bo pa pi pu pe po vu ka ke".split(),
    strict=True,
))
_SMALL_KANA = {"ゃ": "ya", "ゅ": "yu", "ょ": "yo", "ぁ": "a", "ぃ": "i", "ぅ": "u", "ぇ": "e", "ぉ": "o", "ゎ": "wa"}
_HANGUL_INITIALS = "g kk n d tt r m b pp s ss - j jj ch k t p h".split()
_HANGUL_MEDIALS = "a ae ya yae eo e yeo ye o wa wae oe yo u wo we wi yu eu ui i".split()
_HANGUL_FINALS = "- k k k n n n t l k m l l l p l m p p t t ng t t k t p t".split()
_HANGUL_RUN = re.compile(r"([가-힣ᄀ-ᇿㄱ-ㆎ]+)")


def _is_kana(ch: str) -> bool:
    return ("ぁ" <= ch <= "ゖ" or "ゝ" <= ch <= "ヺ" or "ヽ" <= ch <= "ヿ"
            or "ㇰ" <= ch <= "ㇿ" or "ｦ" <= ch <= "ｯ" or "ｱ" <= ch <= "ﾝ")


def _is_han(ch: str) -> bool:
    return ("一" <= ch <= "鿿" or "㐀" <= ch <= "䶿" or "豈" <= ch <= "﫿"
            or "\U00020000" <= ch <= "\U0003134f" or ch in "々〇")


def _is_hangul(ch: str) -> bool:
    return "가" <= ch <= "힣" or "ᄀ" <= ch <= "ᇿ" or "ㄱ" <= ch <= "ㆎ"


def _is_cjk(ch: str) -> bool:
    """The characters the lyric display shows as one word each (CJK_CHAR in shared/score-layout.js)."""
    return _is_han(ch) or _is_kana(ch) or _is_hangul(ch)


def _romanize_lyric_word(word: str, alphabet: set[str]) -> str | None:
    """The aligner's letters of a lyric word in a Latin, Cyrillic or Greek
    script ('' when it has none, like '2x'); None when it holds a letter of
    another script, which this aligner cannot read."""
    text = unicodedata.normalize("NFC", word.replace("\u2019", "'"))
    out = []
    for ch in text.lower():
        if ch in _TRANSLITERATION:
            out.append(_TRANSLITERATION[ch])
            continue
        for part in unicodedata.normalize("NFKD", ch):
            if not unicodedata.combining(part):
                out.append(_TRANSLITERATION.get(part, part))
    text = "".join(out)
    if any(ch.isalpha() and ch not in alphabet for ch in text):
        return None
    return "".join(ch for ch in text if ch in alphabet)


def _kana_units(text: str) -> list[tuple[str, str]]:
    """Kana as aligner units, one per mora: a small ya/yu/yo or vowel joins
    the kana before it (きゃ kya, ふぁ fa), and a small tsu takes the next
    mora's first consonant (っと: t, then to)."""
    units: list[list[str]] = []
    for ch in text:
        h = chr(ord(ch) - 0x60) if "ァ" <= ch <= "ヶ" else ch
        small = _SMALL_KANA.get(h)
        if small and units and units[-1][1] and units[-1][0][-1] not in "っッ":
            mora = units[-1][1]
            if small in ("ya", "yu", "yo") and mora.endswith("i") and len(mora) > 1:
                mora = mora[:-1] + (small[1:] if mora[:-1] in ("sh", "ch", "j") else small)
            elif len(mora) > 1 and mora[-1] in "aiueo":
                mora = mora[:-1] + small
            else:
                mora += small
            units[-1] = [units[-1][0] + ch, mora]
        else:
            units.append([ch, small or _KANA_ROMAJI.get(h, "")])
    return _double_consonants([(text, letters) for text, letters in units])


def _double_consonants(units: list[tuple[str, str]]) -> list[tuple[str, str]]:
    """A small tsu sings the next mora's first consonant (ch: t)."""
    out = list(units)
    for i, (text, _) in enumerate(out):
        if text in ("っ", "ッ", "ｯ"):
            follow = out[i + 1][1] if i + 1 < len(out) else ""
            out[i] = (text, "t" if follow.startswith("ch") else (follow[0] if follow[:1] not in ("", "a", "i", "u", "e", "o", "n") else ""))
    return out


def _half_width_read(run: str, read) -> list[tuple[str, str]]:
    """Units of a CJK run read through its full-width form, each keeping the
    text as written: half-width katakana (ｷﾞｬｯ) reads as ギャッ, a voicing
    mark joining the kana before it, as on the display."""
    reading: list[str] = []
    spans: list[str] = []
    for ch in run:
        if ch in "\uff9e\uff9f" and reading:
            composed = unicodedata.normalize("NFKC", reading[-1] + ch)
            if len(composed) == 1:
                reading[-1] = composed
                spans[-1] += ch
                continue
        reading.append(unicodedata.normalize("NFKC", ch) if "\uff66" <= ch <= "\uff9d" else ch)
        spans.append(ch)
    units = read("".join(reading))
    if "".join(text for text, _ in units) != "".join(reading):
        raise ValueError("a CJK reader's units do not cover the text it read")
    out, k = [], 0
    for text, letters in units:
        out.append(("".join(spans[k:k + len(text)]), letters))
        k += len(text)
    return out


def _hangul_units(text: str) -> list[tuple[str, str]]:
    units = []
    for ch in text:
        if "가" <= ch <= "힣":
            k = ord(ch) - 0xAC00
            letters = _HANGUL_INITIALS[k // 588] + _HANGUL_MEDIALS[k % 588 // 28] + _HANGUL_FINALS[k % 28]
            units.append((ch, letters.replace("-", "")))
        else:
            units.append((ch, ""))  # a lone jamo
    return units


def _japanese_reader():
    """Japanese runs of kanji and kana as aligner units: each kanji run with
    its dictionary reading, the kana one unit per mora. The reader is the
    furigana module's (SudachiPy), so the overlay's furigana and these
    letters read a word the same way."""
    import importlib.util

    spec = importlib.util.spec_from_file_location("furigana", Path(__file__).with_name("furigana.py"))
    furigana = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(furigana)
    tokenizer, split_mode, _ = furigana.load_tokenizer()

    def read(run: str) -> list[tuple[str, str]]:
        units: list[tuple[str, str]] = []
        for morpheme in tokenizer.tokenize(run, split_mode):
            surface = morpheme.surface()
            if morpheme.part_of_speech()[0] == "助詞" and surface in ("は", "へ"):
                units.append((surface, "wa" if surface == "は" else "e"))
                continue
            reading = furigana.katakana_to_hiragana(morpheme.reading_form())
            for text, ruby in furigana.ruby_segments(surface, reading):
                if ruby:
                    units.append((text, "".join(letters for _, letters in _kana_units(ruby))))
                else:
                    units.extend(_kana_units(text))
        return units
    return read


def _chinese_reader():
    """Chinese runs as aligner units, one per character, in pinyin without tones."""
    from pypinyin import Style, lazy_pinyin

    def read(run: str) -> list[tuple[str, str]]:
        return list(zip(run, lazy_pinyin(run, style=Style.NORMAL, v_to_u=True, errors=lambda chars: [""] * len(chars)), strict=True))
    return read


def _line_readers(lines: list[dict], language: str):
    """For one lyric line's text, how its kana and Han characters are read
    (None when it has neither). A line with kana is Japanese. A line of Han
    alone is read in the language Whisper heard in the song when that is
    Japanese or Chinese; when Whisper heard another (a song mostly in
    English, say), it is Japanese if another line has kana, else Chinese.
    So a Chinese song with one Japanese line, or a Japanese song with a
    line all in kanji, reads each line in its own language. A reader loads
    on first use (SudachiPy takes seconds)."""
    heard = language.lower().split("-")[0]
    song_has_kana = any(_is_kana(ch) for line in lines for ch in str(line["text"]))
    loaded: dict[str, object] = {}

    def load(kind: str):
        if kind not in loaded:
            loaded[kind] = _japanese_reader() if kind == "ja" else _chinese_reader()
        return loaded[kind]

    def for_line(text: str):
        if any(_is_kana(ch) for ch in text):
            return load("ja")
        if not any(_is_han(ch) for ch in text):
            return None
        if heard == "ja" or (heard not in ("zh", "yue") and song_has_kana):
            return load("ja")
        return load("zh")
    return for_line


def _lyric_units(text: str, alphabet: set[str], reader) -> list[tuple[str, str]] | None:
    """A lyric line as aligner units (text, letters), in order: each word of a
    Latin, Cyrillic or Greek script, each Japanese mora or kanji run, each
    hanzi, each Hangul syllable. A unit may have no letters ("2x", a lone
    jamo). None when the line holds a letter of a script not read here."""
    units: list[tuple[str, str]] = []
    i, chars = 0, list(text)
    while i < len(chars):
        if chars[i].isspace():
            i += 1
            continue
        j = i
        if _is_cjk(chars[i]):
            # A half-width voicing mark belongs to the kana before it.
            while j < len(chars) and (_is_cjk(chars[j]) or chars[j] in "\uff9e\uff9f"):
                j += 1
            for k, part in enumerate(_HANGUL_RUN.split("".join(chars[i:j]))):
                if not part:
                    continue
                if k % 2:
                    units.extend(_hangul_units(part))
                elif reader is None:
                    return None
                else:
                    units.extend((unit, _romanize_lyric_word(letters, alphabet) or "") for unit, letters in _half_width_read(part, reader))
        else:
            while j < len(chars) and not chars[j].isspace() and not _is_cjk(chars[j]):
                j += 1
            word = "".join(chars[i:j])
            # ｰ is the half-width long-vowel mark.
            letters = _romanize_lyric_word(word.replace("ー", "").replace("ｰ", ""), alphabet)
            if letters is None:
                return None
            if not letters and ("ー" in word or "ｰ" in word) and units and units[-1][1][-1:] in tuple("aiueo"):
                letters = units[-1][1][-1]  # the long-vowel mark sings on the vowel before it
            units.append((word, letters))
        i = j
    return _double_consonants(units)


def _align_lines_to_emission(emission, seconds_per_frame: float, lines: list[dict], dictionary: dict[str, int],
                             language: str) -> tuple[list[dict], dict]:
    """Aligns each lyric line inside its own window: from its time less
    ALIGN_PAD_SECONDS, and never before the previous line's last word (so no
    stretch of audio is used twice), to the next line's time plus
    ALIGN_PAD_SECONDS. Lines sharing one time are one passage. A star token
    on either side takes the sound in the window that is not the line.
    The next passage's first word is aligned after the line and dropped:
    the star costs nothing, so without it the line's last word may take the
    next line's opening sound, and the next line, which must start after
    it, then starts late. Returns the timed words and, by line index, each
    line left without times and why: "other script", "no letters"
    (punctuation only), "window too short". A word is a unit of
    _lyric_units; a CJK unit's time covers its characters, which the
    display splits evenly, as it does Whisper's CJK words."""
    import torch
    import torchaudio

    alphabet = {k for k in dictionary if len(k) == 1 and (k.isalpha() or k == "'")}
    reader_for = _line_readers(lines, language)
    star = dictionary["*"]
    frames = int(emission.shape[0])
    passages: list[list[int]] = []
    for li, line in enumerate(lines):
        if passages and lines[passages[-1][0]]["time"] == line["time"]:
            passages[-1].append(li)
        else:
            passages.append([li])
    unaligned: dict[int, str] = {}
    passage_targets = []  # per passage: (line, raw word, letters)
    for passage in passages:
        targets = []
        for li in passage:
            text = str(lines[li]["text"])
            units = _lyric_units(text, alphabet, reader_for(text))
            if units is None:
                unaligned[li] = "other script"
            elif not any(letters for _, letters in units):
                unaligned[li] = "no letters"
            else:
                targets.extend((li, unit, letters) for unit, letters in units if letters)
        passage_targets.append(targets)
    words: list[dict] = []
    prev_end = 0.0
    for pi, (passage, targets) in enumerate(zip(passages, passage_targets)):
        if not targets:
            continue
        time = lines[passage[0]]["time"]
        nxt = lines[passages[pi + 1][0]]["time"] if pi + 1 < len(passages) else time + ALIGN_LAST_LINE_SECONDS
        f0 = max(0, math.ceil(max(time - ALIGN_PAD_SECONDS, prev_end) / seconds_per_frame))
        f1 = min(frames, math.ceil((nxt + ALIGN_PAD_SECONDS) / seconds_per_frame))
        fence = passage_targets[pi + 1][:1] if pi + 1 < len(passages) else []
        tokens = [star] + [dictionary[c] for _, _, r in targets for c in r] + [star]
        if fence:
            tokens += [dictionary[c] for c in fence[0][2]] + [star]
        # CTC needs a frame per token plus a blank between repeated letters.
        if f1 - f0 < len(tokens) + sum(a == b for a, b in zip(tokens, tokens[1:])):
            for li in {li for li, _, _ in targets}:
                unaligned[li] = "window too short"
            continue
        path, scores = torchaudio.functional.forced_align(
            emission[f0:f1].unsqueeze(0), torch.tensor([tokens], dtype=torch.int32), blank=0)
        spans = torchaudio.functional.merge_tokens(path[0], scores[0].exp())
        k = 1
        for li, raw, roman in targets:
            word_spans = spans[k:k + len(roman)]
            k += len(roman)
            frames_in = sum(sp.end - sp.start for sp in word_spans)
            words.append({
                "start": round((f0 + word_spans[0].start) * seconds_per_frame, 3),
                "end": round((f0 + word_spans[-1].end) * seconds_per_frame, 3),
                "word": raw,
                "score": round(sum(sp.score * (sp.end - sp.start) for sp in word_spans) / frames_in, 3),
            })
        prev_end = words[-1]["end"]
    return words, unaligned


# MMS_FA is a wav2vec2 model: one frame per 320 samples (20 ms at 16 kHz),
# each seeing 400 samples. Chunks and context are whole frames, so frame k of
# the song is at k * 20 ms exactly, with no drift across chunks.
ALIGN_FRAME_SAMPLES = 320
ALIGN_RECEPTIVE_SAMPLES = 400


def _ctc_emission(model, wave, device: str, sample_rate: int):
    """Frame log-probabilities over the whole song, computed in chunks with a
    second of context on each side so memory stays bounded."""
    import torch

    hop = ALIGN_FRAME_SAMPLES
    chunk, ctx = int(ALIGN_CHUNK_SECONDS * sample_rate), int(ALIGN_CONTEXT_SECONDS * sample_rate)
    total = wave.shape[1]
    if total < sample_rate:
        raise RuntimeError(f"the lead vocal is {total / sample_rate:.2f} s long, too short to align lyrics to")
    parts = []
    for start in range(0, total, chunk):
        lo, hi = max(0, start - ctx), min(total, start + chunk + ctx)
        with torch.inference_mode():
            em, _ = model(wave[:, lo:hi].to(device))
        em = em[0].float().cpu()
        if em.shape[0] != (hi - lo - ALIGN_RECEPTIVE_SAMPLES) // hop + 1:
            raise RuntimeError(f"the aligner gave {em.shape[0]} frames for {hi - lo} samples, not one per {hop}")
        a = (start - lo) // hop
        parts.append(em[a:a + -(-(min(start + chunk, total) - start) // hop)])
    return torch.cat(parts)


def _align_lyric_words(lead_wav: Path, env: dict[str, str], lines: list[dict], device: str, language: str) -> tuple[list[dict], dict]:
    import torch
    from torchaudio.pipelines import MMS_FA as bundle

    samples = _decode_mono_float32(lead_wav, env, bundle.sample_rate)
    wave = torch.from_numpy(samples.copy()).unsqueeze(0)
    model = bundle.get_model(with_star=True).to(device)
    try:
        emission = _ctc_emission(model, wave, device, bundle.sample_rate)
    finally:
        del model
        _release_gpu()
    return _align_lines_to_emission(emission, ALIGN_FRAME_SAMPLES / bundle.sample_rate, lines, bundle.get_dict(), language)


def _lyric_line_words(lines: list[dict], aligned: list[dict], unaligned: dict[int, str], whisper_words: list[dict]) -> list[dict]:
    """The aligned lyric words, plus Whisper's words inside the windows of
    lines in another script, which this aligner cannot read, in time order.
    Lines left unaligned for other reasons get no words."""
    windows = []
    for li, why in unaligned.items():
        if why != "other script":
            continue
        later = [line["time"] for line in lines[li + 1:] if line["time"] > lines[li]["time"]]
        windows.append((lines[li]["time"], later[0] if later else lines[li]["time"] + ALIGN_LAST_LINE_SECONDS))
    heard = [w for w in whisper_words if any(a <= w["start"] < b for a, b in windows)]
    return sorted(aligned + heard, key=lambda w: w["start"])


def _read_lyrics_file(path: str) -> tuple[str, list[dict]]:
    """The service's lyrics hand-off: {"prompt": text for Whisper, "lines":
    [{"time": seconds on the video's clock, "text": line}]}. A file it cannot
    read or that breaks this shape is a fault to report, not a song without lyrics."""
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    prompt = data["prompt"]
    if not isinstance(prompt, str):
        raise ValueError("lyrics file: prompt must be text")
    return prompt.strip()[:1200], _checked_lyric_lines(data["lines"], "lyrics file")


def _is_number(value) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _checked_lyric_lines(lines, what: str) -> list[dict]:
    if not isinstance(lines, list):
        raise ValueError(f"{what}: lines must be a list")
    for line in lines:
        if not (isinstance(line, dict) and _is_number(line.get("time")) and isinstance(line.get("text"), str)):
            raise ValueError(f"{what}: each line needs a finite numeric time and text")
        # The service composes lyric text when it parses it (shared/lrc.js),
        # so Hangul arrives as syllables, never as loose jamo.
        if not unicodedata.is_normalized("NFC", line["text"]):
            raise ValueError(f"{what}: line text must be NFC-composed")
    if any(b["time"] < a["time"] for a, b in zip(lines, lines[1:])):
        raise ValueError(f"{what}: lines must be in time order")
    return [line for line in lines if line["text"].strip()]


def _read_retime_file(path: str) -> tuple[list[dict], list[dict], str]:
    """The service's re-time hand-off: {"lines": the lyric lines now on the
    video's clock, "heardWords": Whisper's words from the extraction,
    "language": the language Whisper heard then ("" when none)}."""
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    language = data["language"]
    if not isinstance(language, str):
        raise ValueError("re-time file: language must be text")
    heard = data["heardWords"]
    if not isinstance(heard, list) or not all(
            isinstance(w, dict) and _is_number(w.get("start")) and _is_number(w.get("end")) and isinstance(w.get("word"), str)
            for w in heard):
        raise ValueError("re-time file: heardWords must be words with a finite start, end and text")
    return _checked_lyric_lines(data["lines"], "re-time file"), heard, language


def _device_for(device_arg: str) -> str:
    import torch

    if device_arg == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("device cuda was asked for, but CUDA is not available")
    return "cuda" if device_arg == "cuda" or (device_arg == "auto" and torch.cuda.is_available()) else "cpu"


def _timed_words(lead_wav: Path, env: dict[str, str], lines: list[dict], heard_words: list[dict], device: str,
                 language: str) -> tuple[list[dict], dict | None]:
    """The song's words and how its lyric lines aligned: lyric words aligned
    to the lead vocal, Whisper's words where the aligner cannot read a line,
    and Whisper's words alone when the song has no synced lyrics."""
    if not lines:
        return heard_words, None
    aligned, unaligned = _align_lyric_words(lead_wav, env, lines, device, language)
    reasons: dict[str, int] = {}
    for reason in unaligned.values():
        reasons[reason] = reasons.get(reason, 0) + 1
    return _lyric_line_words(lines, aligned, unaligned, heard_words), {
        "lines": len(lines), "aligned": len(lines) - len(unaligned), "unaligned": reasons}


def _retime_words(lead_vocal: Path, env: dict[str, str], lines: list[dict], heard_words: list[dict], language: str,
                  device_arg: str) -> dict:
    if not lead_vocal.is_file():
        raise RuntimeError("the kept lead vocal is missing; extract the melody again")
    t0 = time.monotonic()
    words, alignment = _timed_words(lead_vocal, env, lines, heard_words, _device_for(device_arg), language)
    return {"ok": True, "words": words, **({"lyricAlignment": alignment} if alignment else {}),
            "timings": {"align": round(time.monotonic() - t0, 2)}}


def _extract_melody_notes_game(
    lead_wav: Path,
    *,
    game_repo: Path,
    game_model: Path,
    language: str,
    device: str,
) -> list[dict]:
    if not game_model.exists():
        raise RuntimeError(f"GAME checkpoint not found at {game_model}")
    repo_str = str(game_repo)
    if repo_str not in sys.path:
        sys.path.insert(0, repo_str)

    import logging
    import warnings

    warnings.filterwarnings("ignore")
    logging.getLogger("lightning.pytorch").setLevel(logging.ERROR)
    logging.getLogger("pytorch_lightning").setLevel(logging.ERROR)

    from inference.api import infer_model, load_inference_model
    from inference.callbacks import SaveCombinedFileCallback
    from inference.data import SlicedAudioFileIterableDataset
    from inference.slicer2 import Slicer
    from lib.config.schema import ValidationConfig

    collected: list[dict] = []

    class _MemoryCollector(SaveCombinedFileCallback):
        def flush(self, key, notes, logger_fn) -> None:
            for n in notes:
                dur = float(n.offset) - float(n.onset)
                pitch = float(n.pitch)
                if dur < 0.045 or pitch < 33.0 or pitch > 96.0:
                    continue
                collected.append(
                    {
                        "start": float(n.onset),
                        "end": float(n.offset),
                        "pitch": pitch,
                    }
                )

    # Silence Lightning & config formatter banners so stdout stays pure JSON.
    orig_stdout = sys.stdout
    sys.stdout = open(os.devnull, "w", encoding="utf-8")
    try:
        model, lang_map = load_inference_model(game_model)
        lang_code = language.lower().split("-")[0] if language else ""
        lang_id = int(lang_map.get(lang_code, 0)) if isinstance(lang_map, dict) else 0
        sr = model.inference_config.features.audio_sample_rate

        dataset = SlicedAudioFileIterableDataset(
            filemap={lead_wav.name: lead_wav},
            samplerate=sr,
            slicer=Slicer(
                sr=sr,
                threshold=-48.0,
                min_length=600,
                min_interval=150,
                max_sil_kept=120,
            ),
            language=lang_id,
        )
        collector = _MemoryCollector(output_dir=lead_wav.parent)

        infer_model(
            model=model,
            dataset=dataset,
            config=ValidationConfig(
                d3pm_sample_t0=0.0,
                d3pm_sample_steps=8,
                d3pm_sample_ts=None,
                boundary_decoding_threshold=0.18,
                boundary_decoding_radius=round(0.02 / model.timestep),
                note_presence_threshold=0.15,
            ),
            batch_size=8 if device == "cuda" else 2,
            num_workers=0,
            callbacks=[collector],
        )
    finally:
        sys.stdout.close()
        sys.stdout = orig_stdout

    del model
    _release_gpu()
    collected.sort(key=lambda n: (n["start"], n["end"]))
    return collected


def _extract_cqt_secondary_voices(
    vocals_wav: Path,
    lead_notes: list[dict],
    env: dict[str, str],
) -> list[dict]:
    """Detects simultaneous harmonizing vocal notes on the full Pass-1 vocal stem
    using 36-bin/octave CQT harmonic salience after notching out the lead note's
    fundamental and overtones. Catches equal-volume male/female duets cleanly
    while rejecting solo vibrato and subharmonic octave ghosts."""
    import librosa
    import numpy as np

    if not lead_notes:
        return []
    sr = 22050
    hop = 512
    bins_per_oct = 36
    fmin_midi = 36  # C2
    n_octaves = 5   # up to C7 (MIDI 96)
    n_bins = n_octaves * bins_per_oct

    samples = _decode_mono_float32(vocals_wav, env, sr)
    if samples.size < hop * 4:
        return []

    cqt_mag = np.abs(
        librosa.cqt(
            samples,
            sr=sr,
            hop_length=hop,
            fmin=float(librosa.midi_to_hz(fmin_midi)),
            n_bins=n_bins,
            bins_per_octave=bins_per_oct,
        )
    ).astype(np.float32)
    if cqt_mag.size == 0:
        return []

    n_frames = cqt_mag.shape[1]
    bins_per_semi = bins_per_oct / 12.0  # 3.0
    # Harmonic offsets in bins for h = 1..4 (0, +12, +19.02, +24 semitones)
    harm_offsets = [int(round(12.0 * math.log2(h) * bins_per_semi)) for h in (1, 2, 3, 4)]
    harm_weights = (1.0, 0.58, 0.34, 0.18)
    # Candidate vocal range: G2 (43) .. C6 (84)
    min_cand_bin = int(round((43 - fmin_midi) * bins_per_semi))
    max_cand_bin = min(n_bins - 1, int(round((84 - fmin_midi) * bins_per_semi)))

    # Harmonic intervals to notch around primary pitch p1 (fundamental + overtones 2..6)
    notch_semis = [0.0, 12.0, 19.02, 24.0, 27.86, 31.02]
    notch_radius = int(round(0.85 * bins_per_semi))

    secondary: list[dict] = []
    for note in lead_notes:
        t0 = float(note["start"])
        t1 = float(note["end"])
        dur = t1 - t0
        if dur < 0.14:
            continue
        # Trim onset/offset transients slightly for steady-state pitch analysis
        trim = min(0.03, dur * 0.15)
        f0 = max(0, int(round((t0 + trim) * sr / hop)))
        f1 = min(n_frames, int(round((t1 - trim) * sr / hop)))
        if f1 <= f0:
            f1 = min(n_frames, f0 + 1)
        spec = np.mean(cqt_mag[:, f0:f1], axis=1)

        p1 = float(note["pitch"])
        b1 = int(round((p1 - fmin_midi) * bins_per_semi))
        if not (0 <= b1 < n_bins):
            continue

        # Measure primary fundamental & 4-harmonic salience before notching
        def _salience_at(arr: np.ndarray, b_idx: int) -> float:
            s = 0.0
            for off, wt in zip(harm_offsets, harm_weights):
                bi = b_idx + off
                if 0 <= bi < n_bins:
                    v = float(arr[bi])
                    if bi > 0:
                        v += 0.25 * float(arr[bi - 1])
                    if bi + 1 < n_bins:
                        v += 0.25 * float(arr[bi + 1])
                    s += wt * (v / 1.5)
            return s

        lo1 = max(0, b1 - 2)
        hi1 = min(n_bins, b1 + 3)
        p1_fund = float(np.max(spec[lo1:hi1]))
        p1_sal = _salience_at(spec, b1)
        if p1_fund < 1e-4 or p1_sal < 1e-4:
            continue

        # Notch primary fundamental and its overtones cleanly
        masked = spec.copy()
        for semi in notch_semis:
            nb = int(round((p1 + semi - fmin_midi) * bins_per_semi))
            if 0 <= nb < n_bins:
                masked[max(0, nb - notch_radius) : min(n_bins, nb + notch_radius + 1)] = 0.0

        # Score candidate secondary vocal pitches
        best_bin = -1
        best_score = 0.0
        for b in range(min_cand_bin, max_cand_bin + 1):
            p_cand = fmin_midi + b / bins_per_semi
            diff = abs(p_cand - p1)
            if diff < 2.2 or diff > 19.5:
                continue
            fund = float(masked[b])
            if fund < p1_fund * 0.24:
                continue
            # Guard against subharmonic octave ghosting when a solo soprano sings:
            # require strong true fundamental AND 3rd harmonic (p_cand + 19.02 = p1 + 7.02)
            # before accepting an exact lower octave.
            if abs((p1 - p_cand) - 12.0) < 0.9:
                h3_bin = b + harm_offsets[2]
                h3_val = float(masked[h3_bin]) if 0 <= h3_bin < n_bins else 0.0
                if fund < p1_fund * 0.42 or h3_val < fund * 0.14:
                    continue
            # Also require at least one supporting overtone (h2 or h3) so breath noise never triggers
            h2_bin = b + harm_offsets[1]
            h3_bin = b + harm_offsets[2]
            overtone = max(
                float(masked[h2_bin]) if 0 <= h2_bin < n_bins else 0.0,
                float(masked[h3_bin]) if 0 <= h3_bin < n_bins else 0.0,
            )
            if overtone < fund * 0.12:
                continue
            sal = _salience_at(masked, b)
            if sal > best_score:
                best_score = sal
                best_bin = b

        if best_bin >= 0 and best_score >= p1_sal * 0.28:
            # Parabolic sub-bin interpolation for clean fractional MIDI pitch
            if 0 < best_bin < n_bins - 1:
                y0, y1, y2 = float(masked[best_bin - 1]), float(masked[best_bin]), float(masked[best_bin + 1])
                denom = y0 - 2.0 * y1 + y2
                delta = 0.5 * (y0 - y2) / denom if abs(denom) > 1e-9 else 0.0
                delta = max(-0.5, min(0.5, delta))
            else:
                delta = 0.0
            p2 = fmin_midi + (best_bin + delta) / bins_per_semi
            secondary.append({"start": t0, "end": t1, "pitch": round(p2, 3), "source": "cqt"})

    return secondary


def _assign_polyphonic_voices(
    lead_notes: list[dict],
    harmony_candidates: list[dict],
    *,
    min_pairs_for_polyphony: int = 4,
) -> tuple[list[dict], int]:
    """Combines primary vocal notes with extracted secondary harmony notes.
    Whenever two notes overlap simultaneously by >= 35% of the shorter note and
    differ by >= 2.0 semitones, assigns voice 1 to the higher pitch and voice 2
    to the lower pitch. Keeps solo songs cleanly single-voice (`voiceCount=1`)."""
    primary = [dict(n, voice=1) for n in lead_notes]
    if not primary or not harmony_candidates:
        return primary, 1

    # Filter out harmony candidates that duplicate an overlapping primary note (unison/vibrato)
    # or duplicate another accepted harmony candidate at the same time.
    accepted_pairs: list[tuple[int, dict]] = []
    for cand in sorted(harmony_candidates, key=lambda n: (n["start"], n["end"])):
        c0, c1, cp = float(cand["start"]), float(cand["end"]), float(cand["pitch"])
        cdur = c1 - c0
        if cdur < 0.08:
            continue
        best_idx = -1
        best_ov = 0.0
        too_close_pitch = False
        for idx, pn in enumerate(primary):
            ov = min(c1, float(pn["end"])) - max(c0, float(pn["start"]))
            if ov <= 0.0:
                continue
            pdur = float(pn["end"]) - float(pn["start"])
            if ov >= 0.30 * min(cdur, pdur):
                if abs(cp - float(pn["pitch"])) < 2.0:
                    too_close_pitch = True
                    break
                if ov > best_ov:
                    best_ov = ov
                    best_idx = idx
        if too_close_pitch or best_idx < 0:
            continue
        # Avoid stacking two harmony notes onto the same primary note
        if any(p_idx == best_idx for p_idx, _ in accepted_pairs):
            continue
        accepted_pairs.append((best_idx, {"start": c0, "end": c1, "pitch": cp, "voice": 2}))

    if len(accepted_pairs) < min_pairs_for_polyphony:
        return primary, 1

    # Assign upper pitch = voice 1, lower pitch = voice 2 for every simultaneous pair
    extras: list[dict] = []
    for p_idx, harm in accepted_pairs:
        pn = primary[p_idx]
        if harm["pitch"] > pn["pitch"]:
            pn["voice"] = 2
            harm["voice"] = 1
        else:
            pn["voice"] = 1
            harm["voice"] = 2
        extras.append(harm)

    combined = primary + extras
    combined.sort(key=lambda n: (n["start"], -n["pitch"], n["end"]))
    return combined, 2


def _estimate_tuning_semitones(notes: list[dict]) -> float:
    """Circular weighted mean of fractional semitone deviations across held vocal notes."""
    if not notes:
        return 0.0
    sin_sum = 0.0
    cos_sum = 0.0
    weight_sum = 0.0
    for n in notes:
        dur = n["end"] - n["start"]
        if dur < 0.12:
            continue
        frac = n["pitch"] - round(n["pitch"])  # [-0.5, 0.5]
        angle = frac * 2.0 * math.pi
        sin_sum += dur * math.sin(angle)
        cos_sum += dur * math.cos(angle)
        weight_sum += dur
    if weight_sum <= 0.0:
        return 0.0
    coherence = math.hypot(sin_sum, cos_sum) / weight_sum
    if coherence < 0.25:
        return 0.0
    offset = math.atan2(sin_sum, cos_sum) / (2.0 * math.pi)
    return float(max(-0.48, min(0.48, offset)))


def _detect_song_key(mix_wav: Path, env: dict[str, str], notes: list[dict], tuning_semitones: float) -> dict:
    import numpy as np

    sr = 11025
    win = 8192
    hop = sr // 2
    samples = _decode_mono_float32(mix_wav, env, sr)
    mix_chroma = np.zeros(12, dtype=np.float64)

    if samples.size >= win:
        hann = np.hanning(win).astype(np.float32)
        freqs = np.fft.rfftfreq(win, d=1.0 / sr)
        mask = (freqs >= 65.0) & (freqs <= 2100.0)
        bins = np.nonzero(mask)[0]
        midis = 69.0 + 12.0 * np.log2(freqs[bins] / 440.0) - tuning_semitones
        nearest = np.round(midis).astype(np.int64)
        pcs = np.mod(nearest, 12)
        weights = np.cos(np.pi * (midis - nearest)) ** 2

        for start in range(0, samples.size - win + 1, hop):
            seg = samples[start : start + win]
            rms = float(np.sqrt(np.mean(seg * seg)))
            if rms < 0.003:
                continue
            mag = np.abs(np.fft.rfft(seg * hann))[bins]
            frame = np.zeros(12, dtype=np.float64)
            np.add.at(frame, pcs, weights * mag)
            tot = float(frame.sum())
            if tot > 0:
                mix_chroma += frame / tot

    vocal_chroma = np.zeros(12, dtype=np.float64)
    for n in notes:
        dur = max(0.0, n["end"] - n["start"])
        pc = int(round(n["pitch"])) % 12
        vocal_chroma[pc] += dur

    if mix_chroma.sum() > 0:
        mix_chroma /= mix_chroma.sum()
    if vocal_chroma.sum() > 0:
        vocal_chroma /= vocal_chroma.sum()

    if mix_chroma.sum() > 0 and vocal_chroma.sum() > 0:
        chroma = 0.70 * mix_chroma + 0.30 * vocal_chroma
    elif vocal_chroma.sum() > 0:
        chroma = vocal_chroma
    else:
        chroma = mix_chroma

    def _corr(profile: list[float], root: int) -> float:
        p = np.asarray(profile, dtype=np.float64)
        c = np.roll(chroma, -root)
        c_z = c - c.mean()
        p_z = p - p.mean()
        denom = math.sqrt(float(np.sum(c_z * c_z) * np.sum(p_z * p_z)))
        return float(np.sum(c_z * p_z) / denom) if denom > 0 else 0.0

    scored = []
    for root in range(12):
        scored.append({"root": root, "type": "major", "score": _corr(_MAJOR_PROFILE, root)})
        scored.append({"root": root, "type": "minor", "score": _corr(_MINOR_PROFILE, root)})
    scored.sort(key=lambda x: x["score"], reverse=True)
    best = scored[0]
    rel_root = (best["root"] + 9) % 12 if best["type"] == "major" else (best["root"] + 3) % 12
    rival = next(k for k in scored[1:] if not (k["root"] == rel_root and k["type"] != best["type"]))
    return {
        "root": int(best["root"]),
        "type": str(best["type"]),
        "margin": round(float(best["score"] - rival["score"]), 4),
    }


_SHARP_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
_FLAT_NAMES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"]
_FLAT_MAJOR_ROOTS = frozenset((1, 3, 5, 6, 8, 10))
_FLAT_MINOR_ROOTS = frozenset((0, 2, 5, 7, 10))


def _chord_root_name(pc: int, key: dict) -> str:
    use_flats = (
        key.get("root") in _FLAT_MAJOR_ROOTS
        if key.get("type") == "major"
        else key.get("root") in _FLAT_MINOR_ROOTS
    )
    return (_FLAT_NAMES if use_flats else _SHARP_NAMES)[pc % 12]


# Chords (docs/benchmark.md, "A trained chord recognizer"): lv-chordia, Music
# X Lab's large-vocabulary model (MIT), on the full mix. Its "submission"
# qualities in the lead sheet's (shared/lead-sheet.js CHORD_QUALITIES, whose
# suffixes these copy; tests/score-chords.test.mjs checks them): extended
# chords by their seventh, 7sus4 as sus4.
_HARTE_QUALITIES = {
    "maj": ("major", ""),
    "min": ("minor", "m"),
    "7": ("dominant7", "7"),
    "9": ("dominant7", "7"),
    "11": ("dominant7", "7"),
    "13": ("dominant7", "7"),
    "maj7": ("major7", "maj7"),
    "maj9": ("major7", "maj7"),
    "min7": ("minor7", "m7"),
    "min9": ("minor7", "m7"),
    "sus2": ("sus2", "sus2"),
    "sus4": ("sus4", "sus4"),
    "sus4(b7)": ("sus4", "sus4"),
    "dim": ("diminished", "dim"),
    "aug": ("augmented", "aug"),
    "hdim7": ("half-diminished7", "m7b5"),
    "dim7": ("diminished7", "dim7"),
}
# Harte bass degrees ("C:maj/3" is C/E) as semitones above the root.
_HARTE_BASS_DEGREES = {"2": 2, "b3": 3, "3": 4, "5": 7, "b7": 10}
_HARTE_LABEL = re.compile(r"^([A-G])([#b]?):([^/]+)(?:/(.+))?$")
_NATURAL_PCS = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}


def _parse_harte(label: str) -> tuple[int, str, str, int | None]:
    """(root, quality, suffix, bass or None) of one of lv-chordia's labels."""
    match = _HARTE_LABEL.match(label)
    if not match or match.group(3) not in _HARTE_QUALITIES:
        raise RuntimeError(f"chord recognizer wrote a label this extractor does not read: {label!r}")
    shift = {"#": 1, "b": -1, "": 0}[match.group(2)]
    root = (_NATURAL_PCS[match.group(1)] + shift) % 12
    quality, suffix = _HARTE_QUALITIES[match.group(3)]
    bass = None
    if match.group(4) is not None:
        if match.group(4) not in _HARTE_BASS_DEGREES:
            raise RuntimeError(f"chord recognizer wrote a bass this extractor does not read: {label!r}")
        bass = (root + _HARTE_BASS_DEGREES[match.group(4)]) % 12
    return root, quality, suffix, bass


def _chords_on_beats(spans: list[dict], beats: list[float], downbeats: list[float], meter: list[int], key: dict) -> list[dict]:
    """Recognized chord spans placed on the beats between the first and last
    downbeat: each beat takes the label sounding over most of it, and a run
    of beats with one label is one chord. No chord ("N") for a bar or more
    after a chord is written N.C.; a shorter gap, or none before the first
    chord, leaves the sheet as it is."""
    beats_per_bar = meter[0] if meter else 4
    grid = [b for b in beats if downbeats[0] - 1e-3 <= b <= downbeats[-1] + 1e-3]
    runs: list[list] = []  # [label, first beat index, last beat index]
    for i, (t0, t1) in enumerate(zip(grid, grid[1:])):
        cover: dict[str, float] = {}
        for span in spans:
            overlap = min(t1, span["end_time"]) - max(t0, span["start_time"])
            if overlap > 0:
                cover[span["chord"]] = cover.get(span["chord"], 0.0) + overlap
        label = max(cover, key=cover.get) if cover else "N"
        if runs and runs[-1][0] == label:
            runs[-1][2] = i
        else:
            runs.append([label, i, i])

    downbeat_index = [min(range(len(grid)), key=lambda i: abs(grid[i] - d)) for d in downbeats]
    chords: list[dict] = []
    for label, first, last in runs:
        if label == "N" and (not chords or last - first + 1 < beats_per_bar):
            continue
        bar = max(k for k, idx in enumerate(downbeat_index) if idx <= first) + 1
        position = {
            "bar": bar,
            "beatInBar": float(first - downbeat_index[bar - 1]),
            "start": round(grid[first], 3),
            "end": round(grid[last + 1], 3),
        }
        if label == "N":
            chords.append({**position, "root": None, "quality": "no-chord", "bass": None, "symbol": "N.C."})
            continue
        root, quality, suffix, bass = _parse_harte(label)
        symbol = f"{_chord_root_name(root, key)}{suffix}"
        if bass is not None:
            symbol += f"/{_chord_root_name(bass, key)}"
        chords.append({**position, "root": root, "quality": quality, "bass": bass, "symbol": symbol})
    return chords


def _detect_chords(audio_wav: Path, beats: list[float], downbeats: list[float], meter: list[int], key: dict) -> list[dict]:
    """Chords of the full mix on the beat grid (lv-chordia; on the GPU when
    one is visible, which is only inside the gate)."""
    from lv_chordia.chord_recognition import chord_recognition

    if len(downbeats) < 2:
        return []
    spans = chord_recognition(str(audio_wav), "submission")
    _release_gpu()
    return _chords_on_beats(spans, beats, downbeats, meter, key)


def _quantize_notes_to_beats(
    notes: list[dict],
    beats: list[float],
    downbeats: list[float],
    bpm: float,
    meter: list[int],
    words: list[dict],
) -> list[dict]:
    if not notes:
        return []

    sec_per_beat = 60.0 / max(30.0, bpm)
    beats_per_bar = meter[0] if meter else 4

    def _time_to_beat(t: float) -> float:
        if len(beats) < 2:
            return t / sec_per_beat
        if t <= beats[0]:
            period = max(0.2, beats[1] - beats[0])
            return (t - beats[0]) / period
        if t >= beats[-1]:
            period = max(0.2, beats[-1] - beats[-2])
            return (len(beats) - 1) + (t - beats[-1]) / period
        lo, hi = 0, len(beats) - 1
        while lo + 1 < hi:
            mid = (lo + hi) // 2
            if beats[mid] <= t:
                lo = mid
            else:
                hi = mid
        span = max(1e-4, beats[hi] - beats[lo])
        return lo + (t - beats[lo]) / span

    # Build downbeat beat indices so bar numbers follow actual detected measures.
    downbeat_beats = [_time_to_beat(db) for db in downbeats]

    def _bar_at_beat(b: float) -> int:
        if downbeat_beats:
            bar = 0
            for db_b in downbeat_beats:
                if b >= db_b - 0.12:
                    bar += 1
                else:
                    break
            return bar
        return max(0, int(math.floor(b / max(1, beats_per_bar))))

    # Decide straight (1/4 beat) vs triplet (1/3 beat) grid for the song.
    straight_err = 0.0
    triplet_err = 0.0
    total_w = 0.0
    for n in notes:
        b = _time_to_beat(n["start"])
        w = max(0.05, n["end"] - n["start"])
        straight_err += w * abs(b - round(b * 4.0) / 4.0)
        triplet_err += w * abs(b - round(b * 3.0) / 3.0)
        total_w += w
    use_triplet = total_w > 0 and (triplet_err * 1.15 < straight_err)
    grid_step = (1.0 / 3.0) if use_triplet else 0.25

    word_starts = [w["start"] for w in words]

    def _has_word_boundary_between(t1: float, t2: float) -> bool:
        for ws in word_starts:
            if t1 - 0.03 < ws < t2 + 0.03:
                return True
        return False

    # Merge tiny accidental same-pitch splits (< 45 ms gap with no new word onset)
    # strictly within the same voice so harmonizing voice 1 / voice 2 lines stay distinct.
    merged: list[dict] = []
    last_by_voice: dict[int, dict] = {}
    for n in notes:
        v = int(n.get("voice", 1) or 1)
        prev = last_by_voice.get(v)
        if (
            prev is not None
            and abs(round(n["pitch"]) - round(prev["pitch"])) == 0
            and (n["start"] - prev["end"]) < 0.045
            and not _has_word_boundary_between(prev["end"], n["start"])
        ):
            d1 = prev["end"] - prev["start"]
            d2 = n["end"] - n["start"]
            prev["pitch"] = (prev["pitch"] * d1 + n["pitch"] * d2) / max(1e-5, d1 + d2)
            prev["end"] = n["end"]
        else:
            item = dict(n)
            item["voice"] = v
            merged.append(item)
            last_by_voice[v] = item

    has_multi_voice = any(int(n.get("voice", 1) or 1) >= 2 for n in merged)
    quantized: list[dict] = []
    for idx, n in enumerate(merged, start=1):
        b_start_raw = _time_to_beat(n["start"])
        b_end_raw = _time_to_beat(n["end"])
        b_start = round(b_start_raw / grid_step) * grid_step
        dur_raw = max(grid_step, b_end_raw - b_start_raw)
        dur_beats = max(grid_step, round(dur_raw / grid_step) * grid_step)
        dur_beats = min(6.0, dur_beats)
        is_triplet = use_triplet and abs(dur_beats * 3.0 - round(dur_beats * 3.0)) < 0.05 and abs(dur_beats * 4.0 - round(dur_beats * 4.0)) > 0.1
        v = int(n.get("voice", 1) or 1)
        quantized.append(
            {
                "id": idx,
                "start": round(float(n["start"]), 3),
                "end": round(float(n["end"]), 3),
                "pitch": round(float(n["pitch"]), 3),
                "beat": round(float(b_start), 3),
                "durBeats": round(float(dur_beats), 3),
                "bar": _bar_at_beat(b_start),
                **({"voice": v} if has_multi_voice else {}),
                **({"triplet": True} if is_triplet else {}),
            }
        )
    return quantized


def _weighted_median_midi(notes: list[dict]) -> float:
    if not notes:
        return 64.0
    pairs = sorted((float(n["pitch"]), max(0.02, float(n["end"]) - float(n["start"]))) for n in notes)
    half = sum(w for _, w in pairs) / 2.0
    acc = 0.0
    for pitch, w in pairs:
        acc += w
        if acc >= half:
            return round(pitch, 2)
    return round(pairs[-1][0], 2)


def _analysis_answer(audio_path: Path, **kwargs) -> dict:
    """_analyze_audio with stdout sent to /dev/null: this program's answer is
    the one JSON line it prints, and nothing a library prints may come first.
    Descriptor 1 itself is redirected, so native code and child processes
    are silenced too, not only Python's print."""
    sys.stdout.flush()
    real_stdout = os.dup(1)
    devnull = os.open(os.devnull, os.O_WRONLY)
    os.dup2(devnull, 1)
    os.close(devnull)
    try:
        return _analyze_audio(audio_path, **kwargs)
    finally:
        sys.stdout.flush()
        os.dup2(real_stdout, 1)
        os.close(real_stdout)


def _analyze_audio(
    audio_path: Path,
    *,
    video_id: str,
    env: dict[str, str],
    game_repo: Path,
    game_model: Path,
    separator_dir: Path,
    vocal_model: str,
    karaoke_model: str,
    whisper_model: str,
    device_arg: str,
    quality: str = "standard",
    initial_prompt: str = "",
    lyric_lines: list[dict],
    keep_stems: Path | None,
    keep_lead_vocal: Path | None,
) -> dict:
    t0 = time.monotonic()
    timings: dict[str, float] = {}
    device = _device_for(device_arg)
    duration = _probe_duration(audio_path, env)

    with tempfile.TemporaryDirectory(prefix="lyrics-score-work-") as work_str:
        work_dir = Path(work_str)
        mix_wav = _convert_wav(audio_path, work_dir / "mix.wav", env, rate=44100, channels=2)

        # 1. Isolate lead vocal + keep full Pass-1 vocal stem & backing residual for duet/harmony extraction
        _emit_stage("separate")
        ts = time.monotonic()
        stems = _separate_lead_vocal(
            mix_wav,
            work_dir,
            separator_dir,
            vocal_model=vocal_model,
            karaoke_model=karaoke_model,
            quality=quality,
        )
        lead_wav, vocals_wav, backing_wav, karaoke_errors = stems.lead, stems.vocals, stems.backing, stems.karaoke_errors
        timings["separate"] = round(time.monotonic() - ts, 2)
        if keep_stems is not None:
            # The mix and instrumental too, so eval/chord-source.py can read
            # chords from either on the same beats.
            keep_stems.mkdir(parents=True, exist_ok=True)
            name = video_id or "audio"
            shutil.copy2(mix_wav, keep_stems / f"{name}-mix.wav")
            shutil.copy2(stems.instrumental, keep_stems / f"{name}-instrumental.wav")
            shutil.copy2(lead_wav, keep_stems / f"{name}-lead.wav")
            if vocals_wav != lead_wav:
                shutil.copy2(vocals_wav, keep_stems / f"{name}-vocals.wav")
            if backing_wav is not None:
                shutil.copy2(backing_wav, keep_stems / f"{name}-backing.wav")

        # 2. Beat & downbeat tracking on full mix
        _emit_stage("beats")
        ts = time.monotonic()
        beats, downbeats, bpm, meter = _track_beats(mix_wav, device)
        timings["beats"] = round(time.monotonic() - ts, 2)

        # 3. Clean word timestamps + full transcript segments + language detection on isolated lead vocal
        _emit_stage("words")
        ts = time.monotonic()
        heard_words, segments, language, language_prob = _transcribe_lead_words(
            lead_wav,
            env,
            whisper_model=whisper_model,
            device=device,
            initial_prompt=initial_prompt,
        )
        timings["words"] = round(time.monotonic() - ts, 2)
        ts = time.monotonic()
        words, lyric_alignment = _timed_words(lead_wav, env, lyric_lines, heard_words, device, language)
        if lyric_alignment is not None:
            timings["align"] = round(time.monotonic() - ts, 2)

        # 4. Discrete singing-voice note extraction with GAME large
        _emit_stage("melody")
        ts = time.monotonic()
        lead_notes = _extract_melody_notes_game(
            lead_wav,
            game_repo=game_repo,
            game_model=game_model,
            language=language,
            device=device,
        )
        timings["melody"] = round(time.monotonic() - ts, 2)

        # 4b. Polyphonic / harmonizing second-voice extraction (backing-vocal GAME + CQT harmonic cancellation)
        _emit_stage("harmony")
        ts = time.monotonic()
        harmony_candidates: list[dict] = []
        # The second voice is an extra: a failure here keeps the lead, but is
        # reported in the result and the service log, not mistaken for "no
        # second voice".
        harmony_errors: list[str] = []
        if backing_wav is not None and backing_wav.exists():
            try:
                backing_notes = _extract_melody_notes_game(
                    backing_wav,
                    game_repo=game_repo,
                    game_model=game_model,
                    language=language,
                    device=device,
                )
                harmony_candidates.extend(backing_notes)
            except Exception as exc:
                harmony_errors.append(f"backing-vocal melody: {type(exc).__name__}: {str(exc)[:200]}")
                _release_gpu()
        try:
            cqt_harmony = _extract_cqt_secondary_voices(vocals_wav, lead_notes, env)
            harmony_candidates.extend(cqt_harmony)
        except Exception as exc:
            harmony_errors.append(f"harmonic second voice: {type(exc).__name__}: {str(exc)[:200]}")
        raw_notes, voice_count = _assign_polyphonic_voices(lead_notes, harmony_candidates)
        timings["harmony"] = round(time.monotonic() - ts, 2)

        # 5. Global tuning offset, key/scale detection, and beat quantization
        _emit_stage("quantize")
        ts = time.monotonic()
        tuning_semi = _estimate_tuning_semitones(raw_notes)
        for n in raw_notes:
            n["pitch"] -= tuning_semi
        key = _detect_song_key(mix_wav, env, raw_notes, tuning_semi)
        notes = _quantize_notes_to_beats(raw_notes, beats, downbeats, bpm, meter, words)
        median_midi = _weighted_median_midi(notes)
        timings["quantize"] = round(time.monotonic() - ts, 2)

        # 6. Chords
        _emit_stage("chords")
        ts = time.monotonic()
        chords = _detect_chords(mix_wav, beats, downbeats, meter, key)
        timings["chords"] = round(time.monotonic() - ts, 2)
        # The kept lead vocal is this run's own file (the service names it per
        # run), written last; the service adopts it with the new score.
        kept_lead_vocal = keep_lead_vocal is not None and bool(notes)
        if kept_lead_vocal:
            _keep_lead_vocal(lead_wav, keep_lead_vocal, env)
        timings["total"] = round(time.monotonic() - t0, 2)

    return {
        "ok": True,
        "version": 2,
        "quality": quality,
        "videoId": video_id,
        "duration": round(duration, 3),
        "bpm": bpm,
        "meter": meter,
        "tuningCents": round(tuning_semi * 100.0, 1),
        "key": key,
        "medianMidi": median_midi,
        "voiceCount": voice_count,
        "keptLeadVocal": kept_lead_vocal,
        # Where pass 1 heard singing: eval/hooktheory.mjs scores the melody
        # over sung sections with it.
        "singing": stems.singing,
        "language": language,
        **({"language_probability": language_prob} if language_prob is not None else {}),
        "beats": beats,
        "downbeats": downbeats,
        "chords": chords,
        "notes": notes,
        "words": words,
        "heardWords": heard_words,
        **({"lyricAlignment": lyric_alignment} if lyric_alignment is not None else {}),
        **({"harmonyErrors": harmony_errors} if harmony_errors else {}),
        **({"karaokeErrors": karaoke_errors} if karaoke_errors else {}),
        "segments": segments,
        "timings": timings,
    }


def _run_under_gpu_gate(
    worker_cmd: list[str],
    gpu_gate: dict,
    env: dict[str, str],
) -> tuple[int, str, str]:
    gate_bin = str(gpu_gate.get("command") or "gpu")
    resolved = shutil.which(gate_bin, path=env["PATH"])
    if not resolved:
        raise RuntimeError(f"GPU gate command not found: {gate_bin}")
    cmd = [
        resolved,
        "run",
        "--name",
        str(gpu_gate.get("name") or "Lyrics overlay score"),
        "--what",
        str(gpu_gate.get("what") or "Vocal separation + GAME melody"),
        "--gb",
        str(gpu_gate.get("gb", 8)),
        "--lane",
        str(gpu_gate.get("lane") or "now"),
        "--minutes",
        str(gpu_gate.get("minutes", 4)),
        "--wait",
        str(gpu_gate.get("waitMinutes", 2)),
        "--",
        *worker_cmd,
    ]

    global _ACTIVE_CHILD
    proc = subprocess.Popen(
        cmd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    _ACTIVE_CHILD = proc
    stdout_chunks: list[str] = []
    stderr_lines: list[str] = []

    def _drain_stdout() -> None:
        assert proc.stdout is not None
        try:
            stdout_chunks.append(proc.stdout.read())
        finally:
            proc.stdout.close()

    out_thread = threading.Thread(target=_drain_stdout, daemon=True)
    out_thread.start()
    try:
        assert proc.stderr is not None
        for line in proc.stderr:
            stripped = line.strip()
            if stripped.startswith("stage:"):
                print(stripped, file=sys.stderr, flush=True)
                continue
            wait_match = _GPU_WAIT_RE.search(stripped)
            if wait_match:
                _emit_stage(f"gpu-wait:{wait_match.group(1).strip()}")
            stderr_lines.append(line)
        proc.stderr.close()
        out_thread.join()
        code = proc.wait()
        return code, "".join(stdout_chunks), "".join(stderr_lines)
    finally:
        _ACTIVE_CHILD = None


def _default_game_repo() -> Path:
    return Path(__file__).resolve().parent.parent / ".venv-score" / "GAME"


def _default_game_model() -> Path:
    return Path.home() / ".cache" / "lyrics-overlay" / "models" / "game" / "large" / "GAME-1.0-large" / "model.pt"


def _default_separator_dir() -> Path:
    return Path.home() / ".cache" / "lyrics-overlay" / "models" / "audio-separator"


def _pin_device(device: str) -> None:
    """audio-separator picks CUDA by itself whenever torch sees a GPU, so "cpu"
    hides the GPU from every library before any of them loads; otherwise
    separation runs on the GPU outside the GPU gate."""
    if device == "cpu":
        os.environ["CUDA_VISIBLE_DEVICES"] = ""


def main() -> int:
    _install_signal_handlers()
    parser = argparse.ArgumentParser(description="Extract lead-vocal rough sheet music score JSON")
    parser.add_argument("--video-id", default="", help="YouTube video ID")
    parser.add_argument("--audio-file", default="", help="Existing local audio file (skips download)")
    parser.add_argument("--analyze-audio", default="", help="Internal worker: run GPU analysis directly on audio file")
    parser.add_argument("--ytarchive-url", default="", help="Optional ytarchive base URL for cached soundtrack")
    parser.add_argument("--cookies-from-browser", default="", help="Optional browser name for yt-dlp cookies")
    parser.add_argument("--max-duration", type=float, default=900.0, help="Skip videos longer than this (0 = no cap)")
    parser.add_argument("--device", default="auto", choices=("auto", "cuda", "cpu"))
    parser.add_argument("--whisper-model", default="large-v3")
    parser.add_argument("--vocal-model", default=DEFAULT_VOCAL_MODEL)
    parser.add_argument("--karaoke-model", default=DEFAULT_KARAOKE_MODEL)
    parser.add_argument("--quality", default="standard", choices=("standard", "high"), help="Separation quality tier")
    parser.add_argument("--lyrics-file", default="", help="Optional JSON from the service: {prompt: reference lyrics for Whisper, lines: [{time, text}] to align}")
    parser.add_argument("--fresh-audio", action="store_true", help="Skip cached ytarchive audio and re-download fresh audio")
    parser.add_argument("--game-repo", default=str(_default_game_repo()))
    parser.add_argument("--game-model", default=str(_default_game_model()))
    parser.add_argument("--separator-dir", default=str(_default_separator_dir()))
    parser.add_argument("--gpu-gate-json", default="", help="Optional JSON GPU gate config")
    parser.add_argument("--keep-stems", default="", help="Optional dir to keep the mix and every stem as WAV, for debugging and eval/chord-source.py")
    parser.add_argument("--keep-lead-vocal", default="", help="Where to keep the 16 kHz lead vocal (FLAC) for re-timing words")
    parser.add_argument("--retime-words", default="", help="Re-time words only: JSON {lines, heardWords} from the service; needs --lead-vocal")
    parser.add_argument("--lead-vocal", default="", help="The kept lead vocal that --retime-words aligns to")
    parser.add_argument("--search-youtube", default="", help="Search YouTube signed out; print the uploads found (song by name)")
    args = parser.parse_args()
    _pin_device(args.device)

    env = _augmented_env()
    keep_stems = Path(args.keep_stems) if args.keep_stems else None
    keep_lead_vocal = Path(args.keep_lead_vocal) if args.keep_lead_vocal else None

    if args.search_youtube:
        try:
            print(json.dumps({"ok": True, "results": _search_youtube(args.search_youtube, env)}, ensure_ascii=False), flush=True)
            return 0
        except Exception as exc:
            print(json.dumps(_error_payload(exc)), flush=True)
            return 1

    if args.retime_words:
        try:
            if not args.lead_vocal:
                raise ValueError("--retime-words needs --lead-vocal")
            lines, heard_words, language = _read_retime_file(args.retime_words)
            if args.gpu_gate_json:
                worker_cmd = [sys.executable, str(Path(__file__).resolve()), "--retime-words", args.retime_words,
                              "--lead-vocal", args.lead_vocal, "--device", args.device]
                _emit_stage("gpu-wait")
                code, stdout, stderr = _run_under_gpu_gate(worker_cmd, json.loads(args.gpu_gate_json), env)
                if code == 75:
                    print(json.dumps({"ok": False, "busy": True, "error": "GPU is busy"}), flush=True)
                    return 0
                if stdout.strip():
                    print(stdout.strip(), flush=True)
                    return 0 if code == 0 else 1
                raise RuntimeError(_last_error_line(stderr, code))
            _emit_stage("align")
            print(json.dumps(_retime_words(Path(args.lead_vocal), env, lines, heard_words, language, args.device), ensure_ascii=False), flush=True)
            return 0
        except Exception as exc:
            print(json.dumps({"ok": False, "error": str(exc)}), flush=True)
            return 1

    # The service writes this file just before starting the extractor: a file
    # it cannot read is a fault to report (inside each path's error answer),
    # not a song without lyrics.
    def lyrics() -> tuple[str, list[dict]]:
        return _read_lyrics_file(args.lyrics_file) if args.lyrics_file else ("", [])

    if args.analyze_audio:
        try:
            initial_prompt, lyric_lines = lyrics()
            result = _analysis_answer(
                Path(args.analyze_audio),
                video_id=args.video_id,
                env=env,
                game_repo=Path(args.game_repo),
                game_model=Path(args.game_model),
                separator_dir=Path(args.separator_dir),
                vocal_model=args.vocal_model,
                karaoke_model=args.karaoke_model,
                whisper_model=args.whisper_model,
                device_arg=args.device,
                quality=args.quality,
                initial_prompt=initial_prompt,
                lyric_lines=lyric_lines,
                keep_stems=keep_stems,
                keep_lead_vocal=keep_lead_vocal,
            )
            print(json.dumps(result, ensure_ascii=False), flush=True)
            return 0
        except Exception as exc:
            print(json.dumps(_error_payload(exc)), flush=True)
            return 1

    if not args.audio_file and not args.video_id:
        print(json.dumps({"ok": False, "error": "need --video-id or --audio-file"}), flush=True)
        return 1

    with tempfile.TemporaryDirectory(prefix="lyrics-score-dl-") as dl_str:
        dl_dir = Path(dl_str)
        try:
            initial_prompt, lyric_lines = lyrics()
            if args.audio_file:
                audio_path = Path(args.audio_file)
                if not audio_path.is_file():
                    raise RuntimeError(f"audio file not found: {audio_path}")
            else:
                _emit_stage("audio")
                cached_target = dl_dir / "soundtrack.mp3"
                if (not args.fresh_audio) and args.ytarchive_url and _fetch_ytarchive_audio(args.ytarchive_url, args.video_id, cached_target):
                    audio_path = cached_target
                else:
                    audio_path = _download_youtube_audio(
                        args.video_id,
                        dl_dir,
                        env,
                        cookies_from_browser=args.cookies_from_browser,
                        allow_large=args.max_duration <= 0,
                    )

            duration = _probe_duration(audio_path, env)
            if args.max_duration > 0 and duration > args.max_duration:
                mins = round(args.max_duration / 60)
                print(
                    json.dumps(
                        {
                            "ok": False,
                            "skip": True,
                            "error": f"Video is longer than {mins} minutes",
                        }
                    ),
                    flush=True,
                )
                return 0

            if args.gpu_gate_json:
                gpu_gate = json.loads(args.gpu_gate_json)
                worker_cmd = [
                    sys.executable,
                    str(Path(__file__).resolve()),
                    "--analyze-audio",
                    str(audio_path),
                    f"--video-id={args.video_id}",
                    "--device",
                    args.device,
                    "--whisper-model",
                    args.whisper_model,
                    "--vocal-model",
                    args.vocal_model,
                    "--karaoke-model",
                    args.karaoke_model,
                    "--game-repo",
                    args.game_repo,
                    "--game-model",
                    args.game_model,
                    "--separator-dir",
                    args.separator_dir,
                    "--quality",
                    args.quality,
                ]
                if args.lyrics_file:
                    worker_cmd.extend(["--lyrics-file", args.lyrics_file])
                if args.keep_stems:
                    worker_cmd.extend(["--keep-stems", args.keep_stems])
                if args.keep_lead_vocal:
                    worker_cmd.extend(["--keep-lead-vocal", args.keep_lead_vocal])
                _emit_stage("gpu-wait")
                code, stdout, stderr = _run_under_gpu_gate(worker_cmd, gpu_gate, env)
                if code == 75:
                    print(json.dumps({"ok": False, "busy": True, "error": "GPU is busy"}), flush=True)
                    return 0
                if stdout.strip():
                    print(stdout.strip(), flush=True)
                    return 0 if code == 0 else 1
                raise RuntimeError(_last_error_line(stderr, code))

            result = _analysis_answer(
                audio_path,
                video_id=args.video_id,
                env=env,
                game_repo=Path(args.game_repo),
                game_model=Path(args.game_model),
                separator_dir=Path(args.separator_dir),
                vocal_model=args.vocal_model,
                karaoke_model=args.karaoke_model,
                whisper_model=args.whisper_model,
                device_arg=args.device,
                quality=args.quality,
                initial_prompt=initial_prompt,
                lyric_lines=lyric_lines,
                keep_stems=keep_stems,
                keep_lead_vocal=keep_lead_vocal,
            )
            print(json.dumps(result, ensure_ascii=False), flush=True)
            return 0
        except Exception as exc:
            print(json.dumps(_error_payload(exc)), flush=True)
            return 1


if __name__ == "__main__":
    raise SystemExit(main())
