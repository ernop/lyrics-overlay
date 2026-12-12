#!/usr/bin/env node
// Real-song benchmark from HookTheory: melody and chord annotations of song
// sections, aligned to YouTube recordings, released with Sheet Sage
// (Donahue, Thickstun and Liang, "Melody transcription via generative
// pre-training", ISMIR 2022; github.com/chrisdonahue/sheetsage) under
// CC BY-NC-SA 3.0, without audio. Used only for local, non-commercial
// evaluation: the annotations, the downloaded audio and the case folders
// stay in build/ and are never committed (docs/benchmark.md, "HookTheory
// sections").
//
//   node eval/hooktheory.mjs sample <Hooktheory.json.gz> <corpus-dir> [--sections 100] [--seed 1] [--split TEST]
//   node eval/extract-corpus.mjs <corpus-dir> --device cuda --keep-stems=mix,instrumental --keep-going
//   node eval/hooktheory.mjs score <corpus-dir> [--chords FILE] [--json]
//
// --chords scores another recognizer's chords instead of the extractor's:
// each case's FILE holds [{start_time, end_time, chord}] with Harte labels
// ("C:maj/3", "A:min7", "N"), as chord recognizers write them.
//
// The melody is scored as Sheet Sage scores it: note onsets within 50 ms at
// the same pitch, after the one octave shift of the reference that scores
// best, as F1 per section, averaged over sections. Chords are scored over
// the reference's time: the root, the major or minor triad, and whether a
// seventh is written where the reference has none (or has one).

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import {isValidVideoId} from '../service/report-schema.js';
import {ONSET_TOLERANCE_SECONDS, analysisView, scoreBars, scoreKey} from './metrics.js';

export const SECTION_TAGS = Object.freeze({
    required: Object.freeze(['AUDIO_AVAILABLE', 'MELODY', 'HARMONY', 'REFINED_ALIGNMENT', 'NO_SWING']),
    refused: Object.freeze(['TEMPO_CHANGES', 'KEY_CHANGES', 'METER_CHANGES', 'SWING_CHANGES']),
});
/** More sections of one recording add little variety for another download. */
export const MAX_SECTIONS_PER_RECORDING = 3;
const MAX_RECORDING_SECONDS = 420;
/** The annotation is aligned to one upload; a different length means different audio. */
export const DURATION_TOLERANCE_SECONDS = 1.0;
/** A section counts as sung when pass 1 heard singing for at least this share of it. */
export const SUNG_SECTION_SHARE = 0.5;
/**
 * Recordings whose HookTheory alignment does not fit the audio YouTube
 * serves now, found with eval/hooktheory-alignment.mjs, keyed by one of
 * their section ids: the length check cannot see a shift under a second,
 * and every measure of such a recording would score the shift.
 */
export const MISALIGNED_SECTIONS = Object.freeze({
    _NgbnMnpgQA: 'the reference runs 0.33 s late: the singer agrees with it on 27 % of notes at its timing and 94 % 0.36 s earlier,'
        + ' and the extractor\'s beats sit 0.19 s after its 0.52 s beats throughout',
});
/** Sheet Sage searches this many octaves either way for the reference's best shift. */
const OCTAVE_RADIUS = 16;
const MAJOR_STEPS = '2,2,1,2,2,2';
const MINOR_STEPS = '2,1,2,2,1,2';
// Lead-sheet qualities by triad and seventh (as chordClass gives them);
// chords with neither a major nor a minor triad count as wrong against one.
// Diminished and half-diminished sevenths have no such triad, but their
// seventh counts in the shares of time written with a seventh.
const ESTIMATE_CLASSES = Object.freeze({
    major: {triad: 'maj', seventh: 0},
    minor: {triad: 'min', seventh: 0},
    major6: {triad: 'maj', seventh: 0},
    minor6: {triad: 'min', seventh: 0},
    dominant7: {triad: 'maj', seventh: 10},
    major7: {triad: 'maj', seventh: 11},
    minor7: {triad: 'min', seventh: 10},
    'minor-major7': {triad: 'min', seventh: 11},
    diminished: {triad: null, seventh: null},
    augmented: {triad: null, seventh: null},
    sus2: {triad: null, seventh: null},
    sus4: {triad: null, seventh: null},
    power: {triad: null, seventh: null},
    'half-diminished7': {triad: null, seventh: 10},
    diminished7: {triad: null, seventh: 9},
});
/** Harte qualities to lead-sheet qualities (extended chords by their triad and seventh). */
const HARTE_QUALITIES = Object.freeze({
    'maj': 'major', 'min': 'minor', 'maj6': 'major6', 'min6': 'minor6',
    '7': 'dominant7', '9': 'dominant7', '11': 'dominant7', '13': 'dominant7',
    'maj7': 'major7', 'maj9': 'major7', 'min7': 'minor7', 'min9': 'minor7', 'minmaj7': 'minor-major7',
    'dim': 'diminished', 'aug': 'augmented', 'sus2': 'sus2', 'sus4': 'sus4', 'sus4(b7)': 'sus4',
    'dim7': 'diminished7', 'hdim7': 'half-diminished7', '5': 'power',
});
const NATURAL_PITCH_CLASSES = Object.freeze({C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11});

