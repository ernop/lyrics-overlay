import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {CURRENT, bestThresholds, decideQuality, poolChordTime} from '../eval/chord-sevenths.mjs';
import {caseInput, extractAll, keepStemsOption, pruneStems} from '../eval/extract-corpus.mjs';
import {
    MAX_SECTIONS_PER_RECORDING, beatClock, chordClass, eligibleSection, exclusionKind, poolScores, sampleSections,
    scoreHooktheoryCase, scoreSectionChords, scoreSectionMelody, sectionView,
} from '../eval/hooktheory.mjs';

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

function analysis({chords, notes, duration = 200}) {
    return {
        version: 2, duration, downbeats: [at(0), at(4)], key: {root: 0, type: 'major'},
        chords: chords.map(([start, end, root, quality]) => ({start, end, root, quality})),
        notes: notes.map(([start, pitch]) => ({start, end: start + 0.4, pitch, voice: 1})),
    };
}

test('chords are read as a triad and whether a seventh is written', () => {
    assert.deepEqual(chordClass([4, 3]), {triad: 'maj', seventh: false});
    assert.deepEqual(chordClass([3, 4, 3]), {triad: 'min', seventh: true});
    assert.deepEqual(chordClass([4, 3, 4]), {triad: 'maj', seventh: true});
    assert.deepEqual(chordClass([4, 3, 7]), {triad: 'maj', seventh: false}, 'add9 has no seventh');
    assert.deepEqual(chordClass([4, 3, 3, 4]), {triad: 'maj', seventh: true}, 'a ninth chord has one');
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
        [[at(0), at(4), 0, 'maj', false], [at(4), at(8), 9, 'min', true]]);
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
});

test('a case whose recording length differs from the annotation is left out, others pool', () => {
    const s = makeSection();
    const sectionsFile = {duration: 200, sections: [{id: 'x', alignment: s.alignment.refined, annotations: s.annotations}]};
    const est = analysis({
        chords: [[at(0), at(4), 0, 'major'], [at(4), at(8), 9, 'major']],
        notes: [[at(0), 64], [at(2), 67], [at(4), 72], [at(6), 69]],
    });
    assert.match(scoreHooktheoryCase(sectionsFile, {...est, duration: 202}).excluded, /202\.0 s, the annotation's 200\.0 s/u);
    const scored = scoreHooktheoryCase(sectionsFile, est);
    const pooled = poolScores([{case: 'ht-001', sectionCount: 1, ...scored}, {case: 'ht-002', sectionCount: 2, excluded: 'not extracted yet'}]);
    assert.equal(pooled.sections, 1);
    assert.equal(pooled.chords.root, 1);
    assert.equal(pooled.chords.majmin, 0.5, 'Am7 heard as A major');
    assert.equal(pooled.chords.withSeventh, 0.5);
    assert.equal(pooled.melodyF1, 1);
    assert.equal(pooled.melodyF1Sung, 1);
    assert.equal(pooled.sungSections, 1);
    assert.equal(pooled.downbeatF, 1);
    assert.equal(pooled.key, 1);
    assert.deepEqual(pooled.excluded, [{case: 'ht-002', sections: 2, reason: 'not extracted yet'}]);
    assert.equal(exclusionKind('recording is 202.0 s, the annotation\'s 200.0 s'), 'recording length differs from the annotation');
    assert.equal(exclusionKind('extraction failed: x: extractor failed: audio download failed: ERROR: [youtube] x: Private video'), 'video unavailable');
    assert.equal(exclusionKind('extraction failed: x: extractor failed: lead-vocal separation failed'), 'extraction failed');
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

test('extraction goes on past a failed case with --keep-going, records it and does not retry it', t => {
    const dir = corpus(t, ['a', 'b', 'c']);
    const extract = caseDir => {
        if (caseDir.endsWith('b'))
            throw new Error('audio download failed: Video unavailable');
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
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'b', 'extract-error.json'), 'utf8')), {error: 'audio download failed: Video unavailable'});
    assert.ok(waits.every(ms => ms === 20_000) && waits.length >= 2, 'downloads start 20 s apart');
    assert.deepEqual(extractAll(dir, {...opts, keepGoing: true}), {done: [], failed: [], pausedBefore: null});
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

test('a chord span is written with a seventh when its ratio reaches the threshold', () => {
    const t = {dominant7: 0.3, minor7: 0.5, major7: 0.6};
    assert.equal(decideQuality({quality: 'major', flat7: 0.3, major7: 0.9}, t), '7', 'the flat seventh wins');
    assert.equal(decideQuality({quality: 'major', flat7: 0.2, major7: 0.6}, t), 'maj7');
    assert.equal(decideQuality({quality: 'major', flat7: 0.2, major7: 0.5}, t), 'major');
    assert.equal(decideQuality({quality: 'minor', flat7: 0.49, major7: 0}, t), 'minor');
    assert.equal(decideQuality({quality: 'minor', flat7: 0.5, major7: 0}, t), 'm7');
    assert.equal(decideQuality({quality: 'major', flat7: 5, major7: 5}, CURRENT), '7');
    assert.equal(decideQuality({quality: 'major', flat7: 0.2, major7: 5}, CURRENT), 'major', 'major sevenths are never written today');
    assert.throws(() => decideQuality({quality: '7', flat7: 0, major7: 0}, t), /not a triad/u);
});

test('the threshold search finds the pair that tells the plain C from the Am7', () => {
    const s = makeSection();
    const sections = [sectionView({alignment: s.alignment.refined, annotations: s.annotations})];
    const spans = [
        {start: at(0), end: at(4), root: 0, quality: 'major', flat7: 0.5, major7: 0.1},
        {start: at(4), end: at(8), root: 9, quality: 'minor', flat7: 0.6, major7: 0.1},
    ];
    const cases = [{analysis: analysis({chords: [], notes: []}), spans, sections}];
    const now = poolChordTime(cases, CURRENT);
    assert.equal(now.plainAsSeventh, 1, 'today the C is written C7');
    assert.equal(now.withSeventh, 0.5);
    assert.equal(now.root, 1);
    assert.equal(now.majmin, 1);
    const best = bestThresholds(cases);
    assert.equal(best.score.withSeventh, 1);
    assert.ok(best.thresholds.dominant7 > 0.5 && best.thresholds.minor7 <= 0.6, JSON.stringify(best.thresholds));
    assert.equal(best.thresholds.major7, Infinity);
});

// A video ID may start with "-"; as a separate argument the extractor's
// parser took it for an option and the case failed (HookTheory run, 2026-12-12).
test('a video ID that starts with a dash reaches the extractor as the value', t => {
    const dir = corpus(t, ['a']);
    fs.writeFileSync(path.join(dir, 'a', 'source.json'), '{"videoId":"-vglLxV5yYk"}');
    assert.deepEqual(caseInput(path.join(dir, 'a')), ['--video-id=-vglLxV5yYk']);
});
