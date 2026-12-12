# Lead-sheet document (format `lead-sheet`, version 1)

The canonical, versioned description of a simple lead sheet for voice and
piano. One document per song holds every layer up to its `level`; a reader
shows a lower level by dropping layers (`reduceToLevel`). The code that
defines and checks it is `shared/lead-sheet.js` (no imports; runs in GJS,
Node and browsers). Tests: `tests/lead-sheet.test.mjs`.

## Where it sits

| Stage | Shape | Owner |
|-------|-------|-------|
| Analysis record | seconds, float MIDI, raw detections | `service/generate-score.py` (`version: 2`) |
| Lead sheet | bars and ticks, whole MIDI notes, levels | `shared/lead-sheet.js` (this doc) |
| Engraving | clef, spelled notes, beams, systems | `shared/lead-sheet-engraver.js` `buildLeadSheet()` |

- The **analysis record** stays the extractor's output and the base for user
  `edits` (docs/architecture.md, "White-paper Piano Lead Sheet"). It is
  measurement, not notation: note pitches are fractional, chords are
  re-detected every half bar, bar numbers come from detected downbeats.
- The **lead sheet** is what a person reads, sings and plays: quantized,
  reduced, validated. It is the contract between this repository and
  voice-wei, and the thing the benchmark harness scores.
- The **engraving** model is internal to each renderer and may change freely.

The running service serves any stored song's sheet:
`GET /api/lead-sheet?videoId=<id>&level=L1|L2|L3` answers the validated
document at that level, made by `shared/lead-sheet-producer.js` from the
song's score with its edits, the synced lyrics on screen for it, and the
settings page's scale snap. Refusals are `{error, code}`: 400
`no_video_id` or `bad_level`, 404 `no_score` (no extracted melody yet),
422 `unproducible` (the producer cannot read the score) or
`level_above_sheet` (the song's sheet stops lower, such as L2 for a song
without chords).

## Levels

Levels are cumulative. The validator requires each document to hold exactly
the layers of its level.

| Level | Adds | Required layers |
|-------|------|-----------------|
| L1 | chords (plain), lyrics, bar grid | `bars`; `melody` and `accompaniment` empty |
| L2 | singable vocal melody | `melody` non-empty; `accompaniment` empty |
| L3 | simple piano accompaniment | `melody` and `accompaniment` non-empty |

`chords` and `lyrics` may be empty at any level (an instrumental has no
lyrics; an a cappella song has no chords).

An L1 sheet's chords are plain (docs/product.md, "L1 shows plain
chords"): `reduceToLevel(sheet, 'L1')` writes each chord as its quality's
`plain` form in `CHORD_QUALITIES` (sixths and sevenths as their triad,
half-diminished and diminished sevenths as diminished, sus and power
chords as they are), drops a slash bass, and drops a chord that has
become the one before it, except one on a section's first beat (a lead
sheet states the chord again there, and a reader that finds sections by
chord changes would lose the section). L2 and L3 keep chords as stored. The
producer's own sheet keeps them as stored at every level, because the
overlay's views draw and edit it; the service's L1 answer goes through
`reduceToLevel`. The validator does not require plain chords at L1, so a
sheet written elsewhere at L1 with sevenths still reads.

## Time

- **Ticks:** `TICKS_PER_QUARTER = 24`, fixed for version 1 (sixteenths are
  6, thirty-seconds 3, eighth triplets 8). Every musical position is a bar
  number plus a whole tick offset within that bar.
- **Bars** (`bars`): every bar of the song, numbered without gaps from 1, or
  from 0 when `pickupTicks > 0` (bar 0 is the pickup, shorter than a full
  bar). Each bar has `startSeconds` and `endSeconds` in the source
  recording, so a player can follow the recording; both are `null` for a
  `song-artist` source, which has no recording.
