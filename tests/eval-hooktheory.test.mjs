import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {ExtractorFailure, caseInput, extractAll, keepStemsOption, pruneStems} from '../eval/extract-corpus.mjs';
import {
    MAX_SECTIONS_PER_RECORDING, MISALIGNED_SECTIONS, beatClock, bestMatching, chordClass, chordsFromLabels, eligibleSection, extractionFailureKind, melodyBreakdown, parseHarteLabel, poolScores, sampleSections,
    levelWeight, scoreCorpus, scoreHooktheoryCase, scoreSectionChords, scoreSectionMelody, sectionView,
} from '../eval/hooktheory.mjs';
import {CHORD_QUALITIES} from '../shared/lead-sheet.js';

// Made-up sections in the dataset's shape: 4/4, a beat every 0.5 s from 10 s.
const BEAT = 0.5;
const T0 = 10;
const at = beat => T0 + beat * BEAT;

function makeSection({split = 'TEST', tags = [], videoId = 'AAAAAAAAAAA', duration = 200} = {}) {
    return {
        split,
        tags: ['AUDIO_AVAILABLE', 'MELODY', 'HARMONY', 'REFINED_ALIGNMENT', 'NO_SWING', ...tags],
        youtube: {id: videoId, duration},
        alignment: {refined: {beats: [0, 4, 8], times: [at(0), at(4), at(8)]}},
        annotations: {
            num_beats: 8,
            meters: [{beat: 0, beats_per_bar: 4, beat_unit: 4}],
            keys: [{beat: 0, tonic_pitch_class: 0, scale_degree_intervals: [2, 2, 1, 2, 2, 2]}],
            // C for a bar, then Am7 for a bar.
            harmony: [
                {onset: 0, offset: 4, root_pitch_class: 0, root_position_intervals: [4, 3], inversion: 0},
                {onset: 4, offset: 8, root_pitch_class: 9, root_position_intervals: [3, 4, 3], inversion: 0},
            ],
            // E, G, C (an octave up), A.
            melody: [
                {onset: 0, offset: 1, octave: 0, pitch_class: 4},
                {onset: 2, offset: 3, octave: 0, pitch_class: 7},
                {onset: 4, offset: 5, octave: 1, pitch_class: 0},
                {onset: 6, offset: 7, octave: 0, pitch_class: 9},
            ],
        },
    };
}

const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

function analysis({chords, notes, duration = 200, singing = [[0, duration]]}) {
    return {
        version: 2, duration, downbeats: [at(0), at(4)], key: {root: 0, type: 'major'}, singing,
        chords: chords.map(([start, end, root, quality]) => ({start, end, root, quality, symbol: `${NAMES[root]}${CHORD_QUALITIES[quality].suffix}`})),
        notes: notes.map(([start, pitch]) => ({start, end: start + 0.4, pitch, voice: 1})),
    };
}

test('chords are read as a triad and which seventh is written', () => {
    assert.deepEqual(chordClass([4, 3]), {triad: 'maj', seventh: 0});
    assert.deepEqual(chordClass([3, 4, 3]), {triad: 'min', seventh: 10});
    assert.deepEqual(chordClass([4, 3, 4]), {triad: 'maj', seventh: 11});
    assert.deepEqual(chordClass([4, 3, 3]), {triad: 'maj', seventh: 10});
    assert.deepEqual(chordClass([4, 3, 7]), {triad: 'maj', seventh: 0}, 'add9 has no seventh');
    assert.deepEqual(chordClass([4, 3, 3, 4]), {triad: 'maj', seventh: 10}, 'a ninth chord has one');
    assert.deepEqual(chordClass([5, 2]), {triad: null, seventh: null});
    assert.deepEqual(chordClass([3, 3]), {triad: null, seventh: null});
    assert.deepEqual(chordClass([]), {triad: null, seventh: null});
});

test('beats map to seconds between aligned beats and beyond them', () => {
    const clock = beatClock({beats: [0, 4, 8], times: [10, 12, 16]});
    assert.equal(clock(2), 11);
    assert.equal(clock(6), 14);
    assert.equal(clock(-1), 9.5);
    assert.equal(clock(10), 18);
    assert.throws(() => beatClock({beats: [0, 4], times: [10, 9]}), /rise/u);
});

