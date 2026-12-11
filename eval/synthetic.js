// Made-up songs with known answers: a seeded generator writes an L3 lead
// sheet (the reference) and a renderer turns it into audio (drums, bass,
// piano comping, a synthetic lead line). The extractor's output on that
// audio can then be scored without anyone labelling anything
// (docs/benchmark.md, "Synthetic corpus"). Deterministic per seed.

import {TICKS_PER_QUARTER, barTimeline, secondsAtTick, ticksPerBar, validateLeadSheet} from '../shared/lead-sheet.js';
import {SCALES} from '../shared/scales.js';

export const SAMPLE_RATE = 22050;
// Seeds from here render the cues recordings use to mark beat 1
// (docs/benchmark.md, "Downbeat cues"): a crash cymbal at each four-bar
// phrase, a kick pattern that differs between beats 1 and 3, and chord
// changes mostly on beat 1. Lower seeds keep the plain beat grid, so earlier
// results stay comparable.
export const DOWNBEAT_CUE_FIRST_SEED = 101;
export const PHRASE_BARS = 4;
export const hasDownbeatCues = seed => seed >= DOWNBEAT_CUE_FIRST_SEED;
const LEAD_IN_SECONDS = 0.6;
const TAIL_SECONDS = 1.5;

/** Small seeded PRNG (mulberry32), so a seed always gives the same song and audio. */
export function makeRandom(seed) {
    let state = seed >>> 0;
    const next = () => {
        state = (state + 0x6D2B79F5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return {
        next,
        int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
        pick: items => items[Math.floor(next() * items.length)],
    };
}

// Scale degrees (1-based) of common progressions, per key type.
const PROGRESSIONS = Object.freeze({
    major: [[1, 5, 6, 4], [1, 4, 5, 1], [6, 4, 1, 5], [1, 6, 4, 5], [2, 5, 1, 1], [1, 4, 1, 5]],
    minor: [[1, 6, 3, 7], [1, 4, 5, 1], [1, 7, 6, 7], [1, 4, 7, 3]],
});

/** Diatonic triad quality on a degree, with the usual sevenths some of the time. */
function chordOnDegree(key, degree, random) {
    const steps = SCALES[key.type].steps;
    const at = d => steps[(d - 1) % 7] + (d > 7 ? 12 : 0);
    const third = (at(degree + 2) - at(degree) + 12) % 12;
    const fifth = (at(degree + 4) - at(degree) + 12) % 12;
    if (fifth !== 7)
        return null; // the diminished triad: left out, it is outside the majmin vocabulary.
    const root = (key.root + steps[degree - 1]) % 12;
    let quality = third === 4 ? 'major' : 'minor';
    // In minor, the v chord is usually raised to a dominant seventh.
    if (key.type === 'minor' && degree === 5)
        quality = 'dominant7';
    else if (key.type === 'major' && degree === 5 && random.next() < 0.4)
        quality = 'dominant7';
    else if (quality === 'minor' && random.next() < 0.2)
        quality = 'minor7';
    return {root, quality};
}

const QUALITY_INTERVALS = Object.freeze({
    major: [0, 4, 7], minor: [0, 3, 7], dominant7: [0, 4, 7, 10], minor7: [0, 3, 7, 10],
});

/** Close left-hand voicing: root between E2 and D#3, chord tones above it inside an octave. */
function voicing(chord) {
    const bass = 40 + ((chord.root - 4 + 12) % 12);
    const tones = QUALITY_INTERVALS[chord.quality].map(iv => bass + iv);
    return tones.filter(midi => midi - bass <= 12).slice(0, 4);
}

/**
 * A made-up L3 song with a known answer.
 * @param {number} seed
 * @param {{bars?: number}} [options]
 */
export function makeSong(seed, {bars = 16} = {}) {
    const random = makeRandom(seed);
    const key = {root: random.int(0, 11), type: random.next() < 0.65 ? 'major' : 'minor'};
    const meter = random.next() < 0.75 ? {numerator: 4, denominator: 4} : {numerator: 3, denominator: 4};
    const bpm = random.int(76, 144);
    const barTicks = ticksPerBar(meter);
    const barSeconds = meter.numerator * 60 / bpm;
    // Half-bar changes only in 4/4: three-beat bars change once. With
    // downbeat cues only the second bar of each two-bar pair changes on beat 3.
    const halfBars = meter.numerator === 4 && random.next() < 0.4;
    const midBarChange = bar => halfBars && (!hasDownbeatCues(seed) || bar % 2 === 0);

    let progression = random.pick(PROGRESSIONS[key.type]);
    const chords = [];
    const slots = [];
    for (let bar = 1; bar <= bars; bar++) {
        const ticks = midBarChange(bar) ? [0, barTicks / 2] : [0];
        for (const tick of ticks)
            slots.push({bar, tick});
    }
    if (random.next() < 0.5)
        progression = [...progression, ...random.pick(PROGRESSIONS[key.type])];
    slots.forEach((slot, idx) => {
        const degree = progression[idx % progression.length];
        const chord = chordOnDegree(key, degree, random);
        const prev = chords[chords.length - 1];
        if (!chord || (prev && prev.root === chord.root && prev.quality === chord.quality))
            return;
        chords.push({bar: slot.bar, tick: slot.tick, root: chord.root, quality: chord.quality, bass: null});
    });

    const absOf = (bar, tick) => (bar - 1) * barTicks + tick;
    const endTick = bars * barTicks;
    const chordAt = abs => [...chords].reverse().find(chord => absOf(chord.bar, chord.tick) <= abs);

    const accompaniment = chords.map((chord, idx) => {
        const next = chords[idx + 1];
        const start = absOf(chord.bar, chord.tick);
        const stop = next ? absOf(next.bar, next.tick) : endTick;
        return {id: `a${idx + 1}`, bar: chord.bar, tick: chord.tick, durationTicks: stop - start, hand: 'left', midis: voicing(chord)};
    });

    // Melody: chord tones and passing steps around C5, quarter and half notes, a rest every other bar end.
    const melody = [];
    let cursor = 0;
    let previous = 67;
    while (cursor < endTick - TICKS_PER_QUARTER) {
        const bar = Math.floor(cursor / barTicks) + 1;
        const tick = cursor % barTicks;
        const remaining = barTicks - tick;
        let length = Math.min(remaining, random.pick([1, 1, 2]) * TICKS_PER_QUARTER);
        if (bar % 2 === 0 && remaining <= TICKS_PER_QUARTER * 2 && random.next() < 0.6) {
            cursor += remaining; // breath at the end of a two-bar phrase
            continue;
        }
        const chord = chordAt(cursor);
        const tones = [];
        for (let midi = 57; midi <= 79; midi++) {
            const pc = (midi - chord.root + 12) % 12;
            if (QUALITY_INTERVALS[chord.quality].slice(0, 3).includes(pc))
                tones.push(midi);
        }
        const near = tones.filter(midi => Math.abs(midi - previous) <= 5);
        const midi = random.pick(near.length ? near : tones);
        length = Math.max(TICKS_PER_QUARTER, length);
        melody.push({id: `m${melody.length + 1}`, bar, tick, durationTicks: length, midi});
        previous = midi;
        cursor += length;
    }

    const barList = [];
    for (let number = 1; number <= bars; number++) {
        const startSeconds = round(LEAD_IN_SECONDS + (number - 1) * barSeconds);
        barList.push({number, startSeconds, endSeconds: round(LEAD_IN_SECONDS + number * barSeconds)});
    }

    return validateLeadSheet({
        format: 'lead-sheet',
        version: 1,
        level: 'L3',
        song: {title: `Synthetic ${seed}`, artist: null},
        source: {kind: 'audio-file', sha256: '0'.repeat(64)},
        provenance: {generator: 'lyrics-overlay eval/synthetic.js', generatedAt: '2026-12-09T00:00:00Z'},
        pickupTicks: 0,
        bars: barList,
        meters: [{bar: 1, ...meter}],
        keys: [{bar: 1, ...key}],
        tempos: [{bar: 1, quarterNotesPerMinute: bpm}],
        sections: [],
        chords,
        lyrics: [],
        melody,
        accompaniment,
    });
}

function round(value) {
    return Math.round(value * 1e6) / 1e6;
}

const hz = midi => 440 * 2 ** ((midi - 69) / 12);

function addTone(out, {start, seconds, midi, gain, harmonics, decay, attack = 0.005, release = 0.03, vibrato = 0}) {
    const first = Math.max(0, Math.floor(start * SAMPLE_RATE));
    const count = Math.floor((seconds + release) * SAMPLE_RATE);
    const freq = hz(midi);
    for (let i = 0; i < count && first + i < out.length; i++) {
        const t = i / SAMPLE_RATE;
        let env = Math.min(1, t / attack) * (decay ? Math.exp(-t / decay) : 1);
        if (t > seconds)
            env *= Math.max(0, 1 - (t - seconds) / release);
        const phase = 2 * Math.PI * freq * t + (vibrato ? vibrato * Math.sin(2 * Math.PI * 5.2 * t) : 0);
        let sample = 0;
        for (let k = 0; k < harmonics.length; k++)
            sample += harmonics[k] * Math.sin((k + 1) * phase);
        out[first + i] += gain * env * sample;
    }
}

function addKick(out, start) {
    const first = Math.floor(start * SAMPLE_RATE);
    let phase = 0;
    for (let i = 0; i < 0.18 * SAMPLE_RATE && first + i < out.length; i++) {
        const t = i / SAMPLE_RATE;
        phase += 2 * Math.PI * (50 + 90 * Math.exp(-t / 0.03)) / SAMPLE_RATE;
        out[first + i] += 0.9 * Math.exp(-t / 0.06) * Math.sin(phase);
    }
}

function addNoise(out, start, seconds, gain, random, brightness) {
    const first = Math.floor(start * SAMPLE_RATE);
    let prev = 0;
    for (let i = 0; i < seconds * SAMPLE_RATE && first + i < out.length; i++) {
        const t = i / SAMPLE_RATE;
        const white = random.next() * 2 - 1;
        // brightness 1: first difference (hi-hat); 0: plain noise (snare body).
        const sample = brightness ? white - prev : white;
        prev = white;
        out[first + i] += gain * Math.exp(-t / (seconds / 4)) * sample;
    }
}

/**
 * Renders a synthetic sheet (from makeSong) to mono float samples.
 * @param {any} sheet
 * @param {number} seed
 */
export function renderSong(sheet, seed, {downbeatCues = hasDownbeatCues(seed)} = {}) {
    const random = makeRandom(seed ^ 0x5eed);
    // The crash draws its own noise, so the other drums sound the same with
    // the cues on or off, and the two renderings compare only the cues.
    const crashRandom = makeRandom(seed ^ 0xc4a5);
    const timeline = barTimeline(sheet);
    const last = timeline[timeline.length - 1];
    const out = new Float32Array(Math.ceil((last.endSeconds + TAIL_SECONDS) * SAMPLE_RATE));
    const byNumber = new Map(timeline.map(bar => [bar.number, bar]));
    const secondsAt = absTick => secondsAtTick(timeline, absTick);
    const absOf = item => byNumber.get(item.bar).startTick + item.tick;
    const beatsPerBar = sheet.meters[0].numerator;
    const beatSeconds = (timeline[0].endSeconds - timeline[0].startSeconds) / beatsPerBar;

    // Drums: kick on 1 (and 3 in 4/4), snare on the other strong beats, hi-hat
    // on eighths. With downbeat cues a crash opens each phrase and a second
    // kick on the "and" of 3 sets beat 3 apart from beat 1.
    const cued = downbeatCues;
    for (const bar of timeline) {
        if (cued && (bar.number - 1) % PHRASE_BARS === 0)
            addNoise(out, bar.startSeconds, 1.6, 0.3, crashRandom, 1);
        for (let beat = 0; beat < beatsPerBar; beat++) {
            const t = bar.startSeconds + beat * beatSeconds;
            if (beat === 0 || (beatsPerBar === 4 && beat === 2))
                addKick(out, t);
            else
                addNoise(out, t, 0.14, 0.35, random, 0);
            if (cued && beatsPerBar === 4 && beat === 2)
                addKick(out, t + beatSeconds / 2);
            addNoise(out, t, 0.04, 0.12, random, 1);
            addNoise(out, t + beatSeconds / 2, 0.04, 0.08, random, 1);
        }
    }

    // Piano comping: the whole voicing, root included, struck on every beat,
    // and the root as a bass note on the chord's start. The bass stays at or
    // above E2 (82 Hz): the chord detector listens from 65 Hz up.
    for (const event of sheet.accompaniment) {
        const start = absOf(event);
        const stop = start + event.durationTicks;
        addTone(out, {start: secondsAt(start), seconds: secondsAt(stop) - secondsAt(start), midi: event.midis[0],
            gain: 0.3, harmonics: [1, 0.4, 0.1], decay: 0.9});
        for (let tick = start; tick < stop; tick += TICKS_PER_QUARTER) {
            const strong = (tick - byNumber.get(event.bar).startTick) % (TICKS_PER_QUARTER * beatsPerBar) === 0;
            for (const midi of event.midis) {
                addTone(out, {start: secondsAt(tick), seconds: beatSeconds * 0.9, midi: midi + 12,
                    gain: strong ? 0.12 : 0.09, harmonics: [1, 0.5, 0.25, 0.12, 0.06], decay: 0.5});
            }
        }
    }

    // Lead line: a bright sustained tone with vibrato, standing in for a voice.
    for (const note of sheet.melody) {
        const start = absOf(note);
        addTone(out, {start: secondsAt(start), seconds: secondsAt(start + note.durationTicks) - secondsAt(start) - 0.03,
            midi: note.midi, gain: 0.22, harmonics: [1, 0.5, 0.33, 0.25, 0.2, 0.12, 0.08], decay: 0,
            attack: 0.03, release: 0.05, vibrato: 0.35});
    }

    let peak = 0;
    for (const sample of out)
        peak = Math.max(peak, Math.abs(sample));
    const scale = peak > 0 ? 0.89 / peak : 0;
    for (let i = 0; i < out.length; i++)
        out[i] *= scale;
    return out;
}

/** 16-bit mono PCM WAV bytes. */
export function encodeWav(samples) {
    const bytes = new Uint8Array(44 + samples.length * 2);
    const view = new DataView(bytes.buffer);
    const ascii = (offset, text) => [...text].forEach((ch, i) => view.setUint8(offset + i, ch.charCodeAt(0)));
    ascii(0, 'RIFF');
    view.setUint32(4, 36 + samples.length * 2, true);
    ascii(8, 'WAVE');
    ascii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, SAMPLE_RATE, true);
    view.setUint32(28, SAMPLE_RATE * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    ascii(36, 'data');
    view.setUint32(40, samples.length * 2, true);
    samples.forEach((sample, i) => view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, sample)) * 32767), true));
    return bytes;
}
