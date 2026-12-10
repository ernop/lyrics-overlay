# Lead-sheet benchmark

Objective scores for produced lead sheets (docs/lead-sheet-schema.md).
Code: `eval/metrics.js` (pure functions), `eval/run.mjs` (corpus runner).
Tests: `tests/eval-metrics.test.mjs`, which builds made-up sheets with known
mistakes and checks that each mistake shows up only in the matching score.

## Running it

```
npm run eval -- <corpus-dir>          # summary
npm run eval -- <corpus-dir> --json   # full report
```

A corpus is a folder of case folders. Each case holds `reference.json` (a
lead sheet, the ground truth) and one or both of:

- `estimate.json`: a lead sheet the producer made;
- `analysis.json`: the extractor's raw record (`generate-score.py`,
  version 2), to measure the extractor before any reduction.

Real cases contain lyrics and say what the owner listens to, so they never
go into this public repository. Keep them under
`~/.local/state/lyrics-overlay/eval/` (the runner takes any folder).

## The timeline view

Both inputs become one view in recording seconds: downbeats, chord spans
(each chord lasts until the next), the lead melody as whole MIDI notes, and
key spans. A lead sheet maps ticks to seconds linearly inside each bar
(`barTimeline` in `shared/lead-sheet.js`); its pickup bar's start is not a
downbeat. A `song-artist` sheet has no recording times and is refused.
From an analysis record, only voice 1 counts as the melody, pitches are
rounded (no scale snapping), and a chord sounds through any silent slot up
to the next chord.

## Against a reference

| Area | Score | Rule |
|------|-------|------|
| Bars | downbeat F | match within ±70 ms (MIREX), over the reference's bars only |
| Bars | bar count ratio, median offset | estimate ÷ reference; seconds |
| Chords | root, majmin, exact | share of reference time labelled the same |
| Chords | segmentation | 1 − worse of over/under (directional Hamming) |
| Key | weighted key score | 1 same, 0.5 fifth above, 0.3 relative, 0.2 parallel (MIREX) |
| Melody | note F | onset within ±50 ms and same MIDI number |
| Melody | note F ignoring octave, onset F | same, pitch class only; onset only |
| Melody | octave error share | of pitch-class matches, how many are octaves off |

Estimated downbeats before the reference's first bar or from the end of
its last bar on (lead-in, ringing tail) are left out: the reference says
nothing about them, and the end of the last bar is not a bar start.

Chord vocabularies follow MIREX: `majmin` folds sixths and sevenths into
major or minor and leaves reference time with other qualities (diminished,
sus, power) out of that score; `exact` compares quality and bass too.
Matching is greedy one-to-one by nearest onset, exact for one-voice
melodies and bar lines.

## Without a reference (usability)

Measured on any melody, and reported for both reference and estimate:
range and core (5–95 %) range in semitones, median pitch, share of
in-phrase steps that are octave leaps (≥ 12), large leaps (> 9) or
tritones, share of notes under 0.1 s, share of notes outside the key,
longest stretch without a 0.25 s breath, and the most notes per second in
any 2 s window.

`PROVISIONAL_LIMITS` in `eval/metrics.js` flags values above a limit (range
19 semitones, octave leaps 2 %, large leaps 8 %, short notes 10 %, out of
key 10 %, phrase 12 s, 6 notes a second). They are first guesses waiting
for the owner (STATUS.md).

## Baseline (2026-12-09)

Usability of the 60 version-2 analysis records stored locally (medians;
no reference yet, so only reference-free measures):

| Measure | Median | Over limit |
|---------|--------|------------|
| range | 28 st | 43 of 60 |
| octave leaps | 4.2 % | 34 of 60 |
| large leaps | 7.6 % | 28 of 60 |
| out of key | 16 % | 39 of 60 |
| longest phrase | 9 s | 21 of 60 |

The raw extractor's melody jumps octaves and wanders out of key often;
the lead-sheet producer's reduction (octave folding, scale snapping) is
measured against these numbers.

## Synthetic corpus

Songs made up by a seeded generator, so the answer is known without anyone
labelling: `eval/synthetic.js` writes an L3 sheet (random key, 4/4 or 3/4,
76–144 BPM, common diatonic progressions with some sevenths, chord changes
per bar or half bar, a chord-tone melody, a left-hand voicing per chord)
and renders it to audio: kick, snare and hi-hat on the beat grid, bass on
each chord's root, piano comping on every beat, and a bright vibrato tone
for the melody.

```
node eval/make-synthetic.mjs <dir> --count 12      # reference.json + audio.wav per seed
node eval/extract-corpus.mjs <dir> --device cpu    # analysis.json per case
npm run eval -- <dir>
```

`extract-corpus.mjs` runs `overseer pause-check` before each case and
stops when paused. `--device cuda` goes through the GPU gate in the
`backfill` lane; `--device cpu` hides the GPU from the extractor entirely
(audio-separator otherwise picks CUDA by itself). Whisper defaults to
`small` there: words do not affect the scores. On the GPU a 30 s song
takes about 12 s; on the CPU over 4 minutes, so CPU runs are only for when
the GPU is unavailable.

What it can and cannot score: bars and chords are real tests of the
extractor on clean, steady audio. The melody is not: the vocal separator
removes a synthetic lead (it is not a voice), so note scores read 0 and
only say that. Synthetic audio is easier than recordings, so these
numbers are an upper bound for bars and chords.

### Synthetic results (2026-12-10)

12 songs (seeds 1–12, 16 bars each), extractor on the GPU, means:

| Score | Mean |
|-------|------|
| downbeat F | 100 % |
| chord root / majmin | 93 % |
| chord exact | 86 % |
| chord segmentation | 94 % (under 6 %) |
| key | 0.78 (9 same, 1 relative, 2 other) |

What the errors are, for the chord-extraction work:

- **Sevenths become triads.** The detector has no minor-seventh template,
  and its dominant-seventh template carries a penalty, so `m7` reads as
  `m` and most `7` chords as major.
- **Mid-bar changes are missed** (under-segmentation up to 25 % on
  songs with half-bar changes): the change penalty inside a bar is
  higher than on a bar line.
- **Minor keys read as the major key a whole tone below** (D minor as C
  major) in progressions that lean on the flat-seventh chord, with small
  key margins (under 0.09).
- The melody is not scored here (see above).

A first run scored chords near 65 %: the renderer left the chord root out
of the piano voicing and put the bass under the detector's 65 Hz floor.
That was a fault of the test audio, fixed before these numbers.