test('a section becomes downbeats, chords, melody and key in recording seconds', () => {
    const s = makeSection();
    const view = sectionView({alignment: s.alignment.refined, annotations: s.annotations});
    assert.deepEqual(view.downbeats, [at(0), at(4)]);
    assert.equal(view.bars, 2);
    assert.deepEqual(view.chords.map(c => [c.start, c.end, c.root, c.triad, c.seventh]),
        [[at(0), at(4), 0, 'maj', 0], [at(4), at(8), 9, 'min', 10]]);
    assert.deepEqual(view.melody.map(n => n.midi), [64, 67, 72, 69]);
    assert.deepEqual(view.keys, [{start: at(0), end: at(8), root: 0, type: 'major'}]);
});

test('only usable sections are sampled, at most three a recording, the same for the same seed', () => {
    const dataset = {};
    for (let r = 0; r < 6; r++) {
        const videoId = `video${String(r).padStart(6, '0')}`;
        for (let s = 0; s < 5; s++)
            dataset[`r${r}s${s}`] = makeSection({videoId});
    }
    dataset.valid = makeSection({split: 'VALID', videoId: 'validvideo0'});
    dataset.tempo = makeSection({tags: ['TEMPO_CHANGES'], videoId: 'tempovideo0'});
    dataset.long = makeSection({videoId: 'longvideo00', duration: 900});
    assert.equal(eligibleSection(dataset.valid, 'TEST'), false);
    assert.equal(eligibleSection(dataset.tempo, 'TEST'), false);
    assert.equal(eligibleSection(dataset.long, 'TEST'), false);

    const picked = sampleSections(dataset, {sections: 10, seed: 7, split: 'TEST'});
    assert.equal(picked.reduce((n, r) => n + r.sections.length, 0), 10);
    assert.ok(picked.every(r => r.sections.length <= MAX_SECTIONS_PER_RECORDING));
    assert.ok(picked.every(r => r.videoId.startsWith('video')));
    assert.deepEqual(sampleSections(dataset, {sections: 10, seed: 7, split: 'TEST'}).map(r => r.sections.map(s => s.id)),
        picked.map(r => r.sections.map(s => s.id)));
    assert.throws(() => sampleSections(dataset, {sections: 31, seed: 7, split: 'TEST'}), /only 18 TEST sections can be taken \(at most 3 from each of 6 recordings\), 31 asked for/u);
});

test('the melody is scored after the best octave shift, and notes outside the section do not count', () => {
    const s = makeSection();
    const ref = sectionView({alignment: s.alignment.refined, annotations: s.annotations});
    // Sung an octave lower, 30 ms late, the last note wrong; one note before the section.
    const est = [{start: 3, midi: 50}, ...[[at(0), 52], [at(2), 55], [at(4), 60], [at(6), 70]]
        .map(([start, midi]) => ({start: start + 0.03, midi}))];
    const score = scoreSectionMelody(ref, est);
    assert.equal(score.octaveShift, -1);
    assert.equal(score.estNotes, 4);
    assert.equal(score.recall, 3 / 4);
    assert.equal(score.precision, 3 / 4);
    // 60 ms late is outside the 50 ms window.
    const late = scoreSectionMelody(ref, est.map(n => ({...n, start: n.start + 0.03})));
    assert.equal(late.f1, 0);
    // The next section's first note, at this one's end: not a wrong note here.
    const right = [[at(0), 52], [at(2), 55], [at(4), 60], [at(6), 57]].map(([start, midi]) => ({start, midi}));
    const boundary = scoreSectionMelody(ref, [...right, {start: at(8), midi: 40}]);
    assert.equal(boundary.f1, 1);
    assert.equal(boundary.estNotes, 4);
    // A right note 30 ms before the section counts as right.
    const early = scoreSectionMelody(ref, [{...right[0], start: at(0) - 0.03}, ...right.slice(1)]);
    assert.equal(early.f1, 1);
    // Two candidates for the first note, 30 ms before the section and 40 ms
    // into it: the inside one is matched, in either order.
    const both = [{...right[0], start: at(0) - 0.03}, {...right[0], start: at(0) + 0.04}];
    for (const first of [both, [...both].reverse()]) {
        const score = scoreSectionMelody(ref, [...first, ...right.slice(1)]);
        assert.equal(score.f1, 1);
        assert.equal(score.estNotes, 4);
    }
});

