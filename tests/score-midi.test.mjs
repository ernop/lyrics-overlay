import assert from 'node:assert/strict';
import test from 'node:test';

import {sampleLeadSheetForPreview} from '../shared/lead-sheet-engraver.js';
import {
    buildMidiPlaybackPlan, encodeLeadSheetMidi, midiPlaybackPlanSignature,
    parseChordSymbolToMidi, schedulePlaybackSpan, scorePayloadSignature,
} from '../shared/score-midi.js';

function readU32(bytes, offset) {
    return ((bytes[offset] << 24) >>> 0)
        | (bytes[offset + 1] << 16)
        | (bytes[offset + 2] << 8)
        | bytes[offset + 3];
}

/** Each track's name and its notes as {pitch, on, off} in ticks (note-on with velocity 0 ends a note too). */
function decodeTracks(bytes) {
    const tracks = [];
    let pos = 14;
    while (pos < bytes.length) {
        const end = pos + 8 + readU32(bytes, pos + 4);
        let p = pos + 8;
        let tick = 0;
        let status = 0;
        const track = {name: null, notes: []};
        const sounding = new Map();
        const varlen = () => {
            let value = 0;
            let byte;
            do {
                byte = bytes[p++];
                value = (value << 7) | (byte & 0x7f);
            } while (byte & 0x80);
            return value;
        };
        while (p < end) {
            tick += varlen();
            if (bytes[p] & 0x80)
                status = bytes[p++];
            if (status === 0xff) {
                const type = bytes[p++];
                const length = varlen();
                if (type === 0x03)
                    track.name = new TextDecoder('latin1').decode(bytes.slice(p, p + length));
                p += length;
                continue;
            }
            const kind = status & 0xf0;
            const key = bytes[p++];
            const velocity = kind === 0xc0 || kind === 0xd0 ? null : bytes[p++];
            if (kind === 0x90 && velocity > 0) {
                sounding.set(key, tick);
            } else if (kind === 0x80 || (kind === 0x90 && velocity === 0)) {
                track.notes.push({pitch: key, on: sounding.get(key), off: tick});
                sounding.delete(key);
            }
        }
        tracks.push(track);
        pos = end;
    }
    return tracks;
}

function readU16(bytes, offset) {
    return (bytes[offset] << 8) | bytes[offset + 1];
}

test('parseChordSymbolToMidi spells major, minor, seventh, and slash chords accurately', () => {
    const gMaj = parseChordSymbolToMidi('G');
    assert.deepEqual(gMaj.map(m => m % 12), [7, 11, 2]);

    const eMin7 = parseChordSymbolToMidi('Em7');
    assert.deepEqual(eMin7.map(m => m % 12), [4, 7, 11, 2]);

    const d7SlashFSharp = parseChordSymbolToMidi('D7/F#');
    assert.equal(d7SlashFSharp[0] % 12, 6); // F# bass note first
    assert.ok(d7SlashFSharp.includes(50));  // D3 chord root present

    assert.deepEqual(parseChordSymbolToMidi('N'), []);
    assert.deepEqual(parseChordSymbolToMidi(''), []);
});

test('buildMidiPlaybackPlan produces monotonic melody, chord, and beat events', () => {
    const sheet = sampleLeadSheetForPreview({barsPerSystem: 4});
    const plan = buildMidiPlaybackPlan(sheet);
    assert.equal(plan.bpm, sheet.bpm);
    assert.ok(plan.melody.length >= 6);
    assert.ok(plan.chords.length >= 3);
    assert.ok(plan.beats.length >= 8);
    assert.ok(plan.duration > 1);
    for (let i = 1; i < plan.melody.length; i++)
        assert.ok(plan.melody[i].start >= plan.melody[i - 1].start - 1e-6);
    assert.ok(plan.melody.some(n => Boolean(n.lyric)));
});

