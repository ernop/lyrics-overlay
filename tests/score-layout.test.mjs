import assert from 'node:assert/strict';
import test from 'node:test';

import {
    alignDisplayWordsToAudio,
    applyScoreEdits,
    chooseClef,
    decomposeRhythm,
    findActiveLeadSheetPosition,
    keySignatureFor,
    layoutSystemLyrics,
    parseDisplayWords,
    planLeadSheetPage,
    snapPitchToScale,
    spellMidi,
} from '../shared/score-layout.js';
import {buildLeadSheet as engraveRecord, sampleLeadSheetForPreview} from '../shared/lead-sheet-engraver.js';
import {outsideRangeParts, rangeNoticesToShow} from '../shared/voice-range.js';

/** A version-2 analysis record of a made-up song, with the fields the producer requires. */
const record = raw => ({version: 2, videoId: 'testvideo01', duration: 30, chords: [], words: [], ...raw});
const buildLeadSheet = (raw, options = {}) => engraveRecord(record(raw), {lyricLines: [], scaleSnap: 'soft', ...options});

test('keySignatureFor covers sharp, flat, and minor keys accurately', () => {
    const cMaj = keySignatureFor({root: 0, type: 'major'});
    assert.equal(cMaj.fifths, 0);
    assert.equal(cMaj.accidentals.length, 0);

    const gMaj = keySignatureFor({root: 7, type: 'major'});
    assert.equal(gMaj.fifths, 1);
    assert.deepEqual(gMaj.accidentals, [{letter: 3, step: 38, kind: 'sharp'}]); // F#5

    const eMin = keySignatureFor({root: 4, type: 'minor'});
    assert.equal(eMin.fifths, 1); // relative minor of G major

    const fMaj = keySignatureFor({root: 5, type: 'major'});
    assert.equal(fMaj.fifths, -1);
    assert.deepEqual(fMaj.accidentals, [{letter: 6, step: 34, kind: 'flat'}]); // Bb4

    const bbMaj = keySignatureFor({root: 10, type: 'major'});
    assert.equal(bbMaj.fifths, -2);
    assert.equal(bbMaj.defaultAlter[6], -1); // B flat
    assert.equal(bbMaj.defaultAlter[2], -1); // E flat
});

test('chooseClef switches to treble-8vb for lower male voices', () => {
    assert.equal(chooseClef(64).clef, 'treble');
    assert.equal(chooseClef(64).octaveShift, 0);
    assert.equal(chooseClef(52).clef, 'treble-8vb');
    assert.equal(chooseClef(52).octaveShift, 1);
});

test('snapPitchToScale applies soft vs strict vs off cleanly', () => {
    const gMaj = {root: 7, type: 'major'};
    // F#4 (66) is in G major; F4 (65) is outside G major.
    // Borderline scoop 65.45 -> snaps to F#4 (66) in soft mode (dist 0.55 <= 0.62).
    assert.equal(snapPitchToScale(65.45, 1.0, gMaj, 'soft'), 66);
    // Centered blue note F4 (65.0) held for a full beat -> stays F4 (65) in soft mode!
    assert.equal(snapPitchToScale(65.0, 1.0, gMaj, 'soft'), 65);
    // Strict mode forces F4 (65.0) into the G major scale (64 or 66).
    const strictSnapped = snapPitchToScale(65.05, 1.0, gMaj, 'strict');
    assert.equal(strictSnapped, 66);
    // Off mode does pure chromatic rounding.
    assert.equal(snapPitchToScale(65.45, 1.0, gMaj, 'off'), 65);
});

test('spellMidi and per-bar accidentals obey key signatures', () => {
    const gSig = keySignatureFor({root: 7, type: 'major'});
    const fSharp4 = spellMidi(66, gSig, 0);
    assert.equal(fSharp4.noteName, 'F♯4');
    assert.equal(fSharp4.writtenStep, 31); // F4 space

    const fNat4 = spellMidi(65, gSig, 0);
    assert.equal(fNat4.noteName, 'F4');
    assert.equal(fNat4.alter, 0);

    // Tenor/baritone octave clef shifts written step up by 7 diatonic steps.
    const c3 = spellMidi(48, keySignatureFor({root: 0, type: 'major'}), 1);
    assert.equal(c3.noteName, 'C3');
    assert.equal(c3.writtenStep, 28); // Written on middle C ledger line
});

test('decomposeRhythm maps standard beats and splits odd durations cleanly', () => {
    const q = decomposeRhythm(1.0);
    assert.equal(q.length, 1);
    assert.equal(q[0].figure, 'quarter');
    assert.equal(q[0].dots, 0);

    const dottedHalf = decomposeRhythm(3.0);
    assert.equal(dottedHalf.length, 1);
    assert.equal(dottedHalf[0].figure, 'half');
    assert.equal(dottedHalf[0].dots, 1);

    const twoAndHalf = decomposeRhythm(2.5);
    assert.equal(twoAndHalf.length, 2);
    assert.equal(twoAndHalf[0].figure, 'half');
    assert.equal(twoAndHalf[1].figure, 'eighth');
});

