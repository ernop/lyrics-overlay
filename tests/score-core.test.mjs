import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {LyricsCore, staleWordsReason} from '../service/core.js';

const TOPIC = `Provided to YouTube by Label

Amazing Grace · Singer

Hymns

℗ 1999 Label`;

const LRC = [
    '[00:10.00] Amazing grace, how sweet the sound',
    '[00:16.00] That saved a wretch like me',
].join('\n');

const SAMPLE_SCORE = {
    ok: true,
    version: 2,
    keptLeadVocal: true,
    bpm: 72,
    meter: [3, 4],
    beats: [10.0, 10.833, 11.667, 12.5, 13.333, 14.167, 15.0, 15.833, 16.667],
    downbeats: [10.833, 13.333, 15.833],
    key: {root: 7, type: 'major', confidence: 0.91},
    tuningCents: 0,
    medianMidi: 67,
    chords: [
        {bar: 1, beatInBar: 0, start: 10.833, end: 13.333, symbol: 'G'},
        {bar: 2, beatInBar: 0, start: 13.333, end: 15.833, symbol: 'C'},
    ],
    words: [
        {word: 'Amazing', start: 10.0, end: 11.6},
        {word: 'grace,', start: 11.6, end: 13.2},
        {word: 'how', start: 13.3, end: 14.1},
        {word: 'sweet', start: 14.1, end: 14.9},
        {word: 'the', start: 14.9, end: 15.4},
        {word: 'sound', start: 15.4, end: 16.0},
    ],
    notes: [
        {id: 1, start: 10.0, end: 10.8, pitch: 62.0, durBeats: 1.0},
        {id: 2, start: 10.8, end: 12.4, pitch: 67.0, durBeats: 2.0},
        {id: 3, start: 12.4, end: 12.8, pitch: 71.0, durBeats: 0.5},
        {id: 4, start: 12.8, end: 13.2, pitch: 67.0, durBeats: 0.5},
        {id: 5, start: 13.3, end: 14.9, pitch: 71.0, durBeats: 2.0},
        {id: 6, start: 14.9, end: 15.4, pitch: 69.0, durBeats: 1.0},
        {id: 7, start: 15.4, end: 16.0, pitch: 67.0, durBeats: 1.0},
    ],
};

function makeHarness({generateScore, retimeWords, scoreEnabled = false, onSearch = null, lrclib = null, searchYoutube, budgetWindows, maxScoreDurationSeconds} = {}) {
    let now = 1_700_000_000_000;
    // vocals: the kept lead-vocal files present, as `${videoId}.${run}`
    // failSaves: how many coming saveScore calls fail
    const saved = {videos: new Map(), searches: new Map(), scores: new Map(), vocals: new Set(), failSaves: 0, budget: null};
    const states = [];
    const lines = [];
    const scores = [];
    const store = {
        loadVideo: id => (saved.videos.has(id) ? structuredClone(saved.videos.get(id)) : null),
        saveVideo: rec => saved.videos.set(rec.videoId, structuredClone(rec)),
        loadSearch: key => saved.searches.get(key) ?? null,
        saveSearch: (key, entry) => saved.searches.set(key, entry),
        loadBudget: () => saved.budget,
        saveBudget: state => { saved.budget = state; },
        loadScore: id => (saved.scores.has(id) ? structuredClone(saved.scores.get(id)) : null),
        saveScore: rec => {
            if (saved.failSaves) {
                saved.failSaves--;
                throw new Error('No space left on device');
            }
            saved.scores.set(rec.videoId, structuredClone(rec));
        },
        leadVocalPath: (id, run) => `/state/vocals/${id}.${run}.flac`,
        leadVocalVideoIds: () => [...new Set([...saved.vocals].map(file => file.split('.')[0]))].sort(),
        pruneLeadVocals: (id, keep) => {
            for (const file of [...saved.vocals]) {
                if (file.startsWith(`${id}.`) && file !== `${id}.${keep}`)
                    saved.vocals.delete(file);
            }
        },
        listScoreIds: () => [...saved.scores.keys()].sort(),
    };
    let nextHandle = 1;
    const pending = [];
    const timers = {
        set(callback, delayMs) {
            const handle = nextHandle++;
            pending.push({handle, at: now + delayMs, callback});
            return handle;
        },
        clear(handle) {
            const idx = pending.findIndex(t => t.handle === handle);
            if (idx >= 0) pending.splice(idx, 1);
        },
    };
    const core = new LyricsCore({
        store,
        search: async candidate => {
            onSearch?.(candidate);
            if (lrclib)
                return lrclib(candidate);
            return [{
                id: 1, trackName: 'Amazing Grace', artistName: 'Singer', albumName: 'Hymns',
                duration: 200, instrumental: false, plainLyrics: 'Amazing grace', syncedLyrics: LRC,
            }];
        },
        clock: {now: () => now},
        timers,
        emit: {
            state: s => states.push(s),
            presence: () => {},
            videoUpdated: () => {},
            line: l => lines.push(l),
            score: sc => scores.push(sc),
        },
        log: () => {},
        generateScore,
        retimeWords,
        scoreEnabled,
        searchYoutube,
        budgetWindows,
        maxScoreDurationSeconds,
    });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const report = (mediaTime, playing = true, videoId = 'grace001') => core.report(1, {
        sampledAt: now,
        heartbeatMs: playing ? 5000 : null,
        metadata: {
            host: 'www.youtube.com',
            videoId,
            title: 'Amazing Grace',
            author: 'Singer - Topic',
            lengthSeconds: 200,
            category: 'Music',
            musicVideoType: '',
            description: TOPIC,
            musicCards: [],
            mediaSession: null,
            ytmByline: '',
        },
        media: {
            videoId,
            currentTime: mediaTime,
            duration: 200,
            paused: !playing,
            ended: false,
            stalled: false,
            playbackRate: 1,
            muted: false,
            volume: 1,
            adShowing: false,
        },
    });
    return {core, saved, states, lines, scores, flush, report, advance: ms => { now += ms; }};
}

test('scoreEnabled=false leaves LineChanged pure and does not auto-extract', async () => {
    let calls = 0;
    const h = makeHarness({
        scoreEnabled: false,
        generateScore: () => {
            calls++;
            return {promise: Promise.resolve(structuredClone(SAMPLE_SCORE)), cancel: () => {}};
        },
    });
    h.report(10.5, true);
    await h.flush();
    await h.flush();

    assert.equal(calls, 0);
    const line = h.core.line();
    assert.deepEqual(Object.keys(line).sort(), ['key', 'text']);
    assert.equal(line.text, 'Amazing grace, how sweet the sound');
});

test('the extractor gets the synced reference lines on the video clock, so it can align their words', async () => {
    const calls = [];
    const h = makeHarness({
        scoreEnabled: false,
        generateScore: args => {
            calls.push(args);
            return {promise: Promise.resolve(structuredClone(SAMPLE_SCORE)), cancel: () => {}};
        },
    });
    h.report(10.5, true);
    await h.flush();
    await h.flush();
    // Too slow: lines show earlier, so the lyric clock runs ahead of the video by the offset.
    assert.equal(h.core.command({op: 'tooSlow'}).ok, true);
    const offset = h.saved.videos.get('grace001').offsetSeconds;
    assert.ok(offset > 0);
    h.core.command({op: 'generateScore', force: true});
    await h.flush();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].plainLyrics, 'Amazing grace');
    assert.deepEqual(calls[0].lyricLines, [
        {time: Math.round((10 - offset) * 1000) / 1000, text: 'Amazing grace, how sweet the sound'},
        {time: Math.round((16 - offset) * 1000) / 1000, text: 'That saved a wretch like me'},
    ]);
});

