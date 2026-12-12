import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
    analysisView, leadSheetView, melodyUsability, scoreBars, scoreCase, scoreChords, scoreKey, scoreMelody, usabilityFlags,
} from '../eval/metrics.js';
import {runCorpus, summarize} from '../eval/run.mjs';
import {l3Sheet} from './fixtures/lead-sheets.mjs';

// The fixture's bars: pickup 0.5-1.0 s, then four 2 s bars from 1.0 s.
// Chords: G 1-3, Cmaj7 3-5, D7/F# 5-8, no chord 8-9.

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

function withChord(idx, changes) {
    const sheet = l3Sheet();
    sheet.chords[idx] = {...sheet.chords[idx], ...changes};
    return sheet;
}

test('a sheet scored against itself is perfect', () => {
    const view = leadSheetView(l3Sheet());
    const scores = scoreCase(view, view);
    assert.equal(scores.bars.downbeat.f, 1);
    assert.equal(scores.bars.medianOffsetSeconds, 0);
    assert.deepEqual([scores.chords.root, scores.chords.majmin, scores.chords.exact], [1, 1, 1]);
    assert.equal(scores.chords.segmentation.score, 1);
    assert.equal(scores.melody.note.f, 1);
    assert.equal(scores.melody.octaveErrorShare, 0);
});

test('the timeline view places events at recording seconds', () => {
    const view = leadSheetView(l3Sheet());
    assert.deepEqual(view.downbeats, [1, 3, 5, 7]);
    assert.deepEqual(view.melody.map(note => [note.start, note.end]), [[0.5, 1], [1, 2], [2, 3], [3, 6], [6, 9]]);
    assert.deepEqual(view.chords.map(chord => [chord.start, chord.end]), [[1, 3], [3, 5], [5, 8], [8, 9]]);
});

test('downbeats count within 70 ms and report their offset', () => {
    const shifted = by => {
        const sheet = l3Sheet();
        sheet.bars = sheet.bars.map(bar => ({...bar, startSeconds: bar.startSeconds + by, endSeconds: bar.endSeconds + by}));
        return leadSheetView(sheet);
    };
    const ref = leadSheetView(l3Sheet());
    const close = scoreBars(ref, shifted(0.05));
    assert.equal(close.downbeat.f, 1);
    near(close.medianOffsetSeconds, 0.05);
    assert.equal(scoreBars(ref, shifted(0.1)).downbeat.f, 0);
});

test('downbeats outside the reference bars are neither right nor wrong', () => {
    const ref = leadSheetView(l3Sheet());
    // The fixture's bars run 0.5-9.0 s; 9.0 ends the last bar, 10 s is the tail.
    const beyond = {...ref, downbeats: [0.1, ...ref.downbeats, 9.0, 10]};
    assert.equal(scoreBars(ref, beyond).downbeat.f, 1);
    const inside = {...ref, downbeats: [...ref.downbeats, 2.0].sort((a, b) => a - b)};
    assert.ok(scoreBars(ref, inside).downbeat.precision < 1);
});

test('a missing seventh costs only the exact vocabulary', () => {
    const scores = scoreChords(leadSheetView(l3Sheet()), leadSheetView(withChord(1, {quality: 'major'})));
    assert.equal(scores.root, 1);
    assert.equal(scores.majmin, 1);
    near(scores.exact, 6 / 8);
});

test('a wrong root costs every vocabulary', () => {
    const scores = scoreChords(leadSheetView(l3Sheet()), leadSheetView(withChord(1, {root: 9, quality: 'minor7'})));
    near(scores.root, 6 / 8);
    near(scores.majmin, 6 / 8);
    near(scores.exact, 6 / 8);
});

test('an extra chord change shows as over-segmentation', () => {
    const sheet = l3Sheet();
    sheet.chords.splice(1, 0, {bar: 1, tick: 48, root: 4, quality: 'minor', bass: null});
    const {segmentation} = scoreChords(leadSheetView(l3Sheet()), leadSheetView(sheet));
    near(segmentation.over, 1 / 8);
    near(segmentation.under, 0);
    near(segmentation.score, 7 / 8);
});

test('key scores follow the MIREX weights', () => {
    const ref = leadSheetView(l3Sheet()); // G major
    const withKey = (root, type) => ({...ref, keys: [{start: 0, end: 9, root, type}]});
    const cases = [[7, 'major', 1, 'same'], [2, 'major', 0.5, 'fifth'], [4, 'minor', 0.3, 'relative'],
        [7, 'minor', 0.2, 'parallel'], [0, 'major', 0, 'other'], [9, 'minor', 0, 'other']];
    for (const [root, type, score, relation] of cases)
        assert.deepEqual(scoreKey(ref, withKey(root, type)), {score, relation}, `${root} ${type}`);
    assert.deepEqual(scoreKey(ref, {...ref, keys: []}), {score: 0, relation: 'missing'});
    const minorRef = withKey(9, 'minor');
    assert.equal(scoreKey(minorRef, withKey(0, 'major')).relation, 'relative');
});