test('parseDisplayWords excludes countdown prefixes and handles Latin and CJK byte offsets', () => {
    const words = parseDisplayWords('3 Amazing grace, how sweet', 'Amazing grace, how sweet');
    assert.equal(words.length, 4);
    assert.equal(words[0].text, 'Amazing');
    assert.equal(words[0].byteStart, 2); // after "3 "
    assert.equal(words[0].byteEnd, 9);

    const jp = parseDisplayWords('夜に駆ける');
    assert.equal(jp.length, 5);
    assert.equal(jp[0].text, '夜');
    assert.equal(jp[0].byteStart, 0);
    assert.equal(jp[0].byteEnd, 3); // 3-byte UTF-8 kanji
});

test('alignDisplayWordsToAudio interpolates smoothly when Whisper misses words', () => {
    const words = parseDisplayWords('one two three four');
    const aligned = alignDisplayWordsToAudio(words, [
        {start: 10.0, end: 10.5, word: 'one'},
        {start: 12.0, end: 12.6, word: 'four'},
    ], 10.0, 12.6);
    assert.equal(aligned[0].matched, true);
    assert.equal(aligned[1].matched, false);
    assert.equal(aligned[2].matched, false);
    assert.equal(aligned[3].matched, true);
    assert.ok(aligned[1].start >= 10.5 && aligned[1].end <= aligned[2].start + 1e-6);
    assert.ok(aligned[2].end <= 12.0 + 1e-6);
});

// The aligner keeps a half-width voicing mark with its kana (ｷﾞｬ is one
// mora); the display shows ｷ, ﾞ and ｬ apart, so the word's time is split over
// its kana, as for any CJK word (Codex audit 128).
test('an aligned half-width voiced contraction is timed over the kana the display shows', () => {
    const words = parseDisplayWords('ｷﾞｬﾝ');
    assert.deepEqual(words.map(w => w.text), ['ｷ', 'ﾞ', 'ｬ', 'ﾝ']);
    const aligned = alignDisplayWordsToAudio(words, [
        {start: 10.0, end: 10.4, word: 'ｷﾞｬ'},
        {start: 10.4, end: 10.8, word: 'ﾝ'},
    ], 10.0, 10.8);
    const at = Object.fromEntries(aligned.map(w => [w.text, w]));
    assert.equal(at['ｷ'].matched, true);
    assert.equal(at['ｬ'].matched, true);
    assert.ok(Math.abs(at['ｷ'].start - 10.0) < 1e-6 && Math.abs(at['ｬ'].start - 10.2) < 1e-6, `ｷ ${at['ｷ'].start}, ｬ ${at['ｬ'].start}`);
});

test('buildLeadSheet produces numbered measures, opening chord, ties across barlines, and systems', () => {
    const raw = {
        bpm: 96,
        meter: [4, 4],
        key: {root: 11, type: 'major'},
        medianMidi: 58,
        duration: 24,
        beats: Array.from({length: 36}, (_, i) => i * (60 / 96)),
        downbeats: Array.from({length: 9}, (_, i) => i * 4 * (60 / 96)),
        notes: [
            // First note starts on bar 2 beat 3 and ties across into bar 3!
            {id: 1, start: 4.375, end: 5.625, pitch: 54.0, durBeats: 2.0},
            {id: 2, start: 5.625, end: 6.25, pitch: 56.0, durBeats: 1.0},
            {id: 3, start: 6.25, end: 6.875, pitch: 59.0, durBeats: 1.0},
        ],
        chords: [
            {start: 0.0, end: 5.0, root: 11, quality: 'major', symbol: 'B'},
            {start: 5.0, end: 7.5, root: 6, quality: '7', symbol: 'F#7'},
        ],
    };
    const sheet = buildLeadSheet(raw, {
        lyricLines: [{time: 4.3, text: 'Held across bar'}],
        scaleSnap: 'soft',
        harmony: 'above',
        barsPerSystem: 4,
    });
    assert.ok(sheet);
    assert.equal(sheet.clef, 'treble-8vb');
    assert.equal(sheet.keyLabel, 'B major');
    assert.equal(sheet.meter[0], 4);
    assert.equal(sheet.measures[0].chords[0]?.symbol, 'B', 'bar 1 starts with the recording, on the opening chord');
    assert.equal(sheet.measures[2].chords[0]?.symbol, 'F\u266F7', 'chords are spelled in the key');
    const tiedOut = sheet.measures.flatMap(m => m.items).find(it => it.kind === 'note' && it.noteId === '1' && it.tieToNext);
    const tiedIn = sheet.measures.flatMap(m => m.items).find(it => it.kind === 'note' && it.noteId === '1' && it.tieFromPrev);
    assert.ok(tiedOut && tiedIn, 'note crossing barline splits cleanly with ties');
    assert.equal(sheet.harmonyStaff.direction, 'above');
    const harmonyOut = sheet.measures.flatMap(m => m.harmonyItems).find(it => it.kind === 'note' && it.followsNoteId === '1' && it.tieToNext);
    assert.ok(harmonyOut && harmonyOut.midi > tiedOut.midi, 'the part above follows the tied melody note, tied across the same bar line');
    assert.equal(tiedOut.lyric, 'Held');

    const pos = findActiveLeadSheetPosition(sheet, 4.5);
    assert.equal(pos.systemIndex, 0);
    assert.equal(pos.activeNoteId, '1');
});

