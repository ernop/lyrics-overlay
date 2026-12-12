#!/usr/bin/env node
// Sets the seventh test (generate-score.py `_SEVENTHS`) against HookTheory
// references (eval/hooktheory.mjs). Reads each case's chords as the
// extractor does, on the case's own beats, but records each chord span's
// seventh ratios (the energy of the pitch class a flat or a major seventh
// above the root, over the triad tones' mean) instead of deciding. Then
// scores every pair of thresholds on the same spans, and checks the best
// pair on the half of the cases it was not chosen on.
// CPU only; needs the stem `eval/extract-corpus.mjs --keep-stems=mix,...`
// keeps. Prints the current, the never-a-seventh and the best thresholds.
// usage: node eval/chord-sevenths.mjs <corpus-dir> [--source mix|instrumental] [--json]

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {scoreHooktheoryCase, scoreSectionChords, sectionView} from './hooktheory.mjs';
import {analysisView} from './metrics.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** The extractor's thresholds today (generate-score.py `_SEVENTHS`); major sevenths are never written. */
export const CURRENT = Object.freeze({dominant7: 0.25, minor7: 0.40, major7: Infinity});
const GRID = Object.freeze([...Array.from({length: 27}, (_, i) => Math.round((0.15 + 0.05 * i) * 100) / 100), Infinity]);

const READ_RATIOS = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
env = gs._augmented_env()
out = []
for job in json.load(sys.stdin):
    a = job["analysis"]
    ratios = []
    def record(chroma, root, triad):
        tones = next(t[2] for t in gs._TRIADS if t[0] == triad)
        mean = sum(float(chroma[(root + iv) % 12]) for iv in tones) / len(tones)
        ratios.append([float(chroma[(root + iv) % 12]) / mean if mean > 0 else 0.0 for iv in (10, 11)])
        return None
    gs._seventh_for = record
    chords = gs._detect_chords(job["wav"], env, a["beats"], a["downbeats"], a["meter"], a["key"], float(a["tuningCents"]) / 100.0)
    if len(chords) != len(ratios):
        raise SystemExit(f"{len(chords)} chords but {len(ratios)} seventh tests")
    out.append([{**c, "flat7": r[0], "major7": r[1]} for c, r in zip(chords, ratios)])
print(json.dumps(out))
`;

function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * A span's chord quality under thresholds, in the extractor's names. A flat
 * seventh wins over a major seventh when both pass.
 * @param {{quality: string, flat7: number, major7: number}} span
 * @param {{dominant7: number, minor7: number, major7: number}} thresholds
 */
export function decideQuality(span, thresholds) {
    if (span.quality === 'minor')
        return span.flat7 >= thresholds.minor7 ? 'm7' : 'minor';
    if (span.quality !== 'major')
        throw new Error(`chord-sevenths: span quality "${span.quality}" is not a triad`);
    if (span.flat7 >= thresholds.dominant7)
        return '7';
    return span.major7 >= thresholds.major7 ? 'maj7' : 'major';
}

/** Chord time pooled over every section of the cases, with the given thresholds. */
export function poolChordTime(cases, thresholds) {
    const total = {};
    for (const c of cases) {
        const chords = c.spans.map(span => ({...span, quality: decideQuality(span, thresholds)}));
        const est = analysisView({...c.analysis, chords});
        for (const section of c.sections) {
            const {time} = scoreSectionChords(section, est.chords);
            for (const [name, value] of Object.entries(time))
                total[name] = (total[name] ?? 0) + value;
        }
    }
    return {
        root: total.rootHit / total.root,
        majmin: total.triadHit / total.triad,
        withSeventh: total.exactHit / total.triad,
        plainAsSeventh: total.plainAsSeventh / total.plain,
        seventhFound: total.seventhHit / total.seventh,
        estSeventhShare: total.estSeventh / total.estTime,
    };
}

/** The flat-seventh thresholds (major sevenths left as they are) with the most chord time right. */
export function bestThresholds(cases, base = CURRENT) {
    let best = null;
    for (const dominant7 of GRID) {
        for (const minor7 of GRID) {
            const thresholds = {...base, dominant7, minor7};
            const score = poolChordTime(cases, thresholds);
            if (!best || score.withSeventh > best.score.withSeventh)
                best = {thresholds, score};
        }
    }
    return best;
}

export function loadCases(dir, source) {
    const names = fs.readdirSync(dir, {withFileTypes: true})
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .sort();
    const cases = [];
    const left = [];
    for (const name of names) {
        const caseDir = path.join(dir, name);
        if (!fs.existsSync(path.join(caseDir, 'analysis.json')) || !fs.existsSync(path.join(caseDir, 'sections.json'))) {
            left.push(`${name}: not extracted`);
            continue;
        }
        const analysis = readJson(path.join(caseDir, 'analysis.json'));
        const sectionsFile = readJson(path.join(caseDir, 'sections.json'));
        const excluded = scoreHooktheoryCase(sectionsFile, analysis).excluded;
        if (excluded) {
            left.push(`${name}: ${excluded}`);
            continue;
        }
        const wav = fs.readdirSync(caseDir).find(file => file.endsWith(`-${source}.wav`));
        if (!wav)
            throw new Error(`chord-sevenths: ${caseDir} has no ${source} stem (extract with --keep-stems=${source})`);
        cases.push({name, analysis, wav: path.join(caseDir, wav), sections: sectionsFile.sections.map(sectionView)});
    }
    if (!cases.length)
        throw new Error(`chord-sevenths: no scorable cases in ${dir}${left.length ? ` (${left.join('; ')})` : ''}`);
    const run = spawnSync(path.join(repo, '.venv-score/bin/python'), ['-c', READ_RATIOS, path.join(repo, 'service/generate-score.py')], {
        cwd: repo,
        input: JSON.stringify(cases.map(c => ({wav: c.wav, analysis: c.analysis}))),
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
    });
    if (run.status !== 0)
        throw new Error(`chord-sevenths: reading chords failed (exit ${run.status}): ${run.stderr.trim().split('\n').slice(-3).join(' | ')}`);
    JSON.parse(run.stdout).forEach((spans, idx) => {
        const c = cases[idx];
        c.spans = spans;
        // Read again from the mix with today's thresholds, the chords must be
        // the extractor's own, or the sweep measures something else.
        if (source === 'mix') {
            const again = spans.map(span => `${span.start}:${span.root}:${decideQuality(span, CURRENT)}`).join(' ');
            const recorded = c.analysis.chords.map(chord => `${chord.start}:${chord.root}:${chord.quality}`).join(' ');
            if (again !== recorded)
                throw new Error(`chord-sevenths: ${c.name}: chords read again from the mix differ from analysis.json's`);
        }
    });
    return {cases, left};
}

