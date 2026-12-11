import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {barTimeline, secondsAtTick, validateLeadSheet} from '../shared/lead-sheet.js';
import {writeSyntheticCase} from '../eval/make-synthetic.mjs';
import {leadSheetView, scoreCase} from '../eval/metrics.js';
import {DOWNBEAT_CUE_FIRST_SEED, PHRASE_BARS, SAMPLE_RATE, encodeWav, makeSong, renderSong} from '../eval/synthetic.js';

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];

test('a seed always gives the same valid L3 song, and seeds differ', () => {
    for (const seed of SEEDS) {
        const song = makeSong(seed);
        assert.equal(validateLeadSheet(song).level, 'L3');
        assert.deepEqual(makeSong(seed), song);
    }
    assert.notDeepEqual(makeSong(1).chords, makeSong(2).chords);
});

test('chords stay inside the major/minor vocabulary the benchmark scores', () => {
    for (const seed of SEEDS) {
        const {chords} = makeSong(seed);
        assert.deepEqual([chords[0].bar, chords[0].tick], [1, 0]);
        for (const chord of chords)
            assert.ok(['major', 'minor', 'dominant7', 'minor7'].includes(chord.quality), chord.quality);
        chords.slice(1).forEach((chord, idx) => {
            const prev = chords[idx];
            assert.ok(chord.root !== prev.root || chord.quality !== prev.quality, 'no repeated chord');
        });
    }
});

test('every melody note starts on a tone of the chord sounding there', () => {
    const intervals = {major: [0, 4, 7], minor: [0, 3, 7], dominant7: [0, 4, 7], minor7: [0, 3, 7]};
    for (const seed of SEEDS) {
        const song = makeSong(seed);
        const view = leadSheetView(song);
        for (const note of view.melody) {
            const chord = view.chords.find(span => note.start >= span.start && note.start < span.end);
            assert.ok(intervals[chord.quality].includes((note.midi - chord.root + 12) % 12));
        }
    }
});

test('the reference scored against itself is perfect', () => {
    const view = leadSheetView(makeSong(3));
    const scores = scoreCase(view, view);
    assert.deepEqual([scores.bars.downbeat.f, scores.chords.majmin, scores.melody.note.f], [1, 1, 1]);
});

test('audio covers every bar, peaks just under full scale and is loudest on downbeats', () => {
    const song = makeSong(2);
    const samples = renderSong(song, 2);
    const timeline = barTimeline(song);
    const last = timeline[timeline.length - 1];
    assert.ok(samples.length / SAMPLE_RATE > last.endSeconds);
    const peak = samples.reduce((max, s) => Math.max(max, Math.abs(s)), 0);
    assert.ok(Math.abs(peak - 0.89) < 1e-3);
    // Energy just after each downbeat beats energy just before it (the kick lands there).
    const energy = (from, to) => {
        let sum = 0;
        for (let i = Math.floor(from * SAMPLE_RATE); i < Math.floor(to * SAMPLE_RATE); i++)
            sum += samples[i] * samples[i];
        return sum;
    };
    for (const bar of timeline.slice(1)) {
        const t = secondsAtTick(timeline, bar.startTick);
        assert.ok(energy(t, t + 0.05) > energy(t - 0.05, t), `bar ${bar.number}`);
    }
});

test('the WAV is 16-bit mono PCM at the stated rate', () => {
    const wav = encodeWav(new Float32Array([0, 0.5, -1, 2]));
    const view = new DataView(wav.buffer);
    assert.equal(String.fromCharCode(...wav.slice(0, 4)), 'RIFF');
    assert.equal(view.getUint16(22, true), 1);
    assert.equal(view.getUint32(24, true), SAMPLE_RATE);
    assert.equal(view.getUint16(34, true), 16);
    assert.deepEqual([0, 1, 2, 3].map(i => view.getInt16(44 + i * 2, true)), [0, 16384, -32767, 32767]);
});