test('a seventh where the reference has a plain triad is counted, and a found seventh too', () => {
    const s = makeSection();
    const ref = sectionView({alignment: s.alignment.refined, annotations: s.annotations});
    // C7 over the C bar (false seventh), then Am7 over the Am7 bar.
    const chords = [
        {start: at(0), end: at(4), root: 0, quality: 'dominant7'},
        {start: at(4), end: at(8), root: 9, quality: 'minor7'},
    ];
    const {time, refChords, estChords} = scoreSectionChords(ref, chords);
    assert.equal(time.root, 4);
    assert.equal(time.rootHit, 4);
    assert.equal(time.triadHit, 4);
    assert.equal(time.exactHit, 2, 'only the Am7 bar has the seventh right');
    assert.equal(time.plain, 2);
    assert.equal(time.plainAsSeventh, 2);
    assert.equal(time.seventh, 2);
    assert.equal(time.seventhHit, 2);
    assert.equal(refChords, 2);
    assert.equal(estChords, 2);
    // A wrong root over half the first bar, and nothing over the second.
    const partial = scoreSectionChords(ref, [{start: at(0), end: at(2), root: 7, quality: 'major'}, {start: at(2), end: at(4), root: 0, quality: 'major'}]);
    assert.equal(partial.time.rootHit, 1);
    assert.equal(partial.time.plainAsSeventh, 0);
    assert.equal(partial.time.seventhHit, 0);
    // Cmaj7 over the C bar and A minor-major 7 over the Am7 bar: wrong sevenths.
    const wrongKind = scoreSectionChords(ref, [
        {start: at(0), end: at(4), root: 0, quality: 'major7'},
        {start: at(4), end: at(8), root: 9, quality: 'minor-major7'},
    ]);
    assert.equal(wrongKind.time.triadHit, 4);
    assert.equal(wrongKind.time.exactHit, 0, 'a major seventh is not a minor seventh');
    // The same chord again after N.C. (left out as a gap) is a second chord;
    // one after the other it is one.
    const C = (from, to) => ({start: at(from), end: at(to), root: 0, quality: 'major'});
    assert.equal(scoreSectionChords(ref, [C(0, 1), C(2, 3)]).estChords, 2);
    assert.equal(scoreSectionChords(ref, [C(0, 1), C(1, 2)]).estChords, 1);
    // A diminished seventh over the plain C bar is a seventh written there.
    const dim = scoreSectionChords(ref, [{start: at(0), end: at(4), root: 0, quality: 'diminished7'}]);
    assert.equal(dim.time.plainAsSeventh, 2);
    assert.equal(dim.time.estSeventh, 2);
});

test('a case whose recording length differs from the annotation is left out, others pool', () => {
    const s = makeSection();
    const sectionsFile = {duration: 200, sections: [{id: 'x', alignment: s.alignment.refined, annotations: s.annotations}]};
    const est = analysis({
        chords: [[at(0), at(4), 0, 'major'], [at(4), at(8), 9, 'major']],
        notes: [[at(0), 64], [at(2), 67], [at(4), 72], [at(6), 69]],
    });
    assert.deepEqual(scoreHooktheoryCase(sectionsFile, {...est, duration: 202}).excluded,
        {kind: 'recording length differs from the annotation', reason: 'recording is 202.0 s, the annotation\'s 200.0 s'});
    const scored = scoreHooktheoryCase(sectionsFile, est);
    const pooled = poolScores([{case: 'ht-001', sectionCount: 1, ...scored}, {case: 'ht-002', sectionCount: 2, excluded: {kind: 'not extracted yet', reason: 'not extracted yet'}}]);
    assert.equal(pooled.sections, 1);
    assert.equal(pooled.chords.root, 1);
    assert.equal(pooled.chords.majmin, 0.5, 'Am7 heard as A major');
    assert.equal(pooled.chords.withSeventh, 0.5);
    assert.equal(pooled.melodyF1, 1);
    assert.equal(pooled.melodyF1Sung, 1);
    assert.equal(pooled.sungSections, 1);
    assert.equal(pooled.downbeatF, 1);
    assert.equal(pooled.key, 1);
    assert.deepEqual(pooled.excluded, [{case: 'ht-002', sections: 2, kind: 'not extracted yet', reason: 'not extracted yet'}]);
    // A failed extraction's kind comes from its code, whatever its wording.
    assert.equal(extractionFailureKind('video-unavailable'), 'video unavailable');
    assert.equal(extractionFailureKind('no-singing'), 'no singing');
    assert.equal(extractionFailureKind(null), 'extraction failed');
    assert.throws(() => extractionFailureKind('rate-limited'), /does not know: rate-limited/u);
});

