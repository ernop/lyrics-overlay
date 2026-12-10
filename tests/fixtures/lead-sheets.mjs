// Made-up lead sheets for tests. Names and words are invented.

import {TICKS_PER_QUARTER} from '../../shared/lead-sheet.js';

const Q = TICKS_PER_QUARTER;

// A made-up four-bar song in G major, 4/4, with a one-beat pickup.
export function l3Sheet() {
    return {
        format: 'lead-sheet',
        version: 1,
        level: 'L3',
        song: {title: 'Lantern Road', artist: 'The Example Band'},
        source: {kind: 'youtube', videoId: 'abcdefghijk'},
        provenance: {generator: 'lyrics-overlay test', generatedAt: '2026-12-09T12:00:00Z'},
        pickupTicks: Q,
        bars: [
            {number: 0, startSeconds: 0.5, endSeconds: 1.0},
            {number: 1, startSeconds: 1.0, endSeconds: 3.0},
            {number: 2, startSeconds: 3.0, endSeconds: 5.0},
            {number: 3, startSeconds: 5.0, endSeconds: 7.0},
            {number: 4, startSeconds: 7.0, endSeconds: 9.0},
        ],
        meters: [{bar: 1, numerator: 4, denominator: 4}],
        keys: [{bar: 0, root: 7, type: 'major'}],
        tempos: [{bar: 0, quarterNotesPerMinute: 120}],
        sections: [{bar: 1, label: 'Verse 1'}],
        chords: [
            {bar: 1, tick: 0, root: 7, quality: 'major', bass: null},
            {bar: 2, tick: 0, root: 0, quality: 'major7', bass: null},
            {bar: 3, tick: 0, root: 2, quality: 'dominant7', bass: 6},
            {bar: 4, tick: 2 * Q, quality: 'no-chord', root: null, bass: null},
        ],
        lyrics: [
            {bar: 0, tick: 0, text: 'down', hyphenToNext: false, lineEnd: false},
            {bar: 1, tick: 0, text: 'the', hyphenToNext: false, lineEnd: false},
            {bar: 1, tick: 2 * Q, text: 'lan', hyphenToNext: true, lineEnd: false},
            {bar: 2, tick: 0, text: 'tern', hyphenToNext: false, lineEnd: false},
            {bar: 3, tick: 2 * Q, text: 'road', hyphenToNext: false, lineEnd: true},
        ],
        melody: [
            {id: 'm1', bar: 0, tick: 0, durationTicks: Q, midi: 62},
            {id: 'm2', bar: 1, tick: 0, durationTicks: 2 * Q, midi: 67},
            {id: 'm3', bar: 1, tick: 2 * Q, durationTicks: 2 * Q, midi: 69},
            // A note held across the barline is one note; engraving draws the tie.
            {id: 'm4', bar: 2, tick: 0, durationTicks: 6 * Q, midi: 71},
            {id: 'm5', bar: 3, tick: 2 * Q, durationTicks: 6 * Q, midi: 67},
        ],
        accompaniment: [
            {id: 'a1', bar: 1, tick: 0, durationTicks: 4 * Q, hand: 'left', midis: [43, 50, 55]},
            {id: 'a2', bar: 2, tick: 0, durationTicks: 4 * Q, hand: 'left', midis: [48, 52, 55, 59]},
            {id: 'a3', bar: 3, tick: 0, durationTicks: 4 * Q, hand: 'left', midis: [42, 48, 50]},
            {id: 'a4', bar: 3, tick: 0, durationTicks: 4 * Q, hand: 'right', midis: [57, 60]},
        ],
    };
}
