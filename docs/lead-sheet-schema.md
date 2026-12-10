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
| Engraving | clef, spelled notes, beams, systems | `shared/score-layout.js` `buildLeadSheet()` |

- The **analysis record** stays the extractor's output and the base for user
  `edits` (docs/architecture.md, "White-paper Piano Lead Sheet"). It is
  measurement, not notation: note pitches are fractional, chords are
  re-detected every half bar, bar numbers come from detected downbeats.
- The **lead sheet** is what a person reads, sings and plays: quantized,
  reduced, validated. It is the contract between this repository and
  voice-wei, and the thing the benchmark harness scores.
- The **engraving** model is internal to each renderer and may change freely.

## Levels

Levels are cumulative. The validator requires each document to hold exactly
the layers of its level.

| Level | Adds | Required layers |
|-------|------|-----------------|
| L1 | chords, lyrics, bar grid | `bars`; `melody` and `accompaniment` empty |
| L2 | singable vocal melody | `melody` non-empty; `accompaniment` empty |
| L3 | simple piano accompaniment | `melody` and `accompaniment` non-empty |

`chords` and `lyrics` may be empty at any level (an instrumental has no
lyrics; an a cappella song has no chords).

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
- `tempos`: `[{bar, quarterNotesPerMinute}]`, 20–400.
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
  service call. Cost: the producer must always build the lower layers
  first, which it must anyway.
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

## From the analysis record (for the producer)

The producer (`L1`/`L2`/`L3` reduction, a later step) maps the analysis
record this way; recorded here so the mapping has one home:

- bars: from `downbeats` (each bar ends where the next starts; the last
  ends one bar length later or at `duration`). A pickup exists when the
  first sung note starts before the first downbeat.
- chords: `{bar, beatInBar, root, quality}`, with extractor qualities
  `major`, `minor`, `7` and `m7` mapping to `major`, `minor`, `dominant7` and `minor7`;
  consecutive repeats merge; silent slots become `no-chord` only where the
  previous chord would otherwise sound through the silence.
- melody: voice-1 `notes`, rounded to whole MIDI after scale snapping,
  positions from `beat`/`durBeats` times 24, overlaps trimmed.
- lyrics: the fused vocal lyric line words, each moved to the onset of the
  melody note it is sung on.

## Not in version 1

- Multi-part vocal harmony (named parts with ranges) is the planned
  version 2 addition, alongside `melody`.
- Repeats, endings and D.S./coda: a version 1 sheet is written out in full.
- Dynamics, articulation and swing marks.
