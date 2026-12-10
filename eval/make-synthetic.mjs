#!/usr/bin/env node
// Writes a synthetic corpus: one folder per seed with reference.json (the
// made-up L3 sheet, the known answer) and audio.wav rendered from it.
// usage: node eval/make-synthetic.mjs <out-dir> [--count N] [--first-seed S]

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {validateLeadSheet} from '../shared/lead-sheet.js';
import {encodeWav, makeSong, renderSong} from './synthetic.js';

function option(args, name, fallbackValue) {
    const idx = args.indexOf(name);
    if (idx < 0)
        return fallbackValue;
    const value = Number(args[idx + 1]);
    if (!Number.isInteger(value) || value < 1)
        throw new Error(`${name} needs a positive whole number`);
    return value;
}

export function writeSyntheticCase(dir, seed) {
    const sheet = makeSong(seed);
    const wav = encodeWav(renderSong(sheet, seed));
    const sha256 = crypto.createHash('sha256').update(wav).digest('hex');
    const reference = validateLeadSheet({...sheet, source: {kind: 'audio-file', sha256}});
    const caseDir = path.join(dir, `synthetic-${String(seed).padStart(3, '0')}`);
    fs.mkdirSync(caseDir, {recursive: true});
    fs.writeFileSync(path.join(caseDir, 'audio.wav'), wav);
    fs.writeFileSync(path.join(caseDir, 'reference.json'), `${JSON.stringify(reference, null, 1)}\n`);
    return caseDir;
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const args = process.argv.slice(2);
    const dir = args[0];
    if (!dir || dir.startsWith('--')) {
        console.error('usage: node eval/make-synthetic.mjs <out-dir> [--count N] [--first-seed S]');
        process.exit(2);
    }
    const count = option(args, '--count', 6);
    const first = option(args, '--first-seed', 1);
    for (let seed = first; seed < first + count; seed++)
        console.log(writeSyntheticCase(dir, seed));
}