const pct = value => `${Math.round(value * 100)} %`;
const line = (label, thresholds, score) => `${label} (7 at ${thresholds.dominant7}, m7 at ${thresholds.minor7}): `
    + `right with the seventh ${pct(score.withSeventh)}, plain triads as sevenths ${pct(score.plainAsSeventh)}, `
    + `sevenths found ${pct(score.seventhFound)}, sevenths written ${pct(score.estSeventhShare)}`;

if (import.meta.url === `file://${process.argv[1]}`) {
    const args = process.argv.slice(2);
    const dir = args[0]?.startsWith('--') ? undefined : args[0];
    const sourceIdx = args.indexOf('--source');
    const source = sourceIdx < 0 ? 'mix' : args[sourceIdx + 1];
    if (!dir || !['mix', 'instrumental'].includes(source)) {
        console.error('usage: node eval/chord-sevenths.mjs <corpus-dir> [--source mix|instrumental] [--json]');
        process.exit(2);
    }
    const {cases, left} = loadCases(dir, source);
    const never = {...CURRENT, dominant7: Infinity, minor7: Infinity};
    const best = bestThresholds(cases);
    const halves = [cases.filter((_, i) => i % 2 === 0), cases.filter((_, i) => i % 2 === 1)];
    const crossed = halves.map((half, i) => {
        const chosen = bestThresholds(half).thresholds;
        return {chosen, other: poolChordTime(halves[1 - i], chosen), otherCurrent: poolChordTime(halves[1 - i], CURRENT)};
    });
    const report = {
        source,
        cases: cases.length,
        left,
        current: poolChordTime(cases, CURRENT),
        never: poolChordTime(cases, never),
        best,
        crossed,
    };
    if (args.includes('--json')) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        console.log(`${cases.length} recordings, chords from the ${source}${left.length ? `; left out ${left.join('; ')}` : ''}`);
        console.log(`root ${pct(report.current.root)}, root and triad ${pct(report.current.majmin)} (the thresholds do not change these)`);
        console.log(line('current', CURRENT, report.current));
        console.log(line('never', never, report.never));
        console.log(line('best', best.thresholds, best.score));
        crossed.forEach((c, i) => console.log(`half ${i + 1}'s best (7 at ${c.chosen.dominant7}, m7 at ${c.chosen.minor7}) on half ${2 - i}: `
            + `${pct(c.other.withSeventh)} right with the seventh, against ${pct(c.otherCurrent.withSeventh)} with the current`));
    }
}
