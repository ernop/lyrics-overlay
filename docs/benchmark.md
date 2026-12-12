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

`SINGABILITY_LIMITS` in `eval/metrics.js` flags values above a limit (range
19 semitones, octave leaps 2 %, large leaps 8 %, short notes 10 %, out of
key 10 %, phrase 12 s, 6 notes a second), confirmed by the owner
(docs/product.md, "Singability limits and the singer's range").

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
for the melody. Seeds from 101 also mark beat 1 the way recordings do (see
"Downbeat cues" below); seeds 1–100 are unchanged, and
`tests/eval-synthetic.test.mjs` pins three of them byte for byte.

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

(The chroma decoder described here was replaced on 2026-12-12 by a
trained recognizer; see "A trained chord recognizer".)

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
over the limits, raw lead voice → produced melody (re-run
after note lengths came from seconds and the grid from both voices):

| Measure | Raw | Produced | Over limit |
|---------|-----|----------|------------|
| range | 28 st | 23 st | 43 → 35 |
| octave leaps | 4.2 % | 1.0 % | 34 → 15 |
| leaps over a sixth | 7.6 % | 2.3 % | 28 → 5 |
| out of key | 16 % | 9.3 % | 39 → 28 |
| longest phrase | 9.0 s | 9.1 s | 21 → 23 |

57 songs got straight eighths, 3 eighth triplets. On the 24 held-out
synthetic songs the produced sheets score the same chords and key as the
analysis records they came from (root 0.94, exact 0.90, key 0.79).

The same run showed wrong bar lines in 5 of the 24 held-out songs (3
shifted by two beats, 2 read as 2/4 instead of 4/4), downbeat F 0.85
overall; 13 of the 60 real songs are stored as 2/4. See "Bar lines" below.

### Bar lines (2026-12-10)

Bar phase and the 2/4-or-4/4 choice now come from Beat This!'s framewise
downbeat logits (the mean at each candidate phase) rather than from
counting its picked downbeat peaks; a two-beat reading becomes 4/4 only
when one half of each pair leads by a mean logit of 2.0 or more
(docs/product.md, "4/4 over 2/4"). Measured on cached CPU tracker output
for all 36 synthetic songs (the beat stage alone; chords unchanged):

| Bar lines | Before | After |
|-----------|--------|-------|
| downbeat F, 36 songs | 0.898 | 0.907 |
| 4/4 read as 2/4 | 2 | 1 |
| two beats off | 3 | 3 |

The remaining four are limits of the synthetic audio, not decisions the
extractor can make better from it. Its drums play the same kick on beats
1 and 3 with snare on 2 and 4, and in those songs the chords change every
half bar (or more often on beat 3 than on beat 1), so nothing audible
marks beat 1. Beat This! is confidently two beats off on two of them
(mean downbeat logit +9 to +11 on beat 3 against -5 to -8 on beat 1), and on the
2/4 one both halves score alike (2.4 against 2.7), so 2/4 stays and its
bar lines still include the true ones. Measuring bar phase needs real
songs with labelled bar lines, or synthetic audio that marks beat 1 the
way recordings do; "Downbeat cues" below adds that.

The 13 real 2/4 songs cannot be re-tracked (their audio is not kept). In
11 of them the chord changes split about evenly between alternate bars
(52-63 % on the busier side, the same as 4/4 songs' 55 %), so chord
changes would not choose the 4/4 phase for them either; only Beat This!'s
own downbeat strength can, which is what the rule above uses. After all
stored songs were extracted again (2026-12-10), 10 of 65 are 2/4.

### Downbeat cues (2026-12-10)

Seeds 101 and up add what marks beat 1 in recordings: chord changes mostly
on beat 1 (a 4/4 song with half-bar changes changes on beat 3 only in every
second bar: 559 changes on beat 1 against 87 elsewhere over seeds 101–136,
533 against 228 over seeds 1–36), a crash cymbal on the first beat of each
four-bar phrase, and in 4/4 a second kick on the "and" of 3. To tell the
sheets from the drums apart, the same 36 sheets were also rendered with the
old drums (`renderSong(sheet, seed, {downbeatCues: false})`): the crash
draws its own noise, so the two renderings are the same samples wherever
no cue sounds (a test checks this). Extractor on the GPU, means:

| Score | 1–36 | 101–136, old drums | 101–136, cues |
|-------|------|--------------------|---------------|
| downbeat F | 0.907 | 0.968 | 0.951 |
| 4/4 songs with wrong bar lines | 4 of 34 | 0 of 24 | 0 of 24 |
| 3/4 songs with wrong bar lines | 0 of 2 | 2 of 12 | 3 of 12 |
| chord root / exact | 0.95 / 0.91 | 0.94 / 0.90 | 0.93 / 0.89 |
| key | 0.79 | 0.57 | 0.57 |

- **Chords on beat 1 are what places 4/4 bar lines.** With them every 4/4
  song is right with or without the drum cues, so the extractor's bar phase
  is sound wherever the harmony marks beat 1, as it does in most songs; the
  four failures in seeds 1–36 were songs whose chords change as often on
  beat 3. The crash and the kick add nothing here, and the crash costs
  about a point of chord score (its noise reaches the chroma).
- **3/4 at about 110 BPM loses the beat.** Seeds 122 and 127 fail with
  either kit, and 135 only with the crash (in 3/4 the crash is the only
  cue). These are not wrong-phase readings: their bar lines are 1.5 to 4.5
  beats apart (127 reads 107 BPM for 110 with either kit); seeds 1–36 have
  only two 3/4 songs, so this went unseen. Fixed; see "Beat run" below.
- **Key** is the same with either kit. All 18 misses but one are minor
  keys (17 of 23), read as the relative major (7) or the major a whole
  tone below (10), the confusion described under "Synthetic results";
  this seed range has 23 minor keys where seeds 1–36 have 13.
  Major keys: 12 of 13 right.

### Beat run (2026-12-10)

The 3/4 failures above came from the beat list, not the bar phase. Beat
This! marks every beat of those songs and, in some bars, the "and" of
beats 1 and 3 as well, so the median gap is half a beat. The extractor
then halved the tempo by taking every second beat of the list; with
off-beats in only some bars, that list stepped from the beats onto the
off-beats and back, and every bar line after a step moved by half a beat.
Stored real songs show the same steps: in 30 of 65, the beat list has
four or more gaps of half or one and a half beats (2393 of 27803 gaps):
whole sections the tracker heard in eighths, and the half-beat steps the
alternate-beat halving made.

`_regular_beats` now chooses one run of beats about a period apart by
dynamic programming (the beat-tracking form of Ellis, 2007):

- Each beat has a local period: the median gap within 4 s, counting only
  gaps from a quarter of the song's period to four times it (closer marks
  are double detections, longer gaps breaks). Where doubling, halving,
  tripling or quartering it comes within 1.3 of the song's period, the
  tracker was marking a subdivision or every second beat there, and the
  folded period is used; otherwise the median stands, so a song that
  drifts, or a section 1.3 to 1.5 times faster or slower, keeps its own
  beats. A section 1.6 times slower or more cannot be told from the
  tracker marking half beats in a slightly slower one, and reads as
  that: its beats are doubled.
