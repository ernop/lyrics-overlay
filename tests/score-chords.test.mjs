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

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const venvPython = path.join(root, '.venv-score', 'bin', 'python');
const needsVenv = fs.existsSync(venvPython) ? false : 'needs the optional .venv-score (scripts/install-score.sh)';

// Runs generate-score.py's real chord stage on a rendered synthetic song,
// with the reference bar lines, so only chord decoding is under test.
async function detectChords(song, seed) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'score-chords-test-'));
    try {
        const audio = path.join(tmp, 'song.wav');
        fs.writeFileSync(audio, encodeWav(renderSong(song, seed)));
        const downbeats = [...song.bars.map(bar => bar.startSeconds), song.bars.at(-1).endSeconds];
        const program = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
args = json.loads(sys.argv[3])
print(json.dumps(gs._detect_chords(sys.argv[2], gs._augmented_env(), [], args["downbeats"], args["meter"], args["key"], 0.0)))
`;
        const {stdout} = await execFileAsync(venvPython, [
            '-c', program, path.join(root, 'service', 'generate-score.py'), audio,
            JSON.stringify({downbeats, meter: [song.meters[0].numerator, 4], key: song.keys[0]}),
        ], {timeout: 60_000});
        return JSON.parse(stdout);
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
}

function scoreAgainst(song, chords) {
    const record = {version: 2, duration: song.bars.at(-1).endSeconds + 1, downbeats: [], chords, notes: [], key: song.keys[0]};
    return scoreChords(leadSheetView(song), analysisView(record));
}

test('a melody note held over a chord change does not hide the change (bass votes for the root)', {skip: needsVenv}, async () => {
    // Seed 4: half-bar changes, with melody notes held across I-IV and I-vi.
    const song = makeSong(4);
    const scores = scoreAgainst(song, await detectChords(song, 4));
    assert.ok(scores.root >= 0.9, `root ${scores.root}`);
    assert.ok(scores.segmentation.under <= 0.2, `under-segmentation ${scores.segmentation.under}`);
});

// Real recordings showed no chroma threshold tells a seventh chord from a
// plain triad (docs/benchmark.md, "HookTheory results"), so chords are
// written as their major or minor triad.
test('chords are written as triads, a seventh chord as its triad', {skip: needsVenv}, async () => {
    // Seed 6 has dominant-seventh chords.
    const song = makeSong(6);
    const chords = await detectChords(song, 6);
    assert.ok(song.chords.some(chord => chord.quality === 'dominant7'));
    assert.deepEqual([...new Set(chords.map(chord => chord.quality))].sort(), ['major', 'minor']);
    const scores = scoreAgainst(song, chords);
    assert.ok(scores.majmin >= 0.88, `root and triad ${scores.majmin}`);
});