test('a melody an octave off is caught as octave errors, not wrong notes', () => {
    const sheet = l3Sheet();
    sheet.melody = sheet.melody.map(note => ({...note, midi: note.midi + 12}));
    const scores = scoreMelody(leadSheetView(l3Sheet()), leadSheetView(sheet));
    assert.equal(scores.note.f, 0);
    assert.equal(scores.noteIgnoringOctave.f, 1);
    assert.equal(scores.onset.f, 1);
    assert.equal(scores.octaveErrorShare, 1);
});

test('usability measures a clean melody', () => {
    const usability = melodyUsability(leadSheetView(l3Sheet()));
    assert.equal(usability.rangeSemitones, 9);
    assert.equal(usability.octaveLeapRate, 0);
    assert.equal(usability.outOfKeyRate, 0);
    near(usability.longestPhraseSeconds, 8.5);
    near(usability.densestNotesPerSecond, 1.5);
    assert.deepEqual(usabilityFlags(usability), []);
});

test('a note jumped up an octave is flagged as a leap', () => {
    const sheet = l3Sheet();
    sheet.melody[2] = {...sheet.melody[2], midi: 81};
    const usability = melodyUsability(leadSheetView(sheet));
    near(usability.octaveLeapRate, 1 / 4);
    near(usability.largeLeapRate, 2 / 4);
    assert.deepEqual(usabilityFlags(usability), ['octaveLeapRate', 'largeLeapRate']);
});

test('a note outside the key is counted', () => {
    const sheet = l3Sheet();
    sheet.melody[2] = {...sheet.melody[2], midi: 70};
    const usability = melodyUsability(leadSheetView(sheet));
    near(usability.outOfKeyRate, 1 / 5);
    assert.ok(usabilityFlags(usability).includes('outOfKeyRate'));
});

test('a song-artist sheet cannot be scored against a recording', () => {
    const sheet = {...l3Sheet(), source: {kind: 'song-artist'}};
    sheet.bars = sheet.bars.map(bar => ({...bar, startSeconds: null, endSeconds: null}));
    assert.throws(() => leadSheetView(sheet), /no recording times/u);
});

function analysisRecord() {
    return {
        ok: true,
        version: 2,
        duration: 10,
        downbeats: [1, 3, 5, 7],
        key: {root: 7, type: 'major', margin: 0.2},
        chords: [
            {bar: 1, beatInBar: 0, start: 1, end: 3, root: 7, quality: 'major', symbol: 'G'},
            {bar: 3, beatInBar: 0, start: 5, end: 7, root: 2, quality: '7', symbol: 'D7'},
        ],
        notes: [
            {id: 1, start: 1, end: 1.9, pitch: 66.8, beat: 0, durBeats: 1, bar: 1, voice: 1},
            {id: 2, start: 1, end: 1.9, pitch: 71.2, beat: 0, durBeats: 1, bar: 1, voice: 2},
        ],
    };
}

test('the analysis record maps onto the same timeline', () => {
    const view = analysisView(analysisRecord());
    assert.deepEqual(view.melody, [{start: 1, end: 1.9, midi: 67}]);
    assert.deepEqual(view.chords.map(chord => [chord.quality, chord.start, chord.end]), [['major', 1, 3], ['dominant7', 5, 7]], 'each chord over its own span');
    const record = analysisRecord();
    record.chords[0].symbol = 'Gblues';
    assert.throws(() => analysisView(record), /symbol the sheet does not read/u);
    const stops = analysisRecord();
    stops.chords[1] = {...stops.chords[1], root: null, quality: 'no-chord', bass: null, symbol: 'N.C.'};
    assert.deepEqual(analysisView(stops).chords.map(chord => chord.quality), ['major'], 'N.C. is no chord');
    assert.throws(() => analysisView({...analysisRecord(), version: 1}), /version 2/u);
    const older = analysisRecord();
    delete older.chords;
    assert.throws(() => analysisView(older), /no chords list/u);
});

test('the runner scores every estimate in every case folder', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-sheet-eval-'));
    try {
        const caseDir = path.join(dir, 'case-a');
        fs.mkdirSync(caseDir);
        fs.writeFileSync(path.join(caseDir, 'reference.json'), JSON.stringify(l3Sheet()));
        fs.writeFileSync(path.join(caseDir, 'estimate.json'), JSON.stringify(l3Sheet()));
        fs.writeFileSync(path.join(caseDir, 'analysis.json'), JSON.stringify(analysisRecord()));
        const rows = runCorpus(dir);
        assert.deepEqual(rows.map(row => [row.case, row.estimate]), [['case-a', 'lead-sheet'], ['case-a', 'analysis']]);
        assert.equal(rows[0].scores.melody.note.f, 1);
        assert.match(summarize(rows), /case-a \[analysis\]/u);
        fs.mkdirSync(path.join(dir, 'case-b'));
        fs.writeFileSync(path.join(dir, 'case-b', 'reference.json'), JSON.stringify(l3Sheet()));
        assert.throws(() => runCorpus(dir), /has no estimate\.json or analysis\.json/u);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});
