import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {barTimeline, secondsAtTick, validateLeadSheet} from '../shared/lead-sheet.js';
import {writeSyntheticCase} from '../eval/make-synthetic.mjs';
import {leadSheetView, scoreCase} from '../eval/metrics.js';
import {SAMPLE_RATE, encodeWav, makeSong, renderSong} from '../eval/synthetic.js';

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