// Words are aligned to the lyrics at extraction; choosing other lyrics or
// moving them leaves those times behind (docs/product.md, "Words are
// re-timed to the lyrics on screen").
test('a score keeps what its words were aligned to, says when the lyrics moved, and re-times them from the kept vocal', async () => {
    const heardWords = [{word: 'Amazing', start: 10.1, end: 11.5}, {word: 'grace', start: 11.6, end: 13.0}];
    const extractions = [];
    const retimes = [];
    const h = makeHarness({
        scoreEnabled: false,
        generateScore: args => {
            extractions.push(args);
            return {promise: Promise.resolve({...structuredClone(SAMPLE_SCORE), heardWords}), cancel: () => {}};
        },
        retimeWords: args => {
            let resolve;
            retimes.push({args, resolve: result => resolve(result)});
            return {promise: new Promise(r => { resolve = r; }), cancel: () => {}};
        },
    });
    h.report(10.5, true);
    await h.flush();
    await h.flush();
    h.core.command({op: 'generateScore', force: true});
    await h.flush();
    assert.match(extractions[0].leadVocalPath, /^\/state\/vocals\/grace001\.\d+\.flac$/u, 'the run keeps its own lead vocal');
    const stored = h.saved.scores.get('grace001');
    assert.equal(extractions[0].leadVocalPath, `/state/vocals/grace001.${stored.leadVocalRun}.flac`, 'the score names that run');
    assert.deepEqual(stored.alignedLines, extractions[0].lyricLines);
    assert.deepEqual(stored.heardWords, heardWords);
    const timing = () => h.core.state().score.wordTiming;
    assert.deepEqual(timing(), {state: 'current', reason: '', error: ''});
    const drawn = h.core.scorePayload().score;
    assert.ok(drawn.words.length && !('heardWords' in drawn) && !('alignedLines' in drawn), 'the views get the words, not the re-timing inputs');

    // One nudge (0.5 s) stays inside the aligner's 1 s margin; two do not.
    h.core.command({op: 'tooSlow'});
    assert.equal(timing().state, 'current');
    h.core.command({op: 'tooSlow'});
    assert.deepEqual(timing(), {state: 'stale', reason: 'The lyrics moved 1.0 s since the words were timed.', error: ''});
    assert.equal(h.core.scorePayload().wordTiming.state, 'stale');

    assert.deepEqual(h.core.command({op: 'retimeWords'}), {ok: true});
    assert.equal(timing().state, 'retiming');
    assert.deepEqual(retimes[0].args.lyricLines, [
        {time: 9, text: 'Amazing grace, how sweet the sound'},
        {time: 15, text: 'That saved a wretch like me'},
    ]);
    assert.deepEqual([retimes[0].args.leadVocalPath, retimes[0].args.heardWords], [extractions[0].leadVocalPath, heardWords]);
    assert.equal(retimes[0].args.language, h.saved.scores.get('grace001').language, 'the language Whisper heard picks how Han is read');
    assert.equal(typeof retimes[0].args.language, 'string');
    assert.deepEqual(h.core.command({op: 'retimeWords'}), {ok: true}, 'a second press while it runs changes nothing');
    assert.equal(retimes.length, 1);
    const retimed = [{word: 'Amazing', start: 9.4, end: 10.9}];
    retimes[0].resolve({ok: true, words: retimed, lyricAlignment: {lines: 2, aligned: 2, unaligned: {}}});
    await h.flush();
    assert.deepEqual(h.saved.scores.get('grace001').words, retimed);
    assert.deepEqual(h.saved.scores.get('grace001').alignedLines, retimes[0].args.lyricLines);
    assert.equal(timing().state, 'current');

    // A failed re-timing stays visible with its reason until the next try.
    h.core.command({op: 'tooFast'});
    h.core.command({op: 'tooFast'});
    h.core.command({op: 'retimeWords'});
    retimes[1].resolve({ok: false, error: 'the kept lead vocal is missing; extract the melody again'});
    await h.flush();
    assert.deepEqual(timing(), {
        state: 'stale',
        reason: 'The lyrics moved 1.0 s since the words were timed.',
        error: 'the kept lead vocal is missing; extract the melody again',
    });
    assert.deepEqual(h.saved.scores.get('grace001').words, retimed, 'a failed re-timing keeps the words it had');
});

test('re-timing to lyrics without timing takes the transcript, and is refused where it cannot run', async () => {
    const heardWords = [{word: 'Amazing', start: 10.1, end: 11.5}];
    let retimerCalls = 0;
    let extraction = null;
    const h = makeHarness({
        scoreEnabled: false,
        generateScore: () => {
            extraction = {resolve: null};
            return {promise: new Promise(r => { extraction.resolve = r; }), cancel: () => {}};
        },
        retimeWords: () => {
            retimerCalls++;
            return {promise: new Promise(() => {}), cancel: () => {}};
        },
    });
    h.report(10.5, true);
    await h.flush();
    await h.flush();
    assert.equal(h.core.command({op: 'retimeWords'}).error, 'No extracted score for this song yet');
    h.core.command({op: 'generateScore', force: true});
    assert.equal(h.core.command({op: 'retimeWords'}).error, 'No extracted score for this song yet');
    extraction.resolve({...structuredClone(SAMPLE_SCORE), heardWords});
    await h.flush();
    h.core.command({op: 'generateScore', force: true});
    assert.equal(h.core.command({op: 'retimeWords'}).error, 'The melody is being extracted; its words are timed with it.');
    extraction.resolve({...structuredClone(SAMPLE_SCORE), heardWords});
    await h.flush();

    // Untimed lyrics of the owner's own: nothing to align, so the words are Whisper's.
    assert.equal(h.core.command({op: 'saveEditedLyrics', text: 'Amazing grace\nHow sweet the sound'}).ok, true);
    assert.deepEqual(h.core.state().score.wordTiming, {state: 'stale', reason: 'The words were timed to lyrics this song no longer uses.', error: ''});
    assert.deepEqual(h.core.command({op: 'retimeWords'}), {ok: true});
    assert.equal(retimerCalls, 0);
    assert.deepEqual(h.saved.scores.get('grace001').words, heardWords);
    assert.equal(h.core.state().score.wordTiming.state, 'current');

    // A score from before the extractor kept what re-timing needs.
    const old = structuredClone(h.saved.scores.get('grace001'));
    delete old.alignedLines;
    delete old.heardWords;
    h.saved.scores.set('grace001', old);
    const fresh = makeHarness({scoreEnabled: false, generateScore: () => ({promise: new Promise(() => {}), cancel: () => {}}), retimeWords: () => {
        retimerCalls++;
        return {promise: new Promise(() => {}), cancel: () => {}};
    }});
    fresh.saved.scores.set('grace001', old);
    fresh.report(10.5, true);
    await fresh.flush();
    assert.equal(fresh.core.state().score.wordTiming, null);
    assert.equal(fresh.core.command({op: 'retimeWords'}).error, 'This melody was extracted before words could be re-timed; extract it again.');
});

test('a failed re-extraction keeps the sheet the song had, and says so', async () => {
    const results = [{...structuredClone(SAMPLE_SCORE), heardWords: []}, {ok: false, error: 'yt-dlp could not download the audio'}];
    const h = makeHarness({
        scoreEnabled: false,
        generateScore: () => ({promise: Promise.resolve(results.shift()), cancel: () => {}}),
    });
    h.report(10.5, true);
    await h.flush();
    await h.flush();
    h.core.command({op: 'generateScore', force: true});
    await h.flush();
    const sheet = structuredClone(h.saved.scores.get('grace001'));
    h.core.command({op: 'generateScore', force: true});
    await h.flush();
    assert.deepEqual(h.saved.scores.get('grace001'), sheet, 'the stored sheet is untouched');
    assert.equal(h.core.state().score.status, 'ready');
    assert.equal(h.core.state().score.failure,
        'Re-extracting the melody failed (yt-dlp could not download the audio); the sheet before it is kept.');
});

// docs/product.md, "A recording without singing is skipped and says so".
test('a recording without singing is stored as skipped with its reason, and is not started again on its own', async () => {
    let calls = 0;
    const h = makeHarness({
        scoreEnabled: true,
        generateScore: () => {
            calls++;
            return {promise: Promise.resolve({ok: false, skip: true, code: 'no-singing', error: 'No singing found in this recording'}), cancel: () => {}};
        },
    });
    h.report(10.5, true);
    await h.flush();
    await h.flush();
    await h.flush();
    assert.equal(calls, 1);
    assert.equal(h.saved.scores.get('grace001').status, 'skipped');
    assert.equal(h.saved.scores.get('grace001').error, 'No singing found in this recording');
    assert.equal(h.saved.scores.get('grace001').code, 'no-singing', 'the reason\'s code is kept');
    assert.equal(h.core.state().score.status, 'skipped');
    assert.equal(h.core.state().score.message, 'No singing found in this recording');
    assert.equal(h.core.state().score.code, 'no-singing');

    // A day later, played again: not tried again; asked for, it runs.
    h.advance(24 * 3600_000);
    h.report(11, true);
    await h.flush();
    await h.flush();
    assert.equal(calls, 1);
    h.core.command({op: 'generateScore', force: false});
    await h.flush();
    assert.equal(calls, 2);
});

test('stored songs are re-extracted in the backfill lane, one at a time, and step aside for the song playing', async () => {
    const calls = [];
    const h = makeHarness({
        scoreEnabled: true,
        generateScore: args => {
            const call = {args, cancelled: false, resolve: null};
            calls.push(call);
            return {promise: new Promise(r => { call.resolve = r; }), cancel: () => { call.cancelled = true; }};
        },
    });
    h.report(10.5, true);
    await h.flush();
    await h.flush();
    assert.equal(calls.length, 1, 'the playing song is extracted');
    calls[0].resolve({...structuredClone(SAMPLE_SCORE), heardWords: []});
    await h.flush();
    h.report(30, false);
    h.advance(200_000);
    h.report(30, false);

    assert.equal(h.core.command({op: 'reextractStored', videoId: 'nostored01'}).error, 'No stored sheet for this song');
    assert.deepEqual(h.core.command({op: 'reextractStored', videoId: 'grace001'}), {ok: true});
    assert.deepEqual([calls[1].args.videoId, calls[1].args.backfill, calls[1].args.overrideDurationCap], ['grace001', true, true]);
    assert.equal(h.core.command({op: 'reextractStored', videoId: 'grace001'}).busy, true, 'one at a time');
    const listed = h.core.storedScores();
    assert.equal(listed.extracting, 'grace001');
    assert.deepEqual(listed.songs.map(song => [song.videoId, song.status, song.retimable]), [['grace001', 'ready', true]]);

    // Another song starts playing: the stored song steps aside for it, once
    // its extractor has exited (until then it may still write files).
    h.report(5, true, 'other0001');
    await h.flush();
    await h.flush();
    assert.equal(calls[1].cancelled, true);
    assert.equal(calls.length, 2, 'nothing starts while the cancelled extractor runs');
    assert.equal(h.core.command({op: 'reextractStored', videoId: 'grace001'}).busy, true);
    calls[1].resolve({ok: false, cancelled: true, error: 'cancelled'});
    await h.flush();
    await h.flush();
    assert.equal(calls.at(-1).args.videoId, 'other0001');
    assert.equal(calls.at(-1).args.backfill, false);
    assert.equal(h.core.storedScores().extracting, 'other0001');
    assert.ok(h.core.storedScores().songs.find(song => song.videoId === 'grace001').yieldedAt > 0, 'the batch reads that it stepped aside');
    assert.equal(h.core.command({op: 'reextractStored', videoId: 'grace001'}).busy, true);
});