- A gap costs 8 times the squared log of its ratio to a whole number of
  periods (of either beat it joins), plus 0.3 per skipped beat, and is
  never under 0.6 of a period, so a step onto an off-beat is never taken;
  at equal weights a denser run (sixteenths, swung off-beats) scores
  below the beat. A beat the tracker also heard as a downbeat weighs more.
- After a break (2.5 periods with no beat) the run goes on; skipped beats
  are filled in evenly, as many as the gap holds, so the bars after a
  break or a half-time passage keep count. Where the tempo before and
  after a break both fit the gap, the beats keep the tempo before it. A
  held beat (up to 1.65 periods) is not split.
- The run starts at the first beat and ends at the last, unless that
  beat is a mark closer than 0.6 of a period to its neighbour.

The song's tempo is now read from the middle gap itself: numpy's median
averages the two middle gaps, which on a list of beats and off-beats can
fall between them (148 BPM for 111). A tempo faster than 154 BPM is the
tracker marking subdivisions; it was halved until in range, which read
eighth triplets at 120 as 90. Now the gap is multiplied by 2, 3, 4, 6, 8
... into 62-154 BPM, and the multiple that divides the bar (the middle gap
between raw downbeats) into 4, then 3, then 2 beats is the beat; twelve
marks a bar read as 4/4 rather than 3/4 in sixteenths, six as 3/4 in
eighths rather than 2/4 in triplets.

Beat This! run once on each file and its output kept, old and new grid
on the same output. "Uneven" counts gaps of half or one and a half times
the median of the eight gaps around them, so a song that drifts does not
count:

| Set | Old | New |
|-----|-----|-----|
| synthetic 3/4 (24), downbeat F | 0.858 (6 wrong) | 1.000 |
| synthetic 4/4 (48), downbeat F | 1.000 | 1.000 |
| real (65), uneven gaps | 978 | 112 |
| real songs with 4 or more | 30 | 9 |

The bar lines of 39 real songs change (more than 5 % of them move), one
changes meter (4/4 to 2/4), and six change tempo by more than 3 %. Fewer
uneven gaps show a steadier beat, not the right one: a half-beat step is
always wrong, but a tempo read at the wrong multiple is steady too. Most
of the nine songs still uneven are ones where the tracker itself is
unsure: raw marks a sixth or a third of a beat apart, switching between
triplets and eighths, downbeats every half beat. There are no real-song
labels to say how many of the 39 are now right. The tests in
`tests/beat-grid.test.mjs` fail without the change (off-beat passages,
double time with a missing eighth, the median, sixteenths, eighth
triplets, a held beat inside or at either end, a break, a break before a
slower section, double detections in a quiet passage), and guard a song
that slows by 40 %, a section 1.4 times slower, a half-time passage and
a beat heard early.

Still open after three audits (Codex, events 105, 106, 111), each a case
the tracker's marks cannot settle on their own:

- **Marks finer than the beat throughout.** Twelve marks a bar are 4/4
  in triplets or 3/4 in sixteenths; sixteenth marks in 6/8 read as 4/4.
  The rule above prefers four beats a bar, and with no usable raw
  downbeats falls back to halving. On the cached output no stored or
  synthetic song is affected: all ten files with marks faster than 154
  BPM get the same tempo from this rule as from halving.
- **How many beats a gap holds where the tempo changes.** A 3.5 s gap
  between periods of 0.5 and 0.7 s holds seven beats at the earlier
  tempo or five at the later; the earlier wins. On real songs, 65 of 782
  fills of two or more beats (in 13 songs) would get another count from
  the later tempo. A wrong count moves every later bar line, because the
  bar phase is chosen once for the whole song; choosing it again after
  such a gap, from the downbeat evidence there, would bound the damage,
  but needs bars of more than one length in the record, the producer
  and the engraver.

No real song has labelled beats, so neither can be measured here; the
owner's ear check of six songs (the meter change and the tempo changes
above) comes first.

### Lyric placement (2026-12-10)

41 real songs with synced lyrics (90.4 % of lyric words heard by
Whisper), through the producer with their lyric lines; counts only.
"Stacked" is a lyric entry holding more than one word (all 41 songs).
Each word without a note of its own was classified by what the record
shows at its time, on the songs whose lyric entries map back to their
words one to one (33 songs and 7,090 words before, 35 and 7,319 after).

| Words without a note | Before | After |
|----------------------|--------|-------|
| onset near, a neighbour took it | 866 | 358 |
| inside a held note | 582 | 122 |
| line not heard, too few free notes | 301 | 319 |
| nearest onset 0.3-1.0 s away | 168 | 167 |
| producer dropped the onset, or no voice | 41 | 32 |
| all, share of words | 27.6 % | 13.6 % |
| lyric entries stacked | 26.6 % | 12.2 % |
| melody notes with a lyric | 61.5 % | 66.8 % |