/**
 * A Harte chord label as {root, quality}, or null for no chord (N, X).
 * The bass after "/" is not scored.
 * @param {string} label
 */
export function parseHarteLabel(label) {
    if (label === 'N' || label === 'X')
        return null;
    const match = /^([A-G])([#b]*)(?::([^/]+))?(?:\/.+)?$/u.exec(label);
    const quality = HARTE_QUALITIES[match?.[3] ?? 'maj'];
    if (!match || !quality)
        fail(`chord label "${label}" is not one this scorer reads`);
    const shift = [...match[2]].reduce((sum, sign) => sum + (sign === '#' ? 1 : -1), 0);
    return {root: (NATURAL_PITCH_CLASSES[match[1]] + shift + 12) % 12, quality};
}

/** Chord spans from a recognizer's [{start_time, end_time, chord}], no-chord spans left out. */
export function chordsFromLabels(labels) {
    return labels.flatMap(span => {
        const chord = parseHarteLabel(span.chord);
        return chord ? [{start: span.start_time, end: span.end_time, ...chord}] : [];
    });
}

function fail(message) {
    throw new Error(`hooktheory: ${message}`);
}

/**
 * Whether a dataset entry is a section this benchmark can use.
 * @param {any} entry @param {string} split
 */
export function eligibleSection(entry, split) {
    const tags = new Set(entry.tags);
    return entry.split === split
        && SECTION_TAGS.required.every(tag => tags.has(tag))
        && !SECTION_TAGS.refused.some(tag => tags.has(tag))
        && isValidVideoId(entry.youtube?.id)
        && entry.youtube.duration <= MAX_RECORDING_SECONDS
        && entry.annotations?.melody?.length > 0
        && entry.annotations?.harmony?.length > 0;
}

function prng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function shuffle(list, random) {
    for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
}

/**
 * Recordings in a seeded random order, each with up to three of its
 * sections, until the sections reach the count.
 * @param {Record<string, any>} dataset HookTheory id -> entry
 * @returns {{videoId: string, duration: number, sections: {id: string, entry: any}[]}[]}
 */
export function sampleSections(dataset, {sections, seed, split}) {
    const byRecording = new Map();
    for (const id of Object.keys(dataset).sort()) {
        const entry = dataset[id];
        if (!eligibleSection(entry, split))
            continue;
        const list = byRecording.get(entry.youtube.id) ?? [];
        list.push({id, entry});
        byRecording.set(entry.youtube.id, list);
    }
    const random = prng(seed);
    const picked = [];
    let count = 0;
    for (const videoId of shuffle([...byRecording.keys()].sort(), random)) {
        if (count >= sections)
            break;
        const take = shuffle(byRecording.get(videoId), random)
            .slice(0, Math.min(MAX_SECTIONS_PER_RECORDING, sections - count));
        picked.push({videoId, duration: take[0].entry.youtube.duration, sections: take});
        count += take.length;
    }
    if (count < sections)
        fail(`only ${count} ${split} sections can be taken (at most ${MAX_SECTIONS_PER_RECORDING} from each of ${byRecording.size} recordings), ${sections} asked for`);
    return picked;
}

/** Writes one case folder per recording: source.json and sections.json. */
export function writeCases(picked, corpusDir) {
    fs.mkdirSync(corpusDir, {recursive: true});
    if (fs.readdirSync(corpusDir).length)
        fail(`${corpusDir} is not empty; sample into a new folder`);
    const width = String(picked.length).length;
    picked.forEach((recording, idx) => {
        const caseDir = path.join(corpusDir, `ht-${String(idx + 1).padStart(Math.max(3, width), '0')}`);
        fs.mkdirSync(caseDir);
        fs.writeFileSync(path.join(caseDir, 'source.json'), `${JSON.stringify({videoId: recording.videoId})}\n`);
        const sections = recording.sections.map(({id, entry}) => ({
            id,
            alignment: entry.alignment.refined,
            annotations: entry.annotations,
        }));
        fs.writeFileSync(path.join(caseDir, 'sections.json'),
            `${JSON.stringify({licence: 'HookTheory annotations via Sheet Sage, CC BY-NC-SA 3.0', duration: recording.duration, sections})}\n`);
    });
}

/**
 * Beat number to recording seconds, linear between aligned beats and
 * continued at the nearest pair's rate outside them.
 * @param {{beats: number[], times: number[]}} alignment
 */
export function beatClock(alignment) {
    const {beats, times} = alignment ?? {};
    if (!Array.isArray(beats) || beats.length < 2 || beats.length !== times?.length)
        fail('a section needs at least two aligned beats');
    for (let i = 1; i < beats.length; i++) {
        if (!(beats[i] > beats[i - 1] && times[i] > times[i - 1]))
            fail('aligned beats must rise in beat and time');
    }
    return beat => {
        let i = 0;
        while (i < beats.length - 2 && beat > beats[i + 1])
            i++;
        const rate = (times[i + 1] - times[i]) / (beats[i + 1] - beats[i]);
        return times[i] + (beat - beats[i]) * rate;
    };
}

/**
 * The triad and seventh of a chord given as steps between its notes in
 * root position: triad 'maj' or 'min' (null for other chords), and for
 * those the seventh as semitones above the root, 10 or 11, or 0 for none
 * (null for other chords). C7 against Cmaj7 is then a wrong seventh.
 * @param {number[]} steps
 */
export function chordClass(steps) {
    let sum = 0;
    const above = new Set(steps.map(step => (sum += step) % 12));
    const triad = above.has(7) && above.has(4) && !above.has(3) ? 'maj'
        : above.has(7) && above.has(3) && !above.has(4) ? 'min'
            : null;
    if (!triad)
        return {triad, seventh: null};
    return {triad, seventh: above.has(10) ? 10 : above.has(11) ? 11 : 0};
}

/**
 * A section as a timeline in recording seconds.
 * @param {{alignment: any, annotations: any}} section
 */
export function sectionView(section) {
    const {annotations} = section;
    const clock = beatClock(section.alignment);
    const meter = annotations.meters?.[0];
    if (!(meter?.beats_per_bar > 0) || !(annotations.num_beats > 0))
        fail('a section needs a meter and a beat count');
    const downbeats = [];
    for (let beat = 0; beat < annotations.num_beats; beat += meter.beats_per_bar)
        downbeats.push(clock(beat));
    const chords = annotations.harmony.map(chord => ({
        start: clock(chord.onset),
        end: clock(chord.offset),
        root: chord.root_pitch_class,
        ...chordClass(chord.root_position_intervals),
    }));
    const melody = annotations.melody.map(note => ({
        start: clock(note.onset),
        end: clock(note.offset),
        midi: 60 + note.pitch_class + 12 * note.octave,
    }));
    const key = annotations.keys?.[0];
    const steps = key?.scale_degree_intervals?.join(',');
    const type = steps === MAJOR_STEPS ? 'major' : steps === MINOR_STEPS ? 'minor' : null;
    const start = clock(0);
    const end = clock(annotations.num_beats);
    return {
        start,
        end,
        bars: annotations.num_beats / meter.beats_per_bar,
        downbeats,
        chords,
        melody,
        keys: type ? [{start, end, root: key.tonic_pitch_class, type}] : [],
    };
}

/**
 * The one-to-one matching of reference to estimated notes with the largest
 * total weight (the Hungarian method); `weight(r, e)` is a non-negative
 * integer, 0 where the pair may not match. For each estimated note, the
 * reference note it matched, or -1. A caller ranks what it wants most by
 * giving it a weight above the sum of everything below (`levelWeight`), so
 * the matching is the same whatever order the notes come in.
 */
export function bestMatching(ref, est, weight) {
    const owner = new Array(est.length).fill(-1);
    const rows = ref.map((r, i) => i).filter(i => est.some(e => weight(ref[i], e) > 0));
    const cols = est.map((e, j) => j).filter(j => rows.some(i => weight(ref[i], est[j]) > 0));
    if (!rows.length)
        return owner;
    // Rows no more than columns; a pair of weight 0 in the assignment is no match.
    const flip = rows.length > cols.length;
    const [a, b] = flip ? [cols, rows] : [rows, cols];
    const table = a.map(x => b.map(y => (flip ? weight(ref[y], est[x]) : weight(ref[x], est[y]))));
    const n = a.length;
    const m = b.length;
    const u = new Array(n + 1).fill(0);
    const v = new Array(m + 1).fill(0);
    const p = new Array(m + 1).fill(0);
    const way = new Array(m + 1).fill(0);
    for (let i = 1; i <= n; i++) {
        p[0] = i;
        let j0 = 0;
        const minv = new Array(m + 1).fill(Infinity);
        const used = new Array(m + 1).fill(false);
        do {
            used[j0] = true;
            const i0 = p[j0];
            let delta = Infinity;
            let j1 = 0;
            for (let j = 1; j <= m; j++) {
                if (used[j])
                    continue;
                const cur = -table[i0 - 1][j - 1] - u[i0] - v[j];
                if (cur < minv[j]) {
                    minv[j] = cur;
                    way[j] = j0;
                }
                if (minv[j] < delta) {
                    delta = minv[j];
                    j1 = j;
                }
            }
            for (let j = 0; j <= m; j++) {
                if (used[j]) {
                    u[p[j]] += delta;
                    v[j] -= delta;
                } else {
                    minv[j] -= delta;
                }
            }
            j0 = j1;
        } while (p[j0] !== 0);
        do {
            const j1 = way[j0];
            p[j0] = p[j1];
            j0 = j1;
        } while (j0);
    }
    for (let j = 1; j <= m; j++) {
        if (!p[j] || table[p[j] - 1][j - 1] <= 0)
            continue;
        const [r, e] = flip ? [b[j - 1], a[p[j] - 1]] : [a[p[j] - 1], b[j - 1]];
        owner[e] = r;
    }
    return owner;
}

/**
 * Weights that rank wishes for bestMatching: `levelWeight(count, tops)`
 * gives a function of one value a wish, each a whole number from 0 to its
 * top (1, or true and false, for a yes-or-no wish). Over any matching of
 * at most `count` pairs, one more of a wish outweighs all that the later
 * wishes can add. Throws when the weights would leave exact integers.
 */
export function levelWeight(count, tops) {
    if (!(Number.isInteger(count) && count >= 0))
        throw new Error(`levelWeight: the pair count ${count} is not a whole number`);
    if (!(Array.isArray(tops) && tops.length > 0 && tops.every(top => Number.isInteger(top) && top >= 1)))
        throw new Error(`levelWeight: the wishes' tops ${JSON.stringify(tops)} are not whole numbers from 1`);
    const bases = [];
    let total = 1;
    for (let k = tops.length - 1; k >= 0; k--) {
        bases[k] = total;
        total *= count * tops[k] + 1;
    }
    // `total` exceeds any matching's weight; the method's potentials stay within a few of it.
    if (!(4 * total <= Number.MAX_SAFE_INTEGER))
        throw new Error(`levelWeight: ${count} pairs with wishes up to ${tops.join(', ')} leave exact integers`);
    return (...values) => {
        if (values.length !== tops.length)
            throw new Error(`levelWeight: ${values.length} wishes given for ${tops.length}`);
        return values.reduce((sum, value, k) => {
            const amount = typeof value === 'boolean' ? Number(value) : value;
            if (!(Number.isInteger(amount) && amount >= 0 && amount <= tops[k]))
                throw new Error(`levelWeight: wish ${k} is ${value}, not a whole number from 0 to ${tops[k]}`);
            return sum + amount * bases[k];
        }, 0);
    };
}

/** Notes in time order (start, end, pitch), so a matching's ties fall the same way however the notes were listed. */
export const byTime = (a, b) => a.start - b.start || a.end - b.end || a.midi - b.midi;

/** Whole milliseconds an onset is within the tolerance: a matching's last wish, the nearer onset. */
export const nearness = (a, b, tol) => Math.max(0, Math.round((tol - Math.abs(a.start - b.start)) * 1000));

/**
 * Sheet Sage's melody score: onset within 50 ms at the same pitch, for the
 * reference octave shift with the best F1. The section owns the estimated
 * notes starting inside it; a note starting up to 50 ms outside counts only
 * when it matches, so the next section's first note is not a wrong note here.
 */
export function scoreSectionMelody(ref, estMelody, tol = ONSET_TOLERANCE_SECONDS) {
    const est = estMelody.filter(note => note.start >= ref.start - tol && note.start < ref.end + tol);
    const inside = note => note.start >= ref.start && note.start < ref.end;
    let best = {f1: 0, precision: 0, recall: 0, octaveShift: 0, estNotes: est.filter(inside).length};
    for (let shift = -OCTAVE_RADIUS; shift <= OCTAVE_RADIUS; shift++) {
        // As many matches as can be, then inside notes first: matching a note
        // outside the section when one inside would do leaves the inside one
        // counted as wrong.
        const level = levelWeight(est.length, [1, 1]);
        const owner = bestMatching(ref.melody, est,
            (r, e) => (Math.abs(r.start - e.start) <= tol && r.midi + 12 * shift === e.midi ? level(true, inside(e)) : 0));
        const matched = owner.filter(r => r >= 0).length;
        const estNotes = est.filter((note, e) => inside(note) || owner[e] >= 0).length;
        const precision = estNotes ? matched / estNotes : 0;
        const recall = matched / ref.melody.length;
        const f1 = precision + recall ? 2 * precision * recall / (precision + recall) : 0;
        if (f1 > best.f1)
            best = {f1, precision, recall, octaveShift: shift, estNotes};
    }
    return {...best, refNotes: ref.melody.length};
}

/** Onset tolerance of the melody breakdown: wide enough that a note sung a little early or late is still the same note. */
const BREAKDOWN_TOLERANCE_SECONDS = 0.1;

/**
 * Where a section's melody is lost (docs/benchmark.md, "Melody: where the
 * notes go"), at 100 ms with the octave shift of the 100 ms score. One
 * matching on onset: as many hits (onset and pitch) as the score finds,
 * then as many onsets as can be, so a right note is never spent on a
 * wrong one and no note is left over for want of trying another pairing.
 * Each reference note is hit, given
 * another pitch at its onset, held over (no onset of its own, but an
 * estimated note started before it, in this section or before, still
 * sounds), or unsung. Each estimated note inside the section is matched,
 * splits a reference note (starts inside one), or falls in a rest.
 */
export function melodyBreakdown(ref, estMelody, octaveShift) {
    const tol = BREAKDOWN_TOLERANCE_SECONDS;
    const est = estMelody.filter(note => note.start >= ref.start - tol && note.start < ref.end + tol).sort(byTime);
    const refs = [...ref.melody].sort(byTime);
    const inside = note => note.start >= ref.start && note.start < ref.end;
    const onset = (r, e) => Math.abs(r.start - e.start) <= tol;
    const right = (r, e) => r.midi + 12 * octaveShift === e.midi;
    const level = levelWeight(est.length, [1, 1, 1, Math.round(tol * 1000)]);
    // Most hits, then most onsets matched, then inside notes, then the nearer onset.
    const owner = bestMatching(refs, est, (r, e) => (onset(r, e) ? level(right(r, e), true, inside(e), nearness(r, e, tol)) : 0));
    const hitRefs = new Set(owner.filter((r, e) => r >= 0 && right(refs[r], est[e])));
    const otherRefs = new Set(owner.filter((r, e) => r >= 0 && !right(refs[r], est[e])));
    const matchedEst = new Set(owner.flatMap((r, e) => (r >= 0 ? [e] : [])));
    const counts = {hit: hitRefs.size, wrongPitch: otherRefs.size, heldOver: 0, unsung: 0, matched: 0, split: 0, inRest: 0};
    refs.forEach((note, r) => {
        if (hitRefs.has(r) || otherRefs.has(r))
            return;
        if (estMelody.some(other => other.start < note.start && other.end > note.start + tol / 2))
            counts.heldOver++;
        else
            counts.unsung++;
    });
    est.forEach((note, e) => {
        if (!inside(note))
            return;
        if (matchedEst.has(e))
            counts.matched++;
        else if (refs.some(r => note.start > r.start && note.start < r.end))
            counts.split++;
        else
            counts.inRest++;
    });
    return counts;
}

/** Share of [start, end) inside the spans. */
export function coveredShare(spans, start, end) {
    const covered = spans.reduce((sum, span) => sum + Math.max(0, Math.min(end, span.end) - Math.max(start, span.start)), 0);
    return covered / (end - start);
}

const spanAt = (spans, time) => spans.find(span => time >= span.start && time < span.end) ?? null;

/** Number of chords in [from, to), equal labels one after the other
 * counted once; the same chord again after a gap (N.C.) counts again. */
function chordCount(spans, from, to, label) {
    let count = 0;
    let last = null;
    let lastEnd = -Infinity;
    for (const span of spans) {
        if (span.end <= from || span.start >= to)
            continue;
        const now = label(span);
        if (now !== last || span.start > lastEnd + 1e-6)
            count++;
        last = now;
        lastEnd = span.end;
    }
    return count;
}

/**
 * Chord time over the reference's chords, in seconds: totals and the part
 * the estimate got right (root; root and triad; those and whether a
 * seventh is written), and the seventh counts.
 */
export function scoreSectionChords(ref, estChords) {
    const from = Math.min(...ref.chords.map(chord => chord.start));
    const to = Math.max(...ref.chords.map(chord => chord.end));
    const cuts = new Set([from, to]);
    for (const span of [...ref.chords, ...estChords]) {
        for (const t of [span.start, span.end]) {
            if (t > from && t < to)
                cuts.add(t);
        }
    }
    const sorted = [...cuts].sort((a, b) => a - b);
    const t = {root: 0, rootHit: 0, triad: 0, triadHit: 0, exactHit: 0, plain: 0, plainAsSeventh: 0, seventh: 0, seventhHit: 0, estSeventh: 0, estTime: 0};
    for (let i = 0; i + 1 < sorted.length; i++) {
        const mid = (sorted[i] + sorted[i + 1]) / 2;
        const len = sorted[i + 1] - sorted[i];
        const r = spanAt(ref.chords, mid);
        if (!r)
            continue;
        const e = spanAt(estChords, mid);
        const eClass = e ? ESTIMATE_CLASSES[e.quality] : null;
        if (e && !eClass)
            fail(`estimated chord quality "${e.quality}" has no class`);
        t.root += len;
        if (e && e.root === r.root)
            t.rootHit += len;
        if (eClass) {
            t.estTime += len;
            if (eClass.seventh)
                t.estSeventh += len;
        }
        if (r.triad) {
            t.triad += len;
            if (eClass && e.root === r.root && eClass.triad === r.triad) {
                t.triadHit += len;
                if (eClass.seventh === r.seventh)
                    t.exactHit += len;
            }
            if (r.seventh) {
                t.seventh += len;
                if (eClass?.seventh)
                    t.seventhHit += len;
            } else {
                t.plain += len;
                if (eClass?.seventh)
                    t.plainAsSeventh += len;
            }
        }
    }
    const refLabel = chord => `${chord.root}:${chord.triad}:${chord.seventh}`;
    const estLabel = chord => `${chord.root}:${chord.quality}`;
    return {
        time: t,
        refChords: chordCount(ref.chords, from, to, refLabel),
        estChords: chordCount(estChords, from, to, estLabel),
    };
}

/**
 * Every section of one case scored against its analysis record, or the
 * reason the case cannot be scored. `chords` replaces the record's chords
 * (another recognizer's, from chordsFromLabels).
 */
export function scoreHooktheoryCase(sectionsFile, analysis, chords = null) {
    const misaligned = sectionsFile.sections.map(section => MISALIGNED_SECTIONS[section.id]).find(Boolean);
    if (misaligned)
        return {excluded: {kind: 'annotation timing differs from the recording', reason: misaligned}};
    const gap = Math.abs(Number(analysis.duration) - sectionsFile.duration);
    if (!(gap <= DURATION_TOLERANCE_SECONDS))
        return {excluded: {kind: 'recording length differs from the annotation',
            reason: `recording is ${Number(analysis.duration).toFixed(1)} s, the annotation's ${sectionsFile.duration.toFixed(1)} s`}};
    const est = analysisView(analysis);
    if (!est.singing)
        fail('analysis record has no singing list (made by an older extractor; regenerate it)');
    if (chords)
        est.chords = chords;
    return {
        sections: sectionsFile.sections.map(section => {
            const ref = sectionView(section);
            const melody = scoreSectionMelody(ref, est.melody);
            const at100 = scoreSectionMelody(ref, est.melody, BREAKDOWN_TOLERANCE_SECONDS);
            return {
                id: section.id,
                bars: ref.bars,
                // How much of the section pass 1 heard singing in: HookTheory's
                // melody is sometimes an instrument's, which the extractor never writes.
                sungShare: coveredShare(est.singing, ref.start, ref.end),
                downbeat: scoreBars(ref, est).downbeat,
                key: scoreKey(ref, est),
                melody: {
                    ...melody,
                    f1At100: at100.f1,
                    f1At200: scoreSectionMelody(ref, est.melody, 0.2).f1,
                    breakdown: melodyBreakdown(ref, est.melody, at100.octaveShift),
                },
                chords: scoreSectionChords(ref, est.chords),
            };
        }),
    };
}

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function scoreCorpus(dir, {chordsFile = null} = {}) {
    const cases = fs.readdirSync(dir, {withFileTypes: true})
        .filter(entry => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, 'sections.json')))
        .map(entry => entry.name)
        .sort();
    if (!cases.length)
        fail(`no case folders with sections.json in ${dir}`);
    return cases.map(name => {
        const caseDir = path.join(dir, name);
        const sectionsFile = readJson(path.join(caseDir, 'sections.json'));
        const sectionCount = sectionsFile.sections.length;
        if (fs.existsSync(path.join(caseDir, 'extract-error.json'))) {
            const failure = readJson(path.join(caseDir, 'extract-error.json'));
            return {case: name, sectionCount, excluded: {kind: extractionFailureKind(failure.code), reason: `extraction failed: ${failure.error}`}};
        }
        if (!fs.existsSync(path.join(caseDir, 'analysis.json')))
            return {case: name, sectionCount, excluded: {kind: 'not extracted yet', reason: 'not extracted yet'}};
        if (chordsFile && !fs.existsSync(path.join(caseDir, chordsFile)))
            return {case: name, sectionCount, excluded: {kind: `no ${chordsFile}`, reason: `no ${chordsFile}`}};
        const chords = chordsFile ? chordsFromLabels(readJson(path.join(caseDir, chordsFile))) : null;
        return {case: name, sectionCount, ...scoreHooktheoryCase(sectionsFile, readJson(path.join(caseDir, 'analysis.json')), chords)};
    });
}

