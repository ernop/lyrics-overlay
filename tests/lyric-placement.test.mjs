import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {measureLyrics} from '../eval/lyric-placement.mjs';

// A made-up song in a made-up service state folder: four sung words, one
// note each, and a synced lyric line chosen for the video.
function stateWith(t, {words}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyric-placement-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    fs.mkdirSync(path.join(dir, 'scores'));
    fs.mkdirSync(path.join(dir, 'videos'));
    const beats = Array.from({length: 40}, (_, i) => i * 0.5);
    fs.writeFileSync(path.join(dir, 'scores', 'abcdefghijk.json'), JSON.stringify({
        version: 2, status: 'ready', videoId: 'abcdefghijk', duration: 20, bpm: 120, meter: [4, 4],
        key: {root: 7, type: 'major'}, beats, downbeats: beats.filter((_, i) => i >= 2 && (i - 2) % 4 === 0),
        chords: [{start: 1.0, end: 5.0, root: 7, quality: 'major', symbol: 'G'}],
        notes: [
            {id: 1, start: 1.0, end: 1.45, pitch: 67}, {id: 2, start: 1.5, end: 1.95, pitch: 69},
            {id: 3, start: 2.0, end: 2.9, pitch: 71}, {id: 4, start: 3.0, end: 3.9, pitch: 72},
        ],
        words,
    }));
    fs.writeFileSync(path.join(dir, 'videos', 'abcdefghijk.json'), JSON.stringify({
        chosenId: 'c1', offsetSeconds: 0,
        candidates: [{id: 'c1', syncedLyrics: '[00:00.90]Down the lantern road\n[00:05.00]\n'}],
    }));
    return dir;
}

const heard = [
    {start: 1.0, end: 1.4, word: 'Down'}, {start: 1.5, end: 1.9, word: 'the'},
    {start: 2.0, end: 2.8, word: 'lantern'}, {start: 3.0, end: 3.8, word: 'road'},
];

test('every word heard and on its own note', t => {
    const {songs, alignment, placement} = measureLyrics(stateWith(t, {words: heard}));
    assert.equal(songs, 1);
    assert.deepEqual([alignment.words, alignment.unmatched], [4, 0]);
    assert.deepEqual([placement.entries, placement.stacked, placement.words], [4, 0, 4]);
    assert.deepEqual(placement.causes, {'own note': 4});
});

test('a word Whisper heard as another word is counted, by kind, never by text', t => {
    const {alignment} = measureLyrics(stateWith(t, {words: heard.map(w => (w.word === 'lantern' ? {...w, word: 'harbour'} : w))}));
    assert.equal(alignment.unmatched, 1);
    assert.deepEqual(alignment.causes, {'Whisper heard other words there': 1});
    assert.doesNotMatch(JSON.stringify(alignment), /lantern|harbour/u);
});

test('a folder that is not the service state is refused', () => {
    assert.throws(() => measureLyrics(os.tmpdir() + '/no-such-state'), /pass the service's stateDir/u);
});
