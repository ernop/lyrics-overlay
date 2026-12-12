// A song asked for by name, with no video playing: which YouTube upload is
// the recording LRCLIB's lyrics were timed to (docs/product.md, "A song by
// name uses the recording of matching length"). Pure; the searches run in
// core.js, LRCLIB's through its request budget and caches.

import {isValidVideoId} from './report-schema.js';

/**
 * Farther than this from LRCLIB's length is another recording: YouTube
 * lengths are whole seconds and uploads often add a second of silence,
 * while live and extended versions differ by ten seconds or more.
 */
export const MAX_LENGTH_DIFF_SECONDS = 3;
const TOPIC_CHANNEL = / - Topic$/u;

/**
 * The extractor's search answer (`generate-score.py --search-youtube`),
 * checked: each upload's id, title, channel and length in seconds.
 * @returns {{videoId: string, title: string, channel: string, duration: number}[]}
 */
export function checkedSearchResults(results) {
    if (!Array.isArray(results))
        throw new Error('YouTube search answer has no results list');
    return results.map((result, idx) => {
        const ok = result && isValidVideoId(result.videoId) && typeof result.title === 'string'
            && typeof result.channel === 'string' && Number.isFinite(result.duration) && result.duration > 0;
        if (!ok)
            throw new Error(`YouTube search result ${idx + 1} lacks a video id, title, channel or length`);
        return {videoId: result.videoId, title: result.title, channel: result.channel, duration: result.duration};
    });
}

/**
 * Every upload, with how far its length is from the song's (`offBy`,
 * seconds, positive when longer) and whether it is that recording
 * (`fits`). Those that fit come first: an "Artist - Topic" upload (the
 * label's own audio of the album recording), then the closest length,
 * then YouTube's order; the rest follow, closest first.
 * @param {number} songDuration LRCLIB's length of the song, seconds
 * @param {{videoId: string, title: string, channel: string, duration: number}[]} results in YouTube's order
 */
export function rankRecordings(songDuration, results) {
    const rows = results.map((result, order) => {
        const diff = result.duration - songDuration;
        return {
            ...result,
            offBy: Math.round(diff * 10) / 10,
            fits: Math.abs(diff) <= MAX_LENGTH_DIFF_SECONDS,
            topic: TOPIC_CHANNEL.test(result.channel),
            order,
        };
    });
    rows.sort((a, b) => {
        if (a.fits !== b.fits)
            return a.fits ? -1 : 1;
        if (a.fits && a.topic !== b.topic)
            return a.topic ? -1 : 1;
        if (Math.abs(a.offBy) !== Math.abs(b.offBy))
            return Math.abs(a.offBy) - Math.abs(b.offBy);
        return a.order - b.order;
    });
    return rows.map(({order: _order, ...row}) => row);
}
