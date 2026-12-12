// Engraves the overlay's lead-sheet page from the canonical lead sheet that
// shared/lead-sheet-producer.js makes of an analysis record: measures of
// notes, rests, ties, beams, accidentals, chord symbols and lyrics, and the
// harmony part's own staff, grouped into systems. The Cairo painter
// (shared/score-painter.js) and the settings page draw this layout. Every
// analysis-to-notation decision (bars, quantization, pitch, lyric placement)
// is the producer's; this file only decides how the notation is written.
// Free of GNOME, Cairo and Node dependencies, like shared/score-layout.js.

import {harmonize, isHarmonyError} from './harmony.js';
import {TICKS_PER_QUARTER, barTimeline, chordSymbol, secondsAtTick, ticksPerBar} from './lead-sheet.js';
import {produceLeadSheet, sheetBeatMap} from './lead-sheet-producer.js';
import {keyName, noteLabel, pitchClassNames} from './scales.js';
import {MIN_VOICE_RANGE} from './voice-range.js';
import {
    MIDDLE_STAFF_STEP, STAFF_BOTTOM_STEP, STAFF_TOP_STEP, applyScoreEdits, chooseClef,
    decomposeRhythm, keySignatureFor, scaleDegreeLabel, spellMidi,
} from './score-layout.js';

const Q = TICKS_PER_QUARTER;
export const VOICE_MODES = Object.freeze(['both', 'top', 'bottom']);
/** The harmony practice part: none, or one part below or above the melody on its own staff. */
export const HARMONY_MODES = Object.freeze(['off', 'below', 'above']);
/** In "bottom" mode a lead note is hidden where the second voice overlaps it by this much (an eighth of a beat). */
const VOICE_OVERLAP_TICKS = 3;

function snapBeats(v) {
    return Math.round(v * 4) / 4;
}

/** Rests filling `durBeats` from `startBeatInBar` (sixteenth grid). */
function packRestSpan(startBeatInBar, durBeats, barBeats) {
    const rests = [];
    let pos = snapBeats(startBeatInBar);
    let rem = snapBeats(durBeats);
    while (rem >= 0.25) {
        let pick;
        let fig;
        const onBarStart = Math.abs(pos) < 0.01;
        const onBeat = Math.abs(pos - Math.round(pos)) < 0.01;
        const onHalf = onBarStart || (barBeats >= 4 && Math.abs(pos - 2) < 0.01);
        if (onBarStart && rem >= barBeats - 0.01) {
            pick = barBeats;
            fig = {figure: 'whole', dots: 0, wholeBar: true};
        } else if (onHalf && rem >= 2 - 0.01) {
            pick = 2;
            fig = {figure: 'half', dots: 0};
        } else if (onBeat && rem >= 1.5 - 0.01 && Math.abs((pos + 1.5) - barBeats) < 0.01 && barBeats === 3) {
            pick = 1.5;
            fig = {figure: 'quarter', dots: 1};
        } else if (onBeat && rem >= 1 - 0.01) {
            pick = 1;
            fig = {figure: 'quarter', dots: 0};
        } else if (Math.abs(pos * 2 - Math.round(pos * 2)) < 0.01 && rem >= 0.5 - 0.01) {
            pick = 0.5;
            fig = {figure: 'eighth', dots: 0};
        } else {
            pick = 0.25;
            fig = {figure: 'sixteenth', dots: 0};
        }
        rests.push({kind: 'rest', beatInBar: pos, beats: pick, figure: fig.figure, dots: fig.dots, wholeBar: Boolean(fig.wholeBar)});
        pos = snapBeats(pos + pick);
        rem = snapBeats(rem - pick);
    }
    return rests;
}

/** Figures for a straight (sixteenth-grid) note; a 4/4 note crossing mid-bar off the beat is split there. */
function straightFigures(startBeat, durBeats, barBeats) {
    if (barBeats === 4 && startBeat > 0.01 && startBeat < 2 && startBeat + durBeats > 2.01
        && !(Math.abs(startBeat - 1) < 0.01 && Math.abs(durBeats - 2) < 0.01)) {
        const left = snapBeats(2 - startBeat);
        return [...decomposeRhythm(left, false), ...decomposeRhythm(snapBeats(durBeats - left), false)];
    }
    return decomposeRhythm(durBeats, false);
}