test('encodeLeadSheetMidi emits valid Standard MIDI File format 1 with meta, melody, and chord tracks', () => {
    const sheet = sampleLeadSheetForPreview({barsPerSystem: 4});
    const bytes = encodeLeadSheetMidi(sheet, {title: 'Amazing Grace'});
    assert.ok(bytes instanceof Uint8Array);
    assert.ok(bytes.length > 80);

    // MThd header chunk
    const headerMagic = String.fromCharCode(...bytes.slice(0, 4));
    assert.equal(headerMagic, 'MThd');
    assert.equal(readU32(bytes, 4), 6);
    assert.equal(readU16(bytes, 8), 1);  // Format 1 (multi-track)
    const numTracks = readU16(bytes, 10);
    assert.equal(numTracks, 3);          // Meta + Melody + Chords
    const ppq = readU16(bytes, 12);
    assert.equal(ppq, 480);

    // Walk every MTrk chunk and ensure exact byte length + End-of-Track (FF 2F 00)
    let pos = 14;
    let foundTempo = false;
    let foundTimeSig = false;
    let foundKeySig = false;
    let foundLyric = false;
    let noteOnCount = 0;

    for (let t = 0; t < numTracks; t++) {
        assert.equal(String.fromCharCode(...bytes.slice(pos, pos + 4)), 'MTrk');
        const len = readU32(bytes, pos + 4);
        const start = pos + 8;
        const end = start + len;
        assert.ok(end <= bytes.length, `track ${t} overflows buffer`);
        // End-of-track marker must sit at the tail of each track
        assert.deepEqual([...bytes.slice(end - 3, end)], [0xff, 0x2f, 0x00]);
        for (let i = start; i < end - 2; i++) {
            if (bytes[i] === 0xff && bytes[i + 1] === 0x51 && bytes[i + 2] === 0x03)
                foundTempo = true;
            if (bytes[i] === 0xff && bytes[i + 1] === 0x58 && bytes[i + 2] === 0x04)
                foundTimeSig = true;
            if (bytes[i] === 0xff && bytes[i + 1] === 0x59 && bytes[i + 2] === 0x02)
                foundKeySig = true;
            if (bytes[i] === 0xff && bytes[i + 1] === 0x05)
                foundLyric = true;
            if ((bytes[i] & 0xf0) === 0x90 && bytes[i + 2] > 0)
                noteOnCount++;
        }
        pos = end;
    }
    assert.equal(pos, bytes.length);
    assert.equal(foundTempo, true);
    assert.equal(foundTimeSig, true);
    assert.equal(foundKeySig, true);
    assert.equal(foundLyric, true);
    assert.ok(noteOnCount >= 10);
});

test('encodeLeadSheetMidi emits separate Voice 1 (ch 0), Voice 2 (ch 1), and Chords (ch 2) tracks for polyphonic duets', async () => {
    const {buildLeadSheet} = await import('../shared/lead-sheet-engraver.js');
    const duet = buildLeadSheet({
        version: 2,
        videoId: 'testvideo01',
        duration: 4,
        bpm: 120,
        meter: [4, 4],
        key: {root: 7, type: 'major'},
        beats: [0, 0.5, 1.0, 1.5, 2.0],
        downbeats: [0, 2.0],
        words: [],
        chords: [{start: 0, end: 2.0, root: 7, quality: 'major', symbol: 'G'}],
        notes: [
            {id: 1, start: 0.0, end: 0.9, pitch: 71.0, durBeats: 2.0, voice: 1},
            {id: 2, start: 0.0, end: 0.9, pitch: 67.0, durBeats: 2.0, voice: 2},
            {id: 3, start: 1.0, end: 1.9, pitch: 74.0, durBeats: 2.0, voice: 1},
            {id: 4, start: 1.0, end: 1.9, pitch: 69.0, durBeats: 2.0, voice: 2},
        ],
    }, {lyricLines: [], scaleSnap: 'soft', voiceMode: 'both'});
    const plan = buildMidiPlaybackPlan(duet);
    assert.equal(plan.hasMultipleVoices, true);
    assert.equal(plan.melody.filter(n => n.voice === 1).length, 2);
    assert.equal(plan.melody.filter(n => n.voice === 2).length, 2);

    const bytes = encodeLeadSheetMidi(duet, {title: 'Duet Test'});
    assert.equal(readU16(bytes, 10), 4, 'duet with chords must emit 4 tracks (Meta + Voice 1 + Voice 2 + Chords)');
});

