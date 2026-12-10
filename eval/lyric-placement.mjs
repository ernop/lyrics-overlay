#!/usr/bin/env node
// Measures how lyric words land on the melody, on the songs the service has
// analysed: each ready score with the synced lyric set chosen for its video.
// Prints counts only, never lyric text, so its output can go in
// docs/benchmark.md ("Lyric placement").
//
//   node eval/lyric-placement.mjs --state <the service's stateDir> [--json]

import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {parseSyncedLyrics} from '../shared/lrc.js';
import {produceLeadSheet} from '../shared/lead-sheet-producer.js';
import {alignDisplayWordsToAudio, applyScoreEdits, parseDisplayWords} from '../shared/score-layout.js';

// The producer's window for a word on a note start (shared/lead-sheet-producer.js).
const WORD_BEFORE_NOTE_SECONDS = 0.45;
const WORD_AFTER_NOTE_SECONDS = 0.3;

const normalize = text => String(text ?? '').normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase()
    .replace(/['’`]/gu, '').replace(/[^\p{L}\p{N}]/gu, '');

function editRatio(a, b) {
    const row = Array.from({length: b.length + 1}, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
        let diagonal = row[0];
        row[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const above = row[j];
            row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
            diagonal = above;
        }
    }
    return 1 - row[b.length] / Math.max(a.length, b.length, 1);
}

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Ready version-2 scores with the chosen synced lyric set, as lyric lines on the score's clock. */
export function loadSongs(stateDir) {
    const scoresDir = path.join(stateDir, 'scores');
    if (!fs.existsSync(scoresDir))
        throw new Error(`lyric-placement: ${scoresDir} does not exist; pass the service's stateDir`);
    const songs = [];
    for (const file of fs.readdirSync(scoresDir).filter(name => name.endsWith('.json')).sort()) {
        const record = readJson(path.join(scoresDir, file));
        if (record.version !== 2 || record.status !== 'ready')
            continue;
        const videoFile = path.join(stateDir, 'videos', `${record.videoId}.json`);
        if (!fs.existsSync(videoFile))
            continue;
        const video = readJson(videoFile);
        const chosen = (video.candidates ?? []).find(candidate => candidate.id === video.chosenId);
        if (!chosen?.syncedLyrics)
            continue;
        const offset = Number(video.offsetSeconds) || 0;
        const lines = parseSyncedLyrics(chosen.syncedLyrics).filter(line => line.text)
            .map(line => ({time: line.time - offset, text: line.text})).sort((a, b) => a.time - b.time);
        if (lines.length)
            songs.push({record, lines});
    }
    return songs;
}

/** Why lyric words are not matched to the vocal's Whisper words. */
function alignmentCauses({record, lines}, add) {
    const heardWords = (record.words ?? []).map(w => ({norm: normalize(w.word), start: Number(w.start), end: Number(w.end)}))
        .filter(w => w.norm);
    let words = 0;
    let unmatched = 0;
    lines.forEach((line, i) => {
        const end = i + 1 < lines.length ? lines[i + 1].time : Math.max(Number(record.duration), line.time + 4);
        const timed = alignDisplayWordsToAudio(parseDisplayWords(line.text), record.words ?? [], line.time, end);
        const missed = timed.filter(w => !w.matched);
        words += timed.length;
        unmatched += missed.length;
        if (!missed.length)
            return;
        const inWindow = heardWords.filter(w => w.end >= line.time - 1.5 && w.start <= end + 1.5);
        const used = new Set(timed.filter(w => w.matched).map(w => w.start));
        const spare = inWindow.filter(w => !used.has(w.start));
        timed.forEach((word, k) => {
            if (word.matched)
                return;
            const norm = normalize(word.text);
            if (missed.length === timed.length) {
                add(inWindow.length ? 'whole line: Whisper heard other words' : 'whole line: Whisper heard nothing');
                return;
            }
            const neighbours = [k > 0 ? normalize(timed[k - 1].text) + norm : null, k + 1 < timed.length ? norm + normalize(timed[k + 1].text) : null];
            const split = spare.some((w, j) => j + 1 < spare.length && w.norm + spare[j + 1].norm === norm);
            if (split || spare.some(w => neighbours.includes(w.norm) || w.norm === norm) || /\d/u.test(norm))
                add('heard: split, joined, digits or out of order');
            else if (norm.length <= 2)
                add('a 1-2 letter word Whisper dropped');
            else if (spare.some(w => editRatio(norm, w.norm) >= 0.4))
                add('heard differently (similarity 0.40-0.62)');
            else
                add('Whisper heard other words there');
        });
    });
    return {words, unmatched};
}

/** Whether each lyric word got a note of its own, and why not. */
function placementCauses({record, lines}) {
    const {sheet, sources} = produceLeadSheet(record, {
        lyricLines: lines, scaleSnap: 'soft', song: {title: null, artist: null},
        source: {kind: 'youtube', videoId: record.videoId}, generatedAt: '2026-01-01T00:00:00Z',
    });
    const score = applyScoreEdits(record);
    const timedWords = lines.flatMap((line, i) => {
        const end = i + 1 < lines.length ? lines[i + 1].time : Math.max(Number(record.duration), line.time + 4);
        return alignDisplayWordsToAudio(parseDisplayWords(line.text), score.words ?? [], line.time, end);
    });
    const perEntry = sheet.lyrics.map(lyric => lyric.text.split(' ').length);
    const entries = sheet.lyrics.length;
    const stacked = perEntry.filter(count => count > 1).length;
    const at = new Map(sheet.melody.map(note => [`${note.bar}:${note.tick}`, note.id]));
    const notesWithLyric = new Set(sheet.lyrics.map(lyric => at.get(`${lyric.bar}:${lyric.tick}`)).filter(Boolean)).size;
    const causes = {};
    const add = cause => { causes[cause] = (causes[cause] ?? 0) + 1; };
    const result = {entries, stacked, notes: sheet.melody.length, notesWithLyric, words: timedWords.length, causes: null};
    // Causes need each entry's words; skip a song whose entries do not split back into its words.
    if (perEntry.reduce((a, b) => a + b, 0) !== timedWords.length)
        return result;
    const vocal = score.notes.filter(note => Number(note.voice) !== 2).sort((a, b) => a.start - b.start);
    const kept = new Set(Object.entries(sources).filter(([id]) => id.startsWith('m-')).map(([, s]) => s.recordId));
    const used = new Set(sheet.lyrics.map(lyric => at.get(`${lyric.bar}:${lyric.tick}`)).filter(Boolean).map(id => sources[id].recordId));
    let w = 0;
    for (const count of perEntry) {
        for (let k = 0; k < count; k++, w++) {
            const word = timedWords[w];
            if (k === 0) {
                add('own note');
                continue;
            }
            if (!word.matched) {
                add('not heard: its line has fewer free notes than words');
                continue;
            }
            const t = word.start;
            const near = vocal.filter(note => note.start >= t - WORD_BEFORE_NOTE_SECONDS && note.start <= t + WORD_AFTER_NOTE_SECONDS);
            if (near.some(note => kept.has(String(note.id)))) {
                const free = vocal.some(note => kept.has(String(note.id)) && !used.has(String(note.id)) && Math.abs(note.start - t) <= 1);
                add(free ? 'heard: crowded, a free note start within 1 s' : 'heard: crowded, faster than the grid or the melody');
            } else if (near.length) {
                add('heard: its note start was dropped by the producer');
            } else if (vocal.some(note => note.start < t && note.end > t)) {
                add('heard: inside a held note');
            } else {
                add(vocal.some(note => Math.abs(note.start - t) <= 1) ? 'heard: nearest note start 0.3-1.0 s away' : 'heard: no vocal note within 1 s');
            }
        }
    }
    result.causes = causes;
    return result;
}

export function measureLyrics(stateDir) {
    const songs = loadSongs(stateDir);
    const alignment = {words: 0, unmatched: 0, causes: {}};
    const placement = {entries: 0, stacked: 0, notes: 0, notesWithLyric: 0, classifiedSongs: 0, words: 0, causes: {}};
    for (const song of songs) {
        const a = alignmentCauses(song, cause => { alignment.causes[cause] = (alignment.causes[cause] ?? 0) + 1; });
        alignment.words += a.words;
        alignment.unmatched += a.unmatched;
        const p = placementCauses(song);
        for (const key of ['entries', 'stacked', 'notes', 'notesWithLyric'])
            placement[key] += p[key];
        if (!p.causes)
            continue;
        placement.classifiedSongs++;
        placement.words += p.words;
        for (const [cause, n] of Object.entries(p.causes))
            placement.causes[cause] = (placement.causes[cause] ?? 0) + n;
    }
    return {songs: songs.length, alignment, placement};
}

function percent(part, whole) {
    return `${(100 * part / Math.max(1, whole)).toFixed(1)} %`;
}

function printSummary({songs, alignment, placement}) {
    console.log(`${songs} songs with a ready score and synced lyrics`);
    console.log(`\nLyric words matched to Whisper words: ${alignment.words - alignment.unmatched} of ${alignment.words} (${percent(alignment.words - alignment.unmatched, alignment.words)})`);
    for (const [cause, n] of Object.entries(alignment.causes).sort((a, b) => b[1] - a[1]))
        console.log(`${String(n).padStart(7)}  ${percent(n, alignment.unmatched).padStart(7)}  ${cause}`);
    const own = placement.causes['own note'] ?? 0;
    const without = placement.words - own;
    console.log(`\nLyric entries holding more than one word: ${placement.stacked} of ${placement.entries} (${percent(placement.stacked, placement.entries)})`);
    console.log(`Melody notes with a lyric: ${placement.notesWithLyric} of ${placement.notes} (${percent(placement.notesWithLyric, placement.notes)})`);
    console.log(`Words without a note of their own (${placement.classifiedSongs} songs whose entries split back into words): ${without} of ${placement.words} (${percent(without, placement.words)})`);
    for (const [cause, n] of Object.entries(placement.causes).filter(([cause]) => cause !== 'own note').sort((a, b) => b[1] - a[1]))
        console.log(`${String(n).padStart(7)}  ${percent(n, without).padStart(7)}  ${cause}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
    const args = process.argv.slice(2);
    const at = args.indexOf('--state');
    if (at < 0 || !args[at + 1])
        throw new Error('usage: node eval/lyric-placement.mjs --state <the service\'s stateDir> [--json]');
    const result = measureLyrics(args[at + 1]);
    if (args.includes('--json'))
        console.log(JSON.stringify(result, null, 2));
    else
        printSummary(result);
}
