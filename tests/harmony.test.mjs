import assert from 'node:assert/strict';
import test from 'node:test';

import {PART_RESTS_THROUGHOUT, harmonize, isHarmonyError} from '../shared/harmony.js';
import {TICKS_PER_QUARTER, reduceToLevel, validateLeadSheet} from '../shared/lead-sheet.js';
import {l3Sheet} from './fixtures/lead-sheets.mjs';

const Q = TICKS_PER_QUARTER;
const LEAD = {name: 'Lead', melody: true};
const ALTO = {name: 'Alto', low: 55, high: 72};
const BASS = {name: 'Bass', low: 40, high: 60};

// A made-up eight-note melody in C major, two quarter notes a chord.
function cMajorSheet({melody = [64, 65, 67, 69, 67, 65, 64, 62], chords = [[0, 'major'], [5, 'major'], [7, 'dominant7'], [0, 'major']]} = {}) {
    const sheet = l3Sheet();
    return validateLeadSheet({
        ...sheet,
        level: 'L2',
        pickupTicks: 0,
        bars: [1, 2].map(number => ({number, startSeconds: number * 2 - 1, endSeconds: number * 2 + 1})),
        keys: [{bar: 1, root: 0, type: 'major'}],
        tempos: [{bar: 1, quarterNotesPerMinute: 120}],
        sections: [],
        chords: chords.map(([root, quality, bass = null], i) => ({bar: 1 + Math.floor(i / 2), tick: (i % 2) * 2 * Q, root, quality, bass})),
        // a no-chord entry is written [null, 'no-chord']
        lyrics: [],
        melody: melody.map((midi, i) => ({id: `m${i}`, bar: 1 + Math.floor(i / 4), tick: (i % 4) * Q, durationTicks: Q, midi})),
        accompaniment: [],
    });
}

const chordAt = (sheet, note) => [...sheet.chords].reverse().find(c => c.bar < note.bar || (c.bar === note.bar && c.tick <= note.tick));
const tones = chord => new Set(({major: [0, 4, 7], dominant7: [0, 4, 7, 10]})[chord.quality].map(iv => (chord.root + iv) % 12));

test('parts sing on the melody\'s rhythm, in range, below it, and on chord tones on the beat', () => {
    const sheet = cMajorSheet();
    const {parts, report} = harmonize(sheet, {voices: [LEAD, ALTO, BASS]});
    assert.deepEqual(parts.map(p => p.name), ['Alto', 'Bass']);
    for (const [i, part] of parts.entries()) {
        const range = [ALTO, BASS][i];
        assert.equal(part.notes.length, sheet.melody.length);
        part.notes.forEach((note, n) => {
            const melody = sheet.melody[n];
            assert.deepEqual([note.bar, note.tick, note.durationTicks, note.melodyId], [melody.bar, melody.tick, melody.durationTicks, melody.id]);
            assert.ok(note.midi >= range.low && note.midi <= range.high, `${part.name} ${note.midi} in range`);
            assert.ok(note.midi < melody.midi, 'below the melody');
            if (note.tick % (2 * Q) === 0)
                assert.ok(tones(chordAt(sheet, note)).has(note.midi % 12), `${part.name} ${note.midi} on a chord tone`);
        });
    }
    parts[1].notes.forEach((note, n) => assert.ok(note.midi < parts[0].notes[n].midi, 'the parts do not cross'));
    assert.equal(new Set(parts.flatMap(p => p.notes.map(n => n.id))).size, 2 * sheet.melody.length, 'ids are unique');
    assert.equal(report.parallels, 0);
    assert.ok(report.parts.every(p => p.rests === 0 && p.leapsOverSeven === 0));
});

test('the bottom part takes the bass of a slash chord on the beat', () => {
    const sheet = cMajorSheet({chords: [[0, 'major'], [0, 'major', 4], [7, 'major', 11], [0, 'major']]});
    const {parts} = harmonize(sheet, {voices: [LEAD, ALTO, BASS]});
    assert.equal(parts[1].notes[2].midi % 12, 4, 'C/E: E in the bass');
    assert.equal(parts[1].notes[4].midi % 12, 11, 'G/B: B in the bass');
});

test('a melody in parallel fifths over its chords does not take the parts with it', () => {
    // Melody steps up by a tone over chords a tone apart (C, Dm, C, Dm ...):
    // a part a fifth or an octave below would move in parallel with it.
    const sheet = cMajorSheet({melody: [67, 69, 67, 69, 67, 69, 67, 69], chords: [[0, 'major'], [2, 'minor'], [0, 'major'], [2, 'minor']]});
    const {report} = harmonize(sheet, {voices: [LEAD, ALTO, BASS]});
    assert.equal(report.parallels, 0);
});