test('a 12/8 sheet plays in quarters per minute and clicks once per dotted quarter', async () => {
    const {buildLeadSheet} = await import('../shared/lead-sheet-engraver.js');
    // Tracker beats every 0.5 s (120 a minute), bars of four, eighth triplets: written 12/8.
    const spb = 0.5;
    const beats = Array.from({length: 17}, (_, i) => i * spb);
    const sheet = buildLeadSheet({
        version: 2,
        videoId: 'testvideo01',
        duration: 8,
        bpm: 120,
        meter: [4, 4],
        key: {root: 0, type: 'major'},
        beats,
        downbeats: beats.filter((_, i) => i % 4 === 0),
        words: [],
        chords: [],
        notes: [0, 1 / 3, 2 / 3, 1, 4 / 3, 5 / 3, 2, 4].map((b, i) => ({id: i + 1, start: b * spb, end: b * spb + 0.15, pitch: 64})),
    }, {lyricLines: [], scaleSnap: 'soft'});
    assert.deepEqual(sheet.meter, [12, 8]);
    const plan = buildMidiPlaybackPlan(sheet);
    assert.equal(plan.bpm, 180);
    const bar1 = plan.beats.filter(b => b.barNumber === 1);
    assert.deepEqual(bar1.map(b => [b.time, b.downbeat]), [[0, true], [0.5, false], [1, false], [1.5, false]]);

    // Tempo meta: 60e6 / 180 us per quarter; time signature 12/8 clicking every 36 MIDI clocks.
    const bytes = encodeLeadSheetMidi(sheet, {title: 'Compound'});
    const at = (marker) => {
        for (let i = 0; i < bytes.length - marker.length; i++)
            if (marker.every((v, k) => bytes[i + k] === v))
                return i + marker.length;
        throw new Error(`no ${marker}`);
    };
    const tempo = at([0xff, 0x51, 0x03]);
    assert.equal((bytes[tempo] << 16) | (bytes[tempo + 1] << 8) | bytes[tempo + 2], Math.round(60e6 / 180));
    const timeSig = at([0xff, 0x58, 0x04]);
    assert.deepEqual([...bytes.slice(timeSig, timeSig + 4)], [12, 3, 36, 8]);
});