test('a generator that throws instead of failing through its promise does not leave scoring busy', async () => {
    let calls = 0;
    const h = makeHarness({
        scoreEnabled: false,
        generateScore: () => {
            calls++;
            if (calls === 1)
                throw new Error('could not write the lyrics file');
            return {promise: Promise.resolve(structuredClone(SAMPLE_SCORE)), cancel: () => {}};
        },
    });
    h.report(10.5, true);
    await h.flush();
    h.core.command({op: 'generateScore', force: true});
    await h.flush();
    assert.equal(h.saved.scores.get('grace001').status, 'error');
    assert.equal(h.saved.scores.get('grace001').error, 'could not write the lyrics file');
    h.core.command({op: 'generateScore', force: true});
    await h.flush();
    await h.flush();
    assert.equal(calls, 2, 'a second run starts');
    assert.equal(h.saved.scores.get('grace001').status, 'ready');
});

test('scoreEnabled=true auto-extracts melody + chords, emits ScoreChanged cleanly, and supports non-destructive edits + HQ refine', async () => {
    const qualities = [];
    const stages = [];
    const h = makeHarness({
        scoreEnabled: true,
        generateScore: ({onStage, quality}) => {
            qualities.push(quality);
            onStage?.('separate');
            stages.push('separate');
            return {promise: Promise.resolve({...structuredClone(SAMPLE_SCORE), quality}), cancel: () => {}};
        },
    });

    h.report(10.5, true);
    await h.flush();
    await h.flush();
    await h.flush();

    assert.deepEqual(qualities, ['standard']);
    assert.deepEqual(stages, ['separate']);
    assert.ok(h.saved.scores.has('grace001'));

    const state = h.core.state();
    assert.equal(state.score.status, 'ready');
    assert.equal(state.score.bpm, 72);
    assert.equal(state.score.noteCount, 7);
    assert.equal(state.score.chordCount, 2);
    assert.deepEqual(state.score.key, {root: 7, type: 'major', confidence: 0.91});
    assert.deepEqual(state.key, {root: 7, type: 'major'}, 'detected score key fills state.key when live mic has none');

    // LineChanged stays pure lyrics without scoreSlice bloat.
    assert.deepEqual(Object.keys(h.core.line()).sort(), ['key', 'text']);

    // Separate scorePayload / ScoreChanged carries score + aligned lyrics + playback clock.
    const payload = h.core.scorePayload();
    assert.equal(payload.status, 'ready');
    assert.equal(payload.score.notes.length, 7);
    assert.equal(payload.score.chords.length, 2);
    assert.equal(payload.lyricsLines.length, 2);
    assert.equal(payload.clock.playing, true);
    assert.equal(payload.clock.rate, 1);

    // Non-destructive edits persist and override effective key.
    const editRes = h.core.editScore({
        edits: {
            tempoMul: 0.5,
            keyOverride: {root: 2, type: 'minor'},
            noteOverrides: {'1': {pitch: 64}},
            chordOverrides: {'1:0': 'Dm'},
        },
    });
    assert.equal(editRes.ok, true);
    assert.deepEqual(h.core.state().key, {root: 2, type: 'minor'});
    assert.equal(h.core.state().score.edited, true);
    assert.equal(h.core.scorePayload().score.edits.tempoMul, 0.5);

    // Refine (HQ) triggers quality='high' and preserves song-level overrides!
    const hqRes = h.core.command({op: 'generateScore', force: true, quality: 'high'});
    assert.equal(hqRes.ok, true);
    await h.flush();
    await h.flush();
    assert.deepEqual(qualities, ['standard', 'high']);
    assert.equal(h.core.state().score.quality, 'high');
    assert.equal(h.core.scorePayload().score.edits.tempoMul, 0.5);
    assert.deepEqual(h.core.scorePayload().score.edits.keyOverride, {root: 2, type: 'minor'});
});

test('generateScore and cancelScore commands run and cancel cleanly', async () => {
    let cancelled = false;
    let rejectRun = null;
    const h = makeHarness({
        scoreEnabled: false,
        generateScore: () => {
            const promise = new Promise((_resolve, reject) => {
                rejectRun = reject;
            });
            return {
                promise,
                cancel() {
                    cancelled = true;
                    const err = new Error('cancelled');
                    err.cancelled = true;
                    rejectRun(err);
                },
            };
        },
    });

    h.report(10.5, true);
    await h.flush();

    const startRes = h.core.command({op: 'generateScore'});
    assert.equal(startRes.ok, true);
    assert.equal(h.core.state().score.status, 'running');

    const cancelRes = h.core.command({op: 'cancelScore'});
    assert.equal(cancelRes.ok, true);
    await h.flush();
    assert.equal(cancelled, true);
    assert.equal(h.core.state().score.status, 'skipped');
});

test('Cairo paintLeadSheetPage renders crisp white-paper multi-system lead sheet cleanly', () => {
    const script = `
        import Cairo from 'cairo';
        import {sampleLeadSheetForPreview} from './shared/lead-sheet-engraver.js';
        import {paintLeadSheetPage} from './shared/score-painter.js';

        const sheet = sampleLeadSheetForPreview({harmony: 'below', barsPerSystem: 4});
        const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, 1080, 380);
        const cr = new Cairo.Context(surface);
        paintLeadSheetPage(cr, sheet, {
            width: 1080,
            height: 380,
            title: 'Amazing Grace',
            startSystemIndex: 0,
            activeMeasureIndex: 1,
            activeNoteId: '2',
            measureProgress: 0.4,
            noteNames: 'letters',
            paperOpacity: 0.96,
        });
        paintLeadSheetPage(cr, null, {
            width: 640,
            height: 220,
            title: 'Loading',
            statusMessage: 'Extracting lead sheet...',
        });
        surface.flush();
        print(JSON.stringify({systems: sheet.systems.length, totalBars: sheet.totalBars, chords: sheet.chordCount}));
    `;
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const sharedUrl = `${pathToFileURL(path.join(repoRoot, 'shared')).href}/`;
    const tmpFile = path.join(os.tmpdir(), `leadsheet-render-test-${process.pid}-${Date.now()}.mjs`);
    fs.writeFileSync(tmpFile, script.replaceAll('./shared/', sharedUrl));
    try {
        const out = execFileSync('gjs', ['-m', tmpFile], {
            cwd: repoRoot,
            encoding: 'utf8',
        }).trim();
        const parsed = JSON.parse(out.split('\n').pop());
        assert.ok(parsed.systems >= 2);
        assert.ok(parsed.totalBars >= 6);
        assert.ok(parsed.chords >= 3);
    } finally {
        fs.rmSync(tmpFile, {force: true});
    }
});

test('vocal-isolated score segments fuse with LRCLIB reference into a new candidate without overwriting LRCLIB, and refreshAll chains both', async () => {
    let searchCalls = 0;
    const scoreCalls = [];
    const h = makeHarness({
        scoreEnabled: true,
        onSearch: () => { searchCalls++; },
        generateScore: ({plainLyrics, freshAudio, quality}) => {
            scoreCalls.push({plainLyrics, freshAudio, quality});
            return {
                promise: Promise.resolve({
                    ...structuredClone(SAMPLE_SCORE),
                    segments: [
                        {
                            start: 10.2, end: 13.0, text: 'Amazing grace how sweet the sound', no_speech_prob: 0.01,
                            words: [
                                {start: 10.2, end: 10.9, word: 'Amazing', probability: 0.95},
                                {start: 10.9, end: 11.4, word: 'grace', probability: 0.95},
                                {start: 11.4, end: 11.8, word: 'how', probability: 0.95},
                                {start: 11.8, end: 12.2, word: 'sweet', probability: 0.95},
                                {start: 12.2, end: 12.5, word: 'the', probability: 0.95},
                                {start: 12.5, end: 13.0, word: 'sound', probability: 0.95},
                            ],
                        },
                        {
                            start: 16.4, end: 19.0, text: 'That saved a wretch like me', no_speech_prob: 0.01,
                            words: [
                                {start: 16.4, end: 16.8, word: 'That', probability: 0.95},
                                {start: 16.8, end: 17.3, word: 'saved', probability: 0.95},
                                {start: 17.3, end: 17.5, word: 'a', probability: 0.95},
                                {start: 17.5, end: 18.1, word: 'wretch', probability: 0.95},
                                {start: 18.1, end: 18.5, word: 'like', probability: 0.95},
                                {start: 18.5, end: 19.0, word: 'me', probability: 0.95},
                            ],
                        },
                    ],
                }),
                cancel: () => {},
            };
        },
    });

    h.report(10.5, true);
    await h.flush();
    await h.flush();
    await h.flush();
    await h.flush();

    assert.equal(searchCalls, 1);
    assert.equal(scoreCalls.length, 1);
    assert.match(scoreCalls[0].plainLyrics, /Amazing grace/);
    const rec = h.saved.videos.get('grace001');
    const fused = rec.candidates.find(c => String(c.id).startsWith('gen:vocal:'));
    const lrclib = rec.candidates.find(c => !c.generated);
    assert.ok(lrclib, 'original LRCLIB candidate must remain intact');
    assert.ok(fused, 'vocal-fused candidate must be added alongside LRCLIB');
    assert.equal(fused.generated, 'vocal-fused');

    // Coupled refreshAll re-checks LRCLIB and passes freshAudio=true to score generator.
    const refreshRes = h.core.command({op: 'refreshAll'});
    assert.equal(refreshRes.ok, true);
    await h.flush();
    await h.flush();
    await h.flush();
    await h.flush();
    assert.equal(searchCalls, 2);
    assert.equal(scoreCalls.length, 2);
    assert.equal(scoreCalls[1].freshAudio, true);
});

