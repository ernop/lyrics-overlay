import test from 'node:test';
import assert from 'node:assert/strict';

import {buildLeadSheet, splitTicks, timeAfter, writtenTicks} from '../shared/lead-sheet-engraver.js';
import {isProducerError} from '../shared/lead-sheet-producer.js';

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

test('a 4/4 song in eighth triplets is written in 12/8: plain eighths beamed by dotted quarter, no "3"', () => {
    // Beat 1: three triplet eighths; beat 2: a whole beat; beat 3: two triplets + one; beat 4: a whole beat.
    const sheet = engrave(record({notes: [
        [0, 1 / 3, 64], [1 / 3, 1 / 3, 65], [2 / 3, 1 / 3, 67], [1, 1, 69], [2, 2 / 3, 67], [8 / 3, 1 / 3, 65], [3, 1, 64],
    ]}));
    assert.deepEqual(sheet.meter, [12, 8]);
    assert.equal(sheet.barBeats, 6);
    const bar = notesOf(sheet.measures[0]);
    assert.deepEqual(bar.map(n => [n.beatInBar, n.figure, n.dots]), [
        [0, 'eighth', 0], [0.5, 'eighth', 0], [1, 'eighth', 0],
        [1.5, 'quarter', 1],
        [3, 'quarter', 0], [4, 'eighth', 0],
        [4.5, 'quarter', 1],
    ]);
    assert.ok(bar[0].beamGroup !== null && bar.slice(0, 3).every(n => n.beamGroup === bar[0].beamGroup));
    assert.equal(bar[5].beamGroup, null, 'an eighth after a quarter in its group keeps its flag');
    assert.equal(sheet.measures[0].items.filter(it => it.kind === 'rest').length, 0);
    // A tracker beat of 0.5 s is a dotted quarter: 120 beats, 180 quarters a minute.
    assert.deepEqual([sheet.beatBpm, sheet.bpm], [120, 180]);
    assert.equal(sheet.measures[0].endTime - sheet.measures[0].startTime, 2, 'a bar is still four tracker beats');
});

test('12/8 rests and long notes follow its dotted-quarter beats', () => {
    const sheet = engrave(record({notes: [
        [0, 1 / 3, 64], [1 / 3, 1 / 3, 65], [2 / 3, 1 / 3, 67],
        // Bar 2: an eighth, silence to the beat, a whole beat, silence to the bar's end.
        [4, 1 / 3, 69], [5, 1, 67],
        // Bar 3: a note of three beats from beat 1; bar 4: two beats from the third eighth.
        [8, 3, 64], [12 + 2 / 3, 2, 65],
    ]}));
    const show = items => items.map(it => `${it.kind} ${it.beatInBar} ${it.figure}${it.dots ? '.' : ''}`);
    // The silence after an eighth stays two eighth rests; a silent half bar is a dotted half rest.
    assert.deepEqual(show(sheet.measures[1].items), [
        'note 0 eighth', 'rest 0.5 eighth', 'rest 1 eighth', 'note 1.5 quarter.', 'rest 3 half.',
    ]);
    assert.deepEqual(show(notesOf(sheet.measures[2])), ['note 0 half.', 'note 3 quarter.']);
    assert.deepEqual(show(notesOf(sheet.measures[3])), ['note 1 eighth', 'note 1.5 quarter.', 'note 3 quarter']);
    assert.ok(notesOf(sheet.measures[3]).slice(1).every(n => n.tieFromPrev), 'one note tied across the beats it crosses');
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
    // Positions are in quarters, so the tempo is too (a 1.5 s bar of three
    // quarters: 120 a minute); the shown tempo counts dotted quarters.
    assert.deepEqual([sheet.bpm, sheet.beatBpm], [120, 80]);
});