test('schedulePlaybackSpan clips resumed notes and chords across all playback speeds and interleaved voices', async () => {
    const {buildLeadSheet} = await import('../shared/lead-sheet-engraver.js');

    // Supported UI playback speeds: 0.5x, 0.75x, 1.0x, 1.25x.
    for (const speed of [0.5, 0.75, 1.0, 1.25]) {
        // Future note [2.0, 3.0] from 1.0 -> starts at +(1.0 / speed), duration 1.0 / speed.
        const future = schedulePlaybackSpan(2.0, 3.0, {startSongTime: 1.0, startCtxTime: 10.05, speed, minDuration: 0.05});
        assert.ok(future);
        assert.ok(Math.abs(future.when - (10.05 + 1.0 / speed)) < 1e-9);
        assert.ok(Math.abs(future.duration - (1.0 / speed)) < 1e-9);

        // Mid-note restart: sustained note [1.0, 3.0] resumed at 2.2 -> remaining 0.8 / speed, never full 2.0 / speed.
        const resumedNote = schedulePlaybackSpan(1.0, 3.0, {startSongTime: 2.2, startCtxTime: 10.05, speed, minDuration: 0.05});
        assert.ok(resumedNote);
        assert.equal(resumedNote.when, 10.05);
        assert.ok(Math.abs(resumedNote.duration - (0.8 / speed)) < 1e-9);

        // Mid-chord restart with 0.06s left must NOT inflate to the 0.15s full-chord minimum.
        const resumedChord = schedulePlaybackSpan(1.0, 3.0, {startSongTime: 2.94, startCtxTime: 10.05, speed, minDuration: 0.15});
        assert.ok(resumedChord);
        assert.equal(resumedChord.when, 10.05);
        assert.ok(Math.abs(resumedChord.duration - (0.06 / speed)) < 1e-9);
        assert.ok(resumedChord.duration < 0.15);
    }

    // Already-finished span and sub-20ms tail are skipped rather than re-attacked.
    assert.equal(schedulePlaybackSpan(0.0, 0.5, {startSongTime: 1.2, startCtxTime: 10.05, speed: 1.0}), null);
    assert.equal(schedulePlaybackSpan(0.0, 1.215, {startSongTime: 1.2, startCtxTime: 10.05, speed: 1.0}), null);
    // At 1.25x, 0.022s song time is 0.0176s wall time (<20ms minResumeDuration) and must be skipped.
    assert.equal(schedulePlaybackSpan(0.0, 1.222, {startSongTime: 1.2, startCtxTime: 10.05, speed: 1.25}), null);

    // Interleaved-voice scheduling on a real playback plan:
    // Voice 1 holds [0.0, 2.0] while Voice 2 has an already-finished note [0.0, 0.5],
    // a mid-note resumed span [0.5, 1.5], and a future note [1.5, 2.0].
    const plan = buildMidiPlaybackPlan(buildLeadSheet({
        version: 2,
        videoId: 'interleaved1',
        duration: 4,
        bpm: 120,
        meter: [4, 4],
        key: {root: 0, type: 'major'},
        beats: [0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5],
        downbeats: [0, 2.0],
        words: [],
        chords: [],
        notes: [
            {id: 1, start: 0.0, end: 1.98, pitch: 72, durBeats: 4.0, voice: 1},
            {id: 2, start: 0.0, end: 0.48, pitch: 60, durBeats: 1.0, voice: 2},
            {id: 3, start: 0.5, end: 1.48, pitch: 64, durBeats: 2.0, voice: 2},
            {id: 4, start: 1.5, end: 1.98, pitch: 67, durBeats: 1.0, voice: 2},
        ],
        edits: {},
    }, {lyricLines: [], scaleSnap: 'soft', voiceMode: 'both', barsPerSystem: 4}));

    // Verify Voice 1 [0, 2] precedes finished Voice 2 [0, 0.5] so findIndex starts at 0.
    const startSec = 1.0;
    const startIdx = plan.melody.findIndex(n => n.end > startSec + 0.01);
    assert.equal(startIdx, 0);
    assert.equal(plan.melody[0].voice, 1);
    assert.equal(plan.melody[1].voice, 2);
    assert.ok(plan.melody[1].end < startSec);

    for (const speed of [0.5, 0.75, 1.0, 1.25]) {
        const fired = [];
        for (let i = startIdx; i < plan.melody.length; i++) {
            const n = plan.melody[i];
            const span = schedulePlaybackSpan(n.start, n.end, {
                startSongTime: startSec,
                startCtxTime: 10.05,
                speed,
                minDuration: 0.05,
            });
            if (span)
                fired.push({voice: n.voice, midi: n.midi, when: span.when, duration: span.duration, end: n.end, start: n.start});
        }
        // Finished Voice 2 note (midi 60) must be skipped; remaining 3 spans scheduled accurately.
        assert.deepEqual(fired.map(f => [f.voice, f.midi]), [[1, 72], [2, 64], [2, 67]]);
        assert.equal(fired[0].when, 10.05);
        assert.ok(Math.abs(fired[0].duration - (fired[0].end - startSec) / speed) < 1e-9);
        assert.equal(fired[1].when, 10.05);
        assert.ok(Math.abs(fired[1].duration - (fired[1].end - startSec) / speed) < 1e-9);
        assert.ok(Math.abs(fired[2].when - (10.05 + (fired[2].start - startSec) / speed)) < 1e-9);
        assert.ok(Math.abs(fired[2].duration - (fired[2].end - fired[2].start) / speed) < 1e-9);
    }
});

