#!/usr/bin/env node
// Runs the extractor (service/generate-score.py) on every case folder that
// has audio.wav, or source.json naming a YouTube video ({"videoId": ...},
// downloaded signed out as the service does), and no analysis.json yet,
// writing analysis.json. --keep-stems keeps the mix and every stem in the
// case folder (for eval/chord-source.mjs); --keep-stems=mix,instrumental
// keeps only those (a stem is about 70 MB for 3 minutes).
// --device cuda goes through the GPU gate in the backfill lane; cpu needs no
// gate. Checks `overseer pause-check` before each case and stops when paused.
// Downloads start at least 20 s apart (the extractor tries a second format
// once after an HTTP 403, so at most two requests a case). --keep-going
// records a recording that cannot be written down (the extractor's codes
// "video-unavailable": removed, private, blocked; "no-singing": an
// instrumental) in its extract-error.json and goes on; such a case is not
// tried again until the file is deleted, and the run exits 1 when any case
// failed. Any other failure (a rate limit, a missing model, the GPU) stops
// the run, as it would stop every case after.
// usage: node eval/extract-corpus.mjs <corpus-dir> [--device cpu|cuda] [--whisper-model NAME] [--keep-stems[=STEM,...]] [--keep-going]

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {isValidVideoId} from '../service/report-schema.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The stems generate-score.py --keep-stems writes, as <name>-<stem>.wav. */
export const STEMS = Object.freeze(['mix', 'instrumental', 'lead', 'vocals', 'backing']);
const DOWNLOAD_GAP_MS = 20_000;
const ERROR_FILE = 'extract-error.json';
/** Extractor error codes about one recording, which --keep-going passes. */
export const RECORDING_FAILURES = Object.freeze(['video-unavailable', 'no-singing']);

/** An extractor failure with its error code (null when it gave none). */
export class ExtractorFailure extends Error {
    constructor(message, code) {
        super(message);
        this.extractorCode = code ?? null;
    }
}

const GPU_GATE = Object.freeze({
    command: 'gpu',
    name: 'Lyrics overlay eval',
    what: 'RoFormer + GAME on an eval corpus',
    gb: 7,
    lane: 'backfill',
    minutes: 6,
});

function option(args, name, fallbackValue, allowed) {
    const idx = args.indexOf(name);
    if (idx < 0)
        return fallbackValue;
    const value = args[idx + 1];
    if (allowed && !allowed.includes(value))
        throw new Error(`${name} must be one of ${allowed.join(', ')}`);
    return value;
}

function paused() {
    const check = spawnSync('overseer', ['pause-check'], {stdio: 'inherit'});
    if (check.error)
        throw new Error(`overseer pause-check could not run: ${check.error.message}`);
    return check.status !== 0;
}

/**
 * The stems to keep: null for none, every stem for a bare --keep-stems, or
 * the listed ones for --keep-stems=a,b.
 * @param {string[]} args
 * @returns {string[]|null}
 */
export function keepStemsOption(args) {
    const arg = args.find(a => a === '--keep-stems' || a.startsWith('--keep-stems='));
    if (!arg)
        return null;
    if (arg === '--keep-stems')
        return [...STEMS];
    const names = arg.slice('--keep-stems='.length).split(',').filter(Boolean);
    const unknown = names.filter(name => !STEMS.includes(name));
    if (!names.length || unknown.length)
        throw new Error(`--keep-stems= takes stems from ${STEMS.join(', ')}; got "${arg.slice('--keep-stems='.length)}"`);
    return names;
}

/** Deletes the kept stems not named in keep. */
export function pruneStems(caseDir, keep) {
    for (const file of fs.readdirSync(caseDir)) {
        const stem = STEMS.find(name => file.endsWith(`-${name}.wav`));
        if (stem && !keep.includes(stem))
            fs.unlinkSync(path.join(caseDir, file));
    }
}

/** The extractor's input arguments for a case; one argv entry each, as an ID may start with "-". */
export function caseInput(caseDir) {
    if (fs.existsSync(path.join(caseDir, 'audio.wav')))
        return ['--audio-file', path.join(caseDir, 'audio.wav')];
    const {videoId} = JSON.parse(fs.readFileSync(path.join(caseDir, 'source.json'), 'utf8'));
    if (!isValidVideoId(videoId))
        throw new Error(`${caseDir}: source.json needs a YouTube videoId`);
    return [`--video-id=${videoId}`];
}

