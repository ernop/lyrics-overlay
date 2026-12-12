// Objective scores for lead sheets: an estimate against a reference
// (bar alignment, chords, melody) and reference-free usability measures
// (melody cleanliness, singability). Described in docs/benchmark.md.
// Everything is computed on a timeline view in recording seconds, so a lead
// sheet and the extractor's analysis record can be scored the same way.

import {barTimeline, parseChordSymbol, secondsAtTick, validateLeadSheet} from '../shared/lead-sheet.js';
import {SCALES} from '../shared/scales.js';

/** Standard MIREX tolerances. */
export const DOWNBEAT_TOLERANCE_SECONDS = 0.07;
export const ONSET_TOLERANCE_SECONDS = 0.05;

/** A gap this long between sung notes is a place to breathe. */
export const BREATH_GAP_SECONDS = 0.25;
/** Consecutive notes further apart than this are in different phrases; leaps across them do not count. */
const PHRASE_GAP_SECONDS = 1.0;

const MAJ_MIN = Object.freeze({
    'major': 'maj', 'major6': 'maj', 'dominant7': 'maj', 'major7': 'maj',
    'minor': 'min', 'minor6': 'min', 'minor7': 'min',
});

/**
 * @typedef {{start: number, end: number, root: number|null, quality: string, bass: number|null}} ChordSpan
 * @typedef {{start: number, end: number, midi: number}} TimedNote
 * @typedef {{start: number, end: number, root: number, type: string}} KeySpan
 * @typedef {{downbeats: number[], start: number, end: number, chords: ChordSpan[], melody: TimedNote[], keys: KeySpan[]}} EvalView
 */

function fail(message) {
    throw new Error(`eval: ${message}`);
}

/**
 * Timeline view of a lead sheet. Needs recording times on its bars.
 * @param {any} raw a lead-sheet document
 * @returns {EvalView}
 */
export function leadSheetView(raw) {
    const sheet = validateLeadSheet(raw);
    if (sheet.source.kind === 'song-artist')
        fail('a song-artist sheet has no recording times to score against');
    const bars = barTimeline(sheet);
    const byNumber = new Map(bars.map(bar => [bar.number, bar]));
    const seconds = absTick => secondsAtTick(bars, absTick);
    const absOf = item => byNumber.get(item.bar).startTick + item.tick;
    const end = bars[bars.length - 1].endSeconds;

    const chords = sheet.chords.map((chord, idx) => {
        const next = sheet.chords[idx + 1];
        return {
            start: seconds(absOf(chord)),
            end: next ? seconds(absOf(next)) : end,
            root: chord.root,
            quality: chord.quality,
            bass: chord.bass,
        };
    });
    const melody = sheet.melody.map(note => {
        const startTick = absOf(note);
        const stopTick = startTick + note.durationTicks;
        return {start: seconds(startTick), end: seconds(stopTick), midi: note.midi};
    });
    const keys = sheet.keys.map((key, idx) => {
        const next = sheet.keys[idx + 1];
        return {
            start: byNumber.get(key.bar).startSeconds,
            end: next ? byNumber.get(next.bar).startSeconds : end,
            root: key.root,
            type: key.type,
        };
    });
    // A pickup bar starts mid-measure: its start is not a downbeat.
    const downbeats = bars.filter(bar => bar.number >= 1).map(bar => bar.startSeconds);
    return {downbeats, start: bars[0].startSeconds, end, chords, melody, keys};
}


/**
 * Timeline view of the extractor's analysis record (generate-score.py, version 2):
 * the lead voice rounded to whole MIDI numbers, chords as detected.
 * @param {any} record
 * @returns {EvalView}
 */