/** Splits [tick, tick + ticks) at beat lines into the part before the first beat, whole beats, and the part after. */
function splitAtBeats(tick, ticks, beatTicks) {
    const parts = [];
    const end = tick + ticks;
    let t = tick;
    if (t % beatTicks) {
        const stop = Math.min(end, t - (t % beatTicks) + beatTicks);
        parts.push([t, stop - t]);
        t = stop;
    }
    const wholeEnd = end - (end % beatTicks);
    if (wholeEnd > t) {
        parts.push([t, wholeEnd - t]);
        t = wholeEnd;
    }
    if (end > t)
        parts.push([t, end - t]);
    return parts;
}

/** 6/8, 9/8 and 12/8: felt in dotted quarters, three eighths each. */
const isCompound = meter => meter.denominator === 8 && meter.numerator % 3 === 0 && meter.numerator > 3;
const DOTTED_QUARTER = Q * 3 / 2;

/** Quarter notes in the beat a meter is felt in: a dotted quarter in compound time, else the denominator's note. */
function quartersPerFeltBeat(meter) {
    return isCompound(meter) ? 1.5 : 4 / meter.denominator;
}

/**
 * Compound time shows its beats: a note or rest is split at the dotted
 * quarters it crosses; whole beats are dotted quarters, two at a time dotted
 * halves. Inside a beat, notes take plain figures (♪♩ is fine), but silence
 * after the beat's first eighth stays in eighth rests, never a quarter rest.
 */
function compoundNoteFigures(tick, ticks) {
    return splitAtBeats(tick, ticks, DOTTED_QUARTER).flatMap(([t, n]) => {
        let figs;
        if (t % DOTTED_QUARTER === 0 && n % DOTTED_QUARTER === 0) {
            figs = [];
            for (let beats = n / DOTTED_QUARTER; beats > 0; beats -= 2)
                figs.push(...decomposeRhythm(beats >= 2 ? 3 : 1.5, false));
        } else {
            figs = decomposeRhythm(n / Q, false);
        }
        const out = [];
        let at = t;
        for (const fig of figs) {
            out.push({tick: at, ticks: Math.round(fig.beats * Q), fig});
            at += Math.round(fig.beats * Q);
        }
        out.at(-1).ticks = t + n - out.at(-1).tick;
        return out;
    });
}

function compoundRests(tick, ticks, barTicks) {
    const rest = (t, n, figure, dots, wholeBar = false) => ({kind: 'rest', beatInBar: t / Q, beats: n / Q, figure, dots, wholeBar});
    if (tick === 0 && ticks === barTicks)
        return [rest(0, ticks, 'whole', 0, true)];
    return splitAtBeats(tick, ticks, DOTTED_QUARTER).flatMap(([t, n]) => {
        const out = [];
        let at = t;
        const end = t + n;
        while (at < end) {
            const left = end - at;
            const onBeat = at % DOTTED_QUARTER === 0;
            // 12/8: a silent half bar is one dotted half rest.
            if (onBeat && left >= 2 * DOTTED_QUARTER && barTicks === 4 * DOTTED_QUARTER && at % (2 * DOTTED_QUARTER) === 0) {
                out.push(rest(at, 2 * DOTTED_QUARTER, 'half', 1));
                at += 2 * DOTTED_QUARTER;
            } else if (onBeat && left >= DOTTED_QUARTER) {
                out.push(rest(at, DOTTED_QUARTER, 'quarter', 1));
                at += DOTTED_QUARTER;
            } else if (onBeat && left >= Q) {
                out.push(rest(at, Q, 'quarter', 0));
                at += Q;
            } else if (at % (Q / 2) === 0 && left >= Q / 2) {
                out.push(rest(at, Q / 2, 'eighth', 0));
                at += Q / 2;
            } else {
                out.push(rest(at, Q / 4, 'sixteenth', 0));
                at += Q / 4;
            }
        }
        return out;
    });
}

// The producer writes triplet songs in compound time, so every position is
// on the sixteenth grid; anything else is a producer bug.
function requireSixteenths(what, tick, ticks) {
    if (tick % 6 !== 0 || ticks % 6 !== 0)
        throw new Error(`lead-sheet engraver: a ${what} at tick ${tick} lasting ${ticks} ticks is off the sixteenth grid`);
}

/** [{tick, ticks, fig}] for a note piece inside one bar. */
function noteFigures(tick, ticks, barBeats, compound) {
    requireSixteenths('note', tick, ticks);
    if (compound)
        return compoundNoteFigures(tick, ticks);
    const out = [];
    let at = tick;
    for (const fig of straightFigures(tick / Q, ticks / Q, barBeats)) {
        const len = Math.round(fig.beats * Q);
        out.push({tick: at, ticks: len, fig});
        at += len;
    }
    // decomposeRhythm may round a length; the last figure ends where the note does.
    out.at(-1).ticks = tick + ticks - out.at(-1).tick;
    return out;
}

