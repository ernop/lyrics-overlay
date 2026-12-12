import assert from 'node:assert/strict';
import test from 'node:test';

import {beatOffset, bestShift, extractorOnAgreedNotes, sungAgreement, sungPitch} from '../eval/hooktheory-alignment.mjs';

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
});