Whisper's word starts sit close to note starts (nearest kept onset minus
word start: median -0.02 s, 80 % within +-0.28 s), so timing was not the
main cause. Two changes: words are matched to note starts by the
in-order matching that places the most words (nearest-first left a word
without a note whenever the word before it took the note after it:
27.6 % -> 25.2 % alone), then a heard word inside a held note splits
that note (to 13.6 %). Splitting adds notes (median 204 -> 228 per song)
without making the melody denser to sing: on 60 real records the
densest-second, longest-phrase and range scores are unchanged and the
octave-leap and out-of-key flags drop (15 -> 13, 28 -> 26).

What is left: words of lines Whisper did not hear, words whose nearest
note start is 0.3-1.0 s away, and syllables faster than the eighth grid,
which share a note.

`node eval/lyric-placement.mjs --state <the service's stateDir>` prints
these counts (and nothing of the lyrics) for every analysed song with a
synced lyric set, so a change can be measured before and after.

#### Why lyric words go unheard (2026-12-10)

`alignDisplayWordsToAudio` matches each lyric line's words to the vocal's
Whisper words (within 1.5 s of the line, similarity 0.62 or more). On the
41 songs it matches 87.1 % of 8,682 lyric words; 112 of 1,386 lines get
no match at all. The misses, by what Whisper heard around the word:

| Unmatched lyric words | Words | Share |
|-----------------------|-------|-------|
| Whisper heard other words there | 372 | 33.1 % |
| whole line: Whisper heard other words | 241 | 21.4 % |
| whole line: Whisper heard nothing | 160 | 14.2 % |
| heard differently (similarity 0.40-0.62) | 155 | 13.8 % |
| a 1-2 letter word Whisper dropped | 147 | 13.1 % |
| split, joined, digits or out of order | 49 | 4.4 % |

The alignment is not what loses them: Whisper's transcription is. A
looser match recovers little and wrongly: a similarity floor of 0.5
matches 98 more words (unmatched 12.9 % -> 11.8 %), but 35 of them land
more than 0.5 s outside their own line, so it stays at 0.62. Whisper
gets the known lyrics only as its first window's prompt
(`initial_prompt` with `condition_on_previous_text` off), so it
transcribes the rest of the song blind. The words are known; what is
missing is their times. Forced alignment of the lyric text against the
isolated vocal (a CTC aligner, `torchaudio.functional.forced_align`,
installed with the extractor) gives every lyric word a time instead of
hoping Whisper hears it.

#### Forced alignment (2026-12-10)

The extractor now times synced lyric words with `MMS_FA` (docs/product.md,
"Lyric words are timed by forced alignment"). Measured on the 41 songs
with a chosen synced lyric set, each extracted afresh (Whisper words) and
its words then aligned by the extractor's own `_align_lyric_words`. Of
1,386 lines, 1,361 were aligned (one song is Chinese, read in pinyin:
"Other scripts" below); 25 had too short a window (below):

| Measure | Whisper | Aligned |
|---------|---------|---------|
| Lyric words with a time from the vocal | 82.6 % | 99.2 % |
| Words on a note of their own (35 songs) | 85.8 % | 90.0 % |
| Lyric entries holding more than one word | 12.7 % | 9.3 % |
| Melody notes with a lyric | 66.9 % | 68.9 % |

With no labelled word times, two checks that use neither method's output:

- Where a line starts after at least 150 ms of quiet, the lead vocal's
  loudness rise (-30 dB of the song's peak) marks the first word's start.
  Aligned starts land within 0.2 s of it for 71 % of 526 such words,
  Whisper's for 9 %: Whisper starts a line a median 0.63 s early. The
  aligned start is the closer one for 418 words, Whisper's for 104.
- A sung word starts a note: aligned starts lie within 0.15 s of a GAME
  note start for 79.2 % of the 7,156 words both methods time, Whisper's
  for 67.6 %. Aligned starts shifted by 0.3 s score 56-57 %, so the check
  is above chance.

Inside a line there is no quiet to mark a start. There the onset nearest
the midpoint of the two times (librosa spectral flux) sides with the
aligned start for 3,146 words and with Whisper's for 1,965; Whisper runs
a median 0.18 s before that onset, the aligner 0.10 s after it. The two
timings put a word on the same note only a third of the time, so this
changes most lyric placements on the sheet.

Windows. Aligning the whole song in one pass instead of line by line put
27-52 % of a song's words outside their own line on three of four songs,
so each line gets its own window. A window never starts before the
previous line's last word, so no stretch of audio is timed twice (an
audit found that a repeated line could otherwise take its predecessor's
words). That leaves 25 lines with too short a window; they are lines
Whisper did not hear either (the words both methods time are the same
7,156 with or without the rule), and allowing the overlap scored the
same or within 3 points on every measure above.

Line ends. The star token costs nothing on any frame (its log-probability
is 0), so it can take any sound at a line's edges. A line's last word,
when sung unclearly, was often placed on the next line's opening sound;
the next line, which must start after it, then started late. Of the
line-first words more than 0.2 s after the loudness onset, the previous
line's last word ran past that onset for 89 of 152. Each line is now
aligned with the next line's first word after it, which is then dropped.
With the onset searched from the line time and Whisper's start (so the
reference is the same for both), line-first words within 0.2 s of it
went from 58 % to 63 % of 433, and late ones from 152 to 122; no measure
above got worse. Aligning the whole next line instead let words drift
into it (lyric words matched fell to 98.1 %). A cost on the star changed
nothing: the blank, near free on most frames, fills the same gaps.

