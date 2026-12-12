import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
    beatOffset, bestShift, checkTracks, extractorOnAgreedNotes, pitchCacheKey, poolAlignment, sungAgreement, sungPitch, trackPitch,
} from '../eval/hooktheory-alignment.mjs';

// A made-up melody: four half-second notes from 10 s.
const ref = {melody: [[10, 62], [10.5, 64], [11, 66], [11.5, 67]].map(([start, midi]) => ({start, end: start + 0.5, midi}))};
const HOP = 0.01;

/** A pitch track (as eval/sung-pitch.py writes) of the melody sung `late` seconds late, `sharp` semitones up. */
function track({late = 0, sharp = 0, silentFrom = Infinity} = {}) {
    const start = 8.9;
    const midi = Array.from({length: 500}, (_, k) => {
        const at = start + k * HOP;
        const note = ref.melody.find(n => at >= n.start + late && at < n.end + late);
        return note && at < silentFrom ? note.midi + 12 + sharp : null;
    });
    return {start, hop: HOP, midi};
}

test('the sung pitch is read over a note\'s middle, tuning removed, octave kept, and null when mostly unvoiced', () => {
    assert.equal(sungPitch(track({sharp: 0.3}), ref.melody[0], 0.3), 74);
    assert.equal(sungPitch(track({silentFrom: 10.2}), ref.melody[0], 0), null);
    // Past the track's end counts as unvoiced: the last note is not judged on a sliver.
    const short = track();
    short.midi = short.midi.slice(0, Math.round((11.62 - short.start) / HOP));
    assert.equal(sungPitch(short, ref.melody[3], 0), null);
});

test('the singer\'s agreement finds a reference running late, and the beats show it too', () => {
    const late = track({late: -0.3});
    // Sung 0.3 s early, the last note's middle is past the singing: 3 voiced.
    assert.deepEqual(sungAgreement([ref], [late], 0), {agree: 0, voiced: 3, notes: 4, share: 0, coverage: 0.75});
    // Within 50 ms: the shifts are 20 ms apart, and the window sits a little
    // past each note's centre.
    const found = bestShift([ref], [late], 0);
    assert.deepEqual([found.share, found.coverage], [1, 1]);
    assert.ok(Math.abs(found.shift + 0.3) <= 0.05, `found ${found.shift} s`);
    assert.ok(Math.abs(bestShift([ref], [track()], 0).shift) <= 0.05);
    // Five notes 0.6 s apart, sung on time with the third wrong (4 of 5);
    // two extra notes 0.95 s after the first two, so 0.9 s later only those
    // two are voiced and both agree (2 of 2). The most notes agreeing wins,
    // not the highest share of voiced ones.
    const spaced = {melody: [60, 62, 64, 65, 67].map((midi, k) => ({start: 10 + 0.6 * k, end: 10.3 + 0.6 * k, midi}))};
    const sung = [...spaced.melody.map((n, k) => ({...n, midi: k === 2 ? 63 : n.midi})),
        ...spaced.melody.slice(0, 2).map(n => ({start: n.start + 0.95, end: n.start + 1.15, midi: n.midi}))];
    const spacedTrack = {start: 8.9, hop: HOP, midi: Array.from({length: 600}, (_, k) =>
        sung.find(n => 8.9 + k * HOP >= n.start && 8.9 + k * HOP < n.end)?.midi ?? null)};
    assert.deepEqual(sungAgreement([spaced], [spacedTrack], 0, 0.9), {agree: 2, voiced: 2, notes: 5, share: 1, coverage: 0.4});
    const best = bestShift([spaced], [spacedTrack], 0);
    assert.ok(Math.abs(best.shift) <= 0.05, `found ${best.shift} s`);
    assert.deepEqual([best.share, best.coverage], [0.8, 1]);
    // Reference beats every 0.5 s from 10 s; the extractor's 0.2 s after each.
    const section = {alignment: {beats: [0, 4], times: [10, 12]}, annotations: {num_beats: 4}};
    const beats = beatOffset([section], [10.2, 10.7, 11.2, 11.7]);
    assert.deepEqual([beats.median.toFixed(3), beats.beatSeconds], ['0.200', 0.5]);
});