test('bar 1 starts with the recording, and a chord key read off the page edits that chord', () => {
    const raw = record({
        notes: [[8, 2, 64], [10, 2, 65]],
        chords: [{start: 0, end: 2, root: 0, quality: 'major', symbol: 'C'}, {start: 2, end: 4, root: 5, quality: 'major', symbol: 'F'}, {start: 4, end: 8, root: 7, quality: '7', symbol: 'G7'}],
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
    assert.throws(() => engrave(record({notes: [[0, 1, 64]]}), {voiceRange: {low: 60, high: 64}}), /voice range/u);
    const onlyBlips = record({notes: [[0, 0.1, 64]], chords: [{start: 0, end: 2, root: 0, quality: 'major', symbol: 'C'}]});
    assert.equal(engrave(onlyBlips), null, 'no sung notes: nothing to draw');
});

// Codex audit 130: the sheet editor turned lengths into seconds with the
// song's average tempo, but the producer measures them on the recorded
// beats. Here the beats are a second apart for the first two bars and a
// quarter second after (about 120 a minute on average): "Longer" on a
// quarter in the slow part made 0.75 s, a quarter again.
test('a note edit measured on the sheet\'s beat map reads back as the length chosen, where the beats are uneven', () => {
    const beats = [];
    for (let i = 0, t = 0; i < 40; i++, t += i <= 8 ? 1 : 0.25)
        beats.push(t);
    const at = beat => beats[Math.floor(beat)] + (beat % 1) * (beats[Math.floor(beat) + 1] - beats[Math.floor(beat)]);
    const notes = [[0, 0.5, 64], [0.5, 0.5, 65], [1, 1, 67], [4, 1, 69], [5, 0.5, 71]];
    const raw = {
        version: 2, videoId: 'testvideo01', duration: beats.at(-1), bpm: 120, meter: [4, 4], key: {root: 0, type: 'major'},
        beats, downbeats: beats.filter((_, i) => i % 4 === 0), chords: [], words: [],
        notes: notes.map(([beat, length, pitch], i) => ({id: i + 1, start: at(beat), end: at(beat + length) - 0.02, pitch})),
    };
    const sheet = engrave(raw);
    assert.equal(sheet.gridTicks, 12, 'eighths are the grid');
    assert.equal(writtenTicks(sheet, 3), 24, 'note 3 is a quarter');
    const quarter = raw.notes[2];

    const longer = {...raw, edits: {noteOverrides: {3: {end: timeAfter(raw, sheet, quarter.start, 36)}}}};
    assert.equal(writtenTicks(engrave(longer), 3), 36, 'a dotted quarter, as chosen');
    const byAverage = {...raw, edits: {noteOverrides: {3: {end: quarter.start + 1.5 * 60 / sheet.bpm}}}};
    assert.equal(writtenTicks(engrave(byAverage), 3), 24, 'the average tempo would have left it a quarter');

    assert.equal(splitTicks(sheet, 3), 12);
    assert.equal(splitTicks(sheet, 1), 0, 'an eighth has no grid line inside it');
    const middle = timeAfter(raw, sheet, quarter.start, splitTicks(sheet, 3));
    const split = engrave({...raw, edits: {
        noteOverrides: {3: {end: middle}},
        addedNotes: [{id: 'u1', start: middle, end: quarter.end, pitch: 67}],
    }});
    assert.deepEqual([writtenTicks(split, 3), writtenTicks(split, 'u1')], [12, 12], 'two eighths');
});

// Codex audit 132: in "bottom" voice mode the part of a lead note under the
// second voice is hidden, and its length was read from what was drawn, so
// "Longer" on a whole note split by a word read a half note and shortened it.
test('a note\'s length for editing counts its pieces hidden by the voice mode', () => {
    const raw = record({notes: [[0, 4, 72], [4, 1, 74]]});
    raw.notes.push({id: 3, start: 0, end: 0.98, pitch: 64, voice: 2});
    raw.words = [{start: 0, end: 0.4, word: 'one'}, {start: 1.0, end: 1.4, word: 'two'}];
    const options = {lyricLines: [{time: 0, text: 'one two'}]};
    const both = engrave(raw, options);
    const bottom = engrave(raw, {...options, voiceMode: 'bottom'});
    const drawnTicks = sheet => Math.round(notesOf(sheet.measures[0]).filter(it => it.noteId === '1').reduce((sum, it) => sum + it.beats, 0) * 24);
    assert.deepEqual([drawnTicks(both), drawnTicks(bottom)], [96, 48], 'the word splits it, and the bottom voice hides its first half');
    assert.equal(writtenTicks(bottom, 1), 96);
    assert.equal(writtenTicks(bottom, 3), 48);
});

// Audit 254: a part that rests throughout was taken as a part, and the sheet
// said the harmony was kept within the range while drawing none.
test('a harmony part that would rest throughout is refused with the reason', () => {
    // C4 and C6: every note of a window C#4..G#4 is over an octave from C6
    // and above C4, so no melody note can take a part note below it.
    const sheet = engrave(record({notes: [[0, 2, 60], [2, 4, 84]]}), {harmony: 'below', voiceRange: {low: 61, high: 68}});
    assert.equal(sheet.harmonyStaff, null);
    assert.equal(sheet.harmonyError, 'your range, C♯4 to G♯4, leaves no room for a part below this melody');
    assert.equal(sheet.harmonyRangeLimited, true);
    assert.deepEqual(sheet.rangeNotices, []);
});
