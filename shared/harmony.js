// Harmony parts for a lead sheet's melody (docs/lead-sheet-schema.md,
// "Harmony parts"). Pure: a validated L2 or L3 sheet and the singers' voices
// in, parts out. Every part sings on the melody's rhythm, so the sheet's
// lyrics fit each part as they fit the melody.

import {CHORD_QUALITIES, barTimeline, ticksPerBar} from './lead-sheet.js';

export const MAX_HARMONY_PARTS = 3;

const SCALES = Object.freeze({major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10]});
/** Interval classes that clash when both notes are not tones of the chord. */
const DISSONANT = new Set([1, 2, 6, 10, 11]);
const MIN_RANGE = 7;
const MAX_SPACING = 12;
/** States kept per melody note: the cheapest paths so far, transitions included. */
const BEAM = 80;

// Costs, in units of one weak, short melody note. A part resting is the
// last resort, used only where no pitch in its range fits.
const COST = Object.freeze({
    rest: 12,
    nonChordTone: 1.5,
    clash: 1.5,
    missingRoot: 0.8,
    missingThird: 1.2,
    doubledThird: 0.3,
    bassNotRoot: 0.4,
    slashBassMissing: 2,
    moveStep: 0.08,
    leapOverFour: 0.5,
    parallel: 6,
    outsideTessitura: 0.05,
});

/** Codes for refusals a caller words in its own terms. */
export const PART_RESTS_THROUGHOUT = 'part-rests-throughout';

export class HarmonyError extends Error {
    /** @param {string} message @param {string|null} code */
    constructor(message, code = null) {
        super(message);
        this.name = 'HarmonyError';
        this.code = code;
    }
}

/** @param {unknown} error */
export function isHarmonyError(error) {
    return error instanceof HarmonyError;
}

function fail(message, code = null) {
    throw new HarmonyError(message, code);
}

/**
 * @typedef {{name: string, melody: true}} MelodyVoice
 * @typedef {{name: string, low: number, high: number}} PartVoice
 */

function checkVoices(voices) {
    if (!Array.isArray(voices))
        fail('voices must be a list, top voice first');
    const names = new Set();
    let melodyAt = -1;
    voices.forEach((voice, i) => {
        if (typeof voice?.name !== 'string' || !voice.name.trim())
            fail(`voices[${i}] needs a name`);
        if (names.has(voice.name))
            fail(`voices[${i}] repeats the name ${JSON.stringify(voice.name)}`);
        names.add(voice.name);
        if (voice.melody === true) {
            if (melodyAt >= 0)
                fail(`voices[${i}] is a second melody voice`);
            melodyAt = i;
            return;
        }
        for (const field of ['low', 'high']) {
            if (!Number.isInteger(voice[field]) || voice[field] < 21 || voice[field] > 108)
                fail(`voices[${i}].${field} must be a whole MIDI number 21-108`);
        }
        if (voice.high - voice.low < MIN_RANGE)
            fail(`voices[${i}] needs a range of at least ${MIN_RANGE} semitones`);
    });
    if (melodyAt < 0)
        fail('one voice must sing the melody ({name, melody: true})');
    const parts = voices.length - 1;
    if (parts < 1 || parts > MAX_HARMONY_PARTS)
        fail(`give 1 to ${MAX_HARMONY_PARTS} harmony voices besides the melody`);
    return melodyAt;
}

/** Beat length in ticks: the dotted quarter in 6/8, 9/8 and 12/8. */
function beatTicks(meter) {
    const unit = 96 / meter.denominator;
    return meter.denominator === 8 && meter.numerator % 3 === 0 ? unit * 3 : unit;
}

function changeAt(changes, bar) {
    let current = changes[0];
    for (const change of changes) {
        if (change.bar > bar)
            break;
        current = change;
    }
    return current;
}

/** Each melody note with its absolute tick, weight, chord and key scale. */
function melodyEvents(sheet) {
    const timeline = barTimeline(sheet);
    const barStart = new Map(timeline.map(bar => [bar.number, bar.startTick]));
    const chords = sheet.chords.map(chord => ({...chord, abs: barStart.get(chord.bar) + chord.tick}));
    let chordIndex = -1;
    let previousEnd = null;
    return sheet.melody.map(note => {
        const abs = barStart.get(note.bar) + note.tick;
        while (chordIndex + 1 < chords.length && chords[chordIndex + 1].abs <= abs)
            chordIndex++;
        const chord = chordIndex >= 0 && chords[chordIndex].quality !== 'no-chord' ? chords[chordIndex] : null;
        const key = changeAt(sheet.keys, note.bar);
        const meter = changeAt(sheet.meters, Math.max(note.bar, 1));
        const beat = beatTicks(meter);
        // A pickup bar is the end of a full bar: its tick 0 is not beat 1.
        const inBar = note.bar === 0 ? ticksPerBar(meter) - sheet.pickupTicks + note.tick : note.tick;
        const strength = inBar === 0 ? 1 : inBar % beat === 0 ? 0.5 : 0;
        const weight = 1 + strength + Math.min(note.durationTicks / 48, 1);
        const rested = previousEnd !== null && abs - previousEnd >= beat;
        previousEnd = abs + note.durationTicks;
        const intervals = chord ? CHORD_QUALITIES[chord.quality].intervals : [];
        const tones = intervals.map(iv => (chord.root + iv) % 12);
        const third = intervals.find(iv => iv === 3 || iv === 4);
        return {
            note, weight, strong: strength > 0, rested,
            chord: chord && {
                root: chord.root,
                slashBass: chord.bass,
                third: third === undefined ? null : (chord.root + third) % 12,
                tones: new Set(chord.bass === null ? tones : [...tones, chord.bass]),
            },
            scale: new Set(SCALES[key.type].map(iv => (key.root + iv) % 12)),
        };
    });
}

