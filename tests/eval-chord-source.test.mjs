import assert from 'node:assert/strict';
import test from 'node:test';

import {compareCase} from '../eval/chord-source.mjs';
import {CHORD_QUALITIES} from '../shared/lead-sheet.js';

const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const chord = (start, end, root, quality) => ({start, end, root, quality, bass: null, symbol: NAMES[root] + CHORD_QUALITIES[quality].suffix});

test('chord-source compares the two readings on the same bars', () => {
    // Four 2 s bars. The mix reads a C7, a G and then no chord where the
    // instrumental reads a plain C over the whole song; N.C. is no chord.
    const analysis = {version: 2, duration: 8, downbeats: [0, 2, 4, 6, 8], notes: [], key: {root: 0, type: 'major'}};
    const row = compareCase('/corpus/case-a', analysis, {
        mix: [chord(0, 4, 0, 'dominant7'), chord(4, 6, 7, 'major'), {start: 6, end: 8, root: null, quality: 'no-chord', bass: null, symbol: 'N.C.'}],
        instrumental: [chord(0, 8, 0, 'major')],
    }, null);
    assert.equal(row.case, 'case-a');
    assert.deepEqual(row.mix, {chords: 2, sevenths: 0.5, chordsPerBar: 0.5, scores: null});
    assert.deepEqual(row.instrumental, {chords: 1, sevenths: 0, chordsPerBar: 0.25, scores: null});
    assert.ok(Math.abs(row.rootAgreement - 0.5) < 0.02, `same root half the time: ${row.rootAgreement}`);
    const dim = compareCase('/corpus/case-d', analysis, {mix: [chord(0, 8, 11, 'half-diminished7')], instrumental: [chord(0, 8, 2, 'diminished7')]}, null);
    assert.equal(dim.mix.sevenths, 1, 'a half-diminished seventh is a seventh');
    assert.equal(dim.instrumental.sevenths, 1);

    // No chords at all from one source: no share of sevenths, nothing agrees.
    const silent = compareCase('/corpus/case-b', analysis, {mix: [chord(0, 8, 0, 'major')], instrumental: []}, null);
    assert.equal(silent.instrumental.sevenths, null);
    assert.equal(silent.rootAgreement, 0);

    // The instrumental hears the C for its first second only: the 7 s it
    // missed are not agreement, though a sheet would carry its C on.
    const lost = compareCase('/corpus/case-c', analysis, {mix: [chord(0, 8, 0, 'major')], instrumental: [chord(0, 1, 0, 'major')]}, null);
    assert.ok(Math.abs(lost.rootAgreement - 1 / 8) < 0.02, `same root an eighth of the time: ${lost.rootAgreement}`);
});
