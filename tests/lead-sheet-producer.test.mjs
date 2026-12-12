import test from 'node:test';
import assert from 'node:assert/strict';

import {isLeadSheetError, reduceToLevel, validateLeadSheet} from '../shared/lead-sheet.js';
import {isProducerError, matchInOrder, produceLeadSheet} from '../shared/lead-sheet-producer.js';

const Q = 24;

// A made-up song: 120 BPM (a beat every 0.5 s), downbeats every 2 s from
// 1.0 s, G major. Bar 1 holds the recording's start, so it is the half bar
// before 1.0 s; the notes start in bar 2 (1.0, 1.5, 2.0, 3.0, 4.0 s).
function record(overrides = {}) {
    const beats = Array.from({length: 120}, (_, i) => i * 0.5);
    return {
        ok: true,
        version: 2,
        videoId: 'abcdefghijk',
        duration: 20,
        bpm: 120,
        meter: [4, 4],
        key: {root: 7, type: 'major', margin: 0.2},
        beats,
        downbeats: beats.filter((_, i) => i >= 2 && (i - 2) % 4 === 0),
        chords: [
            {bar: 1, beatInBar: 0, start: 1.0, end: 3.0, root: 7, quality: 'major', symbol: 'G'},
            {bar: 2, beatInBar: 0, start: 3.0, end: 5.0, root: 0, quality: 'major', symbol: 'C'},
            {bar: 3, beatInBar: 0, start: 5.0, end: 7.0, root: 2, quality: '7', symbol: 'D7'},
        ],
        notes: [
            {id: 1, start: 1.0, end: 1.45, pitch: 67.1, beat: 0, durBeats: 1, bar: 1},
            {id: 2, start: 1.5, end: 1.95, pitch: 68.4, beat: 1, durBeats: 1, bar: 1},
            {id: 3, start: 2.02, end: 2.9, pitch: 71, beat: 2, durBeats: 2, bar: 1},
            {id: 4, start: 3.0, end: 3.9, pitch: 72, beat: 4, durBeats: 2, bar: 2},
            {id: 5, start: 4.0, end: 6.9, pitch: 74, beat: 6, durBeats: 6, bar: 2},
        ],
        words: [
            {start: 1.0, end: 1.4, word: 'Down'},
            {start: 1.5, end: 1.9, word: 'the'},
            {start: 2.0, end: 2.8, word: 'lantern'},
            {start: 3.0, end: 3.8, word: 'road'},
        ],
        ...overrides,
    };
}

const options = (extra = {}) => ({
    song: {title: 'Lantern Road', artist: null},
    source: {kind: 'youtube', videoId: 'abcdefghijk'},
    generatedAt: '2026-12-10T00:00:00Z',
    lyricLines: [{time: 0.9, text: 'Down the lantern road'}],
    scaleSnap: 'soft',
    ...extra,
});

test('a record with melody and chords becomes a valid L3 sheet on its bar grid', () => {
    const {sheet, report} = produceLeadSheet(record(), options());
    assert.equal(validateLeadSheet(sheet).level, 'L3');
    assert.deepEqual(sheet.bars.slice(0, 2), [{number: 1, startSeconds: 0, endSeconds: 1}, {number: 2, startSeconds: 1, endSeconds: 3}]);
    assert.deepEqual(sheet.melody.map(n => [n.bar, n.tick, n.durationTicks, n.midi]),
        [[2, 0, Q, 67], [2, Q, Q, 69], [2, 2 * Q, 2 * Q, 71], [3, 0, 2 * Q, 72], [3, 2 * Q, 6 * Q, 74]]);
    assert.deepEqual(sheet.chords.map(c => [c.bar, c.tick, c.root, c.quality]),
        [[2, 0, 7, 'major'], [3, 0, 0, 'major'], [4, 0, 2, 'dominant7']]);
    assert.equal(sheet.tempos[0].quarterNotesPerMinute, 120);
    assert.equal(report.gridTicks, 12);
    assert.equal(report.introBars, 1);
    // 68.4 is nearest G#4, outside G major, and within the soft snap of A4.
    assert.equal(report.scaleSnapped, 1);
});