/** Pitches a part may take at an event: chord tones or the key's scale, in range, on its side of the melody. */
function candidates(event, voice, above) {
    const melody = event.note.midi;
    const out = [];
    for (let midi = voice.low; midi <= voice.high; midi++) {
        if (above ? midi <= melody : midi >= melody)
            continue;
        const pc = midi % 12;
        if (event.chord?.tones.has(pc) || event.scale.has(pc))
            out.push(midi);
    }
    return out;
}

/** Every ordered combination of the parts' pitches (null = resting) with the melody in its place. */
function states(event, voices, melodyAt) {
    const lists = voices.map((voice, i) => (i === melodyAt ? [event.note.midi] : [...candidates(event, voice, i < melodyAt), null]));
    const out = [];
    const chosen = [];
    const walk = i => {
        if (i === lists.length) {
            out.push(chosen.slice());
            return;
        }
        for (const midi of lists[i]) {
            const above = chosen.slice(0, i).reverse().find(m => m !== null);
            if (midi !== null && above !== undefined && (midi >= above || above - midi > MAX_SPACING))
                continue;
            chosen[i] = midi;
            walk(i + 1);
        }
    };
    walk(0);
    return out;
}

function nodeCost(state, event, voices, melodyAt) {
    const {chord, weight} = event;
    let cost = 0;
    const sounding = state.filter(m => m !== null);
    state.forEach((midi, i) => {
        if (i === melodyAt)
            return;
        if (midi === null) {
            cost += COST.rest * weight;
            return;
        }
        if (chord && !chord.tones.has(midi % 12))
            cost += COST.nonChordTone * weight * (event.strong ? 1 : 0.4);
        const {low, high} = voices[i];
        const quarter = (high - low) / 4;
        cost += COST.outsideTessitura * Math.max(0, low + quarter - midi, midi - (high - quarter));
    });
    for (let a = 0; a < sounding.length; a++) {
        for (let b = a + 1; b < sounding.length; b++) {
            const interval = Math.abs(sounding[a] - sounding[b]) % 12;
            const bothInChord = chord && chord.tones.has(sounding[a] % 12) && chord.tones.has(sounding[b] % 12);
            if (DISSONANT.has(interval) && !bothInChord)
                cost += COST.clash * weight;
        }
    }
    if (chord) {
        const classes = sounding.map(m => m % 12);
        if (!classes.includes(chord.root))
            cost += COST.missingRoot * weight;
        if (chord.third !== null) {
            const thirds = classes.filter(pc => pc === chord.third).length;
            if (thirds === 0)
                cost += COST.missingThird * weight;
            if (thirds > 1)
                cost += COST.doubledThird * weight;
        }
        // The lowest sounding part, when it is not the melody, is the bass:
        // a slash chord names its bass; otherwise the root is the usual one.
        const lowest = state.findLastIndex(m => m !== null);
        const bottom = state[lowest];
        if (lowest !== melodyAt) {
            if (chord.slashBass !== null && bottom % 12 !== chord.slashBass)
                cost += COST.slashBassMissing * weight * (event.strong ? 1 : 0.5);
            else if (chord.slashBass === null && bottom % 12 !== chord.root)
                cost += COST.bassNotRoot * weight * (event.strong ? 1 : 0.5);
        }
    }
    return cost;
}

function moveCost(from, to, rested) {
    const move = Math.abs(to - from);
    const cost = COST.moveStep * move + COST.leapOverFour * Math.max(0, move - 4);
    return rested ? cost * 0.5 : cost;
}

/** Pairs of voices moving in parallel fifths or octaves (unisons count as octaves). */
function parallelPairs(prev, next) {
    let count = 0;
    for (let a = 0; a < next.length; a++) {
        for (let b = a + 1; b < next.length; b++) {
            if ([prev[a], prev[b], next[a], next[b]].includes(null))
                continue;
            const before = Math.abs(prev[a] - prev[b]) % 12;
            const after = Math.abs(next[a] - next[b]) % 12;
            const moved = next[a] !== prev[a] && next[b] !== prev[b];
            const sameWay = Math.sign(next[a] - prev[a]) === Math.sign(next[b] - prev[b]);
            if (moved && sameWay && before === after && (after === 0 || after === 7))
                count++;
        }
    }
    return count;
}