const share = (part, whole) => (whole ? part / whole : null);

/** Chord measures pooled over all scored time, melody F1 averaged over sections. */
export function poolScores(rows) {
    const sections = rows.flatMap(row => row.sections ?? []);
    const time = {};
    for (const section of sections) {
        for (const [name, value] of Object.entries(section.chords.time))
            time[name] = (time[name] ?? 0) + value;
    }
    const mean = values => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
    const sum = pick => sections.reduce((total, section) => total + pick(section), 0);
    const keyed = sections.filter(section => section.key);
    const sung = sections.filter(section => section.sungShare >= SUNG_SECTION_SHARE);
    return {
        recordings: rows.length,
        scoredRecordings: rows.filter(row => row.sections).length,
        sections: sections.length,
        excluded: rows.filter(row => row.excluded).map(row => ({case: row.case, sections: row.sectionCount, ...row.excluded})),
        chords: {
            root: share(time.rootHit, time.root),
            majmin: share(time.triadHit, time.triad),
            withSeventh: share(time.exactHit, time.triad),
            plainAsSeventh: share(time.plainAsSeventh, time.plain),
            // Any seventh written over the reference's seventh time, whatever its root.
            seventhWritten: share(time.seventhHit, time.seventh),
            refSeventhShare: share(time.seventh, time.triad),
            estSeventhShare: share(time.estSeventh, time.estTime),
            refChordsPerBar: share(sum(s => s.chords.refChords), sum(s => s.bars)),
            estChordsPerBar: share(sum(s => s.chords.estChords), sum(s => s.bars)),
        },
        melodyF1: mean(sections.map(section => section.melody.f1)),
        // HookTheory's melody may be an instrument (an intro, game music);
        // the extractor writes only the singing, so the melody is judged on
        // sections pass 1 heard singing in for at least half their time.
        sungSections: sung.length,
        melodyF1Sung: mean(sung.map(section => section.melody.f1)),
        melodyF1SungAt100: mean(sung.map(section => section.melody.f1At100)),
        melodyF1SungAt200: mean(sung.map(section => section.melody.f1At200)),
        melodyBreakdown: Object.fromEntries(['hit', 'wrongPitch', 'heldOver', 'unsung', 'matched', 'split', 'inRest']
            .map(name => [name, sum(section => (sung.includes(section) ? section.melody.breakdown[name] : 0))])),
        melodyOctaveShifts: Object.fromEntries([...new Set(sections.map(s => s.melody.octaveShift))].sort((a, b) => a - b)
            .map(shift => [shift, sections.filter(s => s.melody.octaveShift === shift).length])),
        downbeatF: mean(sections.map(section => section.downbeat.f)),
        key: keyed.length ? mean(keyed.map(section => section.key.score)) : null,
    };
}