test('the melody breakdown says where each note went, and only sections at least half sung count', () => {
    const s = makeSection();
    const ref = sectionView({alignment: s.alignment.refined, annotations: s.annotations});
    // E right; G sung as F# and held through where C should start; A not sung;
    // a second onset inside E; a note in the rest after A.
    const est = [
        {start: at(0) + 0.05, end: at(0) + 0.2, midi: 64},
        {start: at(0.6), end: at(1), midi: 64},
        {start: at(2), end: at(4) + 0.4, midi: 66},
        {start: at(7.4), end: at(7.8), midi: 60},
    ];
    assert.deepEqual(melodyBreakdown(ref, est, 0), {hit: 1, wrongPitch: 1, heldOver: 1, unsung: 1, matched: 2, split: 1, inRest: 1});

    // Two right notes 80 ms apart are both hits, not swapped into two wrong pitches.
    const close = {...ref, melody: [{start: at(0), end: at(0) + 0.08, midi: 64}, {start: at(0) + 0.08, end: at(1), midi: 67}]};
    assert.deepEqual(melodyBreakdown(close, close.melody, 0), {hit: 2, wrongPitch: 0, heldOver: 0, unsung: 0, matched: 2, split: 0, inRest: 0});
    // D then E 80 ms apart, two Es written 20 ms and 70 ms after the D: one
    // hit and one other pitch, whichever order the notes are listed in.
    const quick = {...ref, melody: [{start: at(0), end: at(0) + 0.08, midi: 62}, {start: at(0) + 0.08, end: at(1), midi: 64}]};
    const twoEs = [{start: at(0) + 0.02, end: at(0) + 0.15, midi: 64}, {start: at(0) + 0.15, end: at(1), midi: 64}];
    const expected = {hit: 1, wrongPitch: 1, heldOver: 0, unsung: 0, matched: 2, split: 0, inRest: 0};
    assert.deepEqual(melodyBreakdown(quick, twoEs, 0), expected);
    assert.deepEqual(melodyBreakdown(quick, [...twoEs].reverse(), 0), expected);
    assert.deepEqual(melodyBreakdown({...quick, melody: [...quick.melody].reverse()}, twoEs, 0), expected);
    // Two Ds 40 ms either side of one: a tie, settled the same way in either order.
    const oneD = {...ref, melody: [{start: at(1), end: at(1) + 0.5, midi: 62}]};
    const twoDs = [{start: at(1) - 0.04, end: at(1) + 0.02, midi: 62}, {start: at(1) + 0.04, end: at(1) + 0.5, midi: 62}];
    assert.deepEqual(melodyBreakdown(oneD, twoDs, 0), melodyBreakdown(oneD, [...twoDs].reverse(), 0));
    // A note sounding from before the section is held over, not unsung.
    const before = melodyBreakdown(ref, [{start: at(0) - 0.5, end: at(0) + 0.6, midi: 64}], 0);
    assert.deepEqual([before.heldOver, before.unsung], [1, 3]);

    const sectionsFile = {duration: 200, sections: [{id: 'x', alignment: s.alignment.refined, annotations: s.annotations}]};
    const sungFor = singing => poolScores([{case: 'ht-001', sectionCount: 1, ...scoreHooktheoryCase(sectionsFile, analysis({
        chords: [[at(0), at(8), 0, 'major']], notes: [[at(0), 64], [at(2), 67], [at(4), 72], [at(6), 69]], singing,
    }))}]);
    // The section runs from 10 s to 14 s.
    assert.deepEqual([sungFor([[10, 12]]).sungSections, sungFor([[10, 12]]).melodyF1Sung], [1, 1]);
    assert.deepEqual([sungFor([[10, 11.9]]).sungSections, sungFor([[10, 11.9]]).melodyF1Sung], [0, null]);
    // Sung 80 ms late and an octave up: the breakdown takes the 100 ms score's octave.
    const late = scoreHooktheoryCase(sectionsFile, analysis({
        chords: [[at(0), at(8), 0, 'major']], notes: [[at(0) + 0.08, 76], [at(2) + 0.08, 79], [at(4) + 0.08, 84], [at(6) + 0.08, 81]],
    })).sections[0].melody;
    assert.deepEqual([late.f1, late.f1At100, late.breakdown.hit], [0, 1, 4]);
    assert.throws(() => scoreHooktheoryCase(sectionsFile, {...analysis({chords: [], notes: []}), singing: undefined}),
        /no singing list \(made by an older extractor; regenerate it\)/u);
});