export function analysisView(record) {
    if (!record || record.version !== 2)
        fail('analysis record must be version 2');
    for (const field of ['downbeats', 'chords', 'notes']) {
        if (!Array.isArray(record[field]))
            fail(`analysis record has no ${field} list (made by an older extractor; regenerate it)`);
    }
    if (!(Number(record.duration) > 0))
        fail('analysis record has no duration');
    const end = Number(record.duration);
    // Each chord over its recorded span, read from its symbol as the sheet
    // reads it: time between chords, and N.C., has no chord.
    const chords = record.chords.flatMap(chord => {
        const parsed = parseChordSymbol(chord.symbol);
        if (!parsed)
            fail(`analysis chord at ${chord.start} s has a symbol the sheet does not read`);
        if (!(chord.end > chord.start))
            fail(`analysis chord at ${chord.start} s ends at ${chord.end} s`);
        return parsed.quality === 'no-chord' ? [] : [{start: chord.start, end: chord.end, ...parsed}];
    });
    const melody = record.notes
        .filter(note => (note.voice ?? 1) === 1)
        .map(note => ({start: note.start, end: note.end, midi: Math.round(note.pitch)}));
    const keys = record.key ? [{start: 0, end, root: record.key.root, type: record.key.type}] : [];
    // Where pass 1 heard singing; null in records made before it was written.
    const singing = Array.isArray(record.singing) ? record.singing.map(([start, stop]) => ({start, end: stop})) : null;
    return {downbeats: [...record.downbeats], start: 0, end, chords, melody, keys, singing};
}

function fMeasure(matched, refCount, estCount) {
    const precision = estCount ? matched / estCount : 0;
    const recall = refCount ? matched / refCount : 0;
    const f = precision + recall ? 2 * precision * recall / (precision + recall) : 0;
    return {precision, recall, f};
}

/** Greedy one-to-one matching of sorted times within a tolerance (exact for well-separated events). */
function matchTimes(refTimes, estTimes, tolerance, compatible = () => true) {
    const used = new Set();
    const pairs = [];
    refTimes.forEach((refTime, r) => {
        let best = -1;
        let bestDist = Infinity;
        estTimes.forEach((estTime, e) => {
            const dist = Math.abs(estTime - refTime);
            if (!used.has(e) && dist <= tolerance && dist < bestDist && compatible(r, e)) {
                best = e;
                bestDist = dist;
            }
        });
        if (best >= 0) {
            used.add(best);
            pairs.push({ref: r, est: best, offset: estTimes[best] - refTime});
        }
    });
    return pairs;
}