test('scorePayloadSignature and midiPlaybackPlanSignature detect duration-only and content replacements with unchanged timestamps', async () => {
    const {buildLeadSheet} = await import('../shared/lead-sheet-engraver.js');
    const makeRecord = (pitch, chordRoot = 0, noteEnd = 0.9, duration = 4, words = []) => ({
        version: 2,
        videoId: 'samevideo01',
        at: 1700000000000,
        editedAt: null,
        wordsAt: 1700000000000,
        duration,
        bpm: 120,
        meter: [4, 4],
        key: {root: 0, type: 'major'},
        beats: [0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0, 3.5, 4.0, 4.5, 5.0, 5.5, 6.0, 6.5, 7.0, 7.5],
        downbeats: [0, 2.0, 4.0, 6.0],
        words,
        chords: [{start: 0, end: 2.0, root: chordRoot, quality: 'major', symbol: ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'][chordRoot]}],
        notes: [
            {id: 1, start: 0.0, end: noteEnd, pitch, durBeats: 2.0, voice: 1},
            {id: 2, start: 0.0, end: 0.9, pitch: 60, durBeats: 2.0, voice: 2},
        ],
        edits: {},
    });

    const baseRec = makeRecord(64);
    const basePayloadSig = scorePayloadSignature(baseRec);
    assert.equal(scorePayloadSignature({...baseRec}), basePayloadSig);
    assert.equal(scorePayloadSignature(null), 'null');
    // A version-only correction (an older extractor's record re-saved) redraws too.
    assert.notEqual(scorePayloadSignature({...baseRec, version: 1}), basePayloadSig);

    // Duration-only replacement with identical videoId, at, editedAt, wordsAt, notes, chords, beats, downbeats, and edits.
    const longerRec = makeRecord(64, 0, 0.9, 10);
    assert.notEqual(scorePayloadSignature(longerRec), basePayloadSig);

    // Words-only replacement (can split held notes) is also detected even with unchanged timestamps.
    const withWordsRec = makeRecord(64, 0, 0.9, 4, [{word: 'hi', start: 0.4, end: 0.6}]);
    assert.notEqual(scorePayloadSignature(withWordsRec), basePayloadSig);

    // End-to-end duration-only replacement changes both scorePayloadSignature and midiPlaybackPlanSignature
    // when the extended duration brings a trailing heard lyric word into the final line's window.
    const lyricLines = [{time: 0, text: 'alpha omega'}];
    const sharedWords = [{word: 'alpha', start: 0.1, end: 0.3}, {word: 'omega', start: 6.5, end: 6.8}];
    const shortDurRec = makeRecord(64, 0, 0.9, 4, sharedWords);
    const longDurRec = makeRecord(64, 0, 0.9, 8, sharedWords);
    assert.notEqual(scorePayloadSignature(longDurRec), scorePayloadSignature(shortDurRec));
    const shortPlan = buildMidiPlaybackPlan(buildLeadSheet(shortDurRec, {lyricLines, scaleSnap: 'soft', voiceMode: 'both', barsPerSystem: 4}));
    const longPlan = buildMidiPlaybackPlan(buildLeadSheet(longDurRec, {lyricLines, scaleSnap: 'soft', voiceMode: 'both', barsPerSystem: 4}));
    assert.ok(longPlan.duration > shortPlan.duration);
    assert.notEqual(midiPlaybackPlanSignature(longPlan), midiPlaybackPlanSignature(shortPlan));

    const basePlan = buildMidiPlaybackPlan(buildLeadSheet(baseRec, {lyricLines: [], scaleSnap: 'soft', voiceMode: 'both', barsPerSystem: 4}));
    const baseSig = midiPlaybackPlanSignature(basePlan);

    // Visual-only change (barsPerSystem) keeps the exact same audio signature.
    const reflowPlan = buildMidiPlaybackPlan(buildLeadSheet(baseRec, {lyricLines: [], scaleSnap: 'soft', voiceMode: 'both', barsPerSystem: 2}));
    assert.equal(midiPlaybackPlanSignature(reflowPlan), baseSig);

    // Replacing a pitch, timing, chord, or voice mode changes the signature even with identical song ID, note count, edits, and no editedAt.
    const diffPitch = buildMidiPlaybackPlan(buildLeadSheet(makeRecord(67), {lyricLines: [], scaleSnap: 'soft', voiceMode: 'both', barsPerSystem: 4}));
    assert.notEqual(midiPlaybackPlanSignature(diffPitch), baseSig);

    const diffTiming = buildMidiPlaybackPlan(buildLeadSheet(makeRecord(64, 0, 0.45), {lyricLines: [], scaleSnap: 'soft', voiceMode: 'both', barsPerSystem: 4}));
    assert.notEqual(midiPlaybackPlanSignature(diffTiming), baseSig);

    const diffChord = buildMidiPlaybackPlan(buildLeadSheet(makeRecord(64, 7), {lyricLines: [], scaleSnap: 'soft', voiceMode: 'both', barsPerSystem: 4}));
    assert.notEqual(midiPlaybackPlanSignature(diffChord), baseSig);

    const topOnly = buildMidiPlaybackPlan(buildLeadSheet(baseRec, {lyricLines: [], scaleSnap: 'soft', voiceMode: 'top', barsPerSystem: 4}));
    assert.notEqual(midiPlaybackPlanSignature(topOnly), baseSig);

    assert.equal(midiPlaybackPlanSignature(null), 'null');
});

test('the harmony practice part plays from its staff and is its own MIDI track', () => {
    const sheet = sampleLeadSheetForPreview({harmony: 'below'});
    const plan = buildMidiPlaybackPlan(sheet);
    const staffNotes = sheet.measures.flatMap(m => m.harmonyItems).filter(it => it.kind === 'note' && !it.tieFromPrev);
    assert.equal(plan.harmony.length, staffNotes.length);
    for (const n of plan.harmony) {
        const melody = plan.melody.find(m => m.noteId === n.followsNoteId && Math.abs(m.start - n.start) < 1e-9);
        assert.ok(melody && n.midi < melody.midi, 'each harmony note sounds below the melody note it follows');
    }
    const offPlan = buildMidiPlaybackPlan(sampleLeadSheetForPreview({harmony: 'off'}));
    assert.deepEqual(offPlan.harmony, []);
    assert.notEqual(midiPlaybackPlanSignature(plan), midiPlaybackPlanSignature(offPlan), 'the harmony part changes what plays');

    const text = bytes => new TextDecoder('latin1').decode(bytes);
    const withPart = text(encodeLeadSheetMidi(sheet, {title: 'Sample'}));
    const without = text(encodeLeadSheetMidi(sampleLeadSheetForPreview({harmony: 'off'}), {title: 'Sample'}));
    assert.equal(withPart.match(/MTrk/gu).length, without.match(/MTrk/gu).length + 1);
    assert.ok(withPart.includes('Harmony') && !without.includes('Harmony'));
});

// Codex audit 240: the track's presence was checked, not when its notes
// sound. Each part note starts and ends on the ticks of the melody note it
// follows, at the pitch the plan gives it.
test('the harmony track sounds each part note with the melody note it follows', () => {
    const sheet = sampleLeadSheetForPreview({harmony: 'below'});
    const plan = buildMidiPlaybackPlan(sheet);
    const tracks = decodeTracks(encodeLeadSheetMidi(sheet, {title: 'Sample'}));
    const melody = tracks.find(track => track.name === 'Melody').notes;
    const harmony = tracks.find(track => track.name === 'Harmony').notes;
    assert.equal(harmony.length, plan.harmony.length);
    assert.deepEqual(harmony.map(note => note.pitch), plan.harmony.map(note => note.midi));
    harmony.forEach((note, i) => {
        const followed = melody.find(m => m.on === note.on);
        assert.ok(followed, `part note ${i} starts with a melody note (tick ${note.on})`);
        assert.equal(note.off, followed.off, `part note ${i} ends with it`);
        assert.ok(note.pitch < followed.pitch, `part note ${i} sounds below it`);
    });
});