test('outside any chord, parts keep to the key', () => {
    const sheet = cMajorSheet({chords: [[null, 'no-chord']]});
    const {parts} = harmonize(sheet, {voices: [LEAD, ALTO, BASS]});
    const cMajor = new Set([0, 2, 4, 5, 7, 9, 11]);
    assert.ok(parts.every(p => p.notes.every(n => cMajor.has(n.midi % 12))));
});

test('a part with no room below the melody rests there, and the report counts it', () => {
    // The last two notes dip to A3 and G3; the alto's lowest note is G3.
    const sheet = cMajorSheet({melody: [64, 65, 67, 69, 67, 65, 57, 55]});
    const {parts, report} = harmonize(sheet, {voices: [LEAD, ALTO]});
    assert.ok(!parts[0].notes.some(n => n.melodyId === 'm7'), 'no alto note under G3');
    assert.equal(report.parts[0].rests, sheet.melody.length - parts[0].notes.length);
    assert.ok(report.parts[0].rests >= 1);
});

test('a part above the melody stays above it', () => {
    const sheet = cMajorSheet();
    const {parts} = harmonize(sheet, {voices: [{name: 'Descant', low: 65, high: 84}, LEAD, BASS]});
    parts[0].notes.forEach((note, n) => assert.ok(note.midi > sheet.melody[n].midi));
});

test('voices are checked before anything is sung', () => {
    const sheet = cMajorSheet();
    const refused = (voices, pattern) => assert.throws(() => harmonize(sheet, {voices}), e => isHarmonyError(e) && pattern.test(e.message));
    refused([ALTO, BASS], /one voice must sing the melody/u);
    refused([LEAD, {...LEAD, name: 'Lead 2'}, BASS], /second melody voice/u);
    refused([LEAD], /1 to 3 harmony voices/u);
    refused([LEAD, ALTO, BASS, {name: 'T', low: 48, high: 67}, {name: 'S', low: 60, high: 79}], /1 to 3 harmony voices/u);
    refused([LEAD, {name: 'Alto', low: 60, high: 64}], /range of at least 7/u);
    refused([LEAD, {name: 'Alto', low: 55.5, high: 72}], /whole MIDI number/u);
    refused([LEAD, ALTO, {...BASS, name: 'Alto'}], /repeats the name/u);
    assert.throws(() => harmonize(reduceToLevel(l3Sheet(), 'L1'), {voices: [LEAD, ALTO]}), /no melody to harmonize/u);
});

test('a part that would rest throughout is refused, not returned empty', () => {
    // C6 throughout; the part's range ends more than an octave below it.
    const sheet = cMajorSheet({melody: Array(8).fill(84), chords: Array(4).fill([0, 'major'])});
    assert.throws(() => harmonize(sheet, {voices: [LEAD, {name: 'Low', low: 48, high: 60}]}),
        e => isHarmonyError(e) && e.code === PART_RESTS_THROUGHOUT && /Low would rest throughout/u.test(e.message));
});

test('a lower part in a duet takes the bass of a slash chord', () => {
    // E5 held over C/G; the part spans C4-C5, so C5 and G4 both fit.
    const sheet = cMajorSheet({melody: Array(8).fill(76), chords: Array(4).fill([0, 'major', 7])});
    const {parts} = harmonize(sheet, {voices: [LEAD, {name: 'Low', low: 60, high: 72}]});
    assert.ok(parts[0].notes.every(n => n.midi === 67), parts[0].notes.map(n => n.midi).join(' '));
});

test('a pickup note is accented where it falls in a full bar, not as beat 1', () => {
    // An eighth-note pickup before a 4/4 bar is the "and" of beat 4.
    const base = cMajorSheet();
    const sheet = validateLeadSheet({
        ...base,
        pickupTicks: Q / 2,
        bars: [{number: 0, startSeconds: 0.75, endSeconds: 1}, ...base.bars],
        keys: [{...base.keys[0], bar: 0}],
        tempos: [{...base.tempos[0], bar: 0}],
        chords: [{bar: 0, tick: 0, root: 7, quality: 'major', bass: null}, ...base.chords],
        melody: [{id: 'p0', bar: 0, tick: 0, durationTicks: Q / 2, midi: 62}, ...base.melody],
    });
    const {report} = harmonize(sheet, {voices: [LEAD, ALTO, BASS]});
    // Bars 1-2 have eight quarter notes, all on a beat; the pickup is not.
    assert.ok(report.parts.every(p => p.strongWithChord === 8), JSON.stringify(report.parts));
});
