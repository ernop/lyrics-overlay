import test from 'node:test';
import assert from 'node:assert/strict';

import {buildLeadSheet} from '../shared/lead-sheet-engraver.js';
import {isProducerError} from '../shared/lead-sheet-producer.js';
import {tupletMarkPositions} from '../shared/score-layout.js';

// Made-up songs as version-2 analysis records; `spb` seconds per tracker beat.
function record({meter = [4, 4], spb = 0.5, beats = 32, notes, chords = [], words = [], edits = undefined}) {
    const beatsPerBar = meter[0];
    return {
        version: 2,
        videoId: 'testvideo01',
        duration: beats * spb,
        bpm: 60 / spb,
        meter,
        key: {root: 0, type: 'major'},
        beats: Array.from({length: beats}, (_, i) => i * spb),
        downbeats: Array.from({length: Math.ceil(beats / beatsPerBar)}, (_, i) => i * beatsPerBar * spb),
        notes: notes.map(([beat, length, pitch], i) => ({id: i + 1, start: beat * spb, end: (beat + length) * spb - 0.02, pitch})),
        chords,
        words,
        ...(edits ? {edits} : {}),
    };
}
const engrave = (raw, options = {}) => buildLeadSheet(raw, {lyricLines: [], scaleSnap: 'soft', barsPerSystem: 4, ...options});
const notesOf = measure => measure.items.filter(it => it.kind === 'note');

test('eighth triplets are written as triplet groups, beamed within their beat', () => {
    // Beat 1: three triplet eighths; beat 2: a quarter; beat 3: triplet quarter + triplet eighth; beat 4: a quarter.
    const sheet = engrave(record({notes: [
        [0, 1 / 3, 64], [1 / 3, 1 / 3, 65], [2 / 3, 1 / 3, 67], [1, 1, 69], [2, 2 / 3, 67], [8 / 3, 1 / 3, 65], [3, 1, 64],
    ]}));
    const bar = notesOf(sheet.measures[0]);
    assert.deepEqual(bar.map(n => [n.beatInBar.toFixed(2), n.figure, n.tuplet]), [
        ['0.00', 'eighth', '1:0:1'], ['0.33', 'eighth', '1:0:1'], ['0.67', 'eighth', '1:0:1'],
        ['1.00', 'quarter', null],
        ['2.00', 'quarter', '1:2:1'], ['2.67', 'eighth', '1:2:1'],
        ['3.00', 'quarter', null],
    ]);
    assert.ok(bar[0].beamGroup !== null && bar.slice(0, 3).every(n => n.beamGroup === bar[0].beamGroup));
    assert.equal(bar[5].beamGroup, null, 'a lone triplet eighth keeps its flag');
    assert.equal(sheet.measures[0].items.filter(it => it.kind === 'rest').length, 0);

    // One "3" per group, over the group's middle.
    const placed = sheet.measures[0].items.map(item => ({item, x: item.beatInBar * 30}));
    const marks = tupletMarkPositions(placed, new Map(), {yForStep: step => 400 - step * 4, stemLen: 28, sp: 9});
    assert.equal(marks.length, 2);
    assert.equal(marks[0].x, 10);
    assert.deepEqual(marks.map(m => m.bracket), [false, true], 'a beamed group needs no bracket; a quarter and an eighth do');
    assert.ok(marks.every(m => m.y < 400 - 38 * 4), 'marks sit above the staff for up-stems');
});

test('a triplet beat finished by silence gets a triplet rest', () => {
    const sheet = engrave(record({notes: [[0, 1 / 3, 64], [1 / 3, 1 / 3, 65], [2 / 3, 1 / 3, 67], [4, 1 / 3, 69], [5, 1, 67]]}));
    const bar2 = sheet.measures[1].items;
    const rest = bar2.find(it => it.kind === 'rest');
    assert.deepEqual([rest.beatInBar.toFixed(2), rest.figure, rest.tuplet], ['0.33', 'quarter', '2:0:1']);
});

test('a 6/8 bar holds six eighths: dotted quarters and beamed eighth groups', () => {
    const sheet = engrave(record({meter: [6, 8], spb: 0.25, beats: 36, notes: [[0, 3, 64], [3, 1, 65], [4, 1, 67], [5, 1, 69], [6, 6, 72]]}));
    assert.deepEqual(sheet.meter, [6, 8]);
    const bar = sheet.measures[0];
    assert.equal(bar.barBeats, 3);
    assert.equal(bar.endTime - bar.startTime, 1.5, 'one bar is six tracker beats, not three');
    const notes = notesOf(bar);
    assert.deepEqual(notes.map(n => [n.beatInBar, n.figure, n.dots]), [[0, 'quarter', 1], [1.5, 'eighth', 0], [2, 'eighth', 0], [2.5, 'eighth', 0]]);
    assert.ok(notes.slice(1).every(n => n.beamGroup === notes[1].beamGroup && n.beamGroup !== null));
    assert.deepEqual(notesOf(sheet.measures[1]).map(n => [n.figure, n.dots]), [['half', 1]]);
});

test('bar 1 starts with the recording, and a chord key read off the page edits that chord', () => {
    const raw = record({
        notes: [[8, 2, 64], [10, 2, 65]],
        chords: [{start: 0, end: 2, root: 0, quality: 'major'}, {start: 2, end: 4, root: 5, quality: 'major'}, {start: 4, end: 8, root: 7, quality: '7'}],
    });
    const sheet = engrave(raw);
    assert.deepEqual(sheet.measures.slice(0, 3).map(m => [m.barNumber, m.chords.map(c => c.symbol).join(' ')]), [[1, 'C'], [2, 'F'], [3, 'G7']]);
    const key = sheet.measures[1].chords[0].key;
    assert.equal(key, '2:0');
    const edited = engrave({...raw, edits: {chordOverrides: {[key]: 'Dm7', '9:0': 'riff'}}});
    assert.equal(edited.measures[1].chords[0].symbol, 'Dm7');
    assert.deepEqual(edited.ignoredChordOverrides, ['9:0']);
});

test('notes keep the record note ids the editor edits, and their edit state', () => {
    const raw = record({notes: [[0, 1, 64], [1, 1, 65]], edits: {noteOverrides: {2: {pitch: 67}}}});
    const notes = notesOf(engrave(raw).measures[0]);
    assert.deepEqual(notes.map(n => [n.noteId, n.noteName, n.edited]), [['1', 'E4', false], ['2', 'G4', true]]);
});

test('records and settings the engraver cannot use are refused loudly', () => {
    assert.throws(() => engrave({...record({notes: [[0, 1, 64]]}), version: 1}), error => isProducerError(error));
    assert.throws(() => engrave(record({notes: [[0, 1, 64]]}), {voiceMode: 'middle'}), /voice mode "middle"/u);
    assert.throws(() => engrave(record({notes: [[0, 1, 64]]}), {harmony: 'fifths'}), /harmony "fifths"/u);
    const onlyBlips = record({notes: [[0, 0.1, 64]], chords: [{start: 0, end: 2, root: 0, quality: 'major'}]});
    assert.equal(engrave(onlyBlips), null, 'no sung notes: nothing to draw');
});