/** Rest items filling [tick, tick + ticks) of one bar. */
function restItems(tick, ticks, barBeats, compound) {
    requireSixteenths('rest', tick, ticks);
    return compound ? compoundRests(tick, ticks, barBeats * Q) : packRestSpan(tick / Q, ticks / Q, barBeats);
}

function recordSource(record) {
    if (typeof record.videoId !== 'string')
        throw new Error('lead-sheet engraver: the analysis record has no videoId');
    return {kind: 'youtube', videoId: record.videoId};
}

/**
 * Builds the overlay's lead-sheet page for an analysis record: the producer
 * makes the canonical sheet, this engraves it. Returns null when the song
 * has no sung notes to draw. Throws (with the producer's message) on a
 * record the producer cannot read, such as one from an older extractor.
 * @param {any} record analysis record, version 2, with the owner's `edits`
 * @param {{
 *   lyricLines: {time: number, text: string}[],
 *   scaleSnap: 'soft'|'strict'|'off',
 *   harmony?: 'off'|'below'|'above',
 *   voiceRange?: {low: number, high: number}|null,
 *   voiceMode?: 'both'|'top'|'bottom',
 *   barsPerSystem?: number,
 *   showChords?: boolean,
 * }} options
 */
export function buildLeadSheet(record, {
    lyricLines,
    scaleSnap,
    harmony = 'off',
    voiceRange = null,
    voiceMode = 'both',
    barsPerSystem = 6,
    showChords = true,
}) {
    if (!VOICE_MODES.includes(voiceMode))
        throw new Error(`lead-sheet engraver: voice mode "${voiceMode}" is not one of ${VOICE_MODES.join(', ')}`);
    if (!HARMONY_MODES.includes(harmony))
        throw new Error(`lead-sheet engraver: harmony "${harmony}" is not one of ${HARMONY_MODES.join(', ')}`);
    if (voiceRange !== null && !(Number.isInteger(voiceRange?.low) && Number.isInteger(voiceRange?.high)
        && voiceRange.low >= 21 && voiceRange.high <= 108 && voiceRange.high - voiceRange.low >= MIN_VOICE_RANGE))
        throw new Error(`lead-sheet engraver: voice range ${JSON.stringify(voiceRange)} is not two MIDI notes at least ${MIN_VOICE_RANGE} apart`);
    const produced = produceLeadSheet(record, {
        lyricLines,
        scaleSnap,
        song: {title: null, artist: null},
        source: recordSource(record),
        generatedAt: new Date().toISOString(),
    });
    if (!produced.sheet.melody.length && !produced.secondVoice.length)
        return null;
    const score = applyScoreEdits(record);
    const {part, error, limited} = harmonyPart(produced.sheet, harmony, voiceRange);
    const layout = engrave(produced, {
        displayKey: score.key,
        clefOverride: score.clefOverride,
        edited: score.edited,
        harmony,
        harmonyNotes: part?.notes ?? [],
        harmonyError: error,
        voiceMode,
        barsPerSystem,
        showChords,
    });
    layout.voiceRange = voiceRangeReport(produced.sheet, voiceRange);
    // What the singer's range changed on this sheet, each said once
    // (docs/product.md, "Singability limits and the singer's range").
    layout.rangeNotices = part && limited
        ? [{kind: 'harmony', text: `Harmony kept within your range, ${layout.voiceRange.lowName} to ${layout.voiceRange.highName}`}]
        : [];
    layout.harmonyRangeLimited = limited;
    return layout;
}

/**
 * The singer's range as the sheet shows it, with the melody's notes below
 * and above it counted (the singability check when a range is set), or null.
 */
function voiceRangeReport(sheet, range) {
    if (!range)
        return null;
    const names = pitchClassNames(null);
    return {
        low: range.low,
        high: range.high,
        lowName: noteLabel(range.low, names),
        highName: noteLabel(range.high, names),
        below: sheet.melody.filter(n => n.midi < range.low).length,
        above: sheet.melody.filter(n => n.midi > range.high).length,
    };
}

/**
 * The practice part for `mode` from shared/harmony.js, which writes it by the
 * rules of part writing. It stays within an octave of the melody on its side
 * (docs/product.md, "Harmony is for practice") and, when the singer has set
 * a range, inside it (`limited` when that narrowed the part's notes). A part
 * that cannot be written comes back as `error`, shown beside the sheet,
 * which is still drawn.
 */