test('a recording whose alignment is known not to fit its audio is left out with the evidence', () => {
    const s = makeSection();
    const est = analysis({chords: [[at(0), at(8), 0, 'major']], notes: [[at(0), 64]]});
    const sectionsFile = id => ({duration: 200, sections: [{id, alignment: s.alignment.refined, annotations: s.annotations}]});
    assert.deepEqual(scoreHooktheoryCase(sectionsFile('_NgbnMnpgQA'), est).excluded,
        {kind: 'annotation timing differs from the recording', reason: MISALIGNED_SECTIONS._NgbnMnpgQA});
    assert.equal(scoreHooktheoryCase(sectionsFile('x'), est).excluded, undefined);
});

test('a corpus case left out by a failed extraction is labelled by its saved code, not its wording', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-score-corpus-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const failures = {
        a: {error: 'x: extractor failed: the recording is an instrumental', code: 'no-singing'},
        b: {error: 'x: extractor failed: out of memory after No singing found in this recording', code: null},
        c: null,
    };
    for (const [name, failure] of Object.entries(failures)) {
        fs.mkdirSync(path.join(dir, name));
        fs.writeFileSync(path.join(dir, name, 'sections.json'), JSON.stringify({duration: 200, sections: [{}]}));
        if (failure)
            fs.writeFileSync(path.join(dir, name, 'extract-error.json'), JSON.stringify(failure));
    }
    assert.deepEqual(poolScores(scoreCorpus(dir)).excluded.map(e => [e.case, e.kind]),
        [['a', 'no singing'], ['b', 'extraction failed'], ['c', 'not extracted yet']]);
});

function corpus(t, names) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-corpus-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    for (const name of names) {
        fs.mkdirSync(path.join(dir, name));
        fs.writeFileSync(path.join(dir, name, 'source.json'), '{"videoId":"AAAAAAAAAAA"}');
    }
    return dir;
}

test('extraction goes on past an unavailable video with --keep-going, records it and does not retry it', t => {
    const dir = corpus(t, ['a', 'b', 'c']);
    const extract = caseDir => {
        if (caseDir.endsWith('b'))
            throw new ExtractorFailure('audio download failed: Video unavailable', 'video-unavailable');
        fs.writeFileSync(path.join(caseDir, 'analysis.json'), '{}');
        return 1;
    };
    let clock = 0;
    const waits = [];
    const opts = {extract, isPaused: () => false, wait: ms => {
        waits.push(ms);
        clock += ms;
    }, now: () => clock, log: () => {}};
    assert.throws(() => extractAll(dir, {...opts}), /Video unavailable/u, 'without --keep-going a failure stops the run');
    fs.rmSync(path.join(dir, 'a', 'analysis.json'));

    const result = extractAll(dir, {...opts, keepGoing: true});
    assert.deepEqual(result.done.map(d => path.basename(d)), ['a', 'c']);
    assert.deepEqual(result.failed.map(f => [path.basename(f.caseDir), f.error]), [['b', 'audio download failed: Video unavailable']]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'b', 'extract-error.json'), 'utf8')),
        {error: 'audio download failed: Video unavailable', code: 'video-unavailable'});
    assert.ok(waits.every(ms => ms === 20_000) && waits.length >= 2, 'downloads start 20 s apart');
    assert.deepEqual(extractAll(dir, {...opts, keepGoing: true}), {done: [], failed: [], pausedBefore: null});
});

