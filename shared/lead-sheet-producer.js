// Turns the extractor's analysis record (service/generate-score.py,
// version 2) plus the chosen lyric lines into a canonical lead sheet
// (shared/lead-sheet.js) at the highest level the material supports.
// The rules are in docs/lead-sheet-schema.md, "From the analysis record".
// Never logs lyric text; the report carries counts and positions only.

import {CHORD_QUALITIES, TICKS_PER_QUARTER, parseChordSymbol, validateLeadSheet} from './lead-sheet.js';
import {
    alignDisplayWordsToAudio, applyScoreEdits, buildBeatTimeMap, parseDisplayWords, snapPitchToScale,
} from './score-layout.js';

const RECORD_QUALITIES = Object.freeze({major: 'major', minor: 'minor', '7': 'dominant7', 'm7': 'minor7'});
/** The "Scale snap" setting: how far a sung pitch may move to land in the key. */
export const SCALE_SNAP_MODES = Object.freeze(['soft', 'strict', 'off']);
/** Scale ids with a major third are written as major keys, the rest as minor. */
const MAJOR_THIRD_SCALES = new Set(['major', 'lydian', 'mixolydian', 'major-pentatonic']);

/** GAME reports blips this short that nobody sang. */
const MIN_NOTE_SECONDS = 0.06;
/** Octave folding: a note this far from its neighbours' median is suspect... */
const OCTAVE_SUSPECT_SEMITONES = 9;
/** ...and moved by octaves only when that brings it this much closer. */
const OCTAVE_GAIN_SEMITONES = 6;
const NEIGHBOUR_NOTES = 4;
const NEIGHBOUR_SECONDS = 4;
/** A sung word starts within this window around its note's start (docs/benchmark.md, "Word-to-note window"). */
export const WORD_BEFORE_NOTE_SECONDS = 0.45;
export const WORD_AFTER_NOTE_SECONDS = 0.3;
const MAX_SYLLABLE_TEXT = 64;
/** Without a melody, words sit on the eighth grid in every meter. */
const EIGHTH_TICKS = TICKS_PER_QUARTER / 2;
/** Left-hand chord roots sit from E2 to D#3; the voicing stays inside an octave. */
const LEFT_HAND_LOWEST_ROOT = 40;

class ProducerError extends Error {}