test('applyScoreEdits handles tempo ½×/2×, meter, key, clef, note overrides, delete, add, and chord overrides', () => {
    const raw = {
        bpm: 120,
        meter: [4, 4],
        key: {root: 0, type: 'major'},
        medianMidi: 64,
        beats: [0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5],
        downbeats: [0, 2.0],
        notes: [
            {id: 1, start: 0.0, end: 0.5, pitch: 60, durBeats: 1},
            {id: 2, start: 0.5, end: 1.0, pitch: 64, durBeats: 1},
        ],
        chords: [{start: 0, end: 2, root: 0, quality: 'major', symbol: 'C'}],
        edits: {
            tempoMul: 0.5,
            meter: [3, 4],
            keyOverride: {root: 7, type: 'major'},
            clef: 'treble-8vb',
            beatShift: 1,
            noteOverrides: {'1': {pitch: 67}},
            deletedNoteIds: ['2'],
            addedNotes: [{id: 'u1', start: 1.0, end: 1.5, pitch: 71}],
            chordOverrides: {'1:0': 'Gmaj7'},
        },
    };
    const eff = applyScoreEdits(raw);
    assert.equal(eff.bpm, 60);
    assert.deepEqual(eff.meter, [3, 4]);
    assert.equal(eff.notes.length, 2);
    assert.equal(eff.notes[0].pitch, 67);
    assert.equal(eff.notes[1].id, 'u1');

    const sheet = buildLeadSheet(raw, {barsPerSystem: 4});
    assert.equal(sheet.keyLabel, 'G major');
    assert.equal(sheet.clef, 'treble-8vb');
    assert.equal(sheet.measures[0].chords[0]?.symbol, 'Gmaj7');
});

// Codex audit #80: the extractor's durBeats counts its own beats (a dotted
// quarter in compound time) while the editor works in the sheet's quarters,
// so a length edit sets times only and the beat count is derived from them.
test('a note whose times an edit moved drops the extractor\'s beat count; an untouched one keeps it', () => {
    const raw = {
        bpm: 90,
        meter: [4, 4],
        key: {root: 0, type: 'major'},
        medianMidi: 64,
        beats: [0, 0.5, 1.0, 1.5],
        downbeats: [0],
        notes: [
            {id: 1, start: 0.0, end: 0.6, pitch: 60, durBeats: 1},
            {id: 2, start: 0.7, end: 1.2, pitch: 64, durBeats: 1},
            {id: 3, start: 1.3, end: 1.9, pitch: 67, durBeats: 1},
        ],
        chords: [],
        edits: {
            tempoMul: 2,
            noteOverrides: {'1': {end: 0.9}, '2': {pitch: 65}, '3': {durBeats: 4}},
            addedNotes: [{id: 'u1', start: 2.0, end: 2.5, pitch: 71, durBeats: 3}],
        },
    };
    const byId = Object.fromEntries(applyScoreEdits(raw).notes.map(n => [n.id, n]));
    assert.equal(byId['1'].durBeats, undefined, 'its length is its times now');
    assert.equal(byId['1'].end, 0.9);
    assert.equal(byId['2'].durBeats, 2, 'a pitch edit keeps the count, in the doubled tempo\'s beats');
    assert.equal(byId['3'].durBeats, 2, 'a beat count in an edit is not part of the edit format');
    assert.equal(byId.u1.durBeats, undefined);
});

test('sampleLeadSheetForPreview builds a 2-system G-major lead sheet', () => {
    const sample = sampleLeadSheetForPreview({barsPerSystem: 4});
    assert.ok(sample);
    assert.equal(sample.keyLabel, 'G major');
    assert.ok(sample.systems.length >= 2);
    assert.ok(sample.chordCount >= 3);
});