const pct = value => (value === null ? '-' : `${Math.round(value * 100)} %`);

function melodyFates(b) {
    const ref = b.hit + b.wrongPitch + b.heldOver + b.unsung;
    const est = b.matched + b.split + b.inRest;
    const of = (n, whole) => `${n} (${pct(share(n, whole))})`;
    return `${ref}: hit ${of(b.hit, ref)}, another pitch ${of(b.wrongPitch, ref)}, held over ${of(b.heldOver, ref)}, unsung ${of(b.unsung, ref)};`
        + ` estimated ${est}: split a note ${of(b.split, est)}, in a rest ${of(b.inRest, est)}`;
}

/**
 * A failed extraction's kind, in a few words, from the code its
 * extract-error.json kept (eval/extract-corpus.mjs); one without a code
 * failed for another reason. The full reasons are in --json.
 */
export function extractionFailureKind(code) {
    if (code === null || code === undefined)
        return 'extraction failed';
    const kind = {'video-unavailable': 'video unavailable', 'no-singing': 'no singing'}[code];
    if (!kind)
        fail(`extract-error.json has an extractor code this scorer does not know: ${code}`);
    return kind;
}

export function summarize(pooled) {
    const c = pooled.chords;
    const kinds = new Map();
    for (const e of pooled.excluded)
        kinds.set(e.kind, [...(kinds.get(e.kind) ?? []), e.case]);
    return [
        `${pooled.sections} sections from ${pooled.scoredRecordings} of ${pooled.recordings} recordings`,
        ...[...kinds].map(([kind, cases]) => `  left out, ${kind}: ${cases.length} (${cases.join(', ')})`),
        `chords: root ${pct(c.root)}, root and triad ${pct(c.majmin)}, and the seventh too ${pct(c.withSeventh)}`,
        `sevenths: reference ${pct(c.refSeventhShare)} of its triad time, estimate ${pct(c.estSeventhShare)} of its chord time;`
            + ` plain triads written as sevenths ${pct(c.plainAsSeventh)}, a seventh written over the reference's sevenths ${pct(c.seventhWritten)}`,
        `chords a bar: reference ${c.refChordsPerBar?.toFixed(2)}, estimate ${c.estChordsPerBar?.toFixed(2)}`,
        `melody F1 (Sheet Sage's measure) ${pct(pooled.melodyF1)}; over the ${pooled.sungSections} sections at least half sung ${pct(pooled.melodyF1Sung)},`
            + ` onsets within 100 ms ${pct(pooled.melodyF1SungAt100)}, 200 ms ${pct(pooled.melodyF1SungAt200)}; octave shifts ${JSON.stringify(pooled.melodyOctaveShifts)}`,
        `melody notes in those sections (100 ms): reference ${melodyFates(pooled.melodyBreakdown)}`,
        `downbeat F ${pct(pooled.downbeatF)}, key ${pct(pooled.key)}`,
    ].join('\n');
}