test('on notes sung as written, the extractor\'s note is judged by its onset first, whatever the list order', () => {
    const notes = [
        {start: 10, end: 10.4, midi: 62},
        // Starts at the second note with the wrong pitch.
        {start: 10.5, end: 10.8, midi: 63},
        // Starts 0.2 s before the third note and runs on into it.
        {start: 10.8, end: 11.4, midi: 63},
    ];
    const expected = {agreed: 4, right: 1, otherPitch: 1, merged: 0, ranOn: 1, late: 0, none: 1};
    assert.deepEqual(extractorOnAgreedNotes([ref], [track()], 0, notes), expected);
    assert.deepEqual(extractorOnAgreedNotes([ref], [track()], 0, [...notes].reverse()), expected);
    // Two Ds sung, one long D written: the second is merged, not right.
    const repeated = {melody: [{start: 10, end: 10.5, midi: 62}, {start: 10.5, end: 11, midi: 62}]};
    const sungTwice = {start: 9.9, hop: HOP, midi: Array.from({length: 120}, () => 74)};
    assert.deepEqual(extractorOnAgreedNotes([repeated], [sungTwice], 0, [{start: 10, end: 11, midi: 62}]),
        {agreed: 2, right: 1, otherPitch: 0, merged: 1, ranOn: 0, late: 0, none: 0});
    // An overlapping note starting at the onset serves, wherever it sits in the list.
    const overlapping = [{start: 10, end: 11, midi: 60}, {start: 10.5, end: 10.9, midi: 62}];
    assert.equal(extractorOnAgreedNotes([repeated], [sungTwice], 0, overlapping).right, 1);
    // Two Ds 80 ms apart, one D written: a note serves one onset, so the second is merged.
    const rapid = {melody: [{start: 10, end: 10.08, midi: 62}, {start: 10.08, end: 10.5, midi: 62}]};
    for (const melody of [rapid.melody, [...rapid.melody].reverse()]) {
        assert.deepEqual(extractorOnAgreedNotes([{melody}], [sungTwice], 0, [{start: 10, end: 10.5, midi: 62}]),
            {agreed: 2, right: 1, otherPitch: 0, merged: 1, ranOn: 0, late: 0, none: 0});
    }
    // D then E 200 ms apart, Es written at 10.12 and 10.24 s: the nearer E is
    // the E's own, and the other starts late inside the D, in either order.
    const slower = {melody: [{start: 10, end: 10.2, midi: 62}, {start: 10.2, end: 10.5, midi: 64}]};
    const sungSlower = {start: 9.9, hop: HOP, midi: Array.from({length: 70}, (_, k) => (9.9 + k * HOP < 10.2 ? 74 : 76))};
    const lateEs = [{start: 10.12, end: 10.24, midi: 64}, {start: 10.24, end: 10.5, midi: 64}];
    for (const notes of [lateEs, [...lateEs].reverse()]) {
        assert.deepEqual(extractorOnAgreedNotes([slower], [sungSlower], 0, notes),
            {agreed: 2, right: 1, otherPitch: 0, merged: 0, ranOn: 0, late: 1, none: 0});
    }
    // Two equal notes, one of them listed twice: counted by place in the list, the same in any order.
    const threeDs = {melody: [[10, 10.5], [10.5, 10.55], [10.55, 10.8]].map(([start, end]) => ({start, end, midi: 62}))};
    const [a, b] = [{start: 10.49, end: 10.8, midi: 62}, {start: 10.49, end: 10.8, midi: 62}];
    assert.deepEqual(extractorOnAgreedNotes([threeDs], [sungTwice], 0, [a, a, b]),
        extractorOnAgreedNotes([threeDs], [sungTwice], 0, [a, b, a]));
    // D then E 80 ms apart, Es written at 10.02 and 10.15 s: the E at 10.15
    // is the E's, the one at 10.02 the D's onset, in either list order.
    const dThenE = {melody: [{start: 10, end: 10.08, midi: 62}, {start: 10.08, end: 10.5, midi: 64}]};
    const sungDThenE = {start: 9.9, hop: HOP, midi: Array.from({length: 70}, (_, k) => (9.9 + k * HOP < 10.08 ? 74 : 76))};
    const twoEs = [{start: 10.02, end: 10.15, midi: 64}, {start: 10.15, end: 10.5, midi: 64}];
    const both = {agreed: 2, right: 1, otherPitch: 1, merged: 0, ranOn: 0, late: 0, none: 0};
    assert.deepEqual(extractorOnAgreedNotes([dThenE], [sungDThenE], 0, twoEs), both);
    assert.deepEqual(extractorOnAgreedNotes([dThenE], [sungDThenE], 0, [...twoEs].reverse()), both);
});