test('Cairo fitLyric contentFit+maxLines and paintLeadSheetPage paging/dimensions/gearBox behave cleanly', () => {
    const script = `
        import Cairo from 'cairo';
        import PangoCairo from 'gi://PangoCairo';
        import {fitLyric} from './shared/text-layout.js';
        import {sampleLeadSheetForPreview} from './shared/lead-sheet-engraver.js';
        import {computeAutoBarsPerSystem, computeLeadSheetDimensions, paintLeadSheetPage} from './shared/score-painter.js';

        const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, 1200, 500);
        const cr = new Cairo.Context(surface);
        const ctx = PangoCairo.create_context(cr);

        const shortFit = fitLyric(ctx, 'Hello', {
            fontSize: 44, family: 'Sans', bold: true, border: 'triple', color: 'white',
            align: 'center', width: 1100, height: 140, maxLines: 1, contentFit: true,
        });
        const moderateFit = fitLyric(ctx, 'This lyric line shrinks gently', {
            fontSize: 48, family: 'Sans', bold: true, border: 'triple', color: 'white',
            align: 'center', width: 640, height: 140, maxLines: 1, contentFit: true,
        });
        const extremeFit = fitLyric(ctx, 'This is a long lyric line that shrinks cleanly to one line', {
            fontSize: 48, family: 'Sans', bold: true, border: 'triple', color: 'white',
            align: 'center', width: 640, height: 140, maxLines: 1, contentFit: true,
        });

        const sheet = sampleLeadSheetForPreview({barsPerSystem: 4});
        const dims = computeLeadSheetDimensions(sheet, {scale: 1.0, spacing: 'normal', showHeader: true, showChords: true, showLyrics: true});
        const autoNarrow = computeAutoBarsPerSystem(sheet, {width: 480, scale: 1.5, spacing: 'normal'});
        const autoZoomed = computeAutoBarsPerSystem(sheet, {width: 1000, scale: 3.0, spacing: 'normal'});
        const painted = paintLeadSheetPage(cr, sheet, {
            width: Math.min(1200, dims.width),
            height: Math.min(500, dims.height),
            title: 'Amazing Grace',
            paging: 'page',
            currentSystemIndex: 1,
            activeMeasureIndex: 5,
            showPlayhead: false,
            showActiveMeasure: false,
            showSnapMoves: true,
            showHeader: true,
            headerFields: {title: true, key: true, time: false, bpm: true, clef: false, bars: true, page: true},
            showConfigButton: true,
        });
        // Short 1-row window auto-fits 1 row and flips cleanly to system 1 on page 2.
        const paintedPage2 = paintLeadSheetPage(cr, sheet, {
            width: Math.min(1200, dims.width),
            height: 190,
            title: 'Amazing Grace',
            paging: 'page',
            currentSystemIndex: 1,
            activeMeasureIndex: 5,
            showPlayhead: true,
            showActiveMeasure: true,
            showConfigButton: true,
        });
        // Tall square-ish window at 200% zoom with pinned 6 bars + spacious must reflow cleanly and stay top-anchored.
        const tallSurface = new Cairo.ImageSurface(Cairo.Format.ARGB32, 920, 760);
        const tallCr = new Cairo.Context(tallSurface);
        const paintedTall200 = paintLeadSheetPage(tallCr, sheet, {
            width: 920,
            height: 760,
            title: 'Sample Song',
            scale: 2.0,
            barsPerSystem: 6,
            spacing: 'spacious',
            showChords: false,
            showMeasureNumbers: false,
            noteNames: 'off',
            showLyrics: true,
        });
        print(JSON.stringify({
            shortW: shortFit.surfaceWidth,
            shortInkW: shortFit.inkBox.width,
            moderateLineCount: moderateFit.lineCount,
            moderateFont: moderateFit.effectiveFontSize,
            extremeLineCount: extremeFit.lineCount,
            extremeFont: extremeFit.effectiveFontSize,
            dims,
            autoNarrow,
            autoZoomed,
            pageStart0: painted.startSystemIndex,
            pageStart1: paintedPage2.startSystemIndex,
            hasGear: Boolean(painted.gearBox && painted.gearBox.width > 12),
            tall200: paintedTall200,
        }));
    `;
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const sharedUrl = `${pathToFileURL(path.join(repoRoot, 'shared')).href}/`;
    const tmpFile = path.join(os.tmpdir(), `snug-leadsheet-test-${process.pid}-${Date.now()}.mjs`);
    fs.writeFileSync(tmpFile, script.replaceAll('./shared/', sharedUrl));
    try {
        const out = execFileSync('gjs', ['-m', tmpFile], {
            cwd: repoRoot,
            encoding: 'utf8',
        }).trim();
        const r = JSON.parse(out.split('\n').pop());
        assert.ok(r.shortW < 400 && r.shortW >= r.shortInkW, `short lyric surfaceWidth must be snug, got ${JSON.stringify(r)}`);
        assert.equal(r.moderateLineCount, 1, 'moderate overflow must shrink gently onto 1 line');
        assert.ok(r.moderateFont < 48 && r.moderateFont >= 26, `moderate shrink stays readable, got ${r.moderateFont}`);
        assert.ok(r.extremeLineCount >= 2, 'extreme narrow overflow must wrap cleanly instead of turning microscopic');
        assert.ok(r.extremeFont >= 26, `wrapped narrow lyric must keep readable font floor, got ${r.extremeFont}`);
        assert.ok(r.autoNarrow >= 1 && r.autoNarrow <= 2, `narrow 480px at 1.5x should reflow to 1-2 bars, got ${r.autoNarrow}`);
        assert.ok(r.autoZoomed >= 1 && r.autoZoomed <= 3, `1000px at 3.0x zoom should reflow to 1-3 bars, got ${r.autoZoomed}`);
        assert.ok(r.dims.width > 400 && r.dims.height > 200);
        // Page mode with 2 visible systems keeps system 1 on page 0 (startSystemIndex === 0) until page finishes!
        assert.equal(r.pageStart0, 0);
        // Page mode with 1 auto-fitted visible system flips to system 1 immediately when activeSystemIndex === 1!
        assert.equal(r.pageStart1, 1);
        assert.equal(r.hasGear, true);
        assert.equal(r.tall200.effectiveScale, 2.0, '200% zoom must render at true 200% instead of shrinking');
        assert.ok(r.tall200.visibleRows >= 3, `920x760 at 200% must auto-fill >= 3 rows, got ${r.tall200.visibleRows}`);
        assert.ok(r.tall200.topMargin <= 24, `systems must be top-anchored, got topMargin=${r.tall200.topMargin}`);
    } finally {
        fs.rmSync(tmpFile, {force: true});
    }
});

test('editScore refuses chord edits the sheet cannot read, by either route, and stores nothing of them', async () => {
    const h = makeHarness({
        generateScore: () => ({promise: Promise.resolve(SAMPLE_SCORE), cancel() {}}),
        scoreEnabled: true,
    });
    h.report(11.0, true);
    await h.flush();
    await h.flush();
    await h.flush();

    assert.equal(h.core.editScore({edits: {chordOverrides: {'1:0': ' F#m7 ', '2:1.5': 'Bb/D', '3:0': ''}}}).ok, true);
    assert.deepEqual(h.saved.scores.get('grace001').edits.chordOverrides, {'1:0': 'F#m7', '2:1.5': 'Bb/D', '3:0': ''},
        'readable symbols are stored trimmed; an empty one removes the chord');
    const refused = [
        [{'4:0': 'riff'}, 'the chord edit at bar 4 beat 1 is not a chord symbol the sheet can read (like C, F#m7, Bb/D)'],
        [{'4:0': 'Cmaj7add9sus4/G#x'}, 'the chord edit at bar 4 beat 1 is not a chord symbol the sheet can read (like C, F#m7, Bb/D)'],
        [{'bar4': 'C'}, 'a chord edit is not keyed by bar and beat'],
        [{'4:0': 7}, 'the chord edit at bar 4 beat 1 is not text'],
        [['C'], 'chord edits must be an object of chord symbols by bar'],
    ];
    for (const [chordOverrides, error] of refused) {
        assert.deepEqual(h.core.editScore({edits: {clef: 'treble', chordOverrides}}), {ok: false, code: 'unreadable_chord', error});
        assert.deepEqual(h.core.command({op: 'editScore', patch: {chordOverrides}}), {ok: false, code: 'unreadable_chord', error});
    }
    const saved = h.saved.scores.get('grace001').edits;
    assert.deepEqual(saved.chordOverrides, {'1:0': 'F#m7', '2:1.5': 'Bb/D', '3:0': ''});
    assert.equal(saved.clef, undefined, 'a refused edit stores none of its other changes either');
});

test('command editScore patches per-song keyOverride and clef while preserving existing chord/note edits', async () => {
    const h = makeHarness({
        generateScore: () => ({promise: Promise.resolve(SAMPLE_SCORE), cancel() {}}),
        scoreEnabled: true,
    });
    h.report(11.0, true);
    await h.flush();
    await h.flush();
    await h.flush();

    // Seed an existing chord edit via editScore
    const r1 = h.core.editScore({edits: {chordOverrides: {'1:0': 'Gmaj7'}}});
    assert.equal(r1.ok, true);

    // Now patch per-song keyOverride + clef via D-Bus command({op: 'editScore', patch})
    const r2 = h.core.command({op: 'editScore', patch: {keyOverride: {root: 2, type: 'major'}, clef: 'treble-8vb'}});
    assert.equal(r2.ok, true);
    const saved = h.saved.scores.get('grace001');
    assert.deepEqual(saved.edits.chordOverrides, {'1:0': 'Gmaj7'}, 'existing chord edits must be preserved');
    assert.deepEqual(saved.edits.keyOverride, {root: 2, type: 'major'});
    assert.equal(saved.edits.clef, 'treble-8vb');
    assert.deepEqual(h.core.state().key, {root: 2, type: 'major'});

    // Clearing keyOverride returns to detected key without losing clef or chords
    h.core.command({op: 'editScore', patch: {keyOverride: null}});
    const saved2 = h.saved.scores.get('grace001');
    assert.equal(saved2.edits.keyOverride, undefined);
    assert.equal(saved2.edits.clef, 'treble-8vb');
    assert.deepEqual(saved2.edits.chordOverrides, {'1:0': 'Gmaj7'});
});