test('chooseClef minimizes weighted ledger-line excursion for wide low-register vocal melodies', () => {
    // Wide-range duet/baritone song with high chorus (median ~65) and many low verse notes (F3-B3)
    const lowVerseNotes = [
        ...Array.from({length: 12}, () => ({pitch: 55, durBeats: 1.5})), // G3
        ...Array.from({length: 10}, () => ({pitch: 57, durBeats: 1.0})), // A3
        ...Array.from({length: 16}, () => ({pitch: 65, durBeats: 1.0})), // F4
        ...Array.from({length: 16}, () => ({pitch: 69, durBeats: 1.0})), // A4
        ...Array.from({length: 6}, () => ({pitch: 72, durBeats: 1.0})),  // C5
    ];
    assert.equal(chooseClef(65, lowVerseNotes).clef, 'treble-8vb');

    // Standard treble melody (D4..D5) stays in regular treble clef
    const trebleNotes = [
        {pitch: 62, durBeats: 1},
        {pitch: 67, durBeats: 2},
        {pitch: 71, durBeats: 1},
        {pitch: 74, durBeats: 2},
    ];
    assert.equal(chooseClef(67, trebleNotes).clef, 'treble');
});

test('buildLeadSheet defaults to 6 bars per system, allows up to 12, and computes proportional visualWeight', () => {
    const beats = Array.from({length: 52}, (_, i) => i * 0.5);
    const downbeats = Array.from({length: 13}, (_, i) => i * 2.0);
    const notes = [
        // Bar 1: busy eighth-note bar
        {id: 1, start: 0.0, end: 0.25, pitch: 64, durBeats: 0.5},
        {id: 2, start: 0.25, end: 0.5, pitch: 65, durBeats: 0.5},
        {id: 3, start: 0.5, end: 0.75, pitch: 67, durBeats: 0.5},
        {id: 4, start: 0.75, end: 1.0, pitch: 69, durBeats: 0.5},
        {id: 5, start: 1.0, end: 1.25, pitch: 67, durBeats: 0.5},
        {id: 6, start: 1.25, end: 1.5, pitch: 65, durBeats: 0.5},
        // Bar 2: single whole note (sparse), Bars 3..12: one note per bar so none collapse into multi-bar rests
        ...Array.from({length: 11}, (_, idx) => ({
            id: 10 + idx,
            start: (idx + 1) * 2.0,
            end: (idx + 1) * 2.0 + 1.0,
            pitch: 62 + (idx % 5),
            durBeats: 2.0,
        })),
    ];
    const sheetDefault = buildLeadSheet({bpm: 120, meter: [4, 4], key: {root: 0, type: 'major'}, beats, downbeats, notes});
    assert.equal(sheetDefault.systems[0].measures.length, 6);
    assert.ok(sheetDefault.measures[0].visualWeight > sheetDefault.measures[1].visualWeight,
        'busy bar must receive greater proportional visualWeight than an empty bar');

    const sheetWide = buildLeadSheet({bpm: 120, meter: [4, 4], key: {root: 0, type: 'major'}, beats, downbeats, notes}, {barsPerSystem: 10});
    assert.equal(sheetWide.systems[0].measures.length, 10);

    const sheetOneBar = buildLeadSheet({bpm: 120, meter: [4, 4], key: {root: 0, type: 'major'}, beats, downbeats, notes}, {barsPerSystem: 1});
    assert.equal(sheetOneBar.systems[0].measures.length, 1);
});

test('layoutSystemLyrics avoids overlap without truncating text by shrinking moderately then staggering onto lower tiers', () => {
    const measure = (text, fontPx) => text.length * fontPx * 0.62;
    const tightEvents = [
        {x: 60, text: 'wonderful'},
        {x: 84, text: 'morning'},
        {x: 108, text: 'sunshine'},
        {x: 240, text: 'day'},
    ];
    const layout = layoutSystemLyrics(tightEvents, {
        leftBound: 20,
        rightBound: 300,
        baseFontPx: 14,
        minScale: 0.78,
        maxTiers: 3,
        measureWidth: measure,
    });
    assert.equal(layout.placements.length, tightEvents.length);
    assert.ok(layout.tierCount >= 2, `tight notes must use multi-tier staggering, got ${layout.tierCount}`);
    for (let i = 0; i < layout.placements.length; i++) {
        assert.equal(layout.placements[i].text, tightEvents[i].text, 'must never truncate or drop syllables');
        assert.ok(layout.placements[i].fontPx >= 10.5, 'must never shrink below readable minScale floor');
    }
    // Verify no two syllables on the same tier overlap horizontally
    const byTier = new Map();
    for (const p of layout.placements) {
        const arr = byTier.get(p.tier) ?? [];
        arr.push({left: p.drawX - p.width / 2, right: p.drawX + p.width / 2, text: p.text});
        byTier.set(p.tier, arr);
    }
    for (const arr of byTier.values()) {
        arr.sort((a, b) => a.left - b.left);
        for (let i = 1; i < arr.length; i++)
            assert.ok(arr[i].left >= arr[i - 1].right - 0.5, `same-tier overlap between ${arr[i - 1].text} and ${arr[i].text}`);
    }
});

