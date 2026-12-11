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

// Runs _beat_grid on explicit tracker beats: downbeat logits of 8 at each
// bar start the tracker hears (also the raw downbeats) and -10 everywhere else.
async function gridOf({beats, barStarts, heardBarStarts = barStarts}) {
    const logits = new Array(Math.ceil((Math.max(...beats) + 1) * FPS)).fill(-10);
    for (const t of heardBarStarts)
        logits[Math.round(t * FPS)] = 8;
    const program = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
args = json.loads(sys.stdin.read())
beats, downbeats, bpm, meter = gs._beat_grid(args["beats"], args["raw"], args["logits"])
print(json.dumps({"beats": beats, "downbeats": downbeats, "bpm": bpm, "meter": meter}))
`;
    const child = execFileAsync(venvPython, ['-c', program, path.join(root, 'service', 'generate-score.py')], {timeout: 30_000});
    child.child.stdin.end(JSON.stringify({beats, raw: heardBarStarts, logits}));
    return JSON.parse((await child).stdout);
}

const near = (a, b) => Math.abs(a - b) < 0.02;

test('off-beats the tracker adds for a few bars do not shift the bar lines', {skip: needsVenv}, async () => {
    // 3/4 at 110 BPM, 24 bars; in bars 5-20 the tracker also marks the "and"
    // of beats 1 and 3, so half the gaps are half a beat.
    const period = 60 / 110;
    const truth = Array.from({length: 72}, (_, i) => 1 + i * period);
    const offBeats = truth.flatMap((t, i) => (i >= 12 && i < 60 && i % 3 !== 1 ? [t + period / 2] : []));
    const barStarts = truth.filter((_, i) => i % 3 === 0);
    const grid = await gridOf({beats: [...truth, ...offBeats].sort((a, b) => a - b), barStarts});
    assert.deepEqual(grid.meter, [3, 4]);
    assert.equal(grid.beats.length, truth.length);
    assert.ok(grid.beats.every((t, i) => near(t, truth[i])), 'the beats are the true beats');
    assert.ok(grid.downbeats.every((t, i) => near(t, barStarts[i])), 'every bar line on a true bar start');
    assert.ok(Math.abs(grid.bpm - 110) < 1, `bpm ${grid.bpm}`);
});

test('a song tracked at double time keeps to its beats past a missing eighth', {skip: needsVenv}, async () => {
    // Every eighth of a 4/4 song at 100 BPM, one eighth missing in bar 6:
    // taking every second eighth would continue on the off-beats from there.
    const period = 60 / 100;
    const truth = Array.from({length: 64}, (_, i) => 1 + i * period);
    const eighths = Array.from({length: 128}, (_, i) => 1 + i * period / 2).filter((_, i) => i !== 41);
    const barStarts = truth.filter((_, i) => i % 4 === 0);
    const grid = await gridOf({beats: eighths, barStarts});
    assert.deepEqual(grid.meter, [4, 4]);
    assert.ok(Math.abs(grid.bpm - 100) < 1, `bpm ${grid.bpm}`);
    assert.ok(grid.downbeats.every((t, i) => near(t, barStarts[i])), 'every bar line on a true bar start');
});

test('a song that slows by 40 % keeps every beat', {skip: needsVenv}, async () => {
    const truth = [1];
    for (let i = 1; i < 96; i++)
        truth.push(truth[i - 1] + 0.5 * (1 + 0.4 * i / 95));
    const barStarts = truth.filter((_, i) => i % 4 === 0);
    const grid = await gridOf({beats: truth, barStarts});
    assert.equal(grid.beats.length, truth.length);
    assert.ok(grid.downbeats.every((t, i) => near(t, barStarts[i])));
});

test('a passage the tracker hears at half time keeps its beats', {skip: needsVenv}, async () => {
    // 4/4 at 120 BPM; in bars 5-12 the tracker marks only every second beat
    // and hears no downbeat.
    const truth = Array.from({length: 64}, (_, i) => 1 + i * 0.5);
    const quiet = i => i >= 16 && i < 48;
    const heard = truth.filter((_, i) => !quiet(i) || i % 2 === 0);
    const barStarts = truth.filter((_, i) => i % 4 === 0);
    const heardBarStarts = truth.filter((_, i) => i % 4 === 0 && !quiet(i));
    const grid = await gridOf({beats: heard, barStarts, heardBarStarts});
    assert.equal(grid.beats.length, truth.length, 'the skipped beats are filled back in');
    assert.ok(grid.downbeats.every((t, i) => near(t, barStarts[i])));
});

test('a beat heard early stays a beat of its bar', {skip: needsVenv}, async () => {
    // 4/4 at 100 BPM; the tracker hears beat 31 four tenths of a beat early.
    const period = 0.6;
    const truth = Array.from({length: 64}, (_, i) => 1 + i * period);
    const heard = truth.map((t, i) => (i === 30 ? t - 0.4 * period : t));
    const barStarts = truth.filter((_, i) => i % 4 === 0);
    const grid = await gridOf({beats: heard, barStarts});
    assert.equal(grid.beats.length, truth.length);
    assert.ok(grid.downbeats.every((t, i) => near(t, barStarts[i])));
});

test('a song whose tracker marks off-beats in half its bars reads at its own tempo', {skip: needsVenv}, async () => {
    // 3/4 at 111 BPM, dragging by a tenth for nine beats; off-beats after the
    // first 16 beats make 32 half-beat gaps and 32 whole ones, so the mean of
    // the two middle gaps would read 148 BPM.
    const period = 60 / 111;
    const truth = [1];
    for (let i = 1; i < 49; i++)
        truth.push(truth[i - 1] + period * (i > 30 && i <= 39 ? 1.1 : 1));
    const offBeats = truth.flatMap((t, i) => (i < 16 ? [t + period / 2] : []));
    const barStarts = truth.filter((_, i) => i % 3 === 0);
    const grid = await gridOf({beats: [...truth, ...offBeats].sort((a, b) => a - b), barStarts});
    assert.ok(Math.abs(grid.bpm - 111) < 2, `bpm ${grid.bpm}`);
    assert.equal(grid.beats.length, truth.length);
    assert.ok(grid.downbeats.every((t, i) => near(t, barStarts[i])));
});

// Beats from successive gaps (seconds), starting at 1 s.
const fromGaps = gaps => gaps.reduce((beats, gap) => [...beats, beats.at(-1) + gap], [1]);

test('a song tracked in sixteenths reads at its beat, not a denser pulse', {skip: needsVenv}, async () => {
    // 4/4 at 100 BPM with a mark on every sixteenth (0.15 s apart).
    const truth = Array.from({length: 64}, (_, i) => 1 + i * 0.6);
    const sixteenths = Array.from({length: 253}, (_, i) => 1 + i * 0.15);
    const grid = await gridOf({beats: sixteenths, barStarts: truth.filter((_, i) => i % 4 === 0)});
    assert.ok(Math.abs(grid.bpm - 100) < 1, `bpm ${grid.bpm}`);
    assert.equal(grid.beats.length, truth.length);
    assert.ok(grid.beats.every((t, i) => near(t, truth[i])));
});

test('a section at a slower tempo keeps its own beats', {skip: needsVenv}, async () => {
    // 120 BPM, then 16 beats 0.7 s apart (86 BPM), then 120 BPM again.
    const truth = fromGaps([...Array(31).fill(0.5), ...Array(16).fill(0.7), ...Array(32).fill(0.5)]);
    const grid = await gridOf({beats: truth, barStarts: truth.filter((_, i) => i % 4 === 0)});
    assert.equal(grid.beats.length, truth.length);
    assert.ok(grid.beats.every((t, i) => near(t, truth[i])));
});

test('a held beat is not split in two', {skip: needsVenv}, async () => {
    // One gap of 1.6 beats in a steady 120 BPM song.
    const truth = fromGaps([...Array(31).fill(0.5), 0.8, ...Array(32).fill(0.5)]);
    const grid = await gridOf({beats: truth, barStarts: truth.filter((_, i) => i % 4 === 0)});
    assert.equal(grid.beats.length, truth.length);
});

test('a break keeps the bars after it in step, and a last beat after a break stays', {skip: needsVenv}, async () => {
    // 4/4 at 120 BPM; nothing heard for beats 32-35, nor 57-62.
    const truth = Array.from({length: 64}, (_, i) => 1 + i * 0.5);
    const heard = truth.filter((_, i) => !(i >= 32 && i <= 35) && !(i >= 57 && i <= 62));
    const barStarts = truth.filter((_, i) => i % 4 === 0);
    const grid = await gridOf({beats: heard, barStarts, heardBarStarts: barStarts.filter(t => heard.includes(t))});
    assert.equal(grid.beats.length, truth.length);
    assert.ok(grid.downbeats.every((t, i) => near(t, barStarts[i])));
});

test('a quiet passage with double detections keeps the beat', {skip: needsVenv}, async () => {
    // 4/4 at 91 BPM; in beats 40-63 the tracker hears every second beat and
    // nothing for beats 52-57. Before that break it marks beats 46 and 48
    // twice and beat 50 three times, 0.09 s apart: more marks than beat gaps
    // within 4 s of beat 50.
    const period = 0.66;
    const truth = Array.from({length: 96}, (_, i) => 1 + i * period);
    const quiet = i => i >= 40 && i < 64;
    const heard = truth.filter((_, i) => !quiet(i) || (i % 2 === 0 && !(i >= 52 && i <= 57)));
    const doubles = [truth[46] + 0.09, truth[48] + 0.09, truth[50] + 0.09, truth[50] + 0.18];
    const barStarts = truth.filter((_, i) => i % 4 === 0);
    const grid = await gridOf({
        beats: [...heard, ...doubles].sort((a, b) => a - b),
        barStarts,
        heardBarStarts: barStarts.filter(t => heard.includes(t)),
    });
    assert.equal(grid.beats.length, truth.length);
    assert.ok(grid.downbeats.every((t, i) => near(t, barStarts[i])));
});

test('a held first or last beat stays', {skip: needsVenv}, async () => {
    // 120 BPM; the first and the last gap are held to 1.6 beats.
    const truth = fromGaps([0.8, ...Array(62).fill(0.5), 0.8]);
    const grid = await gridOf({beats: truth, barStarts: truth.filter((_, i) => i % 4 === 1)});
    assert.equal(grid.beats.length, truth.length);
    assert.ok(near(grid.beats[0], truth[0]) && near(grid.beats.at(-1), truth.at(-1)));
});

test('a song tracked in eighth triplets reads at its beat', {skip: needsVenv}, async () => {
    // 4/4 at 120 BPM with a mark on every triplet eighth; twelve marks a bar
    // could also be 3/4 at 90 in sixteenths, and four beats a bar come first.
    const truth = Array.from({length: 64}, (_, i) => 1 + i * 0.5);
    const triplets = Array.from({length: 190}, (_, i) => 1 + i / 6);
    const barStarts = truth.filter((_, i) => i % 4 === 0);
    const grid = await gridOf({beats: triplets, barStarts});
    assert.ok(Math.abs(grid.bpm - 120) < 1, `bpm ${grid.bpm}`);
    assert.deepEqual(grid.meter, [4, 4]);
    assert.ok(grid.downbeats.every((t, i) => near(t, barStarts[i])));
});

test('a break before a slower section keeps the tempo the music stopped at', {skip: needsVenv}, async () => {
    // 120 BPM; nothing heard for beats 32-37; from beat 38 the song is at 86
    // BPM. The 3.5 s gap is seven beats at the old tempo or five at the new.
    const truth = fromGaps([...Array(38).fill(0.5), ...Array(24).fill(0.7)]);
    const heard = truth.filter((_, i) => !(i >= 32 && i <= 37));
    const barStarts = truth.filter((_, i) => i % 4 === 0);
    const grid = await gridOf({beats: heard, barStarts, heardBarStarts: barStarts.filter(t => heard.includes(t))});
    assert.equal(grid.beats.length, truth.length);
    assert.ok(grid.beats.every((t, i) => near(t, truth[i])));
});