function harmonyPart(sheet, mode, range) {
    if (mode === 'off')
        return {part: null, error: null, limited: false};
    if (!sheet.melody.length)
        return {part: null, error: 'the sheet has no melody to harmonize', limited: false};
    const pitches = sheet.melody.map(n => n.midi);
    const low = Math.min(...pitches);
    const high = Math.max(...pitches);
    const near = mode === 'below'
        ? {low: Math.max(21, low - 12), high: high - 1}
        : {low: low + 1, high: Math.min(108, high + 12)};
    const allowed = range
        ? {low: Math.max(near.low, range.low), high: Math.min(near.high, range.high)}
        : near;
    const limited = allowed.low !== near.low || allowed.high !== near.high;
    const names = pitchClassNames(null);
    const noRoom = range
        ? `your range, ${noteLabel(range.low, names)} to ${noteLabel(range.high, names)}, leaves no room for a part ${mode} this melody`
        : `there is no room for a part ${mode} this melody`;
    if (allowed.high - allowed.low < MIN_VOICE_RANGE)
        return {part: null, error: noRoom, limited};
    const part = {name: 'Harmony', ...allowed};
    const voices = mode === 'below' ? [{name: 'Melody', melody: true}, part] : [part, {name: 'Melody', melody: true}];
    try {
        const written = harmonize(sheet, {voices}).parts[0];
        // A part that rests throughout (every melody note too far from the
        // window to take a note within an octave of it) is no part.
        if (!written.notes.length)
            return {part: null, error: noRoom, limited};
        return {part: written, error: null, limited};
    } catch (error) {
        if (!isHarmonyError(error))
            throw error;
        return {part: null, error: error.message, limited};
    }
}