test('buildLeadSheet records rawMidi, rawNoteName, and snapDelta when scale snap shifts a pitch', () => {
    const raw = {
        bpm: 120,
        meter: [4, 4],
        key: {root: 7, type: 'major'}, // G major (F# in scale; F natural snaps to F# under strict)
        beats: [0, 0.5, 1.0, 1.5, 2.0],
        downbeats: [0, 2.0],
        notes: [
            {id: 1, start: 0.0, end: 0.9, pitch: 65.35, durBeats: 2.0}, // slightly sharp F4 -> snaps to F#4 (66)
            {id: 2, start: 1.0, end: 1.9, pitch: 67.0, durBeats: 2.0},  // exact G4 -> no snap
        ],
    };
    const sheet = buildLeadSheet(raw, {scaleSnap: 'strict', barsPerSystem: 4});
    const notes = sheet.measures[0].items.filter(it => it.kind === 'note');
    assert.equal(notes[0].midi, 66);
    assert.equal(notes[0].rawMidi, 65);
    assert.equal(notes[0].snapDelta, 1);
    assert.equal(notes[0].rawNoteName, 'F4');
    assert.equal(notes[0].noteName, 'F\u266F4');
    assert.equal(notes[1].snapDelta, 0);
});

test('buildLeadSheet engraves harmonizing two-voice passages with opposite stems, 2nd-clash offset, and voiceMode filtering', () => {
    const duetRaw = {
        bpm: 120,
        meter: [4, 4],
        key: {root: 7, type: 'major'},
        beats: [0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0],
        downbeats: [0, 2.0, 4.0],
        words: [
            {word: 'shine', start: 0.0, end: 0.5},
            {word: 'on', start: 0.5, end: 1.0},
            {word: 'solo', start: 2.0, end: 3.0},
        ],
        notes: [
            // Bar 1: harmonizing duet (beats 0..1 eighth notes, beat 1..2 second-interval clash A4 vs G4!)
            {id: 1, start: 0.0, end: 0.25, pitch: 71.0, durBeats: 0.5, voice: 1}, // B4
            {id: 2, start: 0.0, end: 0.25, pitch: 67.0, durBeats: 0.5, voice: 2}, // G4
            {id: 3, start: 0.25, end: 0.5, pitch: 72.0, durBeats: 0.5, voice: 1}, // C5
            {id: 4, start: 0.25, end: 0.5, pitch: 69.0, durBeats: 0.5, voice: 2}, // A4
            {id: 5, start: 0.5, end: 1.0, pitch: 69.0, durBeats: 1.0, voice: 1},  // A4
            {id: 6, start: 0.5, end: 1.0, pitch: 67.0, durBeats: 1.0, voice: 2},  // G4 (2nd below A4 -> headShiftX=1!)
            // Bar 2: solo vocal passage (voice 1 only)
            {id: 7, start: 2.0, end: 3.0, pitch: 67.0, durBeats: 2.0, voice: 1},
        ],
    };

    const both = buildLeadSheet(duetRaw, {voiceMode: 'both', barsPerSystem: 4});
    assert.equal(both.voiceCount, 2);
    assert.equal(both.hasMultipleVoices, true);
    const bar1Notes = both.measures[0].items.filter(it => it.kind === 'note');
    const v1 = bar1Notes.filter(it => it.voice === 1);
    const v2 = bar1Notes.filter(it => it.voice === 2);
    assert.equal(v1.length, 3);
    assert.equal(v2.length, 3);
    assert.ok(v1.every(n => n.stemDir === 1), 'Voice 1 in polyphonic bar must have stems UP (+1)');
    assert.ok(v2.every(n => n.stemDir === -1), 'Voice 2 in polyphonic bar must have stems DOWN (-1)');
    assert.notEqual(v1[0].beamGroup, null);
    assert.notEqual(v2[0].beamGroup, null);
    assert.notEqual(v1[0].beamGroup, v2[0].beamGroup, 'Voice 1 and Voice 2 must beam independently');
    assert.equal(v2[2].headShiftX, 1, 'simultaneous 2nd (G4 under A4) must offset Voice 2 notehead horizontally');
    assert.ok(v2.every(n => !n.lyric), 'lyrics must attach only to Voice 1, never double-printed on Voice 2');

    const topOnly = buildLeadSheet(duetRaw, {voiceMode: 'top', barsPerSystem: 4});
    assert.equal(topOnly.hasMultipleVoices, false);
    assert.equal(topOnly.measures[0].items.filter(it => it.kind === 'note').length, 3);

    const bottomOnly = buildLeadSheet(duetRaw, {voiceMode: 'bottom', barsPerSystem: 4});
    assert.equal(bottomOnly.measures[0].items.filter(it => it.kind === 'note').every(n => n.voice === 2), true);
    assert.equal(bottomOnly.measures[1].items.filter(it => it.kind === 'note').length, 1,
        'bottom voice mode must keep solo passages intact so no blank gaps appear');
});