export function extractCase(caseDir, {device, whisperModel, keepStems = null}) {
    const argv = [
        'service/generate-score.py',
        ...caseInput(caseDir),
        '--device', device,
        '--whisper-model', whisperModel,
        '--max-duration', '0',
    ];
    if (keepStems)
        argv.push('--keep-stems', caseDir);
    if (device === 'cuda')
        argv.push('--gpu-gate-json', JSON.stringify(GPU_GATE));
    const started = Date.now();
    const run = spawnSync(path.join(repo, '.venv-score/bin/python'), argv, {
        cwd: repo,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const lastLine = run.stdout.trim().split('\n').at(-1) ?? '';
    let payload;
    try {
        payload = JSON.parse(lastLine);
    } catch {
        const tail = run.stderr.trim().split('\n').slice(-3).join(' | ');
        throw new Error(`${caseDir}: extractor printed no JSON (exit ${run.status}): ${tail}`);
    }
    if (!payload.ok)
        throw new ExtractorFailure(`${caseDir}: extractor failed: ${payload.error}`, payload.code);
    fs.writeFileSync(path.join(caseDir, 'analysis.json'), `${JSON.stringify(payload)}\n`);
    if (keepStems)
        pruneStems(caseDir, keepStems);
    return (Date.now() - started) / 1000;
}

function sleepMs(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Extracts every case folder with an input and neither analysis.json nor
 * extract-error.json, in name order.
 * @returns {{done: string[], failed: {caseDir: string, error: string}[], pausedBefore: string|null}}
 */
export function extractAll(dir, {keepGoing = false, extract, isPaused = paused, wait = sleepMs, now = Date.now, log = console.log}) {
    const hasInput = caseDir => ['audio.wav', 'source.json'].some(name => fs.existsSync(path.join(caseDir, name)));
    const settled = caseDir => ['analysis.json', ERROR_FILE].some(name => fs.existsSync(path.join(caseDir, name)));
    const cases = fs.readdirSync(dir, {withFileTypes: true})
        .filter(entry => entry.isDirectory())
        .map(entry => path.join(dir, entry.name))
        .filter(caseDir => hasInput(caseDir) && !settled(caseDir))
        .sort();
    const result = {done: [], failed: [], pausedBefore: null};
    let lastDownload = -Infinity;
    for (const caseDir of cases) {
        if (isPaused()) {
            result.pausedBefore = caseDir;
            break;
        }
        if (!fs.existsSync(path.join(caseDir, 'audio.wav'))) {
            const gap = lastDownload + DOWNLOAD_GAP_MS - now();
            if (gap > 0)
                wait(gap);
            lastDownload = now();
        }
        try {
            const seconds = extract(caseDir);
            result.done.push(caseDir);
            log(`${caseDir}: ${seconds.toFixed(0)} s`);
        } catch (err) {
            if (!keepGoing || !RECORDING_FAILURES.includes(err.extractorCode))
                throw err;
            fs.writeFileSync(path.join(caseDir, ERROR_FILE), `${JSON.stringify({error: err.message, code: err.extractorCode})}\n`);
            result.failed.push({caseDir, error: err.message});
            log(`${caseDir}: FAILED ${err.message}`);
        }
    }
    return result;
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const args = process.argv.slice(2);
    const dir = args[0];
    if (!dir || dir.startsWith('--')) {
        console.error('usage: node eval/extract-corpus.mjs <corpus-dir> [--device cpu|cuda] [--whisper-model NAME] [--keep-stems]');
        process.exit(2);
    }
    const device = option(args, '--device', 'cpu', ['cpu', 'cuda']);
    const whisperModel = option(args, '--whisper-model', 'small');
    const keepStems = keepStemsOption(args);
    const result = extractAll(dir, {
        keepGoing: args.includes('--keep-going'),
        extract: caseDir => extractCase(caseDir, {device, whisperModel, keepStems}),
    });
    console.log(`${result.done.length} extracted, ${result.failed.length} failed`);
    if (result.pausedBefore) {
        console.error('overseer pause-check says pause: stopping before', result.pausedBefore);
        process.exit(3);
    }
    if (result.failed.length)
        process.exit(1);
}