test('bar numbers do not depend on what the bars hold', () => {
    // Deleting the first note leaves every bar, and a chord override keyed by bar, in place.
    const edits = {chordOverrides: {'3:0': 'Am'}};
    const before = produceLeadSheet(record({edits}), options()).sheet;
    const after = produceLeadSheet(record({edits: {...edits, deletedNoteIds: ['1']}}), options()).sheet;
    assert.deepEqual(after.bars.slice(0, 4), before.bars.slice(0, 4));
    assert.deepEqual(after.chords.find(c => c.bar === 3), {bar: 3, tick: 0, root: 9, quality: 'minor', bass: null});
});

test('lyric words sit on the notes they are sung on, and the line end is kept', () => {
    const {sheet} = produceLeadSheet(record(), options());
    assert.deepEqual(sheet.lyrics.map(l => [l.bar, l.tick, l.text, l.lineEnd]),
        [[2, 0, 'Down', false], [2, Q, 'the', false], [2, 2 * Q, 'lantern', false], [3, 0, 'road', true]]);
    // And every lower level is valid too.
    for (const level of ['L2', 'L1'])
        validateLeadSheet(reduceToLevel(sheet, level));
});

test('without lyric lines the vocal\'s transcribed words are the lyrics', () => {
    const {sheet} = produceLeadSheet(record(), options({lyricLines: []}));
    assert.deepEqual(sheet.lyrics.map(l => [l.bar, l.tick, l.text]),
        [[2, 0, 'Down'], [2, Q, 'the'], [2, 2 * Q, 'lantern'], [3, 0, 'road']]);
});

test('words Whisper did not hear are spread over the line\'s notes', () => {
    const {sheet, report} = produceLeadSheet(record({words: []}), options());
    assert.deepEqual(sheet.lyrics.map(l => [l.bar, l.tick, l.text]),
        [[2, 0, 'Down'], [2, Q, 'the'], [3, 0, 'lantern'], [3, 2 * Q, 'road']]);
    assert.equal(report.unplacedWords, 0);
});

test('a word heard inside a held note re-sings its pitch: the note is split there', () => {
    const base = record();
    const words = [...base.words.slice(0, 3), {start: 2.5, end: 2.8, word: 'old'}, base.words[3]];
    const {sheet, sources, report} = produceLeadSheet({...base, words}, options({lyricLines: [{time: 0.9, text: 'Down the lantern old road'}]}));
    assert.deepEqual(sheet.lyrics.map(l => [l.bar, l.tick, l.text]),
        [[2, 0, 'Down'], [2, Q, 'the'], [2, 2 * Q, 'lantern'], [2, 3 * Q, 'old'], [3, 0, 'road']]);
    assert.deepEqual(sheet.melody.slice(2, 4).map(n => [n.id, n.tick, n.durationTicks, n.midi]),
        [['m-3', 2 * Q, Q, 71], ['m-3~2', 3 * Q, Q, 71]]);
    assert.equal(sources['m-3~2'].recordId, '3', 'both halves edit the record note');
    assert.equal(report.splitNotes, 1);
    assert.equal(report.unplacedWords, 0);
});

test('a word with no note of its own is sung with the word before it', () => {
    // "old" is heard 0.1 s after "lantern", on the same grid point: no note
    // can start there, so it shares the note.
    const base = record();
    const words = [...base.words.slice(0, 3), {start: 2.1, end: 2.4, word: 'old'}, base.words[3]];
    const {sheet, report} = produceLeadSheet({...base, words}, options({lyricLines: [{time: 0.9, text: 'Down the lantern old road'}]}));
    assert.deepEqual(sheet.lyrics.map(l => l.text), ['Down', 'the', 'lantern old', 'road']);
    assert.equal(report.splitNotes, 0);
    assert.equal(report.unplacedWords, 1);
});

