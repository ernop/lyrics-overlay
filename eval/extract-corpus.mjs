#!/usr/bin/env node
// Runs the extractor (service/generate-score.py) on every case folder that
// has audio.wav and no analysis.json yet, writing analysis.json.
// --device cuda goes through the GPU gate in the backfill lane; cpu needs no
// gate. Checks `overseer pause-check` before each case and stops when paused.
// usage: node eval/extract-corpus.mjs <corpus-dir> [--device cpu|cuda] [--whisper-model NAME]

import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const GPU_GATE = Object.freeze({
    command: 'gpu',
    name: 'Lyrics overlay eval',
    what: 'RoFormer + GAME on the synthetic eval corpus',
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

export function extractCase(caseDir, {device, whisperModel}) {
    const argv = [
        'service/generate-score.py',
        '--audio-file', path.join(caseDir, 'audio.wav'),
        '--device', device,
        '--whisper-model', whisperModel,
        '--max-duration', '0',
    ];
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
        throw new Error(`${caseDir}: extractor failed: ${payload.error}`);
    fs.writeFileSync(path.join(caseDir, 'analysis.json'), `${JSON.stringify(payload)}\n`);
    return (Date.now() - started) / 1000;
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const args = process.argv.slice(2);
    const dir = args[0];
    if (!dir || dir.startsWith('--')) {
        console.error('usage: node eval/extract-corpus.mjs <corpus-dir> [--device cpu|cuda] [--whisper-model NAME]');
        process.exit(2);
    }
    const device = option(args, '--device', 'cpu', ['cpu', 'cuda']);
    const whisperModel = option(args, '--whisper-model', 'small');
    const cases = fs.readdirSync(dir, {withFileTypes: true})
        .filter(entry => entry.isDirectory())
        .map(entry => path.join(dir, entry.name))
        .filter(caseDir => fs.existsSync(path.join(caseDir, 'audio.wav')) && !fs.existsSync(path.join(caseDir, 'analysis.json')))
        .sort();
    for (const caseDir of cases) {
        if (paused()) {
            console.error('overseer pause-check says pause: stopping before', caseDir);
            process.exit(3);
        }
        const seconds = extractCase(caseDir, {device, whisperModel});
        console.log(`${caseDir}: ${seconds.toFixed(0)} s`);
    }
}