test('--keep-going also passes a recording with no singing', t => {
    const dir = corpus(t, ['a', 'b']);
    const extract = caseDir => {
        if (caseDir.endsWith('a'))
            throw new ExtractorFailure('No singing found in this recording', 'no-singing');
        fs.writeFileSync(path.join(caseDir, 'analysis.json'), '{}');
        return 1;
    };
    let clock = 0;
    const result = extractAll(dir, {extract, keepGoing: true, isPaused: () => false, wait: ms => {
        clock += ms;
    }, now: () => clock, log: () => {}});
    assert.deepEqual(result.done.map(d => path.basename(d)), ['b']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'a', 'extract-error.json'), 'utf8')),
        {error: 'No singing found in this recording', code: 'no-singing'});
});

test('--keep-going stops on a failure that is not one recording\'s fault', t => {
    const dir = corpus(t, ['a', 'b', 'c']);
    const extract = caseDir => {
        if (caseDir.endsWith('b'))
            throw new ExtractorFailure('audio download failed: ERROR: [youtube] x: Sign in to confirm you\'re not a bot', null);
        fs.writeFileSync(path.join(caseDir, 'analysis.json'), '{}');
        return 1;
    };
    const opts = {extract, isPaused: () => false, wait: () => {}, now: () => 0, log: () => {}, keepGoing: true};
    assert.throws(() => extractAll(dir, opts), /not a bot/u);
    assert.ok(!fs.existsSync(path.join(dir, 'b', 'extract-error.json')), 'not recorded as the video\'s fault');
    assert.ok(!fs.existsSync(path.join(dir, 'c', 'analysis.json')), 'and no case after it runs');
});

test('extraction stops before the next case when overseer says pause', t => {
    const dir = corpus(t, ['a', 'b']);
    let calls = 0;
    const result = extractAll(dir, {extract: () => 1, isPaused: () => calls++ > 0, wait: () => {}, log: () => {}});
    assert.equal(path.basename(result.pausedBefore), 'b');
    assert.equal(result.done.length, 1);
});

test('--keep-stems keeps every stem or only the listed ones', t => {
    assert.equal(keepStemsOption(['--device', 'cuda']), null);
    assert.deepEqual(keepStemsOption(['--keep-stems']), ['mix', 'instrumental', 'lead', 'vocals', 'backing']);
    assert.deepEqual(keepStemsOption(['--keep-stems=mix,instrumental']), ['mix', 'instrumental']);
    assert.throws(() => keepStemsOption(['--keep-stems=mix,drums']), /takes stems from/u);
    const dir = corpus(t, ['a']);
    for (const stem of ['mix', 'instrumental', 'lead', 'vocals', 'backing'])
        fs.writeFileSync(path.join(dir, 'a', `AAAAAAAAAAA-${stem}.wav`), '');
    pruneStems(path.join(dir, 'a'), ['mix', 'instrumental']);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'a')).sort(), ['AAAAAAAAAAA-instrumental.wav', 'AAAAAAAAAAA-mix.wav', 'source.json']);
});

// A video ID may start with "-"; as a separate argument the extractor's
// parser took it for an option and the case failed (HookTheory run, 2026-12-12).
test('a video ID that starts with a dash reaches the extractor as the value', t => {
    const dir = corpus(t, ['a']);
    fs.writeFileSync(path.join(dir, 'a', 'source.json'), '{"videoId":"-vglLxV5yYk"}');
    assert.deepEqual(caseInput(path.join(dir, 'a')), ['--video-id=-vglLxV5yYk']);
});