test('words go on the note starts that place the most of them, in order', () => {
    // Nearest-first would give "B" (1.30 s) to nothing: "A" (1.20 s) is a
    // little nearer the 1.25 s note than the 1.0 s one.
    assert.deepEqual(matchInOrder([1.2, 1.3], [1.0, 1.25]), [0, 1]);
    assert.deepEqual(matchInOrder([1.0, 1.05], [1.0]), [0, -1]);
    assert.deepEqual(matchInOrder([1.0], [0.4, 1.4]), [-1], 'no note within 0.45 s before or 0.3 s after');
    assert.deepEqual(matchInOrder([1.0, 2.0], [0.85, 1.05, 2.05]), [1, 2], 'the smaller total offset among equal counts');
});

test('an isolated octave slip is folded back toward its neighbours', () => {
    const base = record();
    const notes = base.notes.map(n => (n.id === 3 ? {...n, pitch: 83} : n));
    const {sheet, sources, report} = produceLeadSheet({...base, notes}, options());
    assert.equal(report.octaveFolded, 1);
    assert.equal(sheet.melody[2].midi, 71);
    // The source pitch is the folded one: a fold is not shown as a scale-snap move.
    assert.equal(sources['m-3'].pitch, 71);
});

test('the scale-snap setting decides how far a sung pitch moves into the key', () => {
    const base = record();
    const notes = base.notes.map(n => (n.id === 2 ? {...n, pitch: 68} : n));
    const midiOf = scaleSnap => produceLeadSheet({...base, notes}, options({scaleSnap})).sheet.melody[1].midi;
    assert.equal(midiOf('soft'), 68);
    assert.equal(midiOf('strict'), 67);
    assert.equal(produceLeadSheet(record(), options({scaleSnap: 'off'})).sheet.melody[1].midi, 68);
});

test('every note keeps its record note, its pitch before snapping and its edit state', () => {
    const {sources} = produceLeadSheet(record({edits: {noteOverrides: {4: {pitch: 71.8}}}}), options());
    assert.deepEqual(sources['m-2'], {recordId: '2', pitch: 68.4, startSeconds: 1.5, endSeconds: 1.95, edited: false, added: false});
    assert.equal(sources['m-4'].edited, true);
    assert.equal(sources['m-4'].pitch, 71.8);
});

test('the second vocal line is quantized beside the sheet, on the melody\'s grid', () => {
    const base = record();
    const notes = [...base.notes,
        {id: 7, voice: 2, start: 1.02, end: 1.9, pitch: 62.2},
        {id: 8, voice: 2, start: 2.0, end: 2.9, pitch: 64}];
    const {sheet, secondVoice, sources} = produceLeadSheet({...base, notes}, options());
    assert.equal(sheet.melody.length, 5);
    assert.deepEqual(secondVoice.map(n => [n.id, n.bar, n.tick, n.durationTicks, n.midi]),
        [['v-7', 2, 0, 2 * Q, 62], ['v-8', 2, 2 * Q, 2 * Q, 64]]);
    assert.equal(sources['v-7'].recordId, '7');
});

test('two notes on one eighth become one, the longer kept', () => {
    const base = record();
    const notes = [...base.notes, {id: 6, start: 3.08, end: 3.2, pitch: 76, beat: 4, durBeats: 0.25, bar: 2}]
        .sort((a, b) => a.start - b.start);
    const {sheet, report} = produceLeadSheet({...base, notes}, options());
    assert.equal(report.mergedNotes, 1);
    assert.equal(sheet.melody.find(n => n.bar === 3 && n.tick === 0).midi, 72);
});