test('planLeadSheetPage prevents crushed zoom and giant vertical voids across window shapes', () => {
    const sample = sampleLeadSheetForPreview({barsPerSystem: 4});

    // Regression: square-ish window (920x760) with pinned 6 bars + 200% zoom + Spacious spacing
    // must NEVER crush effectiveScale to ~64% or float rows down the middle of a blank page.
    const square200 = planLeadSheetPage(sample, {
        width: 920,
        height: 760,
        scale: 2.0,
        barsPerSystem: 6,
        spacing: 'spacious',
        showHeader: true,
        showMeasureNumbers: false,
        showChords: false,
        showLyrics: true,
        noteNames: 'off',
    });
    assert.equal(square200.effectiveScale, 2.0, 'zoom 200% must never be silently crushed');
    assert.equal(square200.reflowed, true, '6 bars at 200% in 920px must reflow down cleanly');
    assert.ok(square200.barsPerSystem >= 2 && square200.barsPerSystem <= 4, `expected 2..4 bars/row, got ${square200.barsPerSystem}`);
    assert.ok(square200.rows >= 3, `expected >= 3 rows to fill 760px height, got ${square200.rows}`);
    assert.ok(square200.topMargin <= 24, `systems must start near top below header, got topMargin=${square200.topMargin}`);
    const usedH = square200.rows * square200.systemH + (square200.rows - 1) * square200.systemGap;
    assert.ok(usedH / square200.bodyH >= 0.78, `vertical page coverage must stay high, got ${(usedH / square200.bodyH).toFixed(2)}`);

    // Regression: Spacious spacing must NEVER shrink effectiveScale when Bars/row is pinned and fits.
    const pinnedCompact = planLeadSheetPage(sample, {width: 1100, height: 700, scale: 1.2, barsPerSystem: 4, spacing: 'compact'});
    const pinnedSpacious = planLeadSheetPage(sample, {width: 1100, height: 700, scale: 1.2, barsPerSystem: 4, spacing: 'spacious'});
    assert.equal(pinnedCompact.effectiveScale, 1.2);
    assert.equal(pinnedSpacious.effectiveScale, 1.2);
    assert.equal(pinnedSpacious.barsPerSystem, 4);
    assert.equal(pinnedSpacious.reflowed, false);

    // Tall maximized window at 100% fills height past the old 6-row cap with zero bottom void.
    const tall100 = planLeadSheetPage(sample, {
        width: 1920,
        height: 1040,
        scale: 1.0,
        barsPerSystem: 0,
        spacing: 'normal',
        showHeader: true,
        showChords: false,
        showLyrics: true,
        noteNames: 'off',
    });
    assert.ok(tall100.rows >= 7, `tall 1040px window at 100% must exceed old 6-row cap, got ${tall100.rows}`);
    const tallUsed = tall100.rows * tall100.systemH + (tall100.rows - 1) * tall100.systemGap;
    assert.ok(tallUsed / tall100.bodyH >= 0.85, `tall window coverage must stay >= 85%, got ${(tallUsed / tall100.bodyH).toFixed(2)}`);
});

test('buildLeadSheet merges consecutive empty bars across hidden chords when showChords is false', () => {
    const spb = 0.5;
    const raw = {
        bpm: 120,
        meter: [4, 4],
        key: {root: 2, type: 'major'},
        beats: Array.from({length: 52}, (_, i) => i * spb),
        downbeats: Array.from({length: 13}, (_, i) => i * 4 * spb),
        notes: [
            {id: 1, start: 0, end: 1.0, pitch: 62, durBeats: 2},
            // Bars 2..10 are completely note-free (9 empty bars), then bar 11 has a note
            {id: 2, start: 40 * spb, end: 42 * spb, pitch: 66, durBeats: 2},
        ],
        // A chord change sits in bar 8 (breaking the 9-bar rest into 6 + 3 when chords are shown).
        chords: [
            {start: 0, end: 28 * spb, root: 2, quality: 'major', symbol: 'D'},
            {start: 28 * spb, end: 44 * spb, root: 7, quality: 'major', symbol: 'G'},
        ],
    };
    const withChords = buildLeadSheet(raw, {barsPerSystem: 6, showChords: true});
    const withoutChords = buildLeadSheet(raw, {barsPerSystem: 6, showChords: false});
    const multiWith = withChords.measures.filter(m => m.multiRest > 0);
    const multiWithout = withoutChords.measures.filter(m => m.multiRest > 0);
    assert.equal(multiWith.length, 1);
    assert.equal(multiWith[0].multiRest, 6, 'visible chord at bar 8 splits the rest into 6 + 3 bars');
    assert.equal(multiWithout.length, 1);
    assert.equal(multiWithout[0].multiRest, 9, 'hidden chords must not fragment a 9-bar rest into 6 + 3 single bars');
});