test('displayed generated lyrics participate in stale word detection, re-timing, shutdown cancellation, and videoId validation', async () => {
    const heardWords = [{word: 'Amazing', start: 10.1, end: 11.5}];
    const retimes = [];
    const storeCalls = [];
    const h = makeHarness({
        scoreEnabled: false,
        generateScore: () => ({
            promise: Promise.resolve({
                ...structuredClone(SAMPLE_SCORE),
                heardWords,
                segments: [
                    {start: 10.0, end: 13.2, text: 'Amazing grace, how sweet the sound', no_speech_prob: 0.01, words: []},
                    {start: 16.0, end: 19.0, text: 'That saved a wretch like me', no_speech_prob: 0.01, words: []},
                ],
            }),
            cancel: () => {},
        }),
        retimeWords: args => {
            let resolve;
            const entry = {args, cancelled: false, resolve: r => resolve(r)};
            retimes.push(entry);
            return {promise: new Promise(r => { resolve = r; }), cancel: () => { entry.cancelled = true; }};
        },
    });
    const origLoadScore = h.core._deps.store.loadScore;
    h.core._deps.store.loadScore = id => { storeCalls.push(id); return origLoadScore(id); };

    // Traversal / malformed videoIds never reach the store.
    assert.equal(h.core.leadSheetSource('../budget'), null);
    assert.equal(h.core.editScore({videoId: '../budget', edits: {}}).code, 'bad_video_id');
    assert.equal(h.core.command({op: 'editScore', videoId: '../budget', patch: {clef: 'treble'}}).code, 'bad_video_id');
    assert.equal(h.core.command({op: 'retimeWords', videoId: '../budget'}).code, 'bad_video_id');
    assert.equal(h.core.command({op: 'reextractStored', videoId: '../budget'}).code, 'bad_video_id');
    assert.deepEqual(storeCalls, []);

    h.report(10.5, true);
    await h.flush();
    await h.flush();
    h.core.command({op: 'generateScore', force: true});
    await h.flush();

    // The generated vocal-fused candidate is now on screen.
    const rec = h.saved.videos.get('grace001');
    const fused = rec.candidates.find(c => c.generated === 'vocal-fused');
    assert.ok(fused && rec.chosenId === fused.id);

    // Nudging the displayed generated lyrics by 1.0 s marks wordTiming stale and re-times against them.
    h.core.command({op: 'tooSlow'});
    h.core.command({op: 'tooSlow'});
    assert.equal(h.core.state().score.wordTiming.state, 'stale');
    assert.deepEqual(h.core.command({op: 'retimeWords'}), {ok: true});
    assert.equal(retimes.length, 1);
    assert.equal(retimes[0].args.lyricLines[0].time, 9);

    // Service shutdown cancels an active word re-timing subprocess.
    h.core.shutdown();
    assert.equal(retimes[0].cancelled, true);
});

test('each run keeps its own lead vocal; the score adopts it only on success, and a failed or cancelled run leaves none', async () => {
    const calls = [];
    const h = makeHarness({
        scoreEnabled: false,
        generateScore: args => {
            const call = {args, cancelled: false, resolve: null};
            calls.push(call);
            return {promise: new Promise(r => { call.resolve = r; }), cancel: () => { call.cancelled = true; }};
        },
    });
    // The stand-in extractor writes its run's file before it answers.
    const write = call => h.saved.vocals.add(call.args.leadVocalPath.replace('/state/vocals/', '').replace(/\.flac$/u, ''));
    h.report(10.5, true);
    await h.flush();
    h.core.command({op: 'generateScore', force: true});
    write(calls[0]);
    calls[0].resolve(structuredClone(SAMPLE_SCORE));
    await h.flush();
    const first = h.saved.scores.get('grace001').leadVocalRun;
    assert.deepEqual([...h.saved.vocals], [`grace001.${first}`]);

    // A re-extraction that fails after writing its vocal keeps the sheet and its vocal.
    h.advance(60_000);
    h.report(20, true);
    h.core.command({op: 'generateScore', force: true});
    write(calls[1]);
    calls[1].resolve({ok: false, error: 'extractor exited with status 1 after its result'});
    await h.flush();
    assert.equal(h.saved.scores.get('grace001').leadVocalRun, first);
    assert.deepEqual([...h.saved.vocals], [`grace001.${first}`], 'the failed run left no file');

    // A cancelled run ends when its extractor exits; a request made meanwhile waits for that.
    h.advance(60_000);
    h.report(30, true);
    h.core.command({op: 'generateScore', force: true});
    h.core.command({op: 'cancelScore'});
    h.core.command({op: 'generateScore', force: true});
    assert.deepEqual(h.core.command({op: 'cancelScore'}), {ok: true, cancelled: true}, 'a waiting request can be cancelled too');
    h.core.command({op: 'generateScore', force: true, quality: 'high'});
    assert.equal(calls.length, 3, 'the new request waits for the cancelled extractor');
    assert.deepEqual([h.core.state().score.status, h.core.state().score.message],
        ['running', 'Extracting melody \u00b7 waiting for the previous run to stop']);
    write(calls[2]);
    calls[2].resolve({ok: false, cancelled: true, error: 'cancelled'});
    await h.flush();
    assert.deepEqual([...h.saved.vocals], [`grace001.${first}`], 'the cancelled run left no file');
    assert.equal(calls.length, 4);
    assert.equal(calls[3].args.quality, 'high');

    // A successful run replaces the vocal only once its score is saved.
    write(calls[3]);
    calls[3].resolve(structuredClone(SAMPLE_SCORE));
    await h.flush();
    const second = h.saved.scores.get('grace001').leadVocalRun;
    assert.notEqual(second, first);
    assert.deepEqual([...h.saved.vocals], [`grace001.${second}`]);
});

function deferredGenerator() {
    const calls = [];
    return {
        calls,
        generateScore: args => {
            const call = {args, cancelled: false, resolve: null};
            calls.push(call);
            return {promise: new Promise(r => { call.resolve = r; }), cancel: () => { call.cancelled = true; }};
        },
    };
}
const vocalOf = call => call.args.leadVocalPath.replace('/state/vocals/', '').replace(/\.flac$/u, '');

test('a score that cannot be saved leaves the saved one and its vocal in place, and says why', async () => {
    const gen = deferredGenerator();
    const h = makeHarness({scoreEnabled: false, generateScore: gen.generateScore});
    h.report(10.5, true);
    await h.flush();
    h.core.command({op: 'generateScore', force: true});
    h.saved.vocals.add(vocalOf(gen.calls[0]));
    gen.calls[0].resolve(structuredClone(SAMPLE_SCORE));
    await h.flush();
    const first = h.saved.scores.get('grace001').leadVocalRun;

    h.advance(60_000);
    h.report(20, true);
    h.core.command({op: 'generateScore', force: true});
    h.saved.vocals.add(vocalOf(gen.calls[1]));
    h.saved.failSaves = 1;
    gen.calls[1].resolve(structuredClone(SAMPLE_SCORE));
    await h.flush();
    await h.flush();
    assert.equal(h.saved.scores.get('grace001').leadVocalRun, first);
    assert.deepEqual([...h.saved.vocals], [`grace001.${first}`], 'the unsaved run\'s vocal is gone, the saved one stays');
    assert.match(h.core.storedScores().songs[0].failure.error, /could not store the extraction: No space left on device/u);

    // A later failed run prunes by the saved record, so the saved vocal stays.
    h.advance(60_000);
    h.report(30, true);
    h.core.command({op: 'generateScore', force: true});
    gen.calls[2].resolve({ok: false, error: 'extractor stopped'});
    await h.flush();
    assert.deepEqual([...h.saved.vocals], [`grace001.${first}`]);
});

test('cancelling a request that waits for a cancelled run keeps it from starting on its own', async () => {
    const gen = deferredGenerator();
    const h = makeHarness({scoreEnabled: true, generateScore: gen.generateScore});
    h.report(10.5, true);
    await h.flush();
    await h.flush();
    assert.equal(gen.calls.length, 1, 'the song playing is extracted on its own');
    h.core.command({op: 'generateScore', force: true, quality: 'high'});
    assert.equal(gen.calls[0].cancelled, true);
    assert.deepEqual(h.core.command({op: 'cancelScore'}), {ok: true, cancelled: true});
    assert.equal(h.saved.scores.get('grace001').status, 'skipped');
    gen.calls[0].resolve({ok: false, cancelled: true, error: 'cancelled'});
    await h.flush();
    await h.flush();
    h.report(12, true);
    await h.flush();
    assert.equal(gen.calls.length, 1, 'neither the waiting request nor automatic extraction starts');
});