What keeps an aligned word off a note of its own (728 of 7,253 words):
crowding faster than the grid or the melody (399), crowding with a free
note start within 1 s (123), a held note (72), the nearest note start
0.3-1.0 s away (65), a note start the producer dropped (28), a line with
fewer free notes than words (28). Words of lines Whisper did not hear
were the largest cause before (375).

The confidence (`score`, mean letter probability) does not separate good
from bad times: words under 0.25 sit near a note start as often as the
rest on three of four songs, so nothing is dropped by it.

#### Word-to-note window (2026-12-10)

The producer lets a word take a note starting from 0.45 s before it to
0.3 s after it, set when words came from Whisper, which starts them
early. Aligned starts sit close to note starts: of 8,190 aligned words,
the nearest note start lies within 0.1 s for 59 % (half that by chance),
centred 0-50 ms after the word. Swept over 30 windows (0.1-0.6 s before,
0.1-0.45 s after), the share of line-first words on the note nearest the
loudness onset stays at 78-80 % of the words placed; narrower windows
only place fewer words, and a word without a note is stacked onto the
one before. The window stays. Of the line-first words on the wrong note,
75 of 79 were aligned more than 0.2 s late, which the line-end change
above addresses; 3 came from the matching.

#### Other scripts (2026-12-10)

Lines in Japanese, Chinese, Korean, Cyrillic and Greek are now
romanized for the aligner (docs/architecture.md, "Lyric words on the
vocal") instead of keeping Whisper's words. Each CJK character is a
display word, so "near a note start" is counted per character.

- Chinese (the one such song in the 41): 100 % of 308 characters timed
  (Whisper 93 %); on the 287 both time, 64.8 % start within 0.15 s of a
  note start, Whisper's 56.8 %. Line-first characters land a median
  0.38 s after the loudness rise, but GAME starts a note at the aligned
  start for 12 of 20 lines (and at both for 3) and never only at the
  loudness rise: the rise is unvoiced (a breath), and the model hears no
  letters there. The loudness check above does not fit this singer.
- Japanese, three songs extracted afresh: 97-100 % of characters timed
  (Whisper 45-85 %). On the characters both time, near a note start:
  80.1 % against Whisper's 77.3 %, 73.5 % against 63.0 %, and 68.0 %
  against 70.6 % on a song whose notes are so dense that starts shifted
  0.3 s score 62-65 %. On the other two, shifted starts score 54-65 %.

### Harmony parts (2026-12-10)

`node eval/harmony.mjs` asks the running service for every stored song's
L2 sheet and writes harmony parts for it (`shared/harmony.js`;
docs/lead-sheet-schema.md, "Harmony parts") in three layouts of voices
set around the song's median melody note m: two below (m-12 to m+1, m-19
to m-5), one above and one below (m to m+12, m-12 to m), and three below
(m-10 to m+2, m-15 to m-3, m-24 to m-9). Counts only. 65 songs, 14,735
melody notes; percentages are of part notes, "off the chord" of part
notes on a beat under a chord.

| Layout | Rests | Repeated | Leaps over 4 | Off the chord |
|--------|-------|----------|--------------|---------------|
| two below | 1.9 % | 53 % | 2.4 % | 0.5 % |
| one above, one below | 2.8 % | 49 % | 4.0 % | 1.5 % |
| three below | 2.2 % | 57 % | 1.6 % | 1.0 % |

No parallel fifths or octaves in any layout (cost 6 each; at 2.5 one
song in a thousand moves had them). Leaps over a fifth: 0.0-0.2 %. The
slowest song takes 1.6 s with three parts (0.45 s when the voicings kept
per note were ranked by their own cost rather than the path's; on these
65 songs both give the same path). Rests fall where the melody
leaves the window its parts were set around.

The parts repeat a note about half the time, against 20 % for the
melody: they hold chord tones and move when the chord does, as inner
voices of a hymn do. Backing vocals in popular songs often move with the
melody instead, a third or sixth away. Which of the two a singer wants is
the owner's call; these counts say the parts are singable and follow
the rules, not that they sound good.

### Chords from the instrumental (2026-12-11)