test('the harmony part is engraved on its own staff, in step with the melody', () => {
    const melodyNotes = sheet => sheet.measures.flatMap(m => m.items).filter(it => it.kind === 'note');
    for (const direction of ['below', 'above']) {
        const sheet = sampleLeadSheetForPreview({harmony: direction});
        assert.equal(sheet.harmonyStaff.direction, direction);
        assert.equal(sheet.harmonyError, null);
        assert.ok(['treble', 'treble-8vb'].includes(sheet.harmonyStaff.clef));
        const melody = melodyNotes(sheet);
        for (const m of sheet.measures) {
            assert.ok(m.harmonyItems.length > 0, `bar ${m.barNumber} has a harmony staff`);
            if (m.multiRest === 0) {
                const filled = m.harmonyItems.reduce((sum, it) => sum + it.beats, 0);
                assert.ok(Math.abs(filled - m.barBeats) < 1e-9, `bar ${m.barNumber}: the harmony staff fills the bar (${filled})`);
            }
            assert.ok(!m.items.some(it => String(it.noteId).startsWith('harmony:')), 'harmony notes stay off the melody staff');
        }
        for (const h of sheet.measures.flatMap(m => m.harmonyItems).filter(it => it.kind === 'note')) {
            const partner = melody.find(n => n.noteId === h.followsNoteId && n.barNumber === h.barNumber && n.beatInBar === h.beatInBar);
            assert.ok(partner, `harmony note ${h.id} sounds with a melody note`);
            assert.equal(h.beats, partner.beats);
            assert.ok(direction === 'below' ? h.midi < partner.midi : h.midi > partner.midi, `${direction}: ${h.midi} against ${partner.midi}`);
            assert.ok(Math.abs(h.midi - partner.midi) <= 12, 'within an octave of the melody');
            assert.equal(h.lyric, '');
        }
    }
    const off = sampleLeadSheetForPreview({harmony: 'off'});
    assert.equal(off.harmonyStaff, null);
    assert.ok(off.measures.every(m => m.harmonyItems.length === 0));
    assert.throws(() => sampleLeadSheetForPreview({harmony: 'both'}), /harmony "both" is not one of off, below, above/u);
});

test('a harmony part the generator cannot write is reported, and the sheet still drawn', () => {
    // One sung note at the bottom of MIDI: no part below it fits in a singable range.
    const sheet = buildLeadSheet({
        bpm: 120,
        meter: [4, 4],
        key: {root: 0, type: 'major', margin: 0.3},
        beats: Array.from({length: 16}, (_, i) => i * 0.5),
        downbeats: [0, 2, 4, 6],
        notes: [{id: 1, start: 0, end: 1.9, pitch: 24}],
    }, {harmony: 'below'});
    assert.ok(sheet, 'the melody is still engraved');
    assert.equal(sheet.harmonyStaff, null);
    assert.match(sheet.harmonyError, /\S/u);
});

test('the page planner gives each system room for the harmony staff under the lyrics', () => {
    const options = {width: 1080, height: 640, scale: 1, barsPerSystem: 4, spacing: 'normal'};
    const plain = planLeadSheetPage(sampleLeadSheetForPreview({harmony: 'off', barsPerSystem: 4}), options);
    const withHarmony = planLeadSheetPage(sampleLeadSheetForPreview({harmony: 'below', barsPerSystem: 4}), options);
    assert.equal(plain.harmonyH, 0);
    assert.ok(withHarmony.harmonyH > withHarmony.sp * 4, 'the band holds at least a staff');
    assert.ok(withHarmony.systemH >= plain.systemH + withHarmony.harmonyH - 1);
    assert.ok(withHarmony.rows < plain.rows, 'fewer systems fit a page');
});

test('the singer\'s range keeps the harmony part inside it, says so once, and counts melody notes outside it', () => {
    // The sample melody runs D4 (62) to D5 (74); a part below it may go down to D3.
    const free = sampleLeadSheetForPreview({harmony: 'below'});
    assert.equal(free.voiceRange, null);
    assert.deepEqual(free.rangeNotices, []);

    const range = {low: 60, high: 72};
    const kept = sampleLeadSheetForPreview({harmony: 'below', voiceRange: range});
    const harmonyMidis = kept.measures.flatMap(m => m.harmonyItems).filter(it => it.kind === 'note').map(it => it.midi);
    assert.ok(harmonyMidis.length, 'a part is written');
    assert.ok(harmonyMidis.every(midi => midi >= range.low && midi <= range.high), `inside C4..C5: ${harmonyMidis}`);
    assert.deepEqual(kept.rangeNotices, [{kind: 'harmony', text: 'Harmony kept within your range, C4 to C5'}]);
    assert.deepEqual({below: kept.voiceRange.below, above: kept.voiceRange.above}, {below: 0, above: 1}, 'the closing D5');

    // A range wholly above the melody leaves no room under it: no part, the
    // reason, and the sheet still drawn.
    const cramped = sampleLeadSheetForPreview({harmony: 'below', voiceRange: {low: 74, high: 84}});
    assert.equal(cramped.harmonyStaff, null);
    assert.match(cramped.harmonyError, /your range, D5 to C6, leaves no room for a part below this melody/u);
    assert.equal(cramped.harmonyRangeLimited, true);
    assert.deepEqual(cramped.rangeNotices, []);
    assert.ok(cramped.systems.length);

    // A range wider than the part's own window limits nothing.
    const roomy = sampleLeadSheetForPreview({harmony: 'below', voiceRange: {low: 40, high: 84}});
    assert.deepEqual(roomy.rangeNotices, []);
    assert.equal(roomy.harmonyRangeLimited, false);
});