function engrave({sheet, secondVoice, sources, report}, {displayKey, clefOverride, edited, harmony, harmonyNotes, harmonyError, voiceMode, barsPerSystem, showChords}) {
    const meter = sheet.meters[0];
    const barTicks = ticksPerBar(meter);
    const barBeats = barTicks / Q;
    const compound = isCompound(meter);
    const timeline = barTimeline(sheet);
    const secondsAt = tick => secondsAtTick(timeline, tick);
    const keySig = keySignatureFor(displayKey);
    const names = pitchClassNames(displayKey);
    const absOf = item => timeline[item.bar - 1].startTick + item.tick;

    const toNote = voice => n => ({id: n.id, voice, start: absOf(n), end: absOf(n) + n.durationTicks, midi: n.midi, lyric: '', source: sources[n.id]});
    const lead = sheet.melody.map(toNote(1));
    const backing = secondVoice.map(toNote(2));
    let drawn;
    if (!backing.length || !lead.length || voiceMode === 'both')
        drawn = [...lead, ...backing];
    else if (voiceMode === 'top')
        drawn = lead;
    else
        drawn = [...backing, ...lead.filter(n => !backing.some(b => Math.min(n.end, b.end) - Math.max(n.start, b.start) >= VOICE_OVERLAP_TICKS))];
    drawn.sort((a, b) => a.start - b.start || a.voice - b.voice);
    // Each record note's whole produced length, pieces hidden by the voice
    // mode included: what a note edit changes.
    const recordNoteTicks = {};
    for (const n of [...lead, ...backing])
        recordNoteTicks[n.source.recordId] = (recordNoteTicks[n.source.recordId] ?? 0) + n.end - n.start;
    const hasMultipleVoices = drawn.some(n => n.voice === 1) && drawn.some(n => n.voice === 2);

    const clefFor = notes => chooseClef(null, notes.map(n => ({pitch: n.midi, durBeats: (n.end - n.start) / Q}))).clef;
    const clef = clefOverride === 'treble' || clefOverride === 'treble-8vb' ? clefOverride : clefFor(drawn);
    const octaveShift = clef === 'treble-8vb' ? 1 : 0;

    // The harmony part sings the melody's rhythm; each note follows the
    // melody note it harmonizes (for highlighting while it plays) and is not
    // a record note, so nothing edits it.
    const harmonyDrawn = harmonyNotes.map(n => {
        const melodySource = sources[n.melodyId];
        return {
            id: n.id,
            voice: 1,
            start: absOf(n),
            end: absOf(n) + n.durationTicks,
            midi: n.midi,
            lyric: '',
            followsNoteId: melodySource.recordId,
            source: {
                recordId: `harmony:${melodySource.recordId}`,
                pitch: n.midi,
                startSeconds: melodySource.startSeconds,
                endSeconds: melodySource.endSeconds,
                edited: false,
                added: false,
            },
        };
    });
    const harmonyClef = harmonyDrawn.length ? clefFor(harmonyDrawn) : null;
    const harmonyShift = harmonyClef === 'treble-8vb' ? 1 : 0;

    // Lyrics sit on the drawn note starting where the producer put them
    // (the lead's, or in "bottom" mode the second voice's nearest start).
    let unplacedLyrics = 0;
    for (const lyric of sheet.lyrics) {
        const at = absOf(lyric);
        const target = drawn.find(n => n.start === at && n.voice === 1)
            ?? drawn.find(n => n.start === at)
            ?? drawn.filter(n => Math.abs(n.start - at) <= Q).sort((a, b) => Math.abs(a.start - at) - Math.abs(b.start - at))[0];
        if (!target) {
            unplacedLyrics++;
            continue;
        }
        target.lyric = target.lyric ? `${target.lyric} ${lyric.text}` : lyric.text;
    }

    // Note pieces per bar, tied across bar lines.
    const piecesPerBar = notes => {
        const perBar = timeline.map(() => []);
        for (const n of notes) {
            let cursor = n.start;
            let pieceIdx = 0;
            while (cursor < n.end) {
                const barIdx = Math.floor(cursor / barTicks);
                const barStart = timeline[barIdx].startTick;
                const take = Math.min(n.end, barStart + barTicks) - cursor;
                perBar[barIdx].push({
                    note: n,
                    pieceIdx,
                    tick: cursor - barStart,
                    ticks: take,
                    tieFromPrev: pieceIdx > 0,
                    tieToNext: cursor + take < n.end,
                });
                cursor += take;
                pieceIdx++;
            }
        }
        return perBar;
    };
    const barPieces = piecesPerBar(drawn);
    const harmonyBarPieces = piecesPerBar(harmonyDrawn);

    const rawMeasures = timeline.map((bar, barIdx) => {
        const barNumber = bar.number;
        const pieces = barPieces[barIdx];
        const barAccidental = new Map();
        const items = [];
        const polyMeasure = pieces.some(p => p.note.voice === 2) && pieces.some(p => p.note.voice === 1);
        const primaryPieces = polyMeasure ? pieces.filter(p => p.note.voice === 1) : pieces;
        const secondaryPieces = polyMeasure ? pieces.filter(p => p.note.voice === 2) : [];

        // One staff's notes and rests: the melody staff by default, or the
        // harmony staff with its own list, accidentals and clef shift.
        const emitPieces = (list, {emitRests, forcedStemDir, out = items, accidentals = barAccidental, shift = octaveShift}) => {
            let cursor = 0;
            const rests = (from, to) => {
                for (const rest of restItems(from, to - from, barBeats, compound))
                    out.push(rest);
            };
            for (const p of list) {
                const {note} = p;
                if (emitRests && p.tick > cursor)
                    rests(cursor, p.tick);
                const rawMidi = Math.round(note.source.pitch);
                const midi = note.midi;
                const snapDelta = midi - rawMidi;
                const spelled = spellMidi(midi, keySig, shift);
                const rawSpelled = snapDelta !== 0 ? spellMidi(rawMidi, keySig, shift) : spelled;
                const accKey = `${spelled.octave}:${spelled.letter}`;
                const curAlter = accidentals.has(accKey) ? accidentals.get(accKey) : keySig.defaultAlter[spelled.letter];
                let accidental = null;
                if (!p.tieFromPrev && spelled.alter !== curAlter) {
                    accidental = spelled.alter === 1 ? 'sharp' : spelled.alter === -1 ? 'flat' : 'natural';
                    accidentals.set(accKey, spelled.alter);
                }
                const figs = noteFigures(p.tick, p.ticks, barBeats, compound);
                figs.forEach((f, fi) => {
                    const absStart = bar.startTick + f.tick;
                    out.push({
                        kind: 'note',
                        // The note's own id: two sheet notes split from one record note share its recordId.
                        id: `${note.id}:${p.pieceIdx}:${fi}`,
                        noteId: note.source.recordId,
                        voice: note.voice,
                        barNumber,
                        beatInBar: f.tick / Q,
                        beats: f.ticks / Q,
                        start: secondsAt(absStart),
                        end: secondsAt(absStart + f.ticks),
                        rawStart: note.source.startSeconds,
                        rawEnd: note.source.endSeconds,
                        midi,
                        rawPitch: note.source.pitch,
                        rawMidi,
                        rawWrittenStep: rawSpelled.writtenStep,
                        rawNoteName: rawSpelled.noteName,
                        snapDelta,
                        snapCents: Math.round((midi - note.source.pitch) * 100),
                        writtenStep: spelled.writtenStep,
                        noteName: spelled.noteName,
                        degree: scaleDegreeLabel(midi, displayKey),
                        accidental: fi === 0 ? accidental : null,
                        figure: f.fig.figure,
                        dots: f.fig.dots,
                        flags: f.fig.flags,
                        hollow: f.fig.hollow,
                        stem: f.fig.stem,
                        stemDir: forcedStemDir ?? (spelled.writtenStep >= MIDDLE_STAFF_STEP ? -1 : 1),
                        headShiftX: 0,
                        beamGroup: null,
                        tieFromPrev: (fi === 0 && p.tieFromPrev) || fi > 0,
                        tieToNext: fi + 1 < figs.length || p.tieToNext,
                        lyric: fi === 0 && p.pieceIdx === 0 ? note.lyric : '',
                        followsNoteId: note.followsNoteId ?? null,
                        edited: note.source.edited,
                        added: note.source.added,
                    });
                });
                cursor = p.tick + p.ticks;
            }
            if (emitRests && barTicks > cursor)
                rests(cursor, barTicks);
        };

        emitPieces(primaryPieces, {emitRests: true, forcedStemDir: polyMeasure ? 1 : null});
        if (secondaryPieces.length)
            emitPieces(secondaryPieces, {emitRests: false, forcedStemDir: -1});

        // Simultaneous notes a second apart: the lower voice's head moves aside.
        if (polyMeasure) {
            const v1Notes = items.filter(it => it.kind === 'note' && it.voice === 1);
            for (const n2 of items.filter(it => it.kind === 'note' && it.voice === 2)) {
                if (v1Notes.some(n1 => Math.abs(n1.beatInBar - n2.beatInBar) < 0.01 && Math.abs(n1.writtenStep - n2.writtenStep) <= 1))
                    n2.headShiftX = 1;
            }
        }

        // Beams join flagged notes of one voice inside a beat group.
        const beatGroupSize = meter.denominator === 8 ? 1.5 : (barBeats === 4 ? 2 : 1);
        let nextBeamId = 1;
        const beamVoice = (voiceFilter, forcedDir, list = items, prefix = '') => {
            let run = [];
            let runGroup = null;
            const flushBeam = () => {
                if (run.length >= 2) {
                    const avgStep = run.reduce((s, it) => s + it.writtenStep, 0) / run.length;
                    const dir = forcedDir ?? (avgStep >= MIDDLE_STAFF_STEP ? -1 : 1);
                    const gid = `${prefix}${barNumber}:${nextBeamId++}`;
                    for (const it of run) {
                        it.beamGroup = gid;
                        it.stemDir = dir;
                    }
                }
                run = [];
                runGroup = null;
            };
            for (const it of list) {
                if (it.kind === 'note' && (voiceFilter === null || it.voice === voiceFilter)) {
                    if (it.flags >= 1) {
                        const group = Math.floor((it.beatInBar + 0.001) / beatGroupSize);
                        if (run.length && (group !== runGroup || run.length >= 4))
                            flushBeam();
                        runGroup = group;
                        run.push(it);
                    } else {
                        flushBeam();
                    }
                } else if (it.kind === 'rest' && (voiceFilter === null || voiceFilter === 1)) {
                    flushBeam();
                }
            }
            flushBeam();
        };
        if (polyMeasure) {
            beamVoice(1, 1);
            beamVoice(2, -1);
        } else {
            beamVoice(null, null);
        }

        // The harmony staff: its own accidentals and beams, rests where the part rests.
        const harmonyItems = [];
        if (harmonyDrawn.length) {
            emitPieces(harmonyBarPieces[barIdx], {emitRests: true, forcedStemDir: null, out: harmonyItems, accidentals: new Map(), shift: harmonyShift});
            beamVoice(null, null, harmonyItems, 'h');
        }
        const harmonySteps = harmonyItems.filter(it => it.kind === 'note').map(it => it.writtenStep);

        const chords = sheet.chords.filter(c => c.bar === barNumber).map(c => ({
            beatInBar: c.tick / Q,
            symbol: chordSymbol(c, pc => names[pc]),
            barNumber,
            key: `${barNumber}:${c.tick / Q}`,
        }));

        const hasNotes = pieces.length > 0;
        let visualWeight = hasNotes ? 1.0 : 0.85;
        let minStep = STAFF_BOTTOM_STEP;
        let maxStep = STAFF_TOP_STEP;
        for (const it of items) {
            if (it.kind === 'note') {
                visualWeight += 0.28 + (it.accidental ? 0.14 : 0) + ((it.lyric?.length ?? 0) > 6 ? 0.12 : 0);
                minStep = Math.min(minStep, it.writtenStep);
                maxStep = Math.max(maxStep, it.writtenStep);
            } else if (!it.wholeBar) {
                visualWeight += 0.14;
            }
        }
        return {
            barNumber,
            barEnd: barNumber,
            multiRest: 0,
            startTime: bar.startSeconds,
            endTime: bar.endSeconds,
            barBeats,
            hasNotes,
            visualWeight: Math.max(0.85, Math.min(3.2, visualWeight)),
            minStep,
            maxStep,
            chords,
            items,
            harmonyItems,
            harmonyMinStep: Math.min(STAFF_BOTTOM_STEP, ...harmonySteps),
            harmonyMaxStep: Math.max(STAFF_TOP_STEP, ...harmonySteps),
        };
    });

    // Four or more empty bars in a row become one multi-bar rest; a chord
    // change breaks the run only when chords are shown.
    const isEmptyForRest = m => !m.hasNotes && !m.harmonyItems.some(it => it.kind === 'note') && (!showChords || m.chords.length === 0);
    const measures = [];
    for (let i = 0; i < rawMeasures.length;) {
        if (isEmptyForRest(rawMeasures[i])) {
            let j = i;
            while (j < rawMeasures.length && isEmptyForRest(rawMeasures[j]))
                j++;
            const runLen = j - i;
            if (runLen >= 4) {
                measures.push({
                    barNumber: rawMeasures[i].barNumber,
                    barEnd: rawMeasures[j - 1].barNumber,
                    multiRest: runLen,
                    startTime: rawMeasures[i].startTime,
                    endTime: rawMeasures[j - 1].endTime,
                    barBeats,
                    hasNotes: false,
                    visualWeight: 1.0,
                    minStep: STAFF_BOTTOM_STEP,
                    maxStep: STAFF_TOP_STEP,
                    chords: [],
                    items: [{kind: 'multirest', count: runLen, beatInBar: 0, beats: barBeats}],
                    harmonyItems: harmonyDrawn.length ? [{kind: 'multirest', count: runLen, beatInBar: 0, beats: barBeats}] : [],
                    harmonyMinStep: STAFF_BOTTOM_STEP,
                    harmonyMaxStep: STAFF_TOP_STEP,
                });
                i = j;
                continue;
            }
        }
        measures.push(rawMeasures[i]);
        i++;
    }

    const perSystem = Math.max(1, Math.min(12, Math.round(Number(barsPerSystem))));
    const systems = [];
    for (let i = 0; i < measures.length; i += perSystem) {
        const slice = measures.slice(i, i + perSystem);
        systems.push({
            index: systems.length,
            firstBar: slice[0].barNumber,
            lastBar: slice[slice.length - 1].barEnd,
            startTime: slice[0].startTime,
            endTime: slice[slice.length - 1].endTime,
            minStep: Math.min(STAFF_BOTTOM_STEP, ...slice.map(m => m.minStep)),
            maxStep: Math.max(STAFF_TOP_STEP, ...slice.map(m => m.maxStep)),
            harmonyMinStep: Math.min(STAFF_BOTTOM_STEP, ...slice.map(m => m.harmonyMinStep)),
            harmonyMaxStep: Math.max(STAFF_TOP_STEP, ...slice.map(m => m.harmonyMaxStep)),
            measures: slice,
        });
    }

    return {
        clef,
        octaveShift,
        key: displayKey,
        keyLabel: keyName(displayKey),
        keySig,
        // Positions here are in quarter notes (`beatInBar`, `barBeats`), so the
        // tempo that turns them into seconds is quarters per minute in every
        // meter. `beatQuarters` is the beat the music is felt in (a dotted
        // quarter in 6/8, 9/8 and 12/8); `beatBpm`, the tempo shown, counts it.
        bpm: sheet.tempos[0].quarterNotesPerMinute,
        beatQuarters: quartersPerFeltBeat(meter),
        beatBpm: Math.round(sheet.tempos[0].quarterNotesPerMinute / quartersPerFeltBeat(meter)),
        meter: [meter.numerator, meter.denominator],
        barBeats,
        totalBars: timeline.length,
        duration: timeline.at(-1).endSeconds,
        noteCount: drawn.length,
        chordCount: measures.reduce((s, m) => s + m.chords.length, 0),
        voiceCount: lead.length && backing.length ? 2 : 1,
        hasMultipleVoices,
        voiceMode,
        // The practice part's staff under the melody's, or null (off, or the
        // generator could not write it: then `harmonyError` says why).
        harmonyStaff: harmonyDrawn.length
            ? {direction: harmony, clef: harmonyClef, octaveShift: harmonyShift, noteCount: harmonyDrawn.length}
            : null,
        harmonyError,
        edited,
        ignoredChordOverrides: report.ignoredChordOverrides,
        // Ticks per tracker beat and per grid step: an edit that moves a
        // note's times by whole grid steps of the beat map stays on the grid.
        beatTicks: report.beatTicks,
        gridTicks: report.gridTicks,
        recordNoteTicks,
        unplacedLyrics,
        measures,
        systems,
    };
}

