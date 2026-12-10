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

What the errors were (first run), and what changed:

- **Sevenths became triads**: no minor-seventh template, and a penalty on
  the dominant-seventh one.
- **Mid-bar changes were missed** (under-segmentation up to 25 %). The
  cause was not the change penalty (lowering it changed nothing): a
  melody note held across the change outweighed the decaying chord tones
  in the treble chroma.
- **Minor keys read as the major key a whole tone below** (D minor as C
  major) in loops like i–♭VII–♭VI–♭VII, where ♭VII sounds more than the
  tonic; key margins under 0.09. Not changed: the usual tie-breakers
  (first chord, last chord, bass histogram) either match this
  generator's habits (every progression starts on the tonic and loops
  without a final cadence) or cannot be checked here. It needs
  real-song labels.
- The melody is not scored here (see above).

### Chord decoding changes (2026-12-10)

`_detect_chords` in `service/generate-score.py` now decodes triads with
a **bass-chroma root vote** (55–260 Hz, weight 0.3: the bass rarely
carries a held melody note) and then adds a **seventh per chord span**
only when that pitch class reaches a share of the triad tones' energy
(0.25 for `7` on a major triad, 0.40 for `m7` on a minor one, whose own
overtones already sound its flat seventh). Major sevenths are not
detected: the fifth's overtones land on that pitch class, and the
synthetic songs could not separate them. The analysis record's chord
qualities are now `major`, `minor`, `7` and `m7`.

Developed on seeds 1–12 and checked on 24 held-out songs (seeds 13–36),
same beats, means:

| Score | Seeds 1–12 old → new | Held-out old → new |
|-------|----------------------|--------------------|
| root / majmin | 0.93 → 0.97 | 0.84 → 0.94 |
| exact | 0.86 → 0.94 | 0.74 → 0.90 |
| segmentation | 0.94 → 0.96 | 0.88 → 0.96 |
| key | 0.78 → 0.78 | 0.79 → 0.79 |

One held-out song lost 3 points (1.00 → 0.97); none lost more.
`tests/score-chords.test.mjs` runs the chord stage on rendered songs and
fails without either change (it needs `.venv-score` and says so when
skipped). These numbers come from synthetic piano audio: the thresholds
may need adjusting once real-song references exist.

A first run scored chords near 65 %: the renderer left the chord root out
of the piano voicing and put the bass under the detector's 65 Hz floor.
That was a fault of the test audio, fixed before these numbers.


### Producer results (2026-12-10)

`shared/lead-sheet-producer.js` on all 60 stored real analysis records:
every one becomes a valid L3 sheet. Melody usability, medians and songs
over the provisional limits, raw lead voice → produced melody:

| Measure | Raw | Produced | Over limit |
|---------|-----|----------|------------|
| range | 28 st | 23 st | 43 → 35 |
| octave leaps | 4.2 % | 0.9 % | 34 → 14 |
| leaps over a sixth | 7.6 % | 2.3 % | 28 → 5 |
| out of key | 16 % | 9.3 % | 39 → 28 |
| longest phrase | 9.0 s | 9.2 s | 21 → 21 |

57 songs got straight eighths, 3 eighth triplets. On the 24 held-out
synthetic songs the produced sheets score the same chords and key as the
analysis records they came from (root 0.94, exact 0.90, key 0.79).

The same run exposed an extractor fault the producer cannot fix: 5 of the
24 held-out songs have wrong bar lines (3 shifted by one to three beats,
2 read as 2/4 instead of 4/4), downbeat F 0.85 overall. 13 of the 60 real
songs are stored as 2/4, which is rare in pop and probably the same fault.