test('a range notice shows on the first song it applies to, for as long as that song is shown, and never on another', () => {
    const sheet = sampleLeadSheetForPreview({harmony: 'below', voiceRange: {low: 60, high: 72}});
    const stored = {};
    const shownFor = key => stored[key] ?? '';
    const first = rangeNoticesToShow(sheet, 'songAAAAAAA', shownFor);
    assert.deepEqual(first.map(n => [n.key, n.record]), [['voice-range-notice-harmony', true]]);
    stored['voice-range-notice-harmony'] = 'songAAAAAAA';
    assert.deepEqual(rangeNoticesToShow(sheet, 'songAAAAAAA', shownFor).map(n => n.record), [false], 'still shown on its song');
    assert.deepEqual(rangeNoticesToShow(sheet, 'songBBBBBBB', shownFor), [], 'never on another song');
    assert.deepEqual(outsideRangeParts(sheet.voiceRange), ['1 note above your range']);
    assert.deepEqual(outsideRangeParts(null), []);
});

// Codex audit 240: the planner reserved the 90th percentile of the bars'
// reach above the staff (capped at 7 steps) while the painter draws each
// system to its own notes, so a system with one high bar ran into the next.
test('rows reserve the reach of the song\'s highest bar, not a percentile of the bars', () => {
    const beats = Array.from({length: 81}, (_, i) => i * 0.5);
    const downbeats = beats.filter((_, i) => i % 4 === 0);
    // Twenty bars on the staff (E4 to C5), one with a run up to F6 (the
    // producer folds a lone far note by an octave; a run keeps its height).
    const notes = downbeats.slice(0, 20).flatMap((t, i) => (i === 13
        ? [84, 86, 88, 89].map((pitch, k) => ({start: t + k * 0.5, end: t + k * 0.5 + 0.4, pitch}))
        : [{start: t, end: t + 1.5, pitch: 64 + (i % 9)}]));
    const sheet = buildLeadSheet({bpm: 120, meter: [4, 4], key: {root: 0, type: 'major'}, beats, downbeats, notes}, {barsPerSystem: 4});
    const highBar = Math.max(...sheet.measures.map(m => m.maxStep));
    const plan = planLeadSheetPage(sheet, {width: 1040, height: 760, scale: 1});
    const sp = 8.4 * plan.effectiveScale;
    const reach = (highBar - 38) * sp * 0.52 + sp * 1.45; // the painter's room above the staff (F5 is step 38)
    assert.ok(highBar - 38 > 7, `the high bar reaches past the old cap: ${highBar - 38} steps`);
    assert.ok(plan.aboveExcursion >= reach - 0.01, `room above ${plan.aboveExcursion.toFixed(1)} for a reach of ${reach.toFixed(1)}`);
});

// Codex audit 240: every piece of a tied harmony note lit up at once (both
// painters matched the melody note it follows, on any system).
test('only the sounding piece of a tied harmony note is active', () => {
    const beats = Array.from({length: 33}, (_, i) => i * 0.5);
    const downbeats = beats.filter((_, i) => i % 4 === 0);
    // A held A4 across the first bar line: tied in the melody and in the part.
    const notes = [{start: 0, end: 1, pitch: 67}, {start: 1, end: 3, pitch: 69}, {start: 3, end: 4, pitch: 67}];
    const sheet = buildLeadSheet({bpm: 120, meter: [4, 4], key: {root: 0, type: 'major'}, beats, downbeats, notes,
        chords: [{start: 0, end: 4, root: 0, quality: 'major', symbol: 'C'}]}, {barsPerSystem: 4, harmony: 'below'});
    const pieces = sheet.measures.flatMap(m => m.harmonyItems).filter(it => it.kind === 'note' && it.followsNoteId === '2');
    assert.equal(pieces.length, 2, 'the part note is tied over the bar line');
    for (const piece of pieces) {
        const pos = findActiveLeadSheetPosition(sheet, (piece.start + piece.end) / 2);
        assert.equal(pos.activeHarmonyItemId, piece.id);
    }
    assert.equal(findActiveLeadSheetPosition(sheet, 60).activeHarmonyItemId, null, 'after the song');
});