test('triplet-feel songs are written in compound time, each triplet a plain eighth', () => {
    const notes = [0, 1 / 3, 2 / 3, 1, 4 / 3, 5 / 3].map((b, i) => ({
        id: i + 1, start: 1.0 + b * 0.5, end: 1.0 + b * 0.5 + 0.15, pitch: 67, beat: b, durBeats: 1 / 3, bar: 1,
    }));
    for (const [meter, written] of [[[4, 4], [12, 8]], [[3, 4], [9, 8]], [[2, 4], [6, 8]]]) {
        const base = record();
        const downbeats = base.beats.filter((_, i) => i >= 2 && (i - 2) % meter[0] === 0);
        const {sheet, report} = produceLeadSheet({...base, meter, downbeats, notes, words: []}, options({lyricLines: []}));
        assert.equal(report.gridTicks, 12, `${meter} on eighths`);
        assert.deepEqual([sheet.meters[0].numerator, sheet.meters[0].denominator], written);
        // A tracker beat (0.5 s, 120 a minute) is a dotted quarter: 180 quarters a minute.
        assert.equal(sheet.tempos[0].quarterNotesPerMinute, 180);
        assert.deepEqual(sheet.melody.map(n => n.tick), [0, 12, 24, 36, 48, 60]);
    }
    // Straight eighths stay in simple time.
    const {sheet} = produceLeadSheet(record(), options());
    assert.deepEqual([sheet.meters[0].numerator, sheet.meters[0].denominator, sheet.tempos[0].quarterNotesPerMinute], [4, 4, 120]);
});

// Seeded made-up swung songs: notes on eighth triplets of several lengths
// and words sung at triplet points, many inside held notes, so notes get
// split on the grid. Every produced sheet must be valid: a triplet point
// has no exact binary fraction of a beat, and positions once computed two
// ways left a split piece of no length (a real song, 2026-12-10).
test('swung songs with words inside held notes always give valid sheets', () => {
    const base = record();
    let seed = 0;
    const random = () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed / 2147483648;
    };
    for (let song = 1; song <= 300; song++) {
        seed = song;
        const notes = [];
        const ends = [];
        for (let step = 0; step < 90;) {
            const steps = 1 + Math.floor(random() * 6);
            const start = 1.0 + (step / 3) * 0.5 + (random() - 0.5) * 0.04;
            notes.push({id: notes.length + 1, start, end: start + (steps / 3) * 0.5 - 0.02, pitch: 60 + Math.floor(random() * 12), beat: 0, durBeats: 1, bar: 1});
            ends.push(step + steps);
            // Rests after some notes, so a note keeps its own end.
            step += steps + (random() < 0.5 ? 2 + Math.floor(random() * 3) : 0);
        }
        // Words at random triplet points and at note ends.
        const at = Array.from({length: 30}, () => (random() < 0.5 ? ends[Math.floor(random() * ends.length)] : Math.floor(random() * 90)));
        const words = at.map((step, i) => {
            const start = 1.0 + (step / 3) * 0.5 + (random() - 0.5) * 0.04;
            return {start, end: start + 0.1, word: `w${i}`};
        }).sort((a, b) => a.start - b.start);
        const {report} = produceLeadSheet({...base, notes, words}, options({lyricLines: []}));
        assert.equal(report.gridTicks, 12, `song ${song} on eighths of 12/8`);
    }
});

test('no melody gives an L1 sheet with words on the eighth grid', () => {
    const {sheet} = produceLeadSheet(record({notes: []}), options());
    assert.equal(sheet.level, 'L1');
    assert.equal(sheet.accompaniment.length, 0);
    assert.deepEqual(sheet.lyrics.map(l => [l.bar, l.tick]), [[2, 0], [2, Q], [2, 2 * Q], [3, 0]]);
});

test('the left hand restrikes each chord per bar, inside one hand', () => {
    const {sheet} = produceLeadSheet(record(), options());
    assert.ok(sheet.accompaniment.length >= 3);
    for (const event of sheet.accompaniment) {
        assert.ok(event.midis[0] >= 40 && event.midis[0] <= 51);
        assert.ok(event.midis.at(-1) - event.midis[0] <= 12);
        assert.ok(event.tick + event.durationTicks <= 4 * Q, 'ends at its bar line');
    }
    assert.deepEqual(sheet.accompaniment.find(e => e.bar === 4).midis, [50, 54, 57, 60]);
});