- **Meters** (`meters`), **keys** (`keys`), **tempos** (`tempos`): change
  lists. The first entry sits on the first bar (meters on bar 1, since the
  pickup takes bar 1's meter); later entries move strictly forward. Bar
  length in ticks is `numerator * 96 / denominator` (`ticksPerBar`);
  `barTimeline(sheet)` lists every bar's absolute start tick, length and
  recording times.
  Tempo is `quarterNotesPerMinute`, named so 6/8 cannot be misread; it is
  nominal for playback without the recording, while bar seconds carry the
  recording's real timing.
- An event's `durationTicks` may cross barlines: a held note is one note,
  and the engraver draws the tie. No event runs past the last bar.

## Fields

Top level (no other fields are accepted):

- `format`: `"lead-sheet"`. `version`: `1`. `level`: `"L1" | "L2" | "L3"`.
- `song`: `{title, artist}`, each one line or `null` when unknown.
- `source`, one of:
  - `{kind: "youtube", videoId}`
  - `{kind: "audio-file", sha256}`: identified by content hash only, so no
    file name or path leaves the machine in a shared document.
  - `{kind: "song-artist"}`: made from the song's identity with no
    recording.
- `provenance`: `{generator, generatedAt}`, `generatedAt` in UTC ISO-8601.
- `pickupTicks`: whole ticks, `0` for no pickup.
- `bars`: `[{number, startSeconds, endSeconds}]`.
- `meters`: `[{bar, numerator, denominator}]`, denominator 2, 4, 8 or 16.
- `keys`: `[{bar, root, type}]`, `root` a pitch class 0–11 (C = 0),
  `type` `"major" | "minor"`; the same `{root, type}` shape the analysis
  record and `service/song-key.js` use.
- `tempos`: `[{bar, quarterNotesPerMinute}]`, 20–480. The top covers the
  fastest produced sheet: 154 beats a minute (the extractor's top) on
  dotted quarters in compound time, doubled by the sheet editor's 2×
  tempo, is 462.
- `sections`: `[{bar, label}]`, for example `"Verse 1"`; may be empty.
- `chords`: `[{bar, tick, root, quality, bass}]`, one per position.
  `root` and `bass` are pitch classes (`bass` `null` unless a slash chord);
  `quality` is a `CHORD_QUALITIES` id (`major`, `minor`, `diminished`,
  `augmented`, `sus2`, `sus4`, `power`, `major6`, `minor6`, `dominant7`,
  `major7`, `minor7`, `half-diminished7`, `diminished7`, `no-chord`). A
  `no-chord` entry has `root` and `bass` `null`. A chord lasts until the
  next chord entry.
- `lyrics`: `[{bar, tick, text, hyphenToNext, lineEnd}]`, one syllable or
  word per position. `hyphenToNext` joins it to the next syllable of the
  same word; `lineEnd` ends a lyric line (the line breaks of an L1
  chords-over-words layout).
- `melody`: `[{id, bar, tick, durationTicks, midi}]`, the lead vocal at
  sounding pitch, one voice (no overlaps), `midi` a whole MIDI number 21–108.
- `accompaniment`: `[{id, bar, tick, durationTicks, hand, midis}]`,
  `hand` `"left" | "right"`, `midis` 1–4 whole MIDI numbers rising strictly
  and spanning at most 12 semitones (one hand's reach).

Every list is sorted by bar, then tick. `id`s are unique across `melody` and
`accompaniment` and stay stable, so edits and scores can refer to notes.

**Lyrics and melody join by position:** on L2 and L3 sheets, every syllable
starts exactly where a melody note starts; the validator enforces it. A
melody note with no syllable at its start continues the previous syllable
(a melisma). Notes carry no text, so lyrics have one representation at every
level.

Chord names are display: `chordSymbol(chord, pitchClassName)` spells one
with the caller's pitch-class names (for example key-aware sharps or flats),
so the document never stores both a symbol string and its parts.

## Decisions (2026-12-09)

- **One document, cumulative layers, not one document per level.** Chords
  and lyrics are stored once; switching levels is instant and needs no
  service call (L1's plain chords are made from them on the way down).
  Cost: the producer must always build the lower layers first, which it
  must anyway.
- **Bars and ticks, not seconds or float beats.** A lead sheet is notation;
  whole ticks make "same position" exact (the lyric–melody join and
  sorting depend on it). Recording time lives only on bars.
- **Strict reader.** Unknown fields and other versions are refused with the
  path of the first fault (`LeadSheetError`). A new field or meaning is a
  new version, never a silent extension.
- **Structured pitch.** Pitches are MIDI integers and pitch classes;
  names are made at display time. This matches voice-wei's data
  representation law (MIDI internally, names at the edges).
- **Pitches are concert pitch.** Transposition for a singer's range is a
  view setting, not a different document.

## Sharing with voice-wei

voice-wei loads nothing from another checkout and deploys only top-level
files, so it keeps a byte-identical copy with a checksum, the same way it
keeps the media player:

1. Change `shared/lead-sheet.js` here only, with its tests and this doc.
2. From voice-wei, run
   `<lyrics-overlay>/scripts/copy-lead-sheet-into.sh .`; it writes
   `lead-sheet.js` and `lead-sheet.sha256` there.
3. voice-wei's own test fails when the copy differs from its checksum
   (its agent adds that test, a tsconfig exclusion and a
   `types/lead-sheet.d.ts`, as for `media-player.js`).

The module passes voice-wei's TypeScript settings (`checkJs`,
`strictFunctionTypes`) as is (checked 2026-12-09).

## From the analysis record (the producer)

`shared/lead-sheet-producer.js` `produceLeadSheet(record, {lyricLines,
scaleSnap, song, source, generatedAt})` turns the extractor's analysis
record (with the owner's `edits` applied by `applyScoreEdits`) and the
chosen lyric lines into a sheet at the highest level the material allows:
L3 with a melody and chords, L2 with a melody only, L1 otherwise.
`scaleSnap` is the "Scale snap" setting (`soft`, `strict`, `off`). It
returns `{sheet, secondVoice, sources, report}`:

- `secondVoice`: the extractor's second vocal line (record notes with
  `voice: 2`), as notes shaped like the melody's (ids `v-…`) on the same
  grid. It travels beside the sheet, not in it, until format version 2
  holds vocal parts; the overlay's engraver draws it for the "Vocal
  voices" setting.
- `sources`: per melody (`m-…`) and second-voice note id, the record
  note it came from: `recordId` (what the sheet editor edits), `pitch`
  after octave folding and before scale snapping (the snap-move display
  shows the difference), `startSeconds`, `endSeconds`, `edited`, `added`.
- `report`: counts of what it changed or could not place (never lyric
  text).

Tests: `tests/lead-sheet-producer.test.mjs`.

- **Bars:** a bar is `meter[0]` tracker beats (the extractor phase-locks
  downbeats every `meter[0]` beats; in 6/8 the beats are eighths), one
  beat is `96 / denominator` ticks. The grid is anchored on the first
  downbeat plus the owner's `beatShift`. Bar 1 is the bar holding the
  recording's start (its `startSeconds` clamped to 0), so no bar's number
  depends on what the bars hold; the last bar holds the last chord, note
  or word. Bars before the first note are intro bars
  (`report.introBars`). No pickups yet.
- **Melody (and second voice, each on its own):** voice 1 (voice 2 for
  `secondVoice`); notes under 60 ms dropped (GAME blips); a
  note 9 or more semitones from the median of its neighbours (4 each
  side, within 4 s) moves by octaves when that brings it at least 6
  semitones closer; pitch snapped to the key (`snapPitchToScale`, the
  `scaleSnap` mode); start and length from the note's seconds; onsets on
  straight eighths, or eighth triplets when sixteenth-grid error (over
  both voices) exceeds triplet-grid error by 15 % (x/8 meters always
  straight eighths). A song on eighth triplets is written in compound
  time: 2/4, 3/4, 4/4 become 6/8, 9/8, 12/8, a tracker beat a dotted
  quarter (36 ticks) and each triplet an eighth (12 ticks), so the sheet
  holds no tuplets (docs/product.md, "Triplet songs are written in
  compound time"). Two notes on one grid point
  keep the longer; each note ends where the next begins (gaps under one
  grid step close) and lasts at most two bars. The producer keeps note
  and lyric positions as whole ticks from the start of bar 1 throughout:
  a triplet point is no exact binary fraction of a beat, and positions
  once kept as float beats let a note split 1 ulp before its end round
  to no length. A start exactly halfway between two grid points rounds
  up, counted from bar 1.
- **Chords:** each detected chord on its nearest beat, read from its
  `symbol` with `parseChordSymbol` (records of every extractor version:
  `D7`, `G#m7`, `C/E`, `Dsus4`, `N.C.`; a symbol it cannot read stops the
  sheet); consecutive repeats merge; a chord sounds until the next one,
  and the extractor writes `N.C.` where it hears no chord for a bar or
  more after one. The owner's chord overrides are keyed
  `"bar:quarters"`: the sheet's bar number and quarter notes into the
  bar (`"3:0"`, `"3:1.5"`). An empty symbol removes the chord. The
  service refuses to store a malformed key or a symbol `parseChordSymbol`
  cannot read (400 `unreadable_chord`); a key outside the sheet (only
  known once the sheet is made), or an unreadable symbol stored before
  that check, is listed in `report.ignoredChordOverrides`.
- **Lyrics:** each lyric line's words are timed against the vocal's
  Whisper words (`alignDisplayWordsToAudio`). With a melody, the words
  Whisper heard go on note starts from 0.45 s before to 0.3 s after them,
  in order, one word per note (`matchInOrder`: the most words placed,
  then the smallest total offset). A heard word that still has no note
  but is sung inside a held note splits that note on the grid: the
  extractor hears one note while the pitch does not move, so the word
  re-sings it (`report.splitNotes`; ids `m-12~2`, both halves edit
  record note 12). The words of a line Whisper did not hear are spread
  evenly over that line's free notes between their heard neighbours; a
  word left without a note is sung with the word before it
  (`report.unplacedWords`). Without a melody words sit on the eighth
  grid. With no lyric lines (the song has none), the vocal's transcribed
  words are the lyrics, all counted as heard. Whole words, no hyphenated
  syllables yet. Measurements: docs/benchmark.md, "Lyric placement".
- **Left hand (L3):** each chord in root position, root between E2 and
  D#3, at most four notes inside an octave, struck again at every bar
  line it crosses.
- **Key and tempo:** the (overridden) key's root, written major when its
  scale has a major third and minor otherwise; tempo in quarter notes
  from the record's BPM (a tracker beat is a quarter in x/4, an eighth in
  the extractor's 6/8, a dotted quarter in compound time).

## Drawing the sheet (the engraver)

`shared/lead-sheet-engraver.js` `buildLeadSheet(record, {lyricLines,
scaleSnap, harmony, voiceMode, barsPerSystem, showChords})` runs the
producer and engraves its sheet and `secondVoice` into the layout the
painters draw: the desktop score window and the MIDI export through
`shared/score-painter.js` and `shared/score-midi.js`, the settings page's
sheet editor through `service/settings-page/lead-sheet.js`. Nothing else
writes notation: bar numbers, note lengths, chord positions and lyrics are
the sheet's.

The harmony practice part (docs/product.md, "Harmony is for practice")
is engraved here too. With `harmony` `below` or `above`, `buildLeadSheet`
asks `harmonize()` (below) for one part beside the melody, kept within an
octave of the melody's range, and engraves it as a second staff:
`layout.harmonyStaff` (`{direction, clef, octaveShift, noteCount}`, its
clef chosen like the melody's), each measure's `harmonyItems` (notes,
rests, ties and beams like `items`), the systems' and measures'
`harmonyMinStep`/`harmonyMaxStep`, and each harmony note's `followsNoteId`
(the melody note it sounds with). During playback
`findActiveLeadSheetPosition` names the piece sounding now
(`activeHarmonyItemId`), so a tied part note lights one piece at a time.
A `HarmonyError`, or a part that would rest throughout, leaves
`harmonyStaff` null and its reason in `layout.harmonyError`; the sheet is
drawn without the part. The page planner counts the staff's band
(`harmonyH`) from the bar that reaches furthest from the staff, as it does
for the melody (rows are one height and every system must fit its row),
and every painter draws it under the lyrics, aligned beat for beat with
the melody. In MIDI the part has the melody's articulation: each note
ends 15 ms before the next starts.

With the singer's range set (`voiceRange: {low, high}` from
`shared/voice-range.js` `voiceRangeOf(settings)`), the part's window is
also cut to that range: `layout.harmonyRangeLimited` says the range
narrowed it, `layout.rangeNotices` holds the one-time line to show
(`{kind: 'harmony', text}`), and a range that leaves less than a fifth
gives `harmonyError` instead of a part. `layout.voiceRange` (null without
a range) names the range and counts the melody's notes `below` and
`above` it, the singability check a sheet shows when a range is set; the
benchmark (`eval/metrics.js`) has no singer and keeps the 19-semitone
rule.

- **Figures:** a note or rest whose start and length are on the eighth
  grid is written as plain or dotted figures, split at the bar's beat
  groups and tied across bar lines. The producer writes triplet songs in
  compound time, so the engraver writes no tuplets: a position off the
  sixteenth grid is a producer bug and throws.
- **6/8 and other x/8 meters:** a bar is `meter[0]` eighths (72 ticks in
  6/8), the beat group a dotted quarter, `barBeats` in quarter notes (3).
  In 6/8, 9/8 and 12/8 notes and rests are split at the dotted-quarter
  beats they cross (whole beats are dotted quarters, two at a time dotted
  halves); silence after a beat's first eighth is eighth rests; a silent
  12/8 half bar is a dotted half rest.
- **Tempo:** the layout's `bpm` is quarter notes per minute in every
  meter, because its positions (`beatInBar`, `barBeats`) are quarter
  notes; the editor's note lengths and the MIDI export use it.
  `beatQuarters` is the beat the music is felt in (1.5 in compound time)
  and `beatBpm`, the tempo the headers show, counts it. The MIDI file's
  metronome clicks once per felt beat.
- **Voices:** "Vocal voices" both/top/bottom picks the melody and/or the
  second voice; where only one voice sings, both "top" and "bottom" show
  it, so a passage is never blank.
- **Lyrics** sit on the drawn note at their tick (voice 1 first), else the
  nearest drawn note within a beat; `unplacedLyrics` counts the rest.
- **Chords** are drawn from the sheet in the key's spelling; each carries
  its edit key (`"bar:quarters"`), which the sheet editor writes back as a
  chord override. Overrides the producer ignored are listed in
  `ignoredChordOverrides`; the editor offers to remove them.
- **Notes** keep `noteId` = the record note id, so the editor's pitch,
  delete and length edits go to the analysis record.
- **Errors:** a record the producer refuses (not version 2, no key or
  beats) throws a producer error; the desktop window shows "Lead sheet
  unavailable" with the reason, the settings page offers "Extract melody
  again", the MIDI route answers 422.

Tests: `tests/lead-sheet-engraver.test.mjs`, `tests/score-layout.test.mjs`.

## Harmony parts (the generator)

`harmonize(sheet, {voices})` in `shared/harmony.js` writes harmony parts
for an L2 or L3 sheet's melody. It is not yet part of the document (see
"Not in version 1"), and nothing in the service or the windows calls it
yet. It returns the parts beside the sheet, as the producer returns
`secondVoice`.

- **Voices** are listed top voice first: exactly one `{name, melody:
  true}`, and 1 to 3 others `{name, low, high}` with whole MIDI ranges of
  at least a fifth. A part above the melody stays above it, a part below
  stays below, and parts never cross or sit more than an octave from the
  voice above them. There are no default ranges: the caller names the
  singers.
- **Rhythm:** each part sings on the melody's notes (same bar, tick and
  length, `melodyId` naming the melody note), so the sheet's lyrics fit
  every part as they fit the melody. Where the melody rests, the parts
  rest.
- **Pitches:** each part note is a tone of the chord at that point (a
  slash chord's bass counts) or a note of the key; nothing chromatic
  outside the chord. The choice for all parts at once is one Viterbi
  search over the melody's notes, with costs (`COST` in the module) for
  notes off the chord (heavier on the beat and on long notes; a pickup
  note is weighed where it falls in a full bar), clashes (a second,
  tritone or seventh between two voices that are not both chord tones),
  a chord without its root or third, a doubled third, a lowest sounding
  part (below the melody, duets included) off the chord's bass (heavy for
  a slash chord), leaps (beyond a major third), parallel fifths and
  octaves between any two voices, and notes in the outer quarters of a
  part's range. Each note keeps the 80 cheapest voicings by the whole
  path's cost so far, moves included.
- **A part rests** at a note only where no pitch in its range fits on
  its side of the melody; `report.parts[].rests` counts those notes.
- **Report:** per part `rests`, `repeats`, `leapsOverFour`,
  `leapsOverSeven`, `nonChordOnStrong` of `strongWithChord`; and
  `parallels` over all voices and the path's total `cost`. `eval/harmony.mjs` totals them over every
  stored song (docs/benchmark.md, "Harmony parts").
- **Refusals** are `HarmonyError` (`isHarmonyError`): voices malformed,
  no melody voice or two, the wrong number of parts, or an L1 sheet.

Tests: `tests/harmony.test.mjs`.

## Not in version 1

- Multi-part vocal harmony in the document (named parts with ranges) is
  the planned version 2 addition, alongside `melody`; until then the
  generator returns parts beside the sheet (above), and the engraver
  draws one as the harmony practice staff, made afresh at each drawing.
- Repeats, endings and D.S./coda: a version 1 sheet is written out in full.
- Dynamics, articulation and swing marks.