/**
 * Sample 8-measure (2-system) G-major lead sheet for the settings page and
 * idle preview: the opening of "Amazing Grace" (public domain), made into an
 * analysis record and engraved like a real song.
 */
export function sampleLeadSheetForPreview({scaleSnap = 'soft', harmony = 'off', voiceRange = null, barsPerSystem = 4} = {}) {
    const spb = 60 / 84;
    const at = beat => Math.round(beat * spb * 1000) / 1000;
    // [start beat, beats, MIDI]: "A-ma-zing grace how sweet the sound that saved a wretch like me".
    const melody = [
        [0, 1, 62], [1, 2, 67], [3, 0.5, 71], [3.5, 0.5, 67], [4, 2, 71], [6, 1, 69], [7, 2, 67], [9, 1, 64],
        [10, 2, 62], [12, 1, 62], [13, 2, 67], [15, 0.5, 71], [15.5, 0.5, 67], [16, 2, 71], [18, 1, 69], [19, 3, 74],
    ];
    const words = ['A', 'ma', 'zing', '', 'grace', 'how', 'sweet', 'the', 'sound', 'that', 'saved', 'a', '', 'wretch', 'like', 'me'];
    const record = {
        version: 2,
        videoId: 'preview-sample',
        bpm: 84,
        meter: [3, 4],
        key: {root: 7, type: 'major', margin: 0.3},
        duration: 18.0,
        beats: Array.from({length: 28}, (_, i) => at(i)),
        downbeats: Array.from({length: 9}, (_, i) => at(i * 3 + 1)),
        notes: melody.map(([beat, beats, midi], i) => ({id: i + 1, start: at(beat), end: at(beat + beats) - 0.02, pitch: midi})),
        words: melody.flatMap(([beat], i) => (words[i] ? [{start: at(beat), end: at(beat + 0.5), word: words[i]}] : [])),
        chords: [
            [1, 7, 'major'], [7, 0, 'major'], [10, 7, 'major'], [13, 7, 'major'], [16, 4, 'minor'], [19, 2, '7'],
        ].map(([beat, root, quality]) => ({start: at(beat), end: at(beat + 3), root, quality})),
    };
    const lyricLines = [
        {time: 0.0, text: 'A- ma- zing grace how sweet the sound'},
        {time: at(12) - 0.2, text: 'that saved a wretch like me'},
    ];
    return buildLeadSheet(record, {lyricLines, scaleSnap, harmony, voiceRange, barsPerSystem});
}