test('another recognizer\'s Harte labels are read as root and quality, its no-chord spans left out', () => {
    assert.deepEqual(parseHarteLabel('C:maj'), {root: 0, quality: 'major'});
    assert.deepEqual(parseHarteLabel('Bb:min7'), {root: 10, quality: 'minor7'});
    assert.deepEqual(parseHarteLabel('F#:maj/3'), {root: 6, quality: 'major'});
    assert.deepEqual(parseHarteLabel('G'), {root: 7, quality: 'major'});
    assert.deepEqual(parseHarteLabel('E:9'), {root: 4, quality: 'dominant7'});
    assert.deepEqual(parseHarteLabel('D:sus4(b7)'), {root: 2, quality: 'sus4'});
    assert.deepEqual(parseHarteLabel('Cb:hdim7'), {root: 11, quality: 'half-diminished7'});
    assert.equal(parseHarteLabel('N'), null);
    assert.throws(() => parseHarteLabel('C:blues'), /not one this scorer reads/u);
    const chords = chordsFromLabels([
        {start_time: 0, end_time: at(0), chord: 'N'},
        {start_time: at(0), end_time: at(4), chord: 'C:maj'},
        {start_time: at(4), end_time: at(8), chord: 'A:sus4'},
    ]);
    assert.deepEqual(chords.map(c => [c.root, c.quality]), [[0, 'major'], [9, 'sus4']]);
    const s = makeSection();
    const ref = sectionView({alignment: s.alignment.refined, annotations: s.annotations});
    const {time} = scoreSectionChords(ref, chords);
    assert.equal(time.rootHit, 4, 'the A sus4 has the Am7\'s root');
    assert.equal(time.triadHit, 2, 'but not its triad');
});

test('the best matching ranks its wishes and does not depend on the order of the notes', () => {
    const near = (r, e) => Math.abs(r.at - e.at) <= 1;
    const level = levelWeight(3, [1, 1]);
    const weight = (r, e) => (near(r, e) ? level(r.pitch === e.pitch, true) : 0);
    const ref = [{at: 0, pitch: 1}, {at: 1, pitch: 2}];
    // One right pair beats two other pairs.
    const est = [{at: 0.5, pitch: 2}, {at: 1.8, pitch: 9}];
    assert.deepEqual(bestMatching(ref, est, weight), [1, -1]);
    assert.deepEqual(bestMatching(ref, [...est].reverse(), weight), [-1, 1]);
    // With the right pairs as many as can be, then the most pairs, in either order.
    const two = [{at: 0.9, pitch: 2}, {at: 0.1, pitch: 2}];
    for (const list of [two, [...two].reverse()]) {
        const owner = bestMatching(ref, list, weight);
        assert.deepEqual([owner.filter(r => r >= 0).length, owner.filter((r, e) => r === 1).length], [2, 1]);
    }
    // More reference notes than estimated ones, and pairs that may not match.
    assert.deepEqual(bestMatching([{at: 0}, {at: 5}, {at: 10}], [{at: 9.5}], (r, e) => (near(r, e) ? 1 : 0)), [2]);
    assert.deepEqual(bestMatching([{at: 0}], [{at: 3}], (r, e) => (near(r, e) ? 1 : 0)), [-1]);
    // With at most 3 pairs: a yes on the first of two wishes is worth 4; a
    // third wish up to 100 is worth 1 a unit, the second 301, the first 1,204.
    assert.deepEqual([level(true, false), level(false, true)], [4, 1]);
    assert.deepEqual(levelWeight(3, [1, 1, 100])(1, 1, 7), 1204 + 301 + 7);
    assert.throws(() => level(2, 0), /wish 0 is 2, not a whole number from 0 to 1/);
    // Weights past exact integers are refused, not rounded.
    assert.throws(() => levelWeight(2 ** 27 - 1, [1, 1, 1]), /leave exact integers/);
    // A malformed count, tops, or wish is refused rather than reordering the wishes.
    assert.throws(() => levelWeight(-1, [1, 1]), /pair count -1 is not a whole number/);
    assert.throws(() => levelWeight(3, []), /tops \[\] are not whole numbers from 1/);
    assert.throws(() => level(true), /1 wishes given for 2/);
    assert.throws(() => level('1', 0), /wish 0 is 1, not a whole number/);
    assert.throws(() => level(null, 0), /wish 0 is null, not a whole number/);
});
