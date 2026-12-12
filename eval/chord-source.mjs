#!/usr/bin/env node
// Reads each case's chords twice on the case's own beats (analysis.json):
// from the full mix and from the instrumental stem, and compares the two.
// Only the audio differs, so the difference is what the singers' notes did
// to the chords (docs/benchmark.md, "Chords from the instrumental").
// A case folder needs analysis.json and the stems that
// `eval/extract-corpus.mjs --keep-stems` keeps: <name>-mix.wav and
// <name>-instrumental.wav. With reference.json the chords are scored too.
// CPU only (the GPU hidden from the recognizer). Prints means per audio source, or every case with --json; case
// folders are named by whoever made them, so real cases should not be named
// after the song.
// usage: node eval/chord-source.mjs <corpus-dir> [--json]

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {analysisView, leadSheetView, scoreChords} from './metrics.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCES = Object.freeze(['mix', 'instrumental']);
const SEVENTHS = new Set(['dominant7', 'major7', 'minor7', 'half-diminished7', 'diminished7']);
const AGREEMENT_STEP_SECONDS = 0.1;

const DETECT = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
out = []
for job in json.load(sys.stdin):
    a = job["analysis"]
    out.append({source: gs._detect_chords(job[source], a["beats"], a["downbeats"], a["meter"], a["key"])
                for source in ${JSON.stringify(SOURCES)}})
print(json.dumps(out))
`;

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function stemOf(caseDir, files, source) {
    const matches = files.filter(name => name.endsWith(`-${source}.wav`));
    if (matches.length !== 1)
        throw new Error(`chord-source: ${caseDir} needs exactly one *-${source}.wav, has ${matches.length} (run eval/extract-corpus.mjs with --keep-stems)`);
    return path.join(caseDir, matches[0]);
}

function detectAll(jobs) {
    const run = spawnSync(path.join(repo, '.venv-score/bin/python'),
        ['-c', DETECT, path.join(repo, 'service', 'generate-score.py')], {
            input: JSON.stringify(jobs),
            encoding: 'utf8',
            env: {...process.env, CUDA_VISIBLE_DEVICES: ''},
            maxBuffer: 64 * 1024 * 1024,
        });
    if (run.error)
        throw new Error(`chord-source: could not start .venv-score's python: ${run.error.message}`);
    if (run.status !== 0)
        throw new Error(`chord-source: chord detection failed (exit ${run.status}): ${run.stderr.trim().split('\n').slice(-3).join(' | ')}`);
    return JSON.parse(run.stdout.trim().split('\n').at(-1));
}

/** Share of the song, sampled every 0.1 s from the first chord to the last, where both name the same root (silence counts as a root of its own). */
function rootAgreement(a, b) {
    const spans = [...a, ...b];
    if (!spans.length)
        return null;
    const from = Math.min(...spans.map(chord => chord.start));
    const to = Math.max(...spans.map(chord => chord.end));
    const rootAt = (chords, t) => chords.find(chord => chord.start <= t && t < chord.end)?.root ?? null;
    let same = 0;
    let total = 0;
    for (let t = from; t < to; t += AGREEMENT_STEP_SECONDS) {
        total += 1;
        if (rootAt(a, t) === rootAt(b, t))
            same += 1;
    }
    return same / total;
}

export function compareCase(caseDir, analysis, chordsBySource, reference) {
    const bars = Math.max(1, analysis.downbeats.length - 1);
    const views = {};
    const row = {case: path.basename(caseDir), bars};
    for (const source of SOURCES) {
        // N.C. is where a chord stops, not a chord: it is left out of the counts.
        const chords = chordsBySource[source].filter(chord => chord.quality !== 'no-chord');
        views[source] = analysisView({...analysis, chords: chordsBySource[source]});
        row[source] = {
            chords: chords.length,
            sevenths: chords.length ? chords.filter(chord => SEVENTHS.has(chord.quality)).length / chords.length : null,
            chordsPerBar: chords.length / bars,
            scores: reference ? scoreChords(reference, views[source]) : null,
        };
    }
    // On the chords as detected, where N.C. and a gap are a root of their
    // own: a chord one source lost must not count as agreeing.
    row.rootAgreement = rootAgreement(chordsBySource.mix, chordsBySource.instrumental);
    return row;
}

function mean(values) {
    const present = values.filter(value => value !== null && value !== undefined);
    return present.length ? present.reduce((sum, value) => sum + value, 0) / present.length : null;
}

const pct = value => (value === null ? '  -' : `${Math.round(value * 100)}`.padStart(3));

export function summarize(rows) {
    const lines = [`${rows.length} cases; means. sevenths = share of chords with a seventh`, ''];
    const scored = rows.filter(row => row.mix.scores);
    lines.push(`source        sevenths  chords/bar${scored.length ? '  root  majmin  exact' : ''}`);
    for (const source of SOURCES) {
        const sevenths = pct(mean(rows.map(row => row[source].sevenths)));
        const perBar = mean(rows.map(row => row[source].chordsPerBar)).toFixed(2);
        let line = `${source.padEnd(14)}${sevenths} %    ${perBar.padStart(6)}`;
        if (scored.length) {
            const score = key => pct(mean(scored.map(row => row[source].scores[key])));
            line += `     ${score('root')}    ${score('majmin')}    ${score('exact')}`;
        }
        lines.push(line);
    }
    lines.push('', `same root in both: ${pct(mean(rows.map(row => row.rootAgreement)))} % of the time`);
    if (scored.length) {
        const worse = scored.filter(row => row.instrumental.scores.majmin < row.mix.scores.majmin - 0.02);
        lines.push(`majmin down more than 2 points from the mix: ${worse.length} of ${scored.length}${worse.length ? ` (${worse.map(row => row.case).join(', ')})` : ''}`);
    }
    return lines.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const args = process.argv.slice(2);
    const dir = args.find(arg => !arg.startsWith('--'));
    if (!dir) {
        console.error('usage: node eval/chord-source.mjs <corpus-dir> [--json]');
        process.exit(2);
    }
    const caseDirs = fs.readdirSync(dir, {withFileTypes: true})
        .filter(entry => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, 'analysis.json')))
        .map(entry => path.join(dir, entry.name))
        .sort();
    if (!caseDirs.length)
        throw new Error(`chord-source: no case folder in ${dir} has analysis.json`);
    const cases = caseDirs.map(caseDir => {
        const files = fs.readdirSync(caseDir);
        const referenceFile = path.join(caseDir, 'reference.json');
        return {
            caseDir,
            analysis: readJson(path.join(caseDir, 'analysis.json')),
            reference: fs.existsSync(referenceFile) ? leadSheetView(readJson(referenceFile)) : null,
            stems: Object.fromEntries(SOURCES.map(source => [source, stemOf(caseDir, files, source)])),
        };
    });
    const detected = detectAll(cases.map(c => ({analysis: c.analysis, ...c.stems})));
    const rows = cases.map((c, i) => compareCase(c.caseDir, c.analysis, detected[i], c.reference));
    console.log(args.includes('--json') ? JSON.stringify(rows, null, 2) : summarize(rows));
}
