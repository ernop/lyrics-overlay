"""The sung pitch of a kept lead stem over given spans, for eval/hooktheory-alignment.mjs.

usage: sung-pitch.py <stem.wav> '[[start, end], ...]'
Prints [{"start": s, "hop": seconds, "midi": [m or null, ...]}, ...]: pYIN's
pitch every 10 ms, null where it hears no voice. CPU only.
"""

import json
import sys

import librosa
import numpy as np

SAMPLE_RATE = 16000
HOP = 160


def main() -> None:
    stem, spans = sys.argv[1], json.loads(sys.argv[2])
    tracks = []
    for start, end in spans:
        audio, _ = librosa.load(stem, sr=SAMPLE_RATE, mono=True, offset=float(start), duration=float(end - start))
        f0, voiced, _ = librosa.pyin(audio, fmin=65.0, fmax=1100.0, sr=SAMPLE_RATE, frame_length=1024, hop_length=HOP)
        midi = [
            round(float(librosa.hz_to_midi(hz)), 2) if is_voiced and np.isfinite(hz) else None
            for hz, is_voiced in zip(f0, voiced)
        ]
        tracks.append({"start": start, "hop": HOP / SAMPLE_RATE, "midi": midi})
    print(json.dumps(tracks))


if __name__ == "__main__":
    main()
