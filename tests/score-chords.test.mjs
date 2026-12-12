import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import {analysisView, leadSheetView, scoreChords} from '../eval/metrics.js';
import {encodeWav, makeSong, renderSong} from '../eval/synthetic.js';
import {CHORD_QUALITIES, parseChordSymbol} from '../shared/lead-sheet.js';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'service', 'generate-score.py');
const venvPython = path.join(root, '.venv-score', 'bin', 'python');
const needsVenv = fs.existsSync(venvPython) ? false : 'needs the optional .venv-score (scripts/install-score.sh)';

const LOAD = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
args = json.loads(sys.argv[2])
`;

/** Runs Python against generate-score.py's functions; `args` arrives as `args`. */
async function python(program, args, {interpreter = 'python3', timeout = 20_000} = {}) {
    // Tests run outside the GPU gate: the model must not see the GPU.
    const env = {...process.env, CUDA_VISIBLE_DEVICES: ''};
    const {stdout} = await execFileAsync(interpreter, ['-c', LOAD + program, script, JSON.stringify(args)], {env, timeout});
    return JSON.parse(stdout.trim().split('\n').at(-1));
}

// 4/4 at 120 BPM from 1 s: a beat every 0.5 s, bars at 1, 3, 5, 7, 9.
const BEATS = Array.from({length: 17}, (_, i) => 1 + i * 0.5);
const DOWNBEATS = [1, 3, 5, 7, 9];
const onBeats = (spans, key = {root: 0, type: 'major'}) => python(
    'print(json.dumps(gs._chords_on_beats(args["spans"], args["beats"], args["downbeats"], [4, 4], args["key"])))',
    {spans, beats: BEATS, downbeats: DOWNBEATS, key});
const span = (start, end, chord) => ({start_time: start, end_time: end, chord});

test('recognized chords go on the beats: each beat takes the chord over most of it', async () => {
    const chords = await onBeats([
        span(0, 1.2, 'N'), span(1.2, 2.9, 'C:maj'), span(2.9, 4.1, 'A:min7'), span(4.1, 5.2, 'F:maj/3'), span(5.2, 10, 'G:7'),
    ]);
    assert.deepEqual(chords.map(c => [c.bar, c.beatInBar, c.start, c.end, c.symbol]), [
        [1, 0, 1, 3, 'C'],
        [2, 0, 3, 4, 'Am7'],
        [2, 2, 4, 5, 'F/A'],
        [3, 0, 5, 9, 'G7'],
    ]);
    assert.deepEqual(chords[2], {bar: 2, beatInBar: 2, start: 4, end: 5, root: 5, quality: 'major', bass: 9, symbol: 'F/A'});
});

test('no chord for a bar or more after a chord is written N.C.; a shorter gap and a silent intro are not', async () => {
    const chords = await onBeats([
        span(0, 3, 'N'), span(3, 4, 'D:min'), span(4, 4.5, 'N'), span(4.5, 5, 'D:min'), span(5, 7, 'N'), span(7, 9, 'E:min'),
    ]);
    assert.deepEqual(chords.map(c => [c.start, c.end, c.symbol]), [[3, 4, 'Dm'], [4.5, 5, 'Dm'], [5, 7, 'N.C.'], [7, 9, 'Em']]);
    assert.deepEqual(chords[2], {bar: 3, beatInBar: 0, start: 5, end: 7, root: null, quality: 'no-chord', bass: null, symbol: 'N.C.'});
});

test('chord names follow the key: flats in a flat key', async () => {
    const chords = await onBeats([span(1, 9, 'C#:maj/b7')], {root: 5, type: 'major'});
    assert.equal(chords[0].symbol, 'Db/B');
    const sharp = await onBeats([span(1, 9, 'Db:hdim7')], {root: 4, type: 'major'});
    assert.equal(sharp[0].symbol, 'C#m7b5');
});

test('a label the extractor does not read stops the run with the label', async () => {
    await assert.rejects(onBeats([span(1, 9, 'C:blues')]), /does not read: 'C:blues'/u);
    await assert.rejects(onBeats([span(1, 9, 'C:maj/#4')]), /bass this extractor does not read/u);
});

test('every quality the recognizer writes is a lead-sheet quality, with its suffix, and the symbols parse back', async () => {
    const table = await python('print(json.dumps({k: list(v) for k, v in gs._HARTE_QUALITIES.items()}))', {});
    for (const [label, [quality, suffix]] of Object.entries(table)) {
        assert.ok(CHORD_QUALITIES[quality], `${label}: ${quality}`);
        assert.equal(suffix, CHORD_QUALITIES[quality].suffix, label);
        assert.deepEqual(parseChordSymbol(`A${suffix}/C#`), {root: 9, quality, bass: 1}, label);
    }
    const listed = fs.readFileSync(path.join(path.dirname(venvPython), '..', 'lib', 'python3.12', 'site-packages',
        'lv_chordia', 'data', 'submission_chord_list.txt'), 'utf8').split('\n').filter(line => line.startsWith('C:'));
    for (const line of listed)
        assert.ok(table[line.slice(2).split('/')[0]], `the recognizer's ${line} has a quality`);
});

// Runs the real chord stage (lv-chordia, CPU) on a rendered synthetic song,
// with the reference beats, so only chord recognition is under test.
async function detectChords(song, seed) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'score-chords-test-'));
    try {
        const audio = path.join(tmp, 'song.wav');
        fs.writeFileSync(audio, encodeWav(renderSong(song, seed)));
        const perBar = song.meters[0].numerator;
        const beats = song.bars.flatMap(bar => Array.from({length: perBar},
            (_, i) => bar.startSeconds + i * (bar.endSeconds - bar.startSeconds) / perBar)).concat(song.bars.at(-1).endSeconds);
        const downbeats = [...song.bars.map(bar => bar.startSeconds), song.bars.at(-1).endSeconds];
        return await python('print(json.dumps(gs._detect_chords(args["audio"], args["beats"], args["downbeats"], args["meter"], args["key"])))',
            {audio, beats, downbeats, meter: [perBar, 4], key: song.keys[0]}, {interpreter: venvPython, timeout: 120_000});
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
}

function scoreAgainst(song, chords) {
    const record = {version: 2, duration: song.bars.at(-1).endSeconds + 1, downbeats: [], chords, notes: [], key: song.keys[0]};
    return scoreChords(leadSheetView(song), analysisView(record));
}

test('a melody note held over a chord change does not hide the change', {skip: needsVenv}, async () => {
    // Seed 4: half-bar changes, with melody notes held across I-IV and I-vi.
    const song = makeSong(4);
    const scores = scoreAgainst(song, await detectChords(song, 4));
    assert.ok(scores.majmin >= 0.95, `root and triad ${scores.majmin}`);
    assert.ok(scores.segmentation.under <= 0.05, `under-segmentation ${scores.segmentation.under}`);
});

test('a dominant seventh is written as one', {skip: needsVenv}, async () => {
    const song = makeSong(6);
    assert.ok(song.chords.some(chord => chord.quality === 'dominant7'));
    const chords = await detectChords(song, 6);
    assert.ok(chords.some(chord => chord.quality === 'dominant7'), 'sevenths are written');
    const scores = scoreAgainst(song, chords);
    assert.ok(scores.majmin >= 0.95, `root and triad ${scores.majmin}`);
    assert.ok(scores.exact >= 0.9, `with the seventh ${scores.exact}`);
});