function option(args, name, fallbackValue) {
    const idx = args.indexOf(name);
    return idx < 0 ? fallbackValue : args[idx + 1];
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const [command, ...args] = process.argv.slice(2);
    if (command === 'sample' && args.length >= 2) {
        const dataset = JSON.parse(zlib.gunzipSync(fs.readFileSync(args[0])).toString('utf8'));
        const picked = sampleSections(dataset, {
            sections: Number(option(args, '--sections', '100')),
            seed: Number(option(args, '--seed', '1')),
            split: option(args, '--split', 'TEST'),
        });
        writeCases(picked, args[1]);
        console.log(`${picked.reduce((n, r) => n + r.sections.length, 0)} sections from ${picked.length} recordings in ${args[1]}`);
    } else if (command === 'score' && args.length >= 1) {
        const rows = scoreCorpus(args[0], {chordsFile: option(args, '--chords', null)});
        const pooled = poolScores(rows);
        console.log(args.includes('--json') ? JSON.stringify({pooled, rows}, null, 2) : summarize(pooled));
    } else {
        console.error('usage: node eval/hooktheory.mjs sample <Hooktheory.json.gz> <corpus-dir> [--sections N] [--seed N] [--split TEST]\n'
            + '       node eval/hooktheory.mjs score <corpus-dir> [--chords FILE] [--json]');
        process.exit(2);
    }
}
