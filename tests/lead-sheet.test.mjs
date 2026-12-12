import test from 'node:test';
import assert from 'node:assert/strict';

import {
    CHORD_QUALITIES, LEVELS, TICKS_PER_QUARTER, chordSymbol, isLeadSheetError, parseChordSymbol, reduceToLevel,
    ticksPerBar, validateLeadSheet,
} from '../shared/lead-sheet.js';
import {l3Sheet} from './fixtures/lead-sheets.mjs';

const Q = TICKS_PER_QUARTER;

function refused(sheet, pattern) {
    assert.throws(() => validateLeadSheet(sheet), error => isLeadSheetError(error) && pattern.test(error.message),
        `expected refusal matching ${pattern}`);
}

test('a complete L3 sheet passes and is returned unchanged', () => {
    const sheet = l3Sheet();
    assert.equal(validateLeadSheet(sheet), sheet);
});

test('reducing to L2 and L1 drops the upper layers and still validates', () => {
    const sheet = validateLeadSheet(l3Sheet());
    const l2 = validateLeadSheet(reduceToLevel(sheet, 'L2'));
    assert.equal(l2.accompaniment.length, 0);
    assert.equal(l2.melody.length, sheet.melody.length);
    assert.deepEqual(l2.chords, sheet.chords, 'L2 keeps the chords as stored');
    const l1 = validateLeadSheet(reduceToLevel(sheet, 'L1'));
    assert.deepEqual([l1.melody.length, l1.accompaniment.length], [0, 0]);
    assert.deepEqual(l1.lyrics, sheet.lyrics);
    assert.throws(() => reduceToLevel(l1, 'L2'), /above this sheet's L1/u);
});

test('an L1 sheet writes plain chords: no sixth, seventh or slash bass, and no repeat that makes', () => {
    const names = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
    const sheet = validateLeadSheet(l3Sheet());
    const symbols = s => s.chords.map(chord => `${chord.bar}:${chord.tick} ${chordSymbol(chord, pc => names[pc])}`);
    assert.deepEqual(symbols(sheet), ['1:0 G', '2:0 Cmaj7', '3:0 D7/F#', `4:${2 * Q} N.C.`]);
    const l1 = validateLeadSheet(reduceToLevel(sheet, 'L1'));
    assert.deepEqual(symbols(l1), ['1:0 G', '2:0 C', '3:0 D', `4:${2 * Q} N.C.`]);
    assert.deepEqual(reduceToLevel(l1, 'L1'), l1, 'an L1 sheet reduces to itself');

    // C7 after C, and C/E after that, say nothing new at L1.
    const repeats = validateLeadSheet({...sheet, chords: [
        {bar: 1, tick: 0, root: 0, quality: 'major', bass: null},
        {bar: 1, tick: 2 * Q, root: 0, quality: 'dominant7', bass: null},
        {bar: 2, tick: 0, root: 0, quality: 'major', bass: 4},
        {bar: 2, tick: 2 * Q, root: 9, quality: 'minor7', bass: null},
        {bar: 3, tick: 0, root: 11, quality: 'half-diminished7', bass: null},
        {bar: 4, tick: 0, root: 7, quality: 'sus4', bass: null},
    ]});
    assert.deepEqual(symbols(reduceToLevel(repeats, 'L1')), ['1:0 C', `2:${2 * Q} Am`, '3:0 Bdim', '4:0 Gsus4']);

    // C7 ending a verse, Cmaj7 opening the outro: the outro still opens with its chord.
    const outro = validateLeadSheet({...sheet,
        sections: [{bar: 1, label: 'Verse'}, {bar: 3, label: 'Outro'}],
        chords: [
            {bar: 1, tick: 0, root: 0, quality: 'dominant7', bass: null},
            {bar: 3, tick: 0, root: 0, quality: 'major7', bass: null},
            {bar: 3, tick: 2 * Q, root: 0, quality: 'major', bass: null},
        ]});
    assert.deepEqual(symbols(reduceToLevel(outro, 'L1')), ['1:0 C', '3:0 C']);

    // A plain form keeps only tones of the chord, at most three, and is its own plain form.
    for (const [quality, {intervals, plain}] of Object.entries(CHORD_QUALITIES)) {
        const kept = CHORD_QUALITIES[plain].intervals;
        assert.ok(kept.every(step => intervals.includes(step)), `${quality} -> ${plain} adds no tone`);
        assert.ok(kept.length <= 3, `${quality} -> ${plain} is three tones or fewer`);
        assert.equal(CHORD_QUALITIES[plain].plain, plain, `${plain} is plain`);
    }
});

test('a song-artist sheet has no recording times', () => {
    const sheet = {...reduceToLevel(l3Sheet(), 'L1'), source: {kind: 'song-artist'}};
    sheet.bars = sheet.bars.map(bar => ({...bar, startSeconds: null, endSeconds: null}));
    validateLeadSheet(sheet);
    sheet.bars[2] = {...sheet.bars[2], startSeconds: 3};
    refused(sheet, /bars\[2\] must have null times/u);
});

test('an audio-file source is identified by content hash only', () => {
    validateLeadSheet({...l3Sheet(), source: {kind: 'audio-file', sha256: 'a'.repeat(64)}});
    refused({...l3Sheet(), source: {kind: 'audio-file', sha256: 'a'.repeat(64), path: '/x.mp3'}},
        /source\.path is not a field/u);
});

test('unknown fields and other versions are refused', () => {
    refused({...l3Sheet(), notes: []}, /sheet\.notes is not a field/u);
    refused({...l3Sheet(), version: 2}, /version must be 1/u);
    refused({...l3Sheet(), format: 'score'}, /format must be "lead-sheet"/u);
});

test('each level must hold exactly its layers', () => {
    refused({...l3Sheet(), level: 'L2'}, /accompaniment must be empty on an L2 sheet/u);
    refused({...l3Sheet(), level: 'L1', accompaniment: []}, /melody must be empty on an L1 sheet/u);
    refused({...l3Sheet(), accompaniment: []}, /accompaniment must hold notes on an L3 sheet/u);
});

test('with a melody, every syllable starts on a melody note', () => {
    const sheet = l3Sheet();
    sheet.lyrics[2] = {...sheet.lyrics[2], tick: 3 * Q};
    refused(sheet, /lyrics\[2\] does not start on a melody note/u);
});

test('the melody is a single voice', () => {
    const sheet = l3Sheet();
    sheet.melody[1] = {...sheet.melody[1], durationTicks: 3 * Q};
    refused(sheet, /melody\[2\] overlaps the previous note/u);
});

test('bars are numbered without gaps and a pickup is bar 0', () => {
    const sheet = l3Sheet();
    sheet.bars[3] = {...sheet.bars[3], number: 7};
    refused(sheet, /bars\[3\]\.number must be 3/u);
    refused({...l3Sheet(), pickupTicks: 0}, /bars\[0\]\.number must be 1/u);
    refused({...l3Sheet(), pickupTicks: 4 * Q}, /pickupTicks must be shorter than one full bar/u);
});

test('positions stay inside their bar and events stay inside the song', () => {
    const sheet = l3Sheet();
    sheet.chords[0] = {...sheet.chords[0], tick: 4 * Q};
    refused(sheet, /chords\[0\]\.tick must be an integer from 0 to 95/u);
    const pickup = l3Sheet();
    pickup.melody[0] = {...pickup.melody[0], tick: Q};
    refused(pickup, /melody\[0\]\.tick must be an integer from 0 to 23/u);
    const long = l3Sheet();
    long.melody[4] = {...long.melody[4], durationTicks: 7 * Q};
    refused(long, /melody\[4\]\.durationTicks runs past the last bar/u);
});

test('chords and lyrics are sorted, one per position', () => {
    const sheet = l3Sheet();
    sheet.chords.splice(1, 0, {bar: 1, tick: 0, root: 2, quality: 'minor', bass: null});
    refused(sheet, /chords\[1\] is out of order/u);
});

test('change lists start at the first bar', () => {
    refused({...l3Sheet(), keys: [{bar: 1, root: 7, type: 'major'}]}, /keys\[0\]\.bar must be 0/u);
    refused({...l3Sheet(), meters: []}, /meters\[0\]\.bar must be 1/u);
    refused({...l3Sheet(), tempos: [{bar: 0, quarterNotesPerMinute: 120}, {bar: 0, quarterNotesPerMinute: 90}]},
        /tempos\[1\] must come after the previous entry/u);
});

test('accompaniment stays playable by one hand', () => {
    const wide = l3Sheet();
    wide.accompaniment[0] = {...wide.accompaniment[0], midis: [36, 43, 50]};
    refused(wide, /accompaniment\[0\]\.midis spans more than 12 semitones/u);
    const unsorted = l3Sheet();
    unsorted.accompaniment[0] = {...unsorted.accompaniment[0], midis: [50, 43]};
    refused(unsorted, /must rise strictly/u);
    const dupe = l3Sheet();
    dupe.accompaniment[0] = {...dupe.accompaniment[0], id: 'm1'};
    refused(dupe, /repeats id "m1"/u);
});

test('no-chord has no root, other chords need one', () => {
    const sheet = l3Sheet();
    sheet.chords[3] = {...sheet.chords[3], root: 0};
    refused(sheet, /chords\[3\] must have null root and bass/u);
    const missing = l3Sheet();
    missing.chords[0] = {...missing.chords[0], root: null};
    refused(missing, /chords\[0\]\.root must be an integer/u);
});

test('bar lengths follow meter changes', () => {
    assert.equal(ticksPerBar({numerator: 4, denominator: 4}), 4 * Q);
    assert.equal(ticksPerBar({numerator: 6, denominator: 8}), 3 * Q);
    const sheet = l3Sheet();
    sheet.meters.push({bar: 4, numerator: 3, denominator: 4});
    sheet.melody[4] = {...sheet.melody[4], durationTicks: 5 * Q};
    validateLeadSheet(sheet);
    sheet.melody[4] = {...sheet.melody[4], durationTicks: 6 * Q};
    refused(sheet, /melody\[4\]\.durationTicks runs past the last bar/u);
});

test('chord symbols are spelled by the caller', () => {
    const names = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
    const spell = pc => names[pc];
    assert.equal(chordSymbol({root: 2, quality: 'dominant7', bass: 6}, spell), 'D7/F#');
    assert.equal(chordSymbol({root: null, quality: 'no-chord', bass: null}, spell), 'N.C.');
    assert.ok(LEVELS.length === 3 && Object.keys(CHORD_QUALITIES).includes('half-diminished7'));
});

test('typed chord symbols read back into root, quality and bass', () => {
    const read = text => {
        const chord = parseChordSymbol(text);
        return chord && [chord.root, chord.quality, chord.bass];
    };
    assert.deepEqual(read('F#m7'), [6, 'minor7', null]);
    assert.deepEqual(read('Bb/D'), [10, 'major', 2]);
    assert.deepEqual(read('Ebm7b5'), [3, 'half-diminished7', null]);
    assert.deepEqual(read('Gmaj7'), [7, 'major7', null]);
    assert.deepEqual(read('GM7'), [7, 'major7', null]);
    assert.deepEqual(read('Am(add9)'), [9, 'minor', null]);
    assert.deepEqual(read('C9'), [0, 'dominant7', null]);
    assert.deepEqual(read('Asus'), [9, 'sus4', null]);
    assert.deepEqual(read('N.C.'), [null, 'no-chord', null]);
    assert.equal(read('H#9'), null);
    assert.equal(read('C/X'), null);
    // Every symbol chordSymbol writes reads back to the same chord.
    const names = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
    for (const quality of Object.keys(CHORD_QUALITIES)) {
        const chord = quality === 'no-chord' ? {root: null, quality, bass: null} : {root: 3, quality, bass: 7};
        assert.deepEqual(parseChordSymbol(chordSymbol(chord, pc => names[pc])), chord, quality);
    }
});