test('shutdown resolves once the cancelled extractor has exited, and nothing starts meanwhile', async () => {
    const gen = deferredGenerator();
    const h = makeHarness({scoreEnabled: true, generateScore: gen.generateScore});
    h.report(10.5, true);
    await h.flush();
    await h.flush();
    h.saved.vocals.add(vocalOf(gen.calls[0]));
    let stopped = false;
    h.core.shutdown().then(() => { stopped = true; });
    await h.flush();
    assert.equal(gen.calls[0].cancelled, true);
    assert.equal(stopped, false, 'the extractor has not exited yet');
    gen.calls[0].resolve({ok: false, cancelled: true, error: 'cancelled'});
    await h.flush();
    await h.flush();
    assert.equal(stopped, true);
    assert.equal(gen.calls.length, 1, 'no new run while stopping');
    assert.deepEqual([...h.saved.vocals], [], 'the cancelled run left no file');
});

test('at start, kept vocals no saved score names are deleted', async () => {
    const gen = deferredGenerator();
    const h = makeHarness({scoreEnabled: false, generateScore: gen.generateScore});
    h.report(10.5, true);
    await h.flush();
    h.core.command({op: 'generateScore', force: true});
    h.saved.vocals.add(vocalOf(gen.calls[0]));
    gen.calls[0].resolve(structuredClone(SAMPLE_SCORE));
    await h.flush();
    const run = h.saved.scores.get('grace001').leadVocalRun;
    // Left by runs a crashed service never saw end.
    h.saved.vocals.add('grace001.123');
    h.saved.vocals.add('nosong0001.456');
    h.core.reconcileLeadVocals();
    assert.deepEqual([...h.saved.vocals], [`grace001.${run}`]);
});

test('an extraction that puts its own lyrics on screen re-times its words to them once, in its own GPU lane', async () => {
    const retimes = [];
    let secondLineAt = 17.5;
    const h = makeHarness({
        scoreEnabled: false,
        generateScore: () => ({
            promise: Promise.resolve({
                ...structuredClone(SAMPLE_SCORE),
                heardWords: [{word: 'Amazing', start: 10.1, end: 11.5}],
                segments: [
                    {start: 10.0, end: 13.2, text: 'Amazing grace, how sweet the sound', no_speech_prob: 0.01, words: []},
                    {start: secondLineAt, end: 19.5, text: 'That saved a wretch like me', no_speech_prob: 0.01, words: []},
                ],
            }),
            cancel: () => {},
        }),
        retimeWords: args => {
            let resolve;
            retimes.push({args, resolve: result => resolve(result)});
            return {promise: new Promise(r => { resolve = r; }), cancel: () => {}};
        },
    });
    const timing = () => h.core.state().score.wordTiming;
    h.report(10.5, true);
    await h.flush();
    await h.flush();
    h.core.command({op: 'generateScore', force: true});
    await h.flush();
    // Aligned to LRCLIB's lines; the run's own lyrics put the second line 1.5 s later.
    assert.equal(retimes.length, 1, 'the words are re-timed to the lyrics now on screen');
    assert.equal(retimes[0].args.backfill, false);
    assert.equal(retimes[0].args.lyricLines[1].text, 'That saved a wretch like me');
    assert.ok(Math.abs(retimes[0].args.lyricLines[1].time - 16) >= 1, 'against the lines now shown');
    assert.equal(timing().state, 'retiming');
    retimes[0].resolve({ok: true, words: [{word: 'Amazing', start: 10.1, end: 11.5}]});
    await h.flush();
    assert.equal(timing().state, 'current');

    // Extracted again in the batch, with the line moved again: that re-time waits in the backfill lane too.
    secondLineAt = 19;
    h.report(30, false);
    h.advance(200_000);
    h.report(30, false);
    assert.deepEqual(h.core.command({op: 'reextractStored', videoId: 'grace001'}), {ok: true});
    await h.flush();
    assert.equal(retimes.length, 2);
    assert.equal(retimes[1].args.backfill, true);

    // Extracted once more with the lines unchanged: nothing to re-time.
    retimes[1].resolve({ok: true, words: []});
    await h.flush();
    h.advance(200_000);
    h.report(30, false);
    assert.deepEqual(h.core.command({op: 'reextractStored', videoId: 'grace001'}), {ok: true});
    await h.flush();
    assert.equal(retimes.length, 2);
    assert.equal(h.core._wordTiming('grace001', h.saved.scores.get('grace001')).state, 'current');
});

test('an exact one-second move makes the words stale, whatever the floating-point remainder', () => {
    assert.ok(2.3 - 1.3 < 1, 'the case: 2.3 - 1.3 is a hair under 1');
    assert.equal(staleWordsReason([{time: 1.3, text: 'a'}], [{time: 2.3, text: 'a'}]), 'The lyrics moved 1.0 s since the words were timed.');
    assert.equal(staleWordsReason([{time: 1.3, text: 'a'}], [{time: 2.299, text: 'a'}]), null);
});

test('failed re-extractions are kept per song, and a batch run that stepped aside says when', async () => {
    const gen = deferredGenerator();
    const h = makeHarness({scoreEnabled: false, generateScore: gen.generateScore});
    for (const id of ['grace001', 'other0001']) {
        h.report(10.5, true, id);
        await h.flush();
        await h.flush();
        h.core.command({op: 'generateScore', force: true});
        gen.calls.at(-1).resolve(structuredClone(SAMPLE_SCORE));
        await h.flush();
    }
    for (const id of ['other0001', 'grace001']) {
        h.report(11, true, id);
        await h.flush();
        h.core.command({op: 'generateScore', force: true});
        gen.calls.at(-1).resolve({ok: false, error: `stopped on ${id}`});
        await h.flush();
    }
    const failures = Object.fromEntries(h.core.storedScores().songs.map(song => [song.videoId, song.failure?.error ?? null]));
    assert.deepEqual(failures, {grace001: 'stopped on grace001', other0001: 'stopped on other0001'}, 'the second failure keeps the first');
    assert.ok(h.core.storedScores().songs.every(song => song.yieldedAt === null));
});

test('an extraction waits for the re-timing it cancelled to exit, and a stopping service takes no new work', async () => {
    const gen = deferredGenerator();
    const retimes = [];
    const h = makeHarness({
        scoreEnabled: false,
        generateScore: gen.generateScore,
        retimeWords: args => {
            const entry = {args, cancelled: false, resolve: null};
            retimes.push(entry);
            return {promise: new Promise(r => { entry.resolve = r; }), cancel: () => { entry.cancelled = true; }};
        },
    });
    h.report(10.5, true);
    await h.flush();
    h.core.command({op: 'generateScore', force: true});
    gen.calls[0].resolve({...structuredClone(SAMPLE_SCORE), heardWords: []});
    await h.flush();
    h.core.command({op: 'tooSlow'});
    h.core.command({op: 'tooSlow'});
    assert.deepEqual(h.core.command({op: 'retimeWords'}), {ok: true});

    h.core.command({op: 'generateScore', force: true});
    assert.equal(retimes[0].cancelled, true);
    assert.equal(gen.calls.length, 1, 'the extraction waits for the cancelled re-timer');
    assert.equal(h.core.state().score.message, 'Extracting melody · waiting for the previous run to stop');
    retimes[0].resolve({ok: false, cancelled: true, error: 'cancelled'});
    await h.flush();
    assert.equal(gen.calls.length, 2);

    let stopped = false;
    h.core.shutdown().then(() => { stopped = true; });
    assert.deepEqual(h.core.command({op: 'generateScore', force: true}), {ok: false, code: 'stopping', error: 'The service is stopping.'});
    assert.equal(h.core.command({op: 'retimeWords', videoId: 'grace001'}).code, 'stopping');
    gen.calls[1].resolve({ok: false, cancelled: true, error: 'cancelled'});
    await h.flush();
    assert.equal(stopped, true);
    assert.equal(gen.calls.length, 2);
});

test('a stored song whose re-timing is cancelled by its re-extraction is listed as waiting, and a re-timer that rejects still frees the way', async () => {
    const gen = deferredGenerator();
    const retimes = [];
    const h = makeHarness({
        scoreEnabled: false,
        generateScore: gen.generateScore,
        retimeWords: args => {
            const entry = {args, cancelled: false, reject: null};
            retimes.push(entry);
            return {promise: new Promise((_, reject) => { entry.reject = reject; }), cancel: () => { entry.cancelled = true; }};
        },
    });
    h.report(10.5, true);
    await h.flush();
    h.core.command({op: 'generateScore', force: true});
    gen.calls[0].resolve({...structuredClone(SAMPLE_SCORE), heardWords: []});
    await h.flush();
    h.core.command({op: 'tooSlow'});
    h.core.command({op: 'tooSlow'});
    assert.deepEqual(h.core.command({op: 'retimeWords'}), {ok: true});
    h.report(30, false);
    h.advance(200_000);
    h.report(30, false);

    assert.deepEqual(h.core.command({op: 'reextractStored', videoId: 'grace001'}), {ok: true});
    assert.equal(retimes[0].cancelled, true);
    const listed = h.core.storedScores();
    assert.deepEqual([listed.extracting, listed.waiting], [null, 'grace001'], 'accepted, waiting for the re-timer to exit');

    retimes[0].reject(new Error('the re-timer could not be read'));
    await h.flush();
    await h.flush();
    assert.equal(gen.calls.length, 2, 'the re-extraction starts');
    assert.deepEqual([h.core.storedScores().extracting, h.core.storedScores().waiting], ['grace001', null]);
});

// ----- a song by name (docs/product.md, "A song by name uses the recording of matching length")

const UPLOADS = [
    {videoId: 'liveversion', title: 'Amazing Grace (Live)', channel: 'Singer', duration: 241},
    {videoId: 'fanupload01', title: 'Amazing Grace', channel: 'Fan Uploads', duration: 200},
    {videoId: 'topicaudio1', title: 'Amazing Grace', channel: 'Singer - Topic', duration: 201},
];