function median(values) {
    if (!values.length)
        return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Downbeat F-measure within ±70 ms over the reference's bars, plus bar-count
 * ratio and the median offset of matched bars.
 * @param {EvalView} ref @param {EvalView} est
 */
export function scoreBars(ref, est) {
    // The reference knows nothing outside its bars (lead-in, ringing tail), and
    // the end of its last bar is not the start of a bar: estimated downbeats
    // there are neither right nor wrong.
    const tol = DOWNBEAT_TOLERANCE_SECONDS;
    const inside = est.downbeats.filter(t => t >= ref.start - tol && t < ref.end - tol);
    const pairs = matchTimes(ref.downbeats, inside, tol);
    return {
        downbeat: fMeasure(pairs.length, ref.downbeats.length, inside.length),
        barCountRatio: ref.downbeats.length ? inside.length / ref.downbeats.length : 0,
        medianOffsetSeconds: median(pairs.map(pair => pair.offset)),
    };
}

function chordAt(spans, time) {
    return spans.find(span => time >= span.start && time < span.end) ?? null;
}

function labelFor(span, vocabulary) {
    const quality = span ? span.quality : 'no-chord';
    if (quality === 'no-chord')
        return 'N';
    if (vocabulary === 'root')
        return String(span.root);
    if (vocabulary === 'majmin')
        return MAJ_MIN[quality] ? `${span.root}:${MAJ_MIN[quality]}` : null;
    return `${span.root}:${quality}/${span.bass ?? span.root}`;
}

/** Breakpoints of both chord sequences inside [from, to). */
function chordIntervals(ref, est, from, to) {
    const cuts = new Set([from, to]);
    for (const span of [...ref, ...est]) {
        for (const t of [span.start, span.end]) {
            if (t > from && t < to)
                cuts.add(t);
        }
    }
    const sorted = [...cuts].sort((a, b) => a - b);
    return sorted.slice(0, -1).map((start, idx) => ({start, end: sorted[idx + 1]}));
}

/** Directional Hamming segmentation score: 1 minus the worse of over- and under-segmentation. */
function segmentation(ref, est, from, to) {
    const total = to - from;
    const coverage = (a, b) => {
        let covered = 0;
        for (const seg of a) {
            let best = 0;
            for (const other of b)
                best = Math.max(best, Math.min(seg.end, other.end) - Math.max(seg.start, other.start));
            covered += best;
        }
        return covered;
    };
    const merge = spans => {
        const out = [];
        for (const span of spans) {
            const prev = out[out.length - 1];
            const label = labelFor(span, 'exact');
            if (prev && prev.label === label && Math.abs(prev.end - span.start) < 1e-6)
                prev.end = span.end;
            else
                out.push({start: span.start, end: span.end, label});
        }
        return out;
    };
    const clip = spans => spans
        .map(span => ({...span, start: Math.max(from, span.start), end: Math.min(to, span.end)}))
        .filter(span => span.end > span.start);
    const r = merge(clip(ref));
    const e = merge(clip(est));
    const under = 1 - coverage(e, r) / total;
    const over = 1 - coverage(r, e) / total;
    return {under, over, score: 1 - Math.max(under, over)};
}

/**
 * Weighted chord symbol recall over the reference's chord span, in three
 * vocabularies (root, majmin, exact), plus segmentation. Reference time whose
 * chord is outside a vocabulary is left out of that vocabulary's score.
 * @param {EvalView} ref @param {EvalView} est
 */
export function scoreChords(ref, est) {
    if (!ref.chords.length)
        return null;
    const from = ref.chords[0].start;
    const to = ref.chords[ref.chords.length - 1].end;
    const intervals = chordIntervals(ref.chords, est.chords, from, to);
    const result = {};
    for (const vocabulary of ['root', 'majmin', 'exact']) {
        let scored = 0;
        let correct = 0;
        for (const interval of intervals) {
            const mid = (interval.start + interval.end) / 2;
            const refLabel = labelFor(chordAt(ref.chords, mid), vocabulary);
            if (refLabel === null)
                continue;
            const length = interval.end - interval.start;
            scored += length;
            if (labelFor(chordAt(est.chords, mid), vocabulary) === refLabel)
                correct += length;
        }
        result[vocabulary] = scored ? correct / scored : null;
    }
    result.segmentation = segmentation(ref.chords, est.chords, from, to);
    return result;
}

/**
 * Note F-measure (onset within 50 ms, same MIDI number), the same ignoring
 * octave, and the share of onset-and-chroma matches that are octave errors.
 * @param {EvalView} ref @param {EvalView} est
 */
export function scoreMelody(ref, est) {
    if (!ref.melody.length)
        return null;
    const refOnsets = ref.melody.map(note => note.start);
    const estOnsets = est.melody.map(note => note.start);
    const exact = matchTimes(refOnsets, estOnsets, ONSET_TOLERANCE_SECONDS,
        (r, e) => ref.melody[r].midi === est.melody[e].midi);
    const chroma = matchTimes(refOnsets, estOnsets, ONSET_TOLERANCE_SECONDS,
        (r, e) => (ref.melody[r].midi - est.melody[e].midi) % 12 === 0);
    const onsetOnly = matchTimes(refOnsets, estOnsets, ONSET_TOLERANCE_SECONDS);
    const octaveErrors = chroma.filter(pair => ref.melody[pair.ref].midi !== est.melody[pair.est].midi).length;
    return {
        note: fMeasure(exact.length, ref.melody.length, est.melody.length),
        noteIgnoringOctave: fMeasure(chroma.length, ref.melody.length, est.melody.length),
        onset: fMeasure(onsetOnly.length, ref.melody.length, est.melody.length),
        octaveErrorShare: chroma.length ? octaveErrors / chroma.length : 0,
    };
}

/** The key that covers the most time in a view. */
function mainKey(view) {
    let best = null;
    for (const key of view.keys) {
        if (!best || key.end - key.start > best.end - best.start)
            best = key;
    }
    return best;
}

/**
 * MIREX weighted key score of the main keys: 1 same key, 0.5 a fifth above
 * (same mode), 0.3 relative major/minor, 0.2 parallel, else 0.
 * @param {EvalView} ref @param {EvalView} est
 */
export function scoreKey(ref, est) {
    const r = mainKey(ref);
    const e = mainKey(est);
    if (!r)
        return null;
    if (!e)
        return {score: 0, relation: 'missing'};
    const up = (e.root - r.root + 12) % 12;
    if (e.type === r.type)
        return up === 0 ? {score: 1, relation: 'same'} : up === 7 ? {score: 0.5, relation: 'fifth'} : {score: 0, relation: 'other'};
    if ((r.type === 'major' && up === 9) || (r.type === 'minor' && up === 3))
        return {score: 0.3, relation: 'relative'};
    return up === 0 ? {score: 0.2, relation: 'parallel'} : {score: 0, relation: 'other'};
}

function keyAt(keys, time) {
    return keys.find(key => time >= key.start && time < key.end) ?? null;
}

function inKey(midi, key) {
    const steps = SCALES[key.type].steps;
    return steps.includes(((midi - key.root) % 12 + 12) % 12);
}

/**
 * Reference-free measures of one melody. Rates are shares of notes or of
 * note-to-note steps inside a phrase. Thresholds for judging them live in
 * docs/benchmark.md, not here.
 * @param {EvalView} view
 */
export function melodyUsability(view) {
    const notes = view.melody;
    if (!notes.length)
        return null;
    const steps = [];
    for (let i = 1; i < notes.length; i++) {
        if (notes[i].start - notes[i - 1].end <= PHRASE_GAP_SECONDS)
            steps.push(Math.abs(notes[i].midi - notes[i - 1].midi));
    }
    const share = (count, total) => (total ? count / total : 0);
    const midis = notes.map(note => note.midi).sort((a, b) => a - b);
    const pick = q => midis[Math.min(midis.length - 1, Math.floor(q * midis.length))];

    let longestPhrase = 0;
    let phraseStart = notes[0].start;
    for (let i = 1; i <= notes.length; i++) {
        const ended = i === notes.length || notes[i].start - notes[i - 1].end >= BREATH_GAP_SECONDS;
        if (ended) {
            longestPhrase = Math.max(longestPhrase, notes[i - 1].end - phraseStart);
            if (i < notes.length)
                phraseStart = notes[i].start;
        }
    }

    let densest = 0;
    let lo = 0;
    for (let hi = 0; hi < notes.length; hi++) {
        while (notes[hi].start - notes[lo].start > 2)
            lo++;
        densest = Math.max(densest, (hi - lo + 1) / 2);
    }

    const keyed = notes.filter(note => keyAt(view.keys, note.start));
    const outOfKey = keyed.filter(note => !inKey(note.midi, keyAt(view.keys, note.start))).length;

    return {
        noteCount: notes.length,
        lowestMidi: midis[0],
        highestMidi: midis[midis.length - 1],
        rangeSemitones: midis[midis.length - 1] - midis[0],
        coreRangeSemitones: pick(0.95) - pick(0.05),
        medianMidi: median(midis),
        octaveLeapRate: share(steps.filter(step => step >= 12).length, steps.length),
        largeLeapRate: share(steps.filter(step => step > 9).length, steps.length),
        tritoneRate: share(steps.filter(step => step === 6).length, steps.length),
        shortNoteRate: share(notes.filter(note => note.end - note.start < 0.1).length, notes.length),
        outOfKeyRate: keyed.length ? outOfKey / keyed.length : null,
        longestPhraseSeconds: longestPhrase,
        densestNotesPerSecond: densest,
    };
}

/**
 * Everything for one case.
 * @param {EvalView} ref @param {EvalView} est
 */
export function scoreCase(ref, est) {
    return {
        bars: scoreBars(ref, est),
        chords: scoreChords(ref, est),
        key: scoreKey(ref, est),
        melody: scoreMelody(ref, est),
        usability: {reference: melodyUsability(ref), estimate: melodyUsability(est)},
    };
}


/**
 * Limits for flagging a melody as hard to sing or likely wrong, confirmed by
 * the owner (docs/product.md, "Singability limits and the singer's range").
 */
export const SINGABILITY_LIMITS = Object.freeze({
    rangeSemitones: 19,
    octaveLeapRate: 0.02,
    largeLeapRate: 0.08,
    shortNoteRate: 0.10,
    outOfKeyRate: 0.10,
    longestPhraseSeconds: 12,
    densestNotesPerSecond: 6,
});

/** Names of the usability measures above their limit. */
export function usabilityFlags(usability) {
    if (!usability)
        return [];
    return Object.entries(SINGABILITY_LIMITS)
        .filter(([name, limit]) => usability[name] !== null && usability[name] > limit)
        .map(([name]) => name);
}