function fail(message) {
    throw new ProducerError(`lead-sheet producer: ${message}`);
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function checkRecord(record) {
    if (!record || record.version !== 2)
        fail('analysis record must be version 2');
    for (const field of ['beats', 'downbeats', 'chords', 'notes'])
        if (!Array.isArray(record[field]))
            fail(`analysis record has no ${field} list`);
    if (!record.downbeats.length || record.beats.length < 2)
        fail('analysis record has no beat grid');
    if (!record.key)
        fail('analysis record has no key');
}

/**
 * Straight eighths or eighth triplets (in beats). The feel is judged on fine
 * grids, sixteenths against triplets as the extractor does: compared with
 * eighths, sixteenth onsets would always sit nearer a triplet point.
 */
function chooseGrid(onsetBeats) {
    let straight = 0;
    let triplet = 0;
    for (const beat of onsetBeats) {
        straight += Math.abs(beat - Math.round(beat * 4) / 4);
        triplet += Math.abs(beat - Math.round(beat * 3) / 3);
    }
    return onsetBeats.length && triplet * 1.15 < straight ? 1 / 3 : 1 / 2;
}

/** Moves isolated notes an octave (or two) back toward their neighbours. */
function foldOctaves(notes, report) {
    const pitches = notes.map(note => note.pitch);
    return notes.map((note, i) => {
        const neighbours = [];
        for (let j = Math.max(0, i - NEIGHBOUR_NOTES); j <= Math.min(notes.length - 1, i + NEIGHBOUR_NOTES); j++) {
            if (j !== i && Math.abs(notes[j].start - note.start) < NEIGHBOUR_SECONDS)
                neighbours.push(pitches[j]);
        }
        if (neighbours.length < 2)
            return note;
        const local = median(neighbours);
        const away = note.pitch - local;
        if (Math.abs(away) < OCTAVE_SUSPECT_SEMITONES)
            return note;
        const folded = note.pitch - 12 * Math.round(away / 12);
        if (Math.abs(folded - local) > Math.abs(away) - OCTAVE_GAIN_SEMITONES)
            return note;
        report.octaveFolded++;
        return {...note, pitch: folded};
    });
}

function leftHandVoicing(chord) {
    const bass = LEFT_HAND_LOWEST_ROOT + ((chord.root - LEFT_HAND_LOWEST_ROOT % 12 + 12) % 12);
    return CHORD_QUALITIES[chord.quality].intervals.map(iv => bass + iv).filter(midi => midi - bass <= 12).slice(0, 4);
}

/**
 * @param {any} record analysis record, version 2, with optional user `edits`
 * @param {{
 *   lyricLines: {time: number, text: string}[],
 *   scaleSnap: 'soft'|'strict'|'off',
 *   song: {title: string|null, artist: string|null},
 *   source: object,
 *   generatedAt: string,
 *   generator?: string,
 * }} options `lyricLines` is empty when the song has no lyrics; the vocal's
 *   transcribed words are then its lyrics
 * @returns {{sheet: any, secondVoice: object[], sources: object, report: object}}
 *   `secondVoice`: the extractor's second vocal line as notes like the
 *   melody's (ids `v-`), carried beside the sheet until format version 2
 *   holds vocal parts. `sources`: per melody and second-voice note id, the
 *   record note it came from (`recordId`, `pitch` before scale snapping,
 *   `startSeconds`, `endSeconds`, `edited`, `added`).
 */
/**
 * Matches words to note starts, both in time order, each note to at most one
 * word and in the same order: a word may go on a note starting from
 * WORD_BEFORE_NOTE_SECONDS before it to WORD_AFTER_NOTE_SECONDS after it.
 * Of all such matchings it takes one placing the most words, and of those
 * the smallest total offset. (Taking each word's nearest free note in turn
 * leaves a word without a note whenever the word before it took the note
 * after it: 44 % of the words without a note on 41 real songs.)
 * @param {number[]} times word starts, seconds, ascending
 * @param {number[]} starts note starts, seconds, ascending
 * @returns {number[]} per word, the index of its note or -1
 */
export function matchInOrder(times, starts) {
    const words = times.length;
    const notes = starts.length;
    // Each match is worth 1 less its offset scaled so that all offsets
    // together weigh under one match: more words placed always wins.
    const offsetWeight = 1 / (Math.max(WORD_BEFORE_NOTE_SECONDS, WORD_AFTER_NOTE_SECONDS) * (words + 1));
    const width = notes + 1;
    const step = new Uint8Array((words + 1) * width); // 0 skip the word, 1 skip the note, 2 match
    let previous = new Float64Array(width);
    for (let j = 1; j <= notes; j++)
        step[j] = 1;
    for (let i = 1; i <= words; i++) {
        const current = new Float64Array(width);
        for (let j = 1; j <= notes; j++) {
            let value = previous[j];
            let how = 0;
            if (current[j - 1] > value) {
                value = current[j - 1];
                how = 1;
            }
            const offset = starts[j - 1] - times[i - 1];
            if (offset >= -WORD_BEFORE_NOTE_SECONDS && offset <= WORD_AFTER_NOTE_SECONDS) {
                const matched = previous[j - 1] + 1 - Math.abs(offset) * offsetWeight;
                if (matched > value) {
                    value = matched;
                    how = 2;
                }
            }
            current[j] = value;
            step[i * width + j] = how;
        }
        previous = current;
    }
    const noteOf = times.map(() => -1);
    for (let i = words, j = notes; i > 0 && j > 0;) {
        const how = step[i * width + j];
        if (how === 2) {
            noteOf[i - 1] = j - 1;
            i--;
            j--;
        } else if (how === 1) {
            j--;
        } else {
            i--;
        }
    }
    return noteOf;
}

/** A chord edit's key: the sheet's bar number and quarter notes into the bar ("3:1.5"). */
export const CHORD_OVERRIDE_KEY = /^(\d+):(\d+(?:\.\d+)?)$/u;

/**
 * The beat map a record's sheet is placed on (after its edits): seconds to
 * tracker beats and back. The sheet editor converts with it too, so an
 * edit lands where the producer will read it.
 */
export function sheetBeatMap(record) {
    const score = applyScoreEdits(record);
    return buildBeatTimeMap(score.beats, score.bpm, Number(record.duration) || 0);
}

export function produceLeadSheet(record, {lyricLines, scaleSnap, song, source, generatedAt, generator = 'lyrics-overlay lead-sheet producer'}) {
    checkRecord(record);
    if (!Array.isArray(lyricLines))
        fail('lyric lines must be a list (empty when the song has none)');
    if (!SCALE_SNAP_MODES.includes(scaleSnap))
        fail(`scale snap "${scaleSnap}" is not one of ${SCALE_SNAP_MODES.join(', ')}`);
    const score = applyScoreEdits(record);
    const [beatsPerBar, denominator] = score.meter;
    const duration = Number(record.duration) || 0;
    const {timeToBeat, beatToTime} = sheetBeatMap(record);
    const report = {
        droppedShortNotes: 0, mergedNotes: 0, splitNotes: 0, octaveFolded: 0, scaleSnapped: 0,
        unplacedWords: 0, ignoredChordOverrides: [], introBars: 0, gridTicks: 0, beatTicks: 0,
    };

    const anchorBeat = Math.round(timeToBeat(score.downbeats[0])) + score.beatShift;
    const alignDown = beat => anchorBeat + Math.floor((beat + 0.05 - anchorBeat) / beatsPerBar) * beatsPerBar;
    // Bar 1 holds the recording's start, so no bar's number depends on what it
    // holds: chord overrides keyed by bar stay put when notes are edited.
    const firstBarBeat = alignDown(timeToBeat(0));

    // Each vocal line: blips dropped, octave slips folded, onsets on one grid
    // for the song, pitches snapped to the key.
    const voiceOf = note => (Number(note.voice) === 2 ? 2 : 1);
    const voices = [1, 2].map(v => {
        const notes = score.notes.filter(note => voiceOf(note) === v);
        const kept = notes.filter(note => note.end - note.start >= MIN_NOTE_SECONDS);
        report.droppedShortNotes += notes.length - kept.length;
        return foldOctaves(kept, report);
    });
    // In x/8 meters the tracker beat is an eighth: eighths are the grid, and
    // triplets of an eighth are not a simple lead sheet's rhythm.
    const grid = denominator === 8 ? 1 : chooseGrid(voices.flat().map(note => timeToBeat(note.start) - anchorBeat));
    // A song on eighth triplets throughout is written in compound time (2/4
    // as 6/8, 3/4 as 9/8, 4/4 as 12/8): each tracker beat a dotted quarter,
    // each triplet a plain eighth, so no beat needs a "3" (docs/product.md,
    // "Triplet songs are written in compound time").
    const compound = denominator === 4 && grid === 1 / 3;
    const ticksPerBeat = compound ? TICKS_PER_QUARTER * 3 / 2 : TICKS_PER_QUARTER * 4 / denominator;
    const gridTicks = Math.round(grid * ticksPerBeat);
    report.gridTicks = gridTicks;
    report.beatTicks = ticksPerBeat;
    const barTicks = beatsPerBar * ticksPerBeat;
    // Note and lyric positions are whole ticks from the start of bar 1: a
    // triplet grid point has no exact binary fraction of a beat, so the same
    // point reached two ways could differ in its last bit and a note between
    // them would round to no length at all.
    const gridSteps = beats => Math.round(beats / grid) * gridTicks;
    const tickOf = beat => gridSteps(beat - firstBarBeat);
    const positionOf = tick => ({bar: Math.floor(tick / barTicks) + 1, tick: tick % barTicks});
    const sources = {};
    const [melody, second] = voices.map((notes, v) => {
        const prefix = v === 0 ? 'm-' : 'v-';
        let line = notes.map(note => {
            const onset = Math.max(0, tickOf(timeToBeat(note.start)));
            const length = timeToBeat(note.end) - timeToBeat(note.start);
            const midi = snapPitchToScale(note.pitch, length, score.key, scaleSnap);
            if (midi !== Math.round(note.pitch))
                report.scaleSnapped++;
            return {id: `${prefix}${note.id}`, onset, end: onset + Math.max(gridTicks, gridSteps(length)), midi, start: note.start, length, note};
        }).sort((a, b) => a.onset - b.onset || b.length - a.length);
        line = line.filter((note, i) => {
            const keep = i === 0 || note.onset > line[i - 1].onset;
            if (!keep)
                report.mergedNotes++;
            return keep;
        });
        line.forEach((note, i) => {
            const next = line[i + 1];
            // One line: a note ends where the next starts; a gap under one grid step is closed.
            if (next && (note.end > next.onset || next.onset - note.end < gridTicks))
                note.end = next.onset;
            note.end = Math.min(note.end, note.onset + 2 * barTicks);
            sources[note.id] = {
                recordId: String(note.note.id), pitch: note.note.pitch, startSeconds: note.note.start,
                endSeconds: note.note.end, edited: Boolean(note.note.edited), added: Boolean(note.note.added),
            };
        });
        return line;
    });

    // Lyric words: the lyric lines timed against the vocal's Whisper words,
    // or those words themselves when the song has no lyric lines.
    const lines = lyricLines.filter(line => Number.isFinite(line.time) && String(line.text ?? '').trim())
        .sort((a, b) => a.time - b.time);
    const words = [];
    const lineWindows = [];
    lines.forEach((line, i) => {
        const end = i + 1 < lines.length ? lines[i + 1].time : Math.max(duration, line.time + 4);
        lineWindows.push({from: line.time - WORD_BEFORE_NOTE_SECONDS, to: end});
        const timed = alignDisplayWordsToAudio(parseDisplayWords(line.text), score.words ?? [], line.time, end);
        timed.forEach((word, k) => words.push({text: word.text, start: word.start, heard: word.matched, line: i, lineEnd: k === timed.length - 1}));
    });
    if (!lines.length) {
        for (const word of score.words ?? []) {
            const text = String(word.word ?? '').trim();
            if (text && Number.isFinite(Number(word.start)))
                words.push({text, start: Number(word.start), heard: true, line: null, lineEnd: false});
        }
    }

    // A heard word that no note starts near but that is sung inside a held
    // note re-sings that note's pitch: the extractor hears one note while the
    // pitch does not move. Split the note there, on the grid, so the word has
    // a note of its own. (On 41 real songs, 61 % of the words left without a
    // note were inside a held note or crowded onto one note start.) Words
    // Whisper did not hear have no time of their own and split nothing.
    if (melody.length) {
        const heard = words.filter(word => word.heard && word.text.length <= MAX_SYLLABLE_TEXT);
        const placedFirst = matchInOrder(heard.map(word => word.start), melody.map(note => note.start));
        const cutsByNote = new Map();
        heard.forEach((word, k) => {
            if (placedFirst[k] >= 0)
                return;
            const tick = tickOf(timeToBeat(word.start));
            const held = melody.find(note => note.onset < tick && tick < note.end);
            if (held && !(cutsByNote.get(held) ?? []).some(cut => cut.tick === tick))
                cutsByNote.set(held, [...(cutsByNote.get(held) ?? []), {tick, start: word.start}]);
        });
        for (const [held, cuts] of cutsByNote) {
            cuts.sort((a, b) => a.tick - b.tick);
            const pieces = cuts.map((cut, i) => ({
                ...held, id: `${held.id}~${i + 2}`, onset: cut.tick, start: cut.start, end: cuts[i + 1]?.tick ?? held.end,
            }));
            held.end = cuts[0].tick;
            melody.splice(melody.indexOf(held) + 1, 0, ...pieces);
            for (const piece of pieces)
                sources[piece.id] = sources[held.id];
            report.splitNotes += pieces.length;
        }
    }

    // Chords on the beat, in the lead-sheet vocabulary.
    const chordBeats = [];
    for (const chord of score.chords) {
        const quality = RECORD_QUALITIES[chord.quality];
        if (!quality)
            fail(`analysis chord quality "${chord.quality}" has no lead-sheet quality`);
        chordBeats.push({beat: Math.round(timeToBeat(chord.start)), root: chord.root, quality, bass: null});
    }

    // Bars: from the recording's start to the bar holding the last chord, note or word.
    const contentEnds = [...melody, ...second].map(n => firstBarBeat + n.end / ticksPerBeat).concat(words.map(w => timeToBeat(w.start) + 1));
    if (chordBeats.length)
        contentEnds.push(chordBeats.at(-1).beat + 1);
    if (!contentEnds.length)
        fail('analysis record has no chords, notes or lyrics to write');
    const lastBarBeat = alignDown(Math.max(...contentEnds) - 0.1);
    const barCount = Math.round((lastBarBeat - firstBarBeat) / beatsPerBar) + 1;
    if (melody.length)
        report.introBars = Math.floor(melody[0].onset / barTicks);
    const bars = [];
    for (let k = 0; k < barCount; k++) {
        const startBeat = firstBarBeat + k * beatsPerBar;
        // Extrapolating before the first tracked beat can fall before 0 s.
        const startSeconds = Math.max(0, beatToTime(startBeat));
        bars.push({
            number: k + 1,
            startSeconds: Math.round(startSeconds * 1000) / 1000,
            endSeconds: Math.round(beatToTime(startBeat + beatsPerBar) * 1000) / 1000,
        });
    }
    const position = beat => {
        const rel = beat - firstBarBeat;
        const bar = Math.floor(rel / beatsPerBar + 1e-9);
        return {bar: bar + 1, tick: Math.round((rel - bar * beatsPerBar) * ticksPerBeat)};
    };
    const absTicks = beat => Math.round((beat - firstBarBeat) * ticksPerBeat);

    // Chord overrides replace or remove detected chords. Keys are
    // "bar:quarters", the sheet's bar number and quarter notes into the bar.
    const chordAt = new Map();
    for (const chord of chordBeats)
        if (chord.beat >= firstBarBeat && !chordAt.has(chord.beat))
            chordAt.set(chord.beat, chord);
    for (const [key, symbol] of Object.entries(score.chordOverrides ?? {})) {
        const match = CHORD_OVERRIDE_KEY.exec(key);
        const bar = match ? Number(match[1]) : NaN;
        const tick = match ? Math.round(Number(match[2]) * TICKS_PER_QUARTER) : NaN;
        if (!(bar >= 1 && bar <= barCount && tick < beatsPerBar * ticksPerBeat)) {
            report.ignoredChordOverrides.push(key);
            continue;
        }
        const beat = firstBarBeat + (bar - 1) * beatsPerBar + tick / ticksPerBeat;
        if (!symbol) {
            chordAt.delete(beat);
            continue;
        }
        const parsed = parseChordSymbol(symbol);
        if (!parsed) {
            report.ignoredChordOverrides.push(key);
            continue;
        }
        chordAt.set(beat, {beat, ...parsed});
    }
    const chords = [];
    for (const chord of [...chordAt.values()].sort((a, b) => a.beat - b.beat)) {
        const prev = chords.at(-1);
        if (prev && prev.root === chord.root && prev.quality === chord.quality && prev.bass === chord.bass)
            continue;
        if (chord.beat >= firstBarBeat + barCount * beatsPerBar)
            continue;
        chords.push(chord);
    }

    const notesOut = line => line.map(note => ({
        id: note.id, ...positionOf(note.onset), durationTicks: note.end - note.onset, midi: note.midi,
    }));
    const melodyOut = notesOut(melody);

    // Lyrics with a melody: the words Whisper heard go on note starts near
    // them, in order (matchInOrder). The words of a line it did not hear are spread
    // over the free notes of that line between their heard neighbours, as the
    // line was sung. A word left without a note is sung with the word before
    // it (or, at the start, the word after). Without a melody words sit on
    // the eighth grid.
    const noteOf = words.map(() => -1);
    if (melody.length) {
        const heard = words.flatMap((word, wi) => (word.heard && word.text.length <= MAX_SYLLABLE_TEXT ? [wi] : []));
        matchInOrder(heard.map(wi => words[wi].start), melody.map(note => note.start))
            .forEach((note, k) => { noteOf[heard[k]] = note; });
        let prevNote = -1;
        for (let a = 0; a < words.length;) {
            if (words[a].heard || words[a].text.length > MAX_SYLLABLE_TEXT) {
                prevNote = Math.max(prevNote, noteOf[a]);
                a++;
                continue;
            }
            let b = a;
            while (b < words.length && !words[b].heard && words[b].line === words[a].line && words[b].text.length <= MAX_SYLLABLE_TEXT)
                b++;
            const nextHeard = noteOf.slice(b).find(i => i >= 0) ?? melody.length;
            const window = lineWindows[words[a].line];
            const free = [];
            for (let i = prevNote + 1; i < nextHeard; i++) {
                if (melody[i].start >= window.from && melody[i].start < window.to)
                    free.push(i);
            }
            const run = b - a;
            for (let k = 0; k < run && free.length; k++) {
                noteOf[a + k] = run <= free.length
                    ? free[run === 1 ? 0 : Math.round(k * (free.length - 1) / (run - 1))]
                    : free[Math.floor(k * free.length / run)];
            }
            for (let k = a; k < b; k++)
                prevNote = Math.max(prevNote, noteOf[k]);
            a = b;
        }
    }
    const placed = [];
    let carried = null;
    words.forEach((word, wi) => {
        if (word.text.length > MAX_SYLLABLE_TEXT) {
            report.unplacedWords++;
            return;
        }
        let tick = null;
        if (!melody.length)
            tick = Math.max(0, Math.round((timeToBeat(word.start) - firstBarBeat) * ticksPerBeat / EIGHTH_TICKS) * EIGHTH_TICKS);
        else if (noteOf[wi] >= 0)
            tick = melody[noteOf[wi]].onset;
        else
            report.unplacedWords++;
        if (tick === null) {
            if (placed.length)
                placed.at(-1).parts.push(word);
            else
                carried = [...(carried ?? []), word];
            return;
        }
        placed.push({tick, parts: [...(carried ?? []), word]});
        carried = null;
    });
    placed.sort((a, b) => a.tick - b.tick);
    const lyricsOut = [];
    for (const entry of placed) {
        const prev = lyricsOut.at(-1);
        const parts = prev && prev.tick === entry.tick ? [...prev.parts, ...entry.parts] : entry.parts;
        const kept = [];
        for (const part of parts) {
            if ([...kept, part].map(w => w.text).join(' ').length > MAX_SYLLABLE_TEXT)
                report.unplacedWords++;
            else
                kept.push(part);
        }
        if (prev && prev.tick === entry.tick)
            prev.parts = kept;
        else
            lyricsOut.push({tick: entry.tick, parts: kept});
    }

    // L3 left hand: each chord, re-struck at every bar line it crosses.
    const accompaniment = [];
    if (melodyOut.length) {
        const endBeat = firstBarBeat + barCount * beatsPerBar;
        chords.forEach((chord, i) => {
            if (chord.quality === 'no-chord')
                return;
            const stop = i + 1 < chords.length ? chords[i + 1].beat : endBeat;
            let from = chord.beat;
            while (from < stop) {
                const barEnd = alignDown(from) + beatsPerBar;
                const to = Math.min(stop, barEnd);
                accompaniment.push({
                    id: `a-${accompaniment.length + 1}`, ...position(from), durationTicks: absTicks(to) - absTicks(from),
                    hand: 'left', midis: leftHandVoicing(chord),
                });
                from = to;
            }
        });
    }

    const keyType = MAJOR_THIRD_SCALES.has(score.key.type) ? 'major' : 'minor';
    const level = !melodyOut.length ? 'L1' : accompaniment.length ? 'L3' : 'L2';
    const sheet = validateLeadSheet({
        format: 'lead-sheet',
        version: 1,
        level,
        song,
        source,
        provenance: {generator, generatedAt},
        pickupTicks: 0,
        bars,
        meters: [compound ? {bar: 1, numerator: beatsPerBar * 3, denominator: 8} : {bar: 1, numerator: beatsPerBar, denominator}],
        keys: [{bar: 1, root: score.key.root, type: keyType}],
        tempos: [{bar: 1, quarterNotesPerMinute: Math.round(score.bpm * ticksPerBeat / TICKS_PER_QUARTER * 10) / 10}],
        sections: [],
        chords: chords.map(chord => ({...position(chord.beat), root: chord.root, quality: chord.quality, bass: chord.bass})),
        lyrics: lyricsOut.map(entry => ({
            ...positionOf(entry.tick),
            text: entry.parts.map(w => w.text).join(' '),
            hyphenToNext: false,
            lineEnd: entry.parts.some(w => w.lineEnd),
        })),
        melody: melodyOut,
        accompaniment,
    });
    return {sheet, secondVoice: notesOut(second), sources, report};
}

export function isProducerError(error) {
    return error instanceof ProducerError;
}
