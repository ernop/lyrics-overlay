import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const venvPython = path.join(root, '.venv-score', 'bin', 'python');
const needsVenv = fs.existsSync(venvPython) ? false : 'needs the optional .venv-score (scripts/install-score.sh)';

const FPS = 50;
const SPACING = 0.5; // 120 BPM

// Runs generate-score.py's _beat_grid on made-up tracker output: 64 beats
// from 1.0 s, raw downbeats every `rawEvery` beats from beat `rawPhase`, and
// downbeat logits of `strength(i)` at beat i (-10 between beats).
async function beatGrid({rawEvery, rawPhase, strength}) {
    const beats = Array.from({length: 64}, (_, i) => 1 + i * SPACING);
    const logits = new Array(Math.ceil((beats.at(-1) + 1) * FPS)).fill(-10);
    beats.forEach((t, i) => {
        logits[Math.round(t * FPS)] = strength(i);
    });
    const rawDownbeats = beats.filter((_, i) => i >= rawPhase && (i - rawPhase) % rawEvery === 0);
    const program = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
args = json.loads(sys.stdin.read())
beats, downbeats, bpm, meter = gs._beat_grid(args["beats"], args["raw"], args["logits"])
print(json.dumps({"downbeats": downbeats, "bpm": bpm, "meter": meter}))
`;
    const child = execFileAsync(venvPython, ['-c', program, path.join(root, 'service', 'generate-score.py')], {timeout: 30_000});
    child.child.stdin.end(JSON.stringify({beats, raw: rawDownbeats, logits}));
    const {stdout} = await child;
    const out = JSON.parse(stdout);
    return {...out, firstBeat: Math.round((out.downbeats[0] - 1) / SPACING), every: Math.round((out.downbeats[1] - out.downbeats[0]) / SPACING)};
}

test('a 4/4 song tracked as 2/4 is written as 4/4 from its stronger downbeat', {skip: needsVenv}, async () => {
    // The model marks a downbeat every two beats but hears beats 1, 5, 9 ...
    // (indexes 1, 5, 9) far more strongly than 3, 7, 11.
    const grid = await beatGrid({rawEvery: 2, rawPhase: 1, strength: i => (i % 4 === 1 ? 8 : i % 4 === 3 ? 1 : -10)});
    assert.deepEqual(grid.meter, [4, 4]);
    assert.equal(grid.every, 4);
    assert.equal(grid.firstBeat, 1);
});

test('2/4 stays when both halves of each pair sound alike', {skip: needsVenv}, async () => {
    const grid = await beatGrid({rawEvery: 2, rawPhase: 1, strength: i => (i % 2 === 1 ? 5 + (i % 4 === 1 ? 0.5 : 0) : -10)});
    assert.deepEqual(grid.meter, [2, 4]);
    assert.equal(grid.every, 2);
    assert.equal(grid.firstBeat, 1);
});

test('bar phase follows the strongest downbeat evidence, not the count of peaks', {skip: needsVenv}, async () => {
    // Raw downbeat peaks every 4 beats from beat 0, barely above zero; beats
    // 2, 6, 10 ... carry strong downbeat logits the peak picker merged away.
    const grid = await beatGrid({rawEvery: 4, rawPhase: 0, strength: i => (i % 4 === 0 ? 0.5 : i % 4 === 2 ? 8 : -10)});
    assert.deepEqual(grid.meter, [4, 4]);
    assert.equal(grid.firstBeat, 2);
});