/**
 * A record note's written length on an engraved sheet, in ticks: all the
 * sheet notes made from it (split at words), drawn or hidden by the voice
 * mode, since an edit moves the whole record note. 0 when the producer
 * made nothing of it (dropped as too short, or merged).
 */
export function writtenTicks(sheet, recordNoteId) {
    return sheet.recordNoteTicks[String(recordNoteId)] ?? 0;
}

/**
 * Where a record note splits, in ticks into its written length: the grid
 * line nearest its middle, so both halves are whole grid steps (a piece
 * shorter than a step would be written a step long). 0 when no grid line
 * is inside it.
 */
export function splitTicks(sheet, recordNoteId) {
    const written = writtenTicks(sheet, recordNoteId);
    return written >= 2 * sheet.gridTicks ? Math.floor(written / 2 / sheet.gridTicks) * sheet.gridTicks : 0;
}

/**
 * The time `ticks` after `time` (before, when negative) on the beat map
 * `record`'s sheet is placed on, to the millisecond: a note edit measured
 * this way is read back by the producer as that many ticks, where the
 * song's average tempo would miss whenever its beats are uneven.
 */
export function timeAfter(record, sheet, time, ticks) {
    const {timeToBeat, beatToTime} = sheetBeatMap(record);
    return Math.round(beatToTime(timeToBeat(time) + ticks / sheet.beatTicks) * 1000) / 1000;
}