// answers: each search's answer, or a function of the search returning its promise
function youtube(answers) {
    const queries = [];
    const cancelled = [];
    const search = query => {
        queries.push(query);
        const next = answers.shift();
        return {
            promise: typeof next === 'function' ? next() : Promise.resolve(next),
            cancel: () => cancelled.push(query),
        };
    };
    return {queries, cancelled, search};
}

test('a song by name finds LRCLIB\'s song and the upload of its length, Topic first, from the caches the second time', async () => {
    const lrclibAsked = [];
    const yt = youtube([{ok: true, results: UPLOADS}]);
    const h = makeHarness({searchYoutube: yt.search, onSearch: candidate => lrclibAsked.push(candidate)});
    const found = await h.core.findSongByName({artist: 'Singer', title: 'Amazing Grace'});
    assert.equal(found.ok, true);
    assert.deepEqual(found.song, {artist: 'Singer', title: 'Amazing Grace', album: 'Hymns', duration: 200, lyrics: 'timed', lrclibId: 1});
    assert.equal(found.picked, 'topicaudio1');
    assert.deepEqual(found.candidates.map(c => [c.videoId, c.fits, c.offBy]),
        [['topicaudio1', true, 1], ['fanupload01', true, 0], ['liveversion', false, 41]]);
    assert.equal(found.answered, undefined, 'the LRCLIB answers stay inside');
    assert.deepEqual(yt.queries, ['Singer Amazing Grace']);
    assert.equal(lrclibAsked.length, 1, 'an exact timed match settles the LRCLIB lookup');

    const again = await h.core.findSongByName({artist: 'Singer', title: 'Amazing Grace'});
    assert.equal(again.picked, 'topicaudio1');
    assert.equal(yt.queries.length, 1, 'YouTube answered from the cache');
    assert.equal(lrclibAsked.length, 1, 'LRCLIB answered from the cache');
});

test('a song by name refuses with the uploads it found when none has the song\'s length, and says why otherwise', async () => {
    const yt = youtube([{ok: true, results: [UPLOADS[0]]}]);
    const h = makeHarness({searchYoutube: yt.search});
    const refused = await h.core.findSongByName({artist: 'Singer', title: 'Amazing Grace'});
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 422);
    assert.equal(refused.code, 'no_recording_of_that_length');
    assert.equal(refused.error, 'No upload is within 3 s of the song\'s 3:20');
    assert.deepEqual(refused.candidates.map(c => c.videoId), ['liveversion']);
    assert.equal(refused.song.title, 'Amazing Grace');

    assert.equal((await h.core.findSongByName({artist: 'Singer', title: ''})).code, 'bad_request');
    const none = makeHarness({searchYoutube: yt.search, lrclib: () => []});
    assert.deepEqual(await none.core.findSongByName({artist: 'Nobody', title: 'Unknown Tune'}),
        {ok: false, status: 404, code: 'song_not_found', error: 'LRCLIB has no song "Unknown Tune" by Nobody'});
    const instrumental = makeHarness({searchYoutube: yt.search, lrclib: () => [{
        id: 5, trackName: 'Amazing Grace', artistName: 'Singer', albumName: 'Pipes', duration: 200, instrumental: true, plainLyrics: '', syncedLyrics: null,
    }]});
    const pipes = await instrumental.core.findSongByName({artist: 'Singer', title: 'Amazing Grace'});
    assert.equal(pipes.code, 'instrumental');
    assert.equal(pipes.status, 422);
});

test('YouTube is searched at most once every 10 s, and not for 10 min after a failed search', async () => {
    const yt = youtube([
        {ok: false, error: 'ERROR: [youtube] Sign in to confirm you\'re not a bot'},
        {ok: true, results: UPLOADS},
        {ok: true, results: UPLOADS},
    ]);
    const lrclib = candidate => [{id: candidate.title.length, trackName: candidate.title, artistName: 'Singer', albumName: '', duration: 200,
        instrumental: false, plainLyrics: 'words', syncedLyrics: LRC}];
    const h = makeHarness({searchYoutube: yt.search, lrclib});
    const failed = await h.core.findSongByName({artist: 'Singer', title: 'Amazing Grace'});
    assert.deepEqual([failed.status, failed.code], [502, 'youtube_failed']);
    assert.match(failed.error, /not a bot/u);
    const paused = await h.core.findSongByName({artist: 'Singer', title: 'Amazing Grace'});
    assert.deepEqual([paused.status, paused.code], [503, 'youtube_wait']);
    assert.match(paused.error, /try again in 600 s/u);
    assert.equal(yt.queries.length, 1);

    h.advance(10 * 60 * 1000);
    assert.equal((await h.core.findSongByName({artist: 'Singer', title: 'Amazing Grace'})).ok, true);
    const tooSoon = await h.core.findSongByName({artist: 'Singer', title: 'Wondrous Love'});
    assert.deepEqual([tooSoon.status, tooSoon.code], [503, 'youtube_wait']);
    h.advance(10_000);
    assert.equal((await h.core.findSongByName({artist: 'Singer', title: 'Wondrous Love'})).ok, true);
    assert.equal(yt.queries.length, 3);
});

test('LRCLIB searches for a song by name go through the request budget', async () => {
    const yt = youtube([{ok: true, results: UPLOADS}]);
    const lrclib = candidate => [{id: candidate.title.length, trackName: candidate.title, artistName: 'Singer', albumName: '', duration: 200,
        instrumental: false, plainLyrics: 'words', syncedLyrics: LRC}];
    const h = makeHarness({searchYoutube: yt.search, lrclib, budgetWindows: [{seconds: 3600, limit: 1}]});
    assert.equal((await h.core.findSongByName({artist: 'Singer', title: 'Amazing Grace'})).ok, true);
    const spent = await h.core.findSongByName({artist: 'Singer', title: 'Wondrous Love'});
    assert.deepEqual([spent.status, spent.code], [503, 'lrclib_wait']);
    assert.match(spent.error, /LRCLIB request budget spent; try again in \d+ s/u);
});

test('making a sheet by name extracts the chosen upload with LRCLIB\'s lyrics, only an upload of the song\'s length', async () => {
    const extractions = [];
    let finish;
    const yt = youtube([{ok: true, results: UPLOADS}]);
    const h = makeHarness({
        searchYoutube: yt.search,
        generateScore: request => {
            extractions.push(request);
            return {promise: new Promise(resolve => { finish = resolve; }), cancel: () => {}};
        },
    });
    const live = await h.core.makeSheetByName({artist: 'Singer', title: 'Amazing Grace', videoId: 'liveversion'});
    assert.deepEqual([live.status, live.code, live.error], [422, 'not_a_match', 'That upload is 41 s longer than the song: another recording']);
    assert.equal((await h.core.makeSheetByName({artist: 'Singer', title: 'Amazing Grace', videoId: 'bad id'})).code, 'bad_video_id');

    const made = await h.core.makeSheetByName({artist: 'Singer', title: 'Amazing Grace', videoId: 'fanupload01'});
    assert.equal(made.ok, true);
    assert.equal(made.recording.videoId, 'fanupload01');
    assert.equal(extractions.length, 1);
    assert.equal(extractions[0].videoId, 'fanupload01');
    assert.equal(extractions[0].overrideDurationCap, false, 'the duration cap holds for a song by name');
    assert.deepEqual(extractions[0].lyricLines.map(line => line.time), [10, 16]);
    const record = h.saved.videos.get('fanupload01');
    assert.equal(record.identity.source, 'song-name');
    assert.equal(record.identity.durationSeconds, 200);
    assert.deepEqual([record.identity.artist, record.identity.title], ['Singer', 'Amazing Grace']);
    assert.equal(record.lookup.status, 'timed');
    assert.equal(record.candidates[0].timed, true);

    const busy = await h.core.makeSheetByName({artist: 'Singer', title: 'Amazing Grace', videoId: 'topicaudio1'});
    assert.deepEqual([busy.status, busy.code], [409, 'busy']);
    finish({...structuredClone(SAMPLE_SCORE), heardWords: []});
    await h.flush();
    assert.equal(h.saved.scores.get('fanupload01').status, 'ready');
    assert.equal(yt.queries.length, 1, 'the second step reads the first step\'s searches from the caches');
});

test('a song by name keeps the duration cap and does not extract a ready sheet or a song without singing again', async () => {
    const extractions = [];
    const harness = (answers, options = {}) => makeHarness({
        searchYoutube: youtube(answers).search,
        generateScore: request => {
            extractions.push(request);
            return {promise: new Promise(() => {}), cancel: () => {}};
        },
        ...options,
    });
    const short = harness([{ok: true, results: UPLOADS}], {maxScoreDurationSeconds: 180});
    assert.deepEqual(await short.core.makeSheetByName({artist: 'Singer', title: 'Amazing Grace', videoId: 'fanupload01'}), {
        ok: false, status: 422, code: 'too_long',
        error: 'That upload is 3:20; sheets are made for songs up to 3:00 (scoreGenerator.maxDurationSeconds in settings.json)',
    });

    const ready = harness([{ok: true, results: UPLOADS}]);
    ready.saved.scores.set('fanupload01', {...structuredClone(SAMPLE_SCORE), version: 2, videoId: 'fanupload01', status: 'ready', at: 1});
    const answer = await ready.core.makeSheetByName({artist: 'Singer', title: 'Amazing Grace', videoId: 'fanupload01'});
    assert.deepEqual([answer.ok, answer.ready, answer.videoId], [true, true, 'fanupload01']);

    const silent = harness([{ok: true, results: UPLOADS}]);
    silent.saved.scores.set('fanupload01', {version: 2, videoId: 'fanupload01', status: 'skipped', at: 1, code: 'no-singing', error: 'No singing found in this recording'});
    assert.deepEqual(await silent.core.makeSheetByName({artist: 'Singer', title: 'Amazing Grace', videoId: 'fanupload01'}),
        {ok: false, status: 422, code: 'no_singing', error: 'No singing found in this recording'});
    assert.equal(extractions.length, 0);

    const manual = harness([], {maxScoreDurationSeconds: 180});
    manual.report(10.5, true);
    await manual.flush();
    manual.core.command({op: 'generateScore'});
    assert.equal(extractions.at(-1).overrideDurationCap, true, 'a sheet asked for while the song plays may be any length');
});

