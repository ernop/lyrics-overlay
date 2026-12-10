#!/usr/bin/env node
// Scores every case in a corpus directory. Each case is a folder holding
// reference.json (a lead sheet, the ground truth) and one or both of
// estimate.json (a produced lead sheet) and analysis.json (the extractor's
// raw record). Prints a summary, or the full report with --json.
// Real cases hold lyrics and listening history: keep them outside the
// repository (docs/benchmark.md).

import fs from 'node:fs';
import path from 'node:path';

import {analysisView, leadSheetView, scoreCase, usabilityFlags} from './metrics.js';

const ESTIMATES = Object.freeze([
    {file: 'estimate.json', kind: 'lead-sheet', view: leadSheetView},
    {file: 'analysis.json', kind: 'analysis', view: analysisView},
]);

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function runCorpus(dir) {
    const cases = fs.readdirSync(dir, {withFileTypes: true})
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .sort();
    if (!cases.length)
        throw new Error(`eval: no case folders in ${dir}`);
    const rows = [];
    for (const name of cases) {
        const caseDir = path.join(dir, name);
        const reference = leadSheetView(readJson(path.join(caseDir, 'reference.json')));
        const present = ESTIMATES.filter(source => fs.existsSync(path.join(caseDir, source.file)));
        if (!present.length)
            throw new Error(`eval: ${caseDir} has no estimate.json or analysis.json`);
        for (const source of present) {
            const estimate = source.view(readJson(path.join(caseDir, source.file)));
            const scores = scoreCase(reference, estimate);
            rows.push({case: name, estimate: source.kind, scores, flags: usabilityFlags(scores.usability.estimate)});
        }
    }
    return rows;
}

const pct = value => (value === null || value === undefined ? '  -' : `${Math.round(value * 100)}`.padStart(3));

export function summarize(rows) {
    const lines = ['bar F, chord majmin, key, note F, octave err (all %); then flags', ''];
    for (const row of rows) {
        const s = row.scores;
        lines.push(`${row.case} [${row.estimate}]`);
        lines.push(`  ${pct(s.bars.downbeat.f)} ${pct(s.chords?.majmin)} ${pct(s.key?.score)} ${pct(s.melody?.note.f)} ${pct(s.melody?.octaveErrorShare)}`
            + (row.flags.length ? `  flags: ${row.flags.join(', ')}` : ''));
    }
    return lines.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const args = process.argv.slice(2);
    const dir = args.find(arg => !arg.startsWith('--'));
    if (!dir) {
        console.error('usage: node eval/run.mjs <corpus-dir> [--json]');
        process.exit(2);
    }
    const rows = runCorpus(dir);
    console.log(args.includes('--json') ? JSON.stringify(rows, null, 2) : summarize(rows));
}