test('pitch tracks are checked alike from the cache and from the tracker', () => {
    const spans = [[8.9, 13.9]];
    const whole = {start: 8.9, hop: HOP, midi: Array.from({length: 500}, () => 70)};
    checkTracks('case', [whole], spans);
    assert.throws(() => checkTracks('case', [], spans), /0 pitch tracks for 1 spans/);
    assert.throws(() => checkTracks('case', [{...whole, hop: 0}], spans), /not a track of span/);
    // A hop other than the tracker's would make any length look whole.
    assert.throws(() => checkTracks('case', [{start: 8.9, hop: 5, midi: []}], spans), /not a track of span/);
    assert.throws(() => checkTracks('case', [{...whole, midi: whole.midi.slice(0, 300)}], spans), /300 frames for a span of 501/);
    // A cut-short track for a short span, and a span that runs backwards.
    assert.throws(() => checkTracks('case', [{start: 1, hop: HOP, midi: [70, 70]}], [[1, 1.05]]), /2 frames for a span of 6/);
    assert.throws(() => checkTracks('case', [{start: 2, hop: HOP, midi: []}], [[2, 1]]), /not a stretch of the recording/);
    // A span of more than two ends, spans that are not a list, a missing track, a gap in a track, an empty track.
    assert.throws(() => checkTracks('case', [whole], [[8.9, 13.9, 20]]), /span 0 \[8.9,13.9,20\] is not a stretch/);
    assert.throws(() => checkTracks('case', [whole], {}), /the spans are not a list/);
    assert.throws(() => checkTracks('case', new Array(1), spans), /pitch track 0 is not a track of span/);
    const gap = whole.midi.slice();
    delete gap[7];
    assert.throws(() => checkTracks('case', [{...whole, midi: gap}], spans), /pitch track 0 is not a track of span/);
    assert.throws(() => checkTracks('case', [{start: 1, hop: HOP, midi: []}], [[1, 1.005]]), /pitch track 0 is not a track of span/);
    const caseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alignment-'));
    try {
        const stem = path.join(caseDir, 'made-up-lead.wav');
        fs.writeFileSync(stem, 'not audio');
        // A cache made from this stem and tracker, but cut short: refused, not read as unvoiced.
        const cut = {...whole, midi: whole.midi.slice(0, 300)};
        fs.writeFileSync(path.join(caseDir, 'sung-pitch.json'), JSON.stringify({key: pitchCacheKey(stem, spans), tracks: [cut]}));
        assert.throws(() => trackPitch(caseDir, stem, spans), /delete it to track again/);
        fs.writeFileSync(path.join(caseDir, 'sung-pitch.json'), JSON.stringify({key: pitchCacheKey(stem, spans), tracks: [whole]}));
        assert.deepEqual(trackPitch(caseDir, stem, spans), [whole]);
    } finally {
        fs.rmSync(caseDir, {recursive: true, force: true});
    }
});

test('the totals leave out a recording the scorer leaves out', () => {
    const row = (misaligned, agree) => ({misaligned, atOwnTiming: {agree, voiced: 10, notes: 12}, written: {agreed: agree, right: agree}});
    assert.deepEqual(poolAlignment([row(false, 7), row(true, 2), row(false, 5)]),
        {agree: 12, voiced: 20, notes: 24, written: {agreed: 12, right: 12}});
});