test('a written case names its audio by the hash of the file beside it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-sheet-synth-'));
    try {
        const caseDir = writeSyntheticCase(dir, 4);
        assert.equal(path.basename(caseDir), 'synthetic-004');
        const reference = JSON.parse(fs.readFileSync(path.join(caseDir, 'reference.json'), 'utf8'));
        const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(caseDir, 'audio.wav'))).digest('hex');
        assert.equal(reference.source.sha256, hash);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

test('seeds below the downbeat-cue range give the same songs and audio as before the cues', () => {
    const pinned = {
        1: ['c79cf76512b4cc38', 'd8451d114e069565'],
        7: ['c75a6b1e0c3590dc', 'd99ffdccfa48293d'],
        36: ['13d1267b331c6dd3', '9471838b915f9715'],
    };
    const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    for (const [seed, [songHash, audioHash]] of Object.entries(pinned)) {
        const song = makeSong(Number(seed));
        assert.equal(hash(JSON.stringify(song)), songHash, `seed ${seed} song`);
        assert.equal(hash(encodeWav(renderSong(song, Number(seed)))), audioHash, `seed ${seed} audio`);
    }
});

test('seeds with downbeat cues mark beat 1: chords change mostly there, a crash opens each phrase, beat 3 gets a second kick', () => {
    let onOne = 0;
    let elsewhere = 0;
    for (let seed = DOWNBEAT_CUE_FIRST_SEED; seed < DOWNBEAT_CUE_FIRST_SEED + 12; seed++) {
        for (const chord of makeSong(seed).chords)
            chord.tick === 0 ? onOne++ : elsewhere++;
    }
    assert.ok(onOne >= 3 * elsewhere, `${onOne} changes on beat 1, ${elsewhere} elsewhere`);

    let seed = DOWNBEAT_CUE_FIRST_SEED;
    while (makeSong(seed).meters[0].numerator !== 4)
        seed++;
    const sheet = makeSong(seed);
    const cued = renderSong(sheet, seed);
    const plain = renderSong(sheet, seed, {downbeatCues: false});
    const timeline = barTimeline(sheet);
    const beatSeconds = (timeline[0].endSeconds - timeline[0].startSeconds) / 4;
    // Where no cue sounds (bar 3 up to its "and" of 3) the two renderings are
    // the same samples up to their overall level: the crash has its own noise.
    const from = Math.ceil(timeline[2].startSeconds * SAMPLE_RATE);
    const to = Math.floor((timeline[2].startSeconds + 2.4 * beatSeconds) * SAMPLE_RATE);
    let cross = 0;
    let power = 0;
    let peak = 0;
    for (let i = from; i < to; i++) {
        cross += cued[i] * plain[i];
        power += plain[i] * plain[i];
        peak = Math.max(peak, Math.abs(plain[i]));
    }
    const level = cross / power;
    let residual = 0;
    for (let i = from; i < to; i++)
        residual = Math.max(residual, Math.abs(cued[i] - level * plain[i]));
    assert.ok(residual < 1e-3 * peak, `the drums differ apart from the cues (residual ${residual} of ${peak})`);
    const energy = (samples, start, seconds, filter) => {
        let sum = 0;
        for (let i = Math.floor(start * SAMPLE_RATE); i < (start + seconds) * SAMPLE_RATE; i++) {
            const value = filter(samples, i);
            sum += value * value;
        }
        return sum;
    };
    const bright = (samples, i) => samples[i] - samples[i - 1];
    const low = (samples, i) => {
        let sum = 0;
        for (let j = i - 20; j < i; j++)
            sum += samples[j];
        return sum / 20;
    };
    for (const number of [1, 1 + PHRASE_BARS]) {
        const start = timeline[number - 1].startSeconds + 0.1;
        assert.ok(energy(cued, start, 0.3, bright) > 3 * energy(plain, start, 0.3, bright), `crash at bar ${number}`);
    }
    const andOfThree = timeline[1].startSeconds + 2.5 * beatSeconds;
    assert.ok(energy(cued, andOfThree, 0.1, low) > 2 * energy(plain, andOfThree, 0.1, low), 'kick on the "and" of 3');
});