The question: do the singers' notes, read as chord tones in the full mix,
cause the false sevenths (73 % of stored songs' chords are `7` or `m7`)?
Pass 1 of the vocal split computes the instrumental (the mix minus its
vocals) and used to drop it; it is now written, and kept with
`--keep-stems`. `node eval/chord-source.mjs <corpus>` reads each case's
chords from the mix and from the instrumental on the case's own beats,
so only the audio differs.

```
node eval/extract-corpus.mjs <dir> --device cuda --keep-stems
node eval/chord-source.mjs <dir>
```

A case may now name a YouTube video in `source.json` (`{"videoId": ...}`)
instead of holding `audio.wav`; the extractor downloads it signed out, as
the service does. Real cases hold listening history: keep them outside
the repository, under names that are not the song's.

| Corpus | Source | 7 or m7 | Chords a bar | root / majmin / exact |
|--------|--------|---------|--------------|-----------------------|
| synthetic 1–36 | mix | 14 % | 1.26 | 95 / 95 / 91 |
| synthetic 1–36 | instrumental | 14 % | 1.26 | 95 / 95 / 91 |
| 12 real songs | mix | 74 % | 0.81 | no reference |
| 12 real songs | instrumental | 71 % (11 songs) | 0.54 | no reference |

The real songs are a random 12 of the 45 stored songs 2 to 6 minutes
long with a sung melody, re-extracted for this (whisper `small`). Shares
are means of each song's share; one song's instrumental gave no chords.

- **The singers are not the cause of the sevenths.** The share hardly
  moves without them. The seventh test is the likelier cause: it was
  tuned on synthetic piano, and in recordings the overtones of plain
  triad tones land on the seventh (the minor third's third harmonic is
  the minor seventh to 2 cents; the root's seventh harmonic is 31 cents
  under the flat seventh, inside the chroma's half-semitone bin).
- **On synthetic songs nothing changes**, because the separator does not
  take the synthetic lead for a voice: the instrumental is the mix.
- **On real songs the two readings differ a lot**: the same root only
  57 % of the time (by song from 10 % to 100 %, and 0 % for the song whose
  instrumental is silent), and fewer chord changes.
  Which is right cannot be told without reference chords.
- **The instrumental alone loses chords** where the separator puts the
  backing in the vocals: one song's instrumental is silent throughout
  (RMS 0.0001; no chords at all), another's is silent in 66 % of its
  chord slots, so those slots get no chord.

Decision: the extractor keeps reading chords from the mix. Real-song
references (HookTheory sections aligned to YouTube) are the next step;
they decide the seventh test's thresholds and whether the instrumental,
or a mix with the vocals turned down, reads chords better.
`eval/chord-source.mjs` scores both sources against a case's
`reference.json` when it has one.

## HookTheory sections (2026-12-12)

Real-song references: the HookTheory annotations released with Sheet
Sage (Donahue, Thickstun and Liang, "Melody transcription via generative
pre-training", ISMIR 2022; github.com/chrisdonahue/sheetsage). They hold
the melody, chords, key and meter of song sections written by HookTheory
users, with the beats aligned to a YouTube recording (refined by the
authors), and no audio. Licence: CC BY-NC-SA 3.0, so they serve local,
non-commercial evaluation only. The dataset, the downloaded audio and the
case folders stay under `build/eval/hooktheory/` (ignored by git) and are
never committed; only aggregate scores go into this file.

```
node eval/hooktheory.mjs sample build/eval/hooktheory/Hooktheory.json.gz build/eval/hooktheory/<corpus> --sections 100 --seed N
node eval/extract-corpus.mjs build/eval/hooktheory/<corpus> --device cuda --keep-stems=mix,instrumental,lead --keep-going
node eval/hooktheory.mjs score build/eval/hooktheory/<corpus> [--json]
node eval/hooktheory-alignment.mjs build/eval/hooktheory/<corpus>
```

- **Sample:** sections of the `TEST` split (Sheet Sage's split, by
  artist) with audio, melody, chords and refined beats, and without tempo,
  key, meter or swing changes, from recordings up to 7 minutes. Recordings
  in a seeded random order, up to three sections each. A case folder per
  recording (`ht-001`, ...) holds `source.json` (the video) and
  `sections.json` (its sections' annotations).
- **Extract:** the whole recording, as the service would, downloaded
  signed out. Downloads start at least 20 s apart. A video that cannot be
  had (the extractor's error code `video-unavailable`: removed, private,
  blocked, or not available here) is recorded in the case's
  `extract-error.json`, not tried again, and counted as left out; any
  other failure stops the run. A recording whose length differs from the
  annotation's by more than 1 s is left out too: the beats were aligned
  to other audio.
- **Melody:** Sheet Sage's measure, for comparison with published
  results: a note counts when its onset is within 50 ms of a reference
  note's and its pitch is the same after the one octave shift of the
  reference that scores best (the annotations' octave is relative), as F1
  per section, averaged. Only the extractor's voice 1 is scored. A
  section owns the notes starting inside it; a note starting up to 50 ms
  outside counts only when it matches, so the next section's first note
  is not a wrong note here. HookTheory's melody is sometimes an
  instrument's (an intro, a hook), which the extractor never writes, so
  the melody is also reported over the sections pass 1 heard singing in
  for at least half their time (the record's `singing` spans, which hold
  only sung frames; a record without them is refused), with F1 at 100 ms and 200 ms too, and a
  breakdown at 100 ms (`melodyBreakdown`): each reference note is hit,
  given another pitch at its onset, held over (an earlier estimated note
  still sounds), or unsung; each estimated note is matched, splits a
  reference note, or falls in a rest.
- **Chords:** over the reference's chord time, pooled over all sections,
  each written chord over its own span (time between chords has none):
  the root; the root and the major or minor triad (a reference seventh,
  ninth or added note counts as its triad; other chords, such as sus,
  diminished and power chords, are left out); those and the kind of
  seventh (a `7` against a `maj7` is wrong); the share of plain-triad
  time written as a `7`, `m7` or `maj7` (false sevenths); and the share of
  seventh time written with any seventh. Chords a bar counts chord
  changes. `--chords FILE` scores another recognizer's chords, each
  case's FILE holding `[{start_time, end_time, chord}]` with Harte labels
  (`A:min7`, `D:maj/3`, `N`).
- **Also:** downbeat F (±70 ms) and the MIREX key score, per section.

`eval/chord-sevenths.mjs` set the seventh test on the same cases, on CPU
(removed with the test, see below; in git at dd4c7d1). It read each
case's chords again as the extractor did, but recorded each chord span's
ratios (the energy of the pitch class a flat or a major seventh above the
root, over the triad tones' mean) instead of deciding, and scored every
pair of thresholds for `7` and `m7` on those spans, checking that today's
thresholds gave back `analysis.json`'s chords. It printed today's
thresholds, never writing a seventh, and the best pair, and checked the
pair chosen on one half of the cases on the other half.

### HookTheory results (2026-12-12)

100 `TEST` sections from 65 recordings (seed 20261212). 68 sections from
46 recordings were scored. Left out: 15 recordings whose video is gone
(removed, private, blocked or not available here), 3 whose length differs
from the annotation's, and one game soundtrack with no singing, where the
extractor fails (both karaoke models return a silent lead). (Since the
same day the extractor skips it as having no singing, with one more
recording; "No singing" below gives the scores on the 67 sections left.)

| Measure | Result |
|---------|--------|
| Chord root right | 63 % |
| Root and triad right | 59 % |
| Root, triad and seventh right | 16 % |
| Reference sevenths | 16 % of triad time |
| Written sevenths | 83 % of chord time |
| Plain triads written as sevenths | 81 % |
| Chords a bar, reference / written | 1.08 / 0.76 |
| Melody F1, all sections | 27 % |
| Melody F1, sections with sung notes (58) | 31 % |
| Downbeat F / key score | 77 % / 63 % |

Scored again after three corrections to the scorer (each chord over its
own span rather than to the next chord, the kind of seventh compared, a
section's boundary notes): only "with the seventh" moved, from 17 %.

For the melody, Sheet Sage's paper reports 0.51 to 0.62 F1 on this test
set for its own models (trained on HookTheory, placing notes on the
annotation's beats), and 0.34 on RWC songs for a separate-the-vocals-then-
transcribe pipeline like ours. HookTheory's melody is sometimes an
instrument (intros, game music); the extractor writes only singing.

**Sevenths** (`node eval/chord-sevenths.mjs`):

| Thresholds (7, m7) | Right with the seventh | Triads as sevenths | Sevenths found |
|--------------------|------------------------|--------------------|----------------|
| today (0.25, 0.40) | 17 % | 81 % | 89 % |
| never a seventh | 52 % | 0 % | 0 % |
| best (0.95, 1.3) | 52 % | 0 % | 0 % |

The best pair writes no sevenths at all: the ratio of the seventh's
chroma to the triad's does not tell a seventh chord from a plain triad
in recordings. Chosen on either half of the recordings, the best pair
scores 51 % on the other half, against 16 % and 19 % with today's.
Decision (the chord plan left this to these numbers): the extractor
stops writing sevenths; chords are major or minor triads. The seventh
test and its sweep tool are removed. (Superseded the same day: the
trained recognizer below writes sevenths that are right.) Analysis records made before keep
their sevenths, and the producer still reads them.

**Mix or instrumental** (same tool, `--source instrumental`): from the
instrumental, root 67 % and root and triad 62 %, against 63 % and 59 %
from the mix. By recording it is better on 14 of 46 and worse on 8, the
median difference is zero, and one recording drops to 0 % (its
instrumental is nearly silent). Not enough to switch; the trained-model
step measures both sources again.

### A trained chord recognizer (2026-12-12)

The plan's step 3, taken because root and triad were right only 59 % of
the time. Candidates by licence: lv-chordia (Music X Lab's ISMIR 2019
large-vocabulary model, MIT, on PyPI with its 28 MB of weights) was
measured. BTC (ISMIR 2019) was not: its code is MIT, but a repackager
states its weights are non-commercial, and the original states no
licence for them. lv-chordia ran on CPU (6 to 10 s a recording, an
ensemble of five networks) on the kept stems, with its default
vocabulary (major, minor, sevenths, ninths, sus, diminished, augmented,
inversions), scored with `score --chords`:

| Measure | Extractor | lv-chordia, mix | lv-chordia, instrumental |
|---------|-----------|-----------------|--------------------------|
| Root right | 63 % | 77 % | 77 % |
| Root and triad right | 59 % | 74 % | 72 % |
| With the seventh | 16 % | 64 % | 62 % |
| Plain triads as sevenths | 81 % | 4 % | 5 % |
| Chords a bar (reference 1.08) | 0.76 | 0.87 | 0.88 |

- **By recording** (root and triad, mix): better on 35 of 46, worse on
  7, the same on 4; the median recording gains 15 points.
- **On the sheet's grid:** each beat (or each half bar) given the chord
  covering most of it, the scores are the same (77 % / 74 %), so the
  gain survives placing chords on the extractor's beats.
- **Its sevenths are worth keeping:** reduced to triads, "with the
  seventh" falls from 64 % to 62 %. Unlike the chroma test, it writes a
  seventh on 4 % of plain triads.
- **Where it fails:** one mono recording gets no chord at all (the
  extractor's chords are 9 % right there); another gets "no chord" over
  37 % of its time; one minor-key song is read as major chords on the
  same roots (the extractor had 94 %).
- **The mix is the source.** The instrumental stem is no better (72 %
  against 74 %), so the trained model needs no separation pass first.

Decision (the plan: ship only if it beats today's numbers): the
extractor's chords come from lv-chordia on the mix, placed on its beats,
replacing the chroma templates.

### No singing (2026-12-12)

Between its two separation passes the extractor checks for singing
(`_has_singing`): 0.1 s frames (power over both channels, so a voice in
opposite phase on the two is not cancelled) where the vocal stem is above
-50 dBFS and within 20 dB of the instrumental over the second around the
frame (at the recording's two ends, over the part of that second that
exists) are sung; a recording needs 8 s of them, anywhere. Measured on the
extractor's own pass-1 stems (HookTheory: the 50 recordings downloaded
whole, each separated again in the backfill lane; songs and pieces told
apart by their titles):

| Recordings | Singing found | Sung seconds |
|------------|---------------|--------------|
| 40 HookTheory songs | all | 91 and more |
| 11 stored songs with their stems kept | all | 118 and more |
| 4 HookTheory instrumentals whose vocal stem holds a voice-like synth lead (game music, French house) | yes | 13 to 47 |
| 6 HookTheory instrumentals (game music, a keyboard piece, electronic) | no | 0 to 5.3 |
| a stored song LRCLIB lists as instrumental | no | 0 |

The check stops runs whose vocal stem holds only bleed, where the
karaoke pass would fail; it does not tell a synth lead from a voice,
which the separator already counts as vocals. Those four instrumentals
pass, as before the check, and get a melody from their lead, which is
also what HookTheory annotates for them. Every song sits far above 8 s.
The stored instrumental's sheet, made before the check, has 204 notes,
all bleed.

A first measurement used the kept mix minus the kept instrumental as the
vocal stem. That is wrong where the separator scales its output: for
ht-009 it left -33 dB of music where the real vocal stem is at -91 dB,
and it counted the HookTheory instrumentals as sung. The table above
replaces it.

The check has had three versions; audits found the cases the earlier
ones got wrong, now in tests/generate-score-device.test.mjs. The first
compared the vocal stem's loudest 5 % of windows with the instrumental's
median window, and missed brief singing (10 s in a five-minute
recording), singing over a sparse band and a voice in opposite phase.
The second counted overlapping 1 s windows, so eight loud 0.1 s bursts
counted as 8 s; on the real stems above it answers as the third does.
Stems of different lengths or sample rates stop the run instead of being
judged.

The lead blend (`_blend_adaptive_lead_vocal`) measures its loudness the
same way, over both channels: averaging them first made a voice in
opposite phase look silent. On the 11 stored songs' kept stems the
blend's weights moved by more than 0.05 on at most 1 % of frames.

On HookTheory six instrumentals are left out as "no singing" (four of
them were scored before the check stopped their runs). The scores with
today's extractor are in the next section.

### Melody: where the notes go (2026-12-12)

The question: does timing, pitch or note segmentation lose most of the
melody score, and is the transcriber (GAME) the cause? All 44 extracted
HookTheory recordings were extracted again with today's extractor
(lv-chordia chords, the `singing` spans, the lead stem kept; gated
backfill lane), scored, and checked with `eval/hooktheory-alignment.mjs`.
That tool reads the singer's pitch from the lead stem with pYIN
(`eval/sung-pitch.py`, CPU): an opinion independent of both HookTheory and
GAME.

**One reference does not fit its recording.** In one recording (3
sections) the singer agrees with the reference on 27 % of notes at its
timing and on 94 % with it 0.36 s earlier, and the extractor's beats sit
0.19 s after the reference's 0.52 s beats on every beat: HookTheory's
alignment runs 0.33 s late against the audio YouTube serves now, which
the length check (within 1 s) cannot see. It is left out
(`MISALIGNED_SECTIONS`, "annotation timing differs from the
recording"); it alone cost 2.3 points of the sung-section melody F1, and
4 of downbeat F. Every other recording's beats sit within 0.06 s of the
reference's. Three single sections agree poorly at any shift or
transposition (26 % to 65 % at best, beats in place): their annotated
melody is not what is sung there.

These records' `singing` spans bridge gaps under 0.5 s (the extractor
then did so; it now writes the sung frames alone). Recomputed from pass
1's frames, each section's sung share moves by at most 14 points (47
of 66 by 2 or less) and the same sections are at least half sung.

Today's scores, 58 sections from 40 of 65 recordings:

| Measure | Result |
|---------|--------|
| Chord root / and triad / and seventh right | 78 % / 74 % / 64 % |
| Plain triads written as sevenths | 3 % |
| Chords a bar, reference / written | 1.11 / 0.91 |
| Melody F1, all sections | 32 % (35 % without the merge, below) |
| Melody F1, 45 sections at least half sung, onsets within 50 / 100 / 200 ms | 40 % / 46 % / 50 % (44 / 51 / 54 %) |
| Downbeat F / key score | 83 % / 75 % (key 70 %, run-to-run) |

The reference notes of those sung sections (2,308, at 100 ms): hit 43 %,
another pitch at their onset 25 %, held over by an earlier note 25 %
(half at the same pitch: repeated syllables written as one note),
unsung 7 %. Of the extractor's 2,023 notes there, 16 % split a reference
note and 7 % fall in a rest. (These counts are from the merged
records; the breakdown now pairs notes in one ranked matching, below,
"Note segmentation". The first version paired on onset alone and could
swap two right notes 80 ms apart into two wrong ones: hits were 42 %.)

- **Timing costs little.** F1 gains 6 points from 50 to 100 ms and 10 to
  200 ms; matched onsets sit within -33 to +30 ms of the reference's
  (quartiles), centred on zero. The producer's quantized sheet scores as
  the raw notes at 50 ms and drops short notes, a few points lower at
  wider tolerances.
- **Most wrong pitches are the reference's.** The singer's pitch class
  is the reference's on 70 % of voiced notes (2,087 of the 2,308 notes
  are voiced; the misaligned recording left out), best at the
  reference's own timing (48 % 0.1 s later); the rest are mostly one or
  two semitones away. HookTheory's melody is a user's simplified
  transcription, so this caps every transcriber. Where the singer and
  the reference agree (1,453 notes, the pitch is not in doubt), GAME
  starts a note within 100 ms of the onset with that pitch class for
  58 %, and with another for 16 % (nearly half of these 3 to 5
  semitones off, a harmony part's intervals). For the rest it starts no
  note there: an earlier note of the same pitch class still sounds
  (two sung notes written as one) for 17 %, one of another for 7 %, and
  nothing for 2 %. (A first count looked at the note sounding at each
  note's middle before its onset, so a long note over repeated ones
  counted them all as right: "76 % right"; it also pooled the misaligned
  recording.) Giving each of GAME's notes pYIN's pitch instead changes
  29 % of them but raises F1 only 0.6 points at 50 ms and 1.7 at 200 ms:
  GAME's pitch is as good as a separate pitch tracker's on the same
  stem.
- **Segmentation is the transcriber's largest loss** (revised below,
  "Note segmentation": most of it was the extractor's own, after GAME).
  On the certain notes it misses 24 % for want of an onset, against 16 %
  for another pitch. Over all reference notes, a quarter are held over by an earlier
  note, and 16 % of GAME's notes split one. Cutting GAME's notes where Whisper heard a word start
  makes it worse (F1 34 % to 38 % at 50 ms for margins of 50 to 150 ms,
  against 40 %): heard words are timed too loosely to cut on.

Answer: the reference itself (a third of the sung notes not as written,
and one misaligned recording) and the note segmentation lose most of
the score (the segmentation loss turned out to be mostly the extractor's
own steps after GAME, next section); timing and GAME's pitch little. Comparing transcribers is
therefore worth doing only for segmentation, scored on the held-over and
split counts. Licences, code / weights: GAME MIT / CC BY-NC-SA 4.0
(release v1.0.0's notes); SOME, its predecessor, the same; ROSVOT MIT /
none stated (checkpoint trained only on Mandarin singing, M4Singer);
VOCANO MIT; basic-pitch Apache-2.0 for both (a general polyphonic model);
RMVPE (Apache-2.0) and FCPE (MIT) give pitch frames only, so the
segmentation would be ours. The word aligner MMS_FA's weights are CC
BY-NC 4.0 too; Beat This! and lv-chordia are MIT, code and weights.

### Note segmentation (2026-12-12)

The question: is another note segmenter better than GAME's on the 45
sung sections? Candidates ran on the kept lead stems; each was scored as
the record's notes (`eval/hooktheory.mjs`), on F1 at 50 / 100 / 200 ms
and the held-over and split shares of the 100 ms breakdown.

**GAME's own notes were never what the sheet got.** GAME's raw notes on
the lead stem (boundary threshold 0.18, as the extractor runs it) score
54.6 / 63.0 / 67.2 %, with 11 % of reference notes held over; the
record's voice 1 scored 39.6 / 46.0 / 49.6 %, with 25 % held over. Two
steps after GAME lost the difference:

- **A same-pitch merge** in the beat quantizer joined neighbouring notes
  of the same pitch less than 45 ms apart unless a heard word started
  within 30 ms of the join. GAME writes a repeated sung note as two
  touching notes (3,388 of its 3,669 same-pitch neighbours touch), and
  heard words are rarely that close, so the merge rejoined 3,031 of
  them. On GAME's raw notes it costs 6.2 points at 50 ms (48.4 %) and
  more than doubles held-over notes (27 %). It is deleted. Extracting
  all 44 recordings again without it, the extractor's record (the notes
  the scorer reads, before the sheet producer simplifies them) scores
  sung-section melody F1 39.6 / 46.0 / 49.6 % to 43.8 / 50.7 / 54.1 %,
  held over 25 % to 11 %, split 16 % either way, all sections 32 % to
  35 %; chords and downbeats are unchanged. The producer still keeps one
  note a tick, so a repeat quicker than its grid can still vanish from
  the simplified sheet. On the certain notes of the alignment check (singer and
  reference agree, 1,453), GAME's note at the onset has the pitch for
  71 % (58 % before), another pitch 19 % (16 %), and an earlier note runs
  over the onset 9 % (24 %).
- **Voice 1 is the higher of two overlapping voices.** The second-voice
  step (`_assign_polyphonic_voices`) makes the higher note voice 1, and
  the sheet's melody is voice 1. Run on GAME's raw lead notes with the
  extractor's CQT second voice from the kept vocal stems (the backing
  stem's GAME notes, the other source, were not kept), it finds a
  second note under 37 % of the lead's notes and puts 3,063 of them
  (21 %) above the lead, mostly 2 to 5 and 10 to 11 semitones up; the
  melody falls from 54.6 / 63.0 / 67.2 % to 44.2 / 51.0 / 54.5 %. With
  voice 1 kept as the lead's notes nothing is lost. That 10 points is an
  estimate from the CQT source alone, on GAME's notes. On the real
  records (both sources), of the 281 certain notes where voice 1 starts
  another pitch at the onset, 215 have the right pitch class starting in
  voice 2 there: the lead's note, made voice 2. All 33 recordings with
  sung sections came out with two voices. Which line is the melody is
  the owner's decision (product.md says "voice 1 upper melody"), asked
  as summon 186.

**GAME stays the segmenter.** On the same raw-note footing:

| Candidate | F1 at 50 / 100 / 200 ms | Held over |
|-----------|-------------------------|-----------|
| GAME, threshold 0.18 | 54.6 / 63.0 / 67.2 % | 11 % |
| GAME, 0.12 / 0.08 / 0.05 | 53.1 / 51.4 / 49.8 % at 50 ms | 10 / 9 / 8 % |
| GAME cut at basic-pitch's same-pitch onsets | 52.9 / 61.2 / 65.4 % | 10 % |
| basic-pitch alone | 34.1 / 44.5 / 56.2 % | 12 % |
| pYIN frames + a simple segmenter | 27.2 / 38.5 / 49.8 % | 18 % |

A lower boundary threshold cuts more notes and loses more to splits than
it gains in onsets. basic-pitch (Apache-2.0, code and weights; ONNX,
about 2 s a song on the CPU) holds over fewer notes, but a third of its
notes split a reference note and it writes nothing at 29 % of the
reference notes (GAME: 7 %); cutting GAME's notes at its onsets gained 1 to 3 points against
the merged records, and loses 1.7 against GAME's raw notes. RMVPE and
FCPE give pitch frames only; pYIN frames with a segmenter of ours
(runs of 5 frames, notes of 8, median smoothing) score 27 %, and GAME's
pitch is already as good as pYIN's (above), so a better frame tracker
would not close the gap: not run. ROSVOT is out until its checkpoint's
licence is settled.

**GAME is not deterministic.** Two runs on the same stems give the same
note (start, end and pitch) for 60 % of notes; pooled F1 moves 0.7
points (54.6 / 53.9 % at 50 ms). Five recordings changed key between
the two extractions above, all with key margins of 0.04 or less (key
reads GAME's notes): key score 75 % to 70 %, a run-to-run flip, not the
merge's (it runs after the key is chosen). Two runs differed by 0.7
points: one pair, not a measured spread, so a small difference between
two single extractions needs repeated runs before it means anything.
The merge's 4.2 points is six times that pair's difference, and the
held-over share it targets falls from 25 % to 11 %.

Answer: no segmenter tried beats GAME's; the loss was the extractor's.
The merge is gone (+4.2 points at 50 ms on the extractor's record);
making voice 1 the lead's notes would recover an estimated 10 more,
pending summon 186.

The breakdown and the alignment check match notes in one weighted
matching (`bestMatching`): most right notes, then most onsets, then (the
breakdown) notes inside the section, then the nearer onset. Both put the
notes in time order first, so a tie left after all of that falls the
same way however the notes were listed. The first two-step matching
could leave a note unpaired (Codex audit 302), and ties then followed
list order (audit 306). On today's records the counts moved by one
note.