test('chord overrides are keyed by sheet bar and quarter notes; unreadable ones are reported', () => {
    const edits = {chordOverrides: {'3:0': 'Am7', '2:0': '', '4:2': 'H#9', '3:1.5': 'Em', '40:0': 'C', '4:4': 'C', 'x': 'C'}};
    const {sheet, report} = produceLeadSheet(record({edits}), options());
    assert.deepEqual(sheet.chords.map(c => [c.bar, c.tick, c.root, c.quality]),
        [[3, 0, 9, 'minor7'], [3, 36, 4, 'minor'], [4, 0, 2, 'dominant7']]);
    assert.deepEqual(report.ignoredChordOverrides.sort(), ['40:0', '4:2', '4:4', 'x']);
});

test('intro bars before the first note are kept and counted', () => {
    const base = record();
    const notes = base.notes.filter(n => n.start >= 3.0);
    const {sheet, report} = produceLeadSheet({...base, notes, words: []}, options({lyricLines: []}));
    assert.equal(report.introBars, 2);
    assert.equal(sheet.melody[0].bar, 3);
    assert.deepEqual(sheet.chords[0], {bar: 2, tick: 0, root: 7, quality: 'major', bass: null});
});

test('the trained recognizer\'s chords reach the sheet: slash bass, sus, N.C., and older records\' symbols', () => {
    const rec = record();
    rec.chords = [
        {bar: 1, beatInBar: 0, start: 1.0, end: 3.0, root: 0, quality: 'major', bass: 4, symbol: 'C/E'},
        {bar: 2, beatInBar: 0, start: 3.0, end: 5.0, root: 2, quality: 'sus4', bass: null, symbol: 'Dsus4'},
        {bar: 3, beatInBar: 0, start: 5.0, end: 7.0, root: null, quality: 'no-chord', bass: null, symbol: 'N.C.'},
        {bar: 4, beatInBar: 0, start: 7.0, end: 9.0, root: 8, quality: 'm7', symbol: 'G#m7'},
    ];
    const {sheet} = produceLeadSheet(rec, options());
    assert.deepEqual(sheet.chords.map(c => [c.bar, c.root, c.quality, c.bass]),
        [[2, 0, 'major', 4], [3, 2, 'sus4', null], [4, null, 'no-chord', null], [5, 8, 'minor7', null]]);
});

test('a modal key override is written as the major or minor key on that root', () => {
    const {sheet} = produceLeadSheet(record({edits: {keyOverride: {root: 2, type: 'dorian'}}}), options());
    assert.deepEqual(sheet.keys[0], {bar: 1, root: 2, type: 'minor'});
});

test('records and options it cannot use are refused loudly', () => {
    assert.throws(() => produceLeadSheet(record({key: null}), options()), error => isProducerError(error) && /no key/u.test(error.message));
    const odd = record();
    odd.chords[0] = {...odd.chords[0], symbol: 'Gblues'};
    assert.throws(() => produceLeadSheet(odd, options()), /symbol the sheet does not read/u);
    assert.throws(() => produceLeadSheet(record(), options({source: {kind: 'youtube'}})), error => isLeadSheetError(error));
    assert.throws(() => produceLeadSheet(record(), options({scaleSnap: 'loose'})), /scale snap "loose"/u);
    assert.throws(() => produceLeadSheet(record(), options({lyricLines: undefined})), /lyric lines must be a list/u);
});

// The extractor reads at most 154 beats a minute; on eighth triplets a beat
// is a dotted quarter, and the sheet editor's 2x tempo doubles it: 462
// quarters a minute must still be a valid sheet (Codex audit #80).
test('the fastest tempo the extractor and the 2x edit can give is still a valid sheet', () => {
    const notes = [0, 1 / 3, 2 / 3, 1, 4 / 3, 5 / 3].map((b, i) => ({
        id: i + 1, start: 1.0 + b * 0.5, end: 1.0 + b * 0.5 + 0.15, pitch: 67, beat: b, durBeats: 1 / 3, bar: 1,
    }));
    const base = record();
    const downbeats = base.beats.filter((_, i) => i >= 2 && (i - 2) % 4 === 0);
    const {sheet} = produceLeadSheet({...base, bpm: 154 * 2, meter: [4, 4], downbeats, notes, words: []}, options({lyricLines: []}));
    assert.deepEqual([sheet.meters[0].numerator, sheet.tempos[0].quarterNotesPerMinute], [12, 462]);
});