test('a song by name fills in lyrics for a video it knew without any, and keeps lyrics chosen before', async () => {
    const makeWith = record => {
        const h = makeHarness({
            searchYoutube: youtube([{ok: true, results: UPLOADS}]).search,
            generateScore: () => ({promise: new Promise(() => {}), cancel: () => {}}),
        });
        h.saved.videos.set('fanupload01', record);
        return h;
    };
    const identity = {videoTitle: 'Amazing Grace', channel: 'Fan Uploads', durationSeconds: 200, musical: true,
        title: 'Amazing Grace', artist: 'Fan', album: '', year: '', source: 'metadata', reliable: false};
    const bare = makeWith({videoId: 'fanupload01', identity, candidates: [], chosenId: null, offsetSeconds: 0,
        lookup: {status: 'none', at: 1, queries: [], version: 1, duration: 200}});
    assert.equal((await bare.core.makeSheetByName({artist: 'Singer', title: 'Amazing Grace', videoId: 'fanupload01'})).ok, true);
    const filled = bare.saved.videos.get('fanupload01');
    assert.equal(filled.identity.artist, 'Fan', 'the identity it had stays');
    assert.equal(filled.lookup.status, 'timed');
    assert.equal(filled.candidates[0].id, 1);

    const typed = {id: 'custom-1', custom: true, timed: false, plainLyrics: 'Words the owner typed', syncedLyrics: null,
        trackName: 'Amazing Grace', artistName: 'Fan', albumName: '', duration: 200, score: 0, matches: {}};
    const chosen = makeWith({videoId: 'fanupload01', identity, candidates: [typed], chosenId: 'custom-1', offsetSeconds: 0,
        lookup: {status: 'none', at: 1, queries: [], version: 1, duration: 200}});
    assert.equal((await chosen.core.makeSheetByName({artist: 'Singer', title: 'Amazing Grace', videoId: 'fanupload01'})).ok, true);
    const kept = chosen.saved.videos.get('fanupload01');
    assert.deepEqual([kept.chosenId, kept.candidates.map(c => c.id)], ['custom-1', ['custom-1']], 'the owner\'s lyrics stay');
});

test('a song by name refuses a title with no words, and every failed YouTube search pauses searching', async () => {
    const asked = [];
    const h = makeHarness({searchYoutube: youtube([{ok: true, results: UPLOADS}]).search, onSearch: candidate => asked.push(candidate)});
    for (const title of ['\'\'', '[Official]', '!!!', '?!']) {
        assert.deepEqual(await h.core.findSongByName({artist: 'Singer', title}),
            {ok: false, status: 400, code: 'bad_request', error: 'Name the song in words: the title given has none to search for'});
    }
    assert.equal(asked.length, 0, 'LRCLIB is not asked');
    // An artist may be all punctuation: the band "!!!".
    await h.core.findSongByName({artist: '!!!', title: 'Amazing Grace'});
    assert.deepEqual(asked.map(c => [c.artist, c.title]), [['!!!', 'Amazing Grace']]);

    const failures = [
        () => Promise.reject(new Error('the extractor could not be started')),
        {ok: true, results: [{...UPLOADS[0], channel: null}]},
    ];
    for (const failure of failures) {
        const yt = youtube([failure]);
        const failing = makeHarness({searchYoutube: yt.search});
        const failed = await failing.core.findSongByName({artist: 'Singer', title: 'Amazing Grace'});
        assert.deepEqual([failed.status, failed.code], [502, 'youtube_failed']);
        assert.match(failed.error, /could not be started|lacks a video id, title, channel or length/u);
        const paused = await failing.core.findSongByName({artist: 'Singer', title: 'Amazing Grace'});
        assert.deepEqual([paused.status, paused.code], [503, 'youtube_wait']);
        assert.match(paused.error, /try again in 600 s/u);
    }
});

test('shutdown waits for an LRCLIB search under way, saves its answer, and asks LRCLIB nothing more', async () => {
    const answers = [];
    const asked = [];
    // Each search waits for the test to answer it. The song by name has two
    // queries (with and without "(Live)"); the lookup while playing has one.
    const lrclib = () => new Promise(resolve => answers.push(() => resolve([])));
    for (const via of ['song by name', 'lookup while playing']) {
        answers.length = 0;
        asked.length = 0;
        const h = makeHarness({searchYoutube: youtube([]).search, lrclib, onSearch: candidate => asked.push(candidate)});
        const request = via === 'song by name'
            ? h.core.findSongByName({artist: 'Singer', title: 'Amazing Grace (Live)'})
            : (h.report(10, true), null);
        await h.flush();
        assert.equal(asked.length, 1, via);
        let stopped = false;
        const stopping = h.core.shutdown().then(() => { stopped = true; });
        await h.flush();
        assert.equal(stopped, false, `${via}: shutdown waits for the search`);
        const budget = structuredClone(h.saved.budget);
        answers[0]();
        await stopping;
        assert.equal(h.saved.searches.size, 1, `${via}: the answer is saved before shutdown ends`);
        assert.equal(asked.length, 1, `${via}: no further search`);
        assert.deepEqual(h.saved.budget, budget, `${via}: no budget spent after shutdown began`);
        if (request)
            assert.deepEqual(await request, {ok: false, status: 503, code: 'stopping', error: 'The service is stopping; try again once it has started again'});
        else
            assert.equal(h.saved.videos.get('grace001').lookup.status, 'none', 'the finished lookup is saved before shutdown ends');
    }
});

test('shutdown stops a running YouTube search and waits for it; the request it served starts nothing', async () => {
    let settle;
    const yt = youtube([() => new Promise(resolve => { settle = resolve; })]);
    const extractions = [];
    const h = makeHarness({
        searchYoutube: yt.search,
        generateScore: request => {
            extractions.push(request);
            return {promise: new Promise(() => {}), cancel: () => {}};
        },
    });
    const asked = h.core.makeSheetByName({artist: 'Singer', title: 'Amazing Grace', videoId: 'fanupload01'});
    await h.flush();
    let stopped = false;
    const stopping = h.core.shutdown().then(() => { stopped = true; });
    assert.deepEqual(yt.cancelled, ['Singer Amazing Grace']);
    await h.flush();
    assert.equal(stopped, false, 'shutdown waits for the search to exit');
    settle({ok: false, error: 'cancelled'});
    await stopping;
    assert.deepEqual(await asked, {ok: false, status: 503, code: 'stopping', error: 'The service is stopping; try again once it has started again'});
    assert.equal(extractions.length, 0);
});

test('scoreFor serves a stored or extracting song-by-name score without mutating caches for unknown ids', async () => {
    let settleScore;
    let emitStage;
    const yt = youtube([() => ({ok: true, results: [
        {videoId: 'sbnvid00001', title: 'Amazing Grace (Audio)', channel: 'Singer - Topic', duration: 200},
    ]})]);
    const h = makeHarness({
        searchYoutube: yt.search,
        generateScore: req => {
            emitStage = req.onStage;
            return {
                promise: new Promise(resolve => { settleScore = resolve; }),
                cancel: () => {},
            };
        },
    });

    assert.equal(h.core.scoreFor('../bad'), null);
    assert.equal(h.core.scoreFor(''), null);

    // Unknown valid id returns idle/inactive and must not pollute saved/in-memory maps.
    const unknown = h.core.scoreFor('unknown0001');
    assert.deepEqual([unknown.active, unknown.videoId, unknown.status, unknown.score, unknown.clock],
        [false, 'unknown0001', 'idle', null, null]);
    assert.equal(h.saved.videos.has('unknown0001'), false);
    assert.equal(h.core._videos.has('unknown0001'), false);
    assert.equal(h.core._scores.has('unknown0001'), false);

    // Start extraction by name with no active browser tab playing.
    const started = await h.core.makeSheetByName({artist: 'Singer', title: 'Amazing Grace', videoId: 'sbnvid00001'});
    assert.equal(started.ok, true);
    const running = h.core.scoreFor('sbnvid00001');
    assert.equal(running.active, true);
    assert.equal(running.status, 'running');
    assert.equal(running.clock, null);
    assert.match(running.title, /Singer.*Amazing Grace/u);

    emitStage('vocal');
    const stageUpdate = h.core.scoreFor('sbnvid00001');
    assert.equal(stageUpdate.stage, 'vocal');
    assert.ok(stageUpdate.message.length > 0);

    settleScore({...structuredClone(SAMPLE_SCORE), heardWords: []});
    await h.flush();
    const ready = h.core.scoreFor('sbnvid00001');
    assert.equal(ready.active, true);
    assert.equal(ready.status, 'ready');
    assert.equal(ready.score.videoId, 'sbnvid00001');
    assert.ok(ready.lyricsLines.length > 0, 'includes LRCLIB synced lines stored during makeSheetByName');
    assert.equal(ready.clock, null);

    // When a song IS actively playing, scoreFor delegates to scorePayload() with its live clock.
    h.report(12, true);
    await h.flush();
    const active = h.core.scoreFor('grace001');
    assert.equal(active.videoId, 'grace001');
    assert.equal(active.clock?.mediaTime, 12);
});
