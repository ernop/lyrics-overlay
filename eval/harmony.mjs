#!/usr/bin/env node
// Harmony parts for every stored song, counted (docs/benchmark.md,
// "Harmony parts"). Reads L2 sheets from the running service; prints counts
// only, never song names or lyrics.
//
//   node eval/harmony.mjs [--service http://127.0.0.1:8792]

import {harmonize} from '../shared/harmony.js';

const args = process.argv.slice(2);
const serviceAt = args.indexOf('--service');
if (serviceAt >= 0 && !args[serviceAt + 1])
    throw new Error('--service needs a URL');
const service = serviceAt >= 0 ? args[serviceAt + 1] : 'http://127.0.0.1:8792';

async function getJson(url) {
    const response = await fetch(url);
    const text = await response.text();
    let body;
    try {
        body = JSON.parse(text);
    } catch {
        throw new Error(`${url}: HTTP ${response.status}, not JSON: ${text.slice(0, 120)}`);
    }
    if (!response.ok)
        throw new Error(`${url}: HTTP ${response.status} ${body.code ?? ''} ${body.error ?? ''}`);
    return body;
}

// Voices set around each melody's median pitch, so every song is sung by
// singers it suits.
const LAYOUTS = {
    'two below': m => [{name: 'Lead', melody: true}, {name: 'Upper', low: m - 12, high: m + 1}, {name: 'Lower', low: m - 19, high: m - 5}],
    'one above, one below': m => [{name: 'Above', low: m, high: m + 12}, {name: 'Lead', melody: true}, {name: 'Below', low: m - 12, high: m}],
    'three below': m => [{name: 'Lead', melody: true}, {name: 'First', low: m - 10, high: m + 2}, {name: 'Second', low: m - 15, high: m - 3}, {name: 'Bass', low: m - 24, high: m - 9}],
};

const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

const {songs} = await getJson(`${service}/api/stored-scores`);
const sheets = [];
for (const song of songs.filter(s => s.status === 'ready'))
    sheets.push(await getJson(`${service}/api/lead-sheet?videoId=${encodeURIComponent(song.videoId)}&level=L2`));
console.log(`${sheets.length} songs, ${sheets.reduce((n, s) => n + s.melody.length, 0)} melody notes`);
for (const [name, layout] of Object.entries(LAYOUTS)) {
    const t = {notes: 0, partNotes: 0, rests: 0, repeats: 0, melodyRepeats: 0, leapsOverFour: 0, leapsOverSeven: 0, nonChordOnStrong: 0, strongWithChord: 0, parallels: 0, ms: 0};
    for (const sheet of sheets) {
        const started = performance.now();
        const {report} = harmonize(sheet, {voices: layout(median(sheet.melody.map(n => n.midi)))});
        t.ms = Math.max(t.ms, performance.now() - started);
        t.notes += report.notes;
        t.melodyRepeats += sheet.melody.filter((n, i) => i > 0 && n.midi === sheet.melody[i - 1].midi).length;
        t.parallels += report.parallels;
        for (const part of report.parts) {
            t.partNotes += report.notes;
            for (const k of ['rests', 'repeats', 'leapsOverFour', 'leapsOverSeven', 'nonChordOnStrong', 'strongWithChord'])
                t[k] += part[k];
        }
    }
    const pct = (a, b) => `${(100 * a / b).toFixed(1)} %`;
    console.log(`${name}: rests ${pct(t.rests, t.partNotes)}, repeated notes ${pct(t.repeats, t.partNotes)} (melody ${pct(t.melodyRepeats, t.notes)}), leaps > 4 ${pct(t.leapsOverFour, t.partNotes)}, > 7 ${pct(t.leapsOverSeven, t.partNotes)}, off the chord on strong beats ${pct(t.nonChordOnStrong, t.strongWithChord)}, parallel fifths/octaves ${pct(t.parallels, t.notes)} of moves, slowest song ${Math.round(t.ms)} ms`);
}
