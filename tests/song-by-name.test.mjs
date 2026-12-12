// The recording chosen for a song asked for by name (docs/product.md, "A
// song by name uses the recording of matching length").

import assert from 'node:assert/strict';
import test from 'node:test';

import {MAX_LENGTH_DIFF_SECONDS, checkedSearchResults, rankRecordings} from '../service/song-by-name.js';

const upload = (videoId, duration, channel = 'Fan Uploads') => ({videoId, title: `Song ${videoId}`, channel, duration});

test('uploads within 3 s fit; an Artist - Topic upload goes first, then the closest, then YouTube\'s order', () => {
    assert.equal(MAX_LENGTH_DIFF_SECONDS, 3);
    const ranked = rankRecordings(215, [
        upload('liveversion', 241),
        upload('closestfan1', 215),
        upload('topicaudio1', 217, 'The Singer - Topic'),
        upload('secondfan01', 214),
        upload('justoutside', 218.5),
        upload('sameasfirst', 215),
    ]);
    assert.deepEqual(ranked.map(r => [r.videoId, r.fits, r.offBy]), [
        ['topicaudio1', true, 2],
        ['closestfan1', true, 0],
        ['sameasfirst', true, 0],
        ['secondfan01', true, -1],
        ['justoutside', false, 3.5],
        ['liveversion', false, 26],
    ]);
    assert.equal(ranked[0].topic, true);
    assert.equal(ranked[1].topic, false);
});

test('a Topic upload of another length does not win: the length decides first', () => {
    const ranked = rankRecordings(200, [upload('topicextend', 260, 'The Singer - Topic'), upload('fanupload01', 201)]);
    assert.deepEqual(ranked.map(r => [r.videoId, r.fits]), [['fanupload01', true], ['topicextend', false]]);
});

test('a search answer missing an id, title, channel or length is refused, not patched', () => {
    assert.deepEqual(checkedSearchResults([upload('closestfan1', 215)]), [upload('closestfan1', 215)]);
    assert.throws(() => checkedSearchResults({}), /no results list/u);
    assert.throws(() => checkedSearchResults([{...upload('closestfan1', 215), channel: null}]), /result 1 lacks/u);
    assert.throws(() => checkedSearchResults([upload('bad id', 215)]), /result 1 lacks/u);
    assert.throws(() => checkedSearchResults([upload('closestfan1', 0)]), /result 1 lacks/u);
});