function transitionCost(prev, next, rested) {
    let cost = COST.parallel * parallelPairs(prev, next);
    for (let i = 0; i < next.length; i++) {
        if (prev[i] !== null && next[i] !== null)
            cost += moveCost(prev[i], next[i], rested);
    }
    return cost;
}

/**
 * Harmony parts for the sheet's melody.
 * @param {object} sheet a validated L2 or L3 lead sheet
 * @param {{voices: (MelodyVoice|PartVoice)[]}} options the singers, top voice
 *   first; exactly one sings the melody, 1 to MAX_HARMONY_PARTS others take
 *   parts within their MIDI ranges
 * @returns {{parts: {name: string, notes: {id: string, melodyId: string, bar: number, tick: number, durationTicks: number, midi: number}[]}[], report: object}}
 */
export function harmonize(sheet, {voices}) {
    const melodyAt = checkVoices(voices);
    if (!Array.isArray(sheet?.melody) || sheet.melody.length === 0)
        fail('the sheet has no melody to harmonize (an L1 sheet)');
    const events = melodyEvents(sheet);
    const layers = [];
    for (const [n, event] of events.entries()) {
        const scored = states(event, voices, melodyAt).map(state => ({
            state,
            own: nodeCost(state, event, voices, melodyAt),
            total: Infinity,
            from: -1,
        }));
        if (n === 0) {
            for (const s of scored) {
                s.total = s.own;
                s.from = -1;
            }
        } else {
            const prev = layers[n - 1];
            for (const s of scored) {
                let best = Infinity;
                let from = -1;
                prev.forEach((p, k) => {
                    const total = p.total + transitionCost(p.state, s.state, event.rested) + s.own;
                    if (total < best) {
                        best = total;
                        from = k;
                    }
                });
                s.total = best;
                s.from = from;
            }
        }
        scored.sort((a, b) => a.total - b.total);
        const kept = scored.slice(0, BEAM);
        if (!kept.some(s => Number.isFinite(s.total)))
            fail(`no voicing reaches melody note ${event.note.id}`);
        layers.push(kept);
    }
    const path = [];
    let k = layers.at(-1).reduce((best, s, i, all) => (s.total < all[best].total ? i : best), 0);
    for (let n = layers.length - 1; n >= 0; n--) {
        path.push(layers[n][k].state);
        k = layers[n][k].from;
    }
    path.reverse();
    const parts = voices.flatMap((voice, i) => {
        if (i === melodyAt)
            return [];
        const notes = [];
        path.forEach((state, n) => {
            const {note} = events[n];
            if (state[i] !== null)
                notes.push({id: `${voice.name}:${note.id}`, melodyId: note.id, bar: note.bar, tick: note.tick, durationTicks: note.durationTicks, midi: state[i]});
        });
        return [{name: voice.name, notes}];
    });
    // Each melody note leaves a part a rest when nothing in its range is
    // within an octave; a part made only of rests is no part (Codex audit 264).
    const silent = parts.find(part => !part.notes.length);
    if (silent)
        fail(`${silent.name} would rest throughout: its range has no note within an octave of the melody`, PART_RESTS_THROUGHOUT);
    const cost = layers.at(-1).reduce((best, s) => Math.min(best, s.total), Infinity);
    return {parts, report: {...harmonyReport(events, path, voices, melodyAt), cost}};
}

/** Counts that say how singable and how correct the parts are. */
function harmonyReport(events, path, voices, melodyAt) {
    const perPart = voices.flatMap((voice, i) => {
        if (i === melodyAt)
            return [];
        let rests = 0, repeats = 0, leapsOverFour = 0, leapsOverSeven = 0, nonChordOnStrong = 0, strongWithChord = 0;
        let previous = null;
        path.forEach((state, n) => {
            const midi = state[i];
            const event = events[n];
            if (midi === null) {
                rests++;
                return;
            }
            if (event.chord && event.strong) {
                strongWithChord++;
                if (!event.chord.tones.has(midi % 12))
                    nonChordOnStrong++;
            }
            if (previous !== null && !event.rested) {
                const move = Math.abs(midi - previous);
                repeats += move === 0 ? 1 : 0;
                leapsOverFour += move > 4 ? 1 : 0;
                leapsOverSeven += move > 7 ? 1 : 0;
            }
            previous = midi;
        });
        return [{name: voice.name, rests, repeats, leapsOverFour, leapsOverSeven, nonChordOnStrong, strongWithChord}];
    });
    let parallels = 0;
    for (let n = 1; n < path.length; n++)
        parallels += parallelPairs(path[n - 1], path[n]);
    return {notes: path.length, parts: perPart, parallels};
}
