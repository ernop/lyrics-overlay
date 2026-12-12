import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import {SAMPLE_RATE, encodeWav} from '../eval/synthetic.js';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = path.join(root, 'service', 'generate-score.py');

// audio-separator ignores --device and takes CUDA whenever torch sees a GPU,
// so "--device cpu" ran separation on the GPU outside the GPU gate. A
// stand-in gate reports what GPU visibility the analysis worker would get.
async function workerCudaVisibility(device) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'score-device-test-'));
    try {
        const audio = path.join(tmp, 'silence.wav');
        fs.writeFileSync(audio, encodeWav(new Float32Array(22050)));
        const fakeGate = path.join(tmp, 'fake-gpu');
        fs.writeFileSync(fakeGate, `#!/usr/bin/env python3
import json, os
print(json.dumps({"ok": True, "cudaVisibleDevices": os.environ.get("CUDA_VISIBLE_DEVICES")}), flush=True)
`, {mode: 0o755});
        const env = {...process.env};
        delete env.CUDA_VISIBLE_DEVICES;
        const {stdout} = await execFileAsync('python3', [
            scriptPath, '--audio-file', audio, '--device', device, '--max-duration', '0',
            '--gpu-gate-json', JSON.stringify({command: fakeGate}),
        ], {env, timeout: 20_000});
        return JSON.parse(stdout.trim().split('\n').at(-1)).cudaVisibleDevices;
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
}

test('--device cpu hides the GPU from the analysis worker', async () => {
    assert.equal(await workerCudaVisibility('cpu'), '');
});

test('--device cuda leaves the GPU visible', async () => {
    assert.equal(await workerCudaVisibility('cuda'), null);
});

// A stand-in yt-dlp that fails as YouTube's would, ahead of the real one on PATH.
async function downloadFailure(stderrText) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'score-download-test-'));
    try {
        fs.writeFileSync(path.join(tmp, 'yt-dlp'), `#!/usr/bin/env python3
import sys
sys.stderr.write(${JSON.stringify(stderrText)})
sys.exit(1)
`, {mode: 0o755});
        const env = {...process.env, PATH: `${tmp}${path.delimiter}${process.env.PATH}`};
        const run = await execFileAsync('python3', [scriptPath, '--video-id=aaaaaaaaaaa', '--device', 'cpu'], {env, timeout: 20_000})
            .catch(err => err);
        return JSON.parse(run.stdout.trim().split('\n').at(-1));
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
}

test('a video YouTube no longer serves is reported with its reason and the code video-unavailable', async () => {
    const payload = await downloadFailure('ERROR: [youtube] aaaaaaaaaaa: The uploader has not made this video available in your country\nYou might want to use a VPN or a proxy server (with --proxy) to workaround.\n');
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'video-unavailable');
    assert.match(payload.error, /not made this video available in your country/u, 'the reason, not the hint after it');
});

test('a refused download that is not the video\'s fault carries no code', async () => {
    const payload = await downloadFailure('ERROR: [youtube] aaaaaaaaaaa: Sign in to confirm you\'re not a bot\n');
    assert.equal(payload.ok, false);
    assert.equal(payload.code, undefined);
    assert.match(payload.error, /not a bot/u);
});

// A library that prints during analysis (lv-chordia, GAME) must not put a
// line before the answer: the service reads stdout as one JSON answer.
// The stand-in analysis writes to stdout as Python, as native code does
// (straight to descriptor 1), and through a child process; then answers,
// or fails when `fails` is set.
async function stdoutAround(modeArgs, {fails = false} = {}) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'score-stdout-test-'));
    try {
        const audio = path.join(tmp, 'silence.wav');
        fs.writeFileSync(audio, encodeWav(new Float32Array(22050)));
        const program = `
import importlib.util, os, subprocess, sys
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
def noisy(audio_path, **kwargs):
    print("a library's progress line")
    os.write(1, b"a native library's line\\n")
    subprocess.run(["echo", "a child's line"], check=True)
    if ${fails ? 'True' : 'False'}:
        raise RuntimeError("the stand-in failed")
    return {"ok": True, "stand_in": True}
gs._analyze_audio = noisy
sys.argv = ["generate-score.py", *sys.argv[2:]]
sys.exit(gs.main())
`;
        const args = modeArgs.map(arg => (arg === 'AUDIO' ? audio : arg));
        const {stdout} = await execFileAsync('python3', ['-c', program, scriptPath, ...args], {timeout: 20_000});
        return stdout;
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
}

test('the extractor prints only its answer, whichever way it runs the analysis', async () => {
    for (const modeArgs of [
        ['--audio-file', 'AUDIO', '--device', 'cpu', '--max-duration', '0'],
        ['--analyze-audio', 'AUDIO', '--device', 'cpu'],
    ]) {
        const stdout = await stdoutAround(modeArgs);
        assert.deepEqual(JSON.parse(stdout), {ok: true, stand_in: true}, `${modeArgs[0]}: ${stdout}`);
        assert.equal(stdout.trim().split('\n').length, 1, modeArgs[0]);
        // After a failure stdout is back, and carries only the error.
        const failed = await stdoutAround(modeArgs, {fails: true}).catch(err => err.stdout);
        assert.deepEqual(JSON.parse(failed), {ok: false, error: 'the stand-in failed'}, `${modeArgs[0]}: ${failed}`);
    }
});

test('a lyrics hand-off the extractor cannot read is answered as an error, whichever way it runs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'score-lyricsfile-test-'));
    try {
        const audio = path.join(tmp, 'silence.wav');
        fs.writeFileSync(audio, encodeWav(new Float32Array(22050)));
        const broken = path.join(tmp, 'lyrics.json');
        fs.writeFileSync(broken, '{"prompt": 3, "lines": []}');
        const missing = path.join(tmp, 'missing.json');
        for (const [file, reason] of [[broken, /prompt must be text/u], [missing, /No such file/u]]) {
            for (const modeArgs of [['--audio-file', audio, '--device', 'cpu', '--max-duration', '0'], ['--analyze-audio', audio, '--device', 'cpu']]) {
                const run = await execFileAsync('python3', [scriptPath, ...modeArgs, '--lyrics-file', file], {timeout: 20_000}).catch(err => err);
                const answer = JSON.parse(run.stdout);
                assert.equal(answer.ok, false, modeArgs[0]);
                assert.match(answer.error, reason, modeArgs[0]);
            }
        }
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

test('a recording with no singing is skipped with a plain reason, whichever way the analysis runs', async () => {
    const program = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
def instrumental(audio_path, **kwargs):
    raise gs.NoSingingError("No singing found in this recording")
gs._analyze_audio = instrumental
sys.argv = ["generate-score.py", *sys.argv[2:]]
sys.exit(gs.main())
`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'score-nosinging-test-'));
    try {
        const audio = path.join(tmp, 'silence.wav');
        fs.writeFileSync(audio, encodeWav(new Float32Array(22050)));
        for (const modeArgs of [['--audio-file', audio, '--device', 'cpu', '--max-duration', '0'], ['--analyze-audio', audio, '--device', 'cpu']]) {
            const run = await execFileAsync('python3', ['-c', program, scriptPath, ...modeArgs], {timeout: 20_000}).catch(err => err);
            assert.deepEqual(JSON.parse(run.stdout), {ok: false, skip: true, code: 'no-singing', error: 'No singing found in this recording'}, modeArgs[0]);
        }
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

const venvPython = path.join(root, '.venv-score', 'bin', 'python');
const needsVenv = fs.existsSync(venvPython) ? false : 'needs the optional .venv-score (scripts/install-score.sh)';

test('singing is a vocal stem within 20 dB of the instrumental; bleed and silence are not', {skip: needsVenv}, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'score-singing-test-'));
    try {
        const sr = SAMPLE_RATE;
        const tone = (seconds, amplitude, hz, from = 0, to = seconds) => Float32Array.from({length: seconds * sr},
            (_, i) => (i >= from * sr && i < to * sr ? amplitude * Math.sin(2 * Math.PI * hz * i / sr) : 0));
        const write = (name, samples) => {
            const file = path.join(tmp, name);
            fs.writeFileSync(file, encodeWav(samples));
            return file;
        };
        const band = write('band.wav', tone(20, 0.3, 110));
        const cases = {
            sung: [write('sung.wav', tone(20, 0.2, 440)), true],
            // Singing in one verse of four is still singing.
            oneVerse: [write('verse.wav', tone(20, 0.2, 440, 5, 10)), true],
            // 37 dB under the band, as bleed measured in a real instrumental.
            bleed: [write('bleed.wav', tone(20, 0.3 * 0.014, 440)), false],
            silent: [write('silent.wav', tone(20, 0, 440)), false],
        };
        const results = await Promise.all(Object.entries(cases).map(async ([name, [vocals, expected]]) => {
            const program = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
print(gs._has_singing(sys.argv[2], sys.argv[3]))
`;
            const {stdout} = await execFileAsync(venvPython, ['-c', program, scriptPath, vocals, band], {timeout: 30_000});
            return [name, stdout.trim() === 'True', expected];
        }));
        for (const [name, got, expected] of results)
            assert.equal(got, expected, name);
        // A cappella: no band at all, the voice alone is singing.
        const quiet = write('quiet.wav', tone(20, 0, 110));
        const {stdout} = await execFileAsync(venvPython, ['-c', `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
print(gs._has_singing(sys.argv[2], sys.argv[3]))
`, scriptPath, cases.sung[0], quiet], {timeout: 30_000});
        assert.equal(stdout.trim(), 'True', 'a cappella');
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

// A stand-in yt-dlp that answers a search as YouTube's flat search does.
async function searchWith(ytDlpBody) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'score-search-test-'));
    try {
        fs.writeFileSync(path.join(tmp, 'yt-dlp'), `#!/usr/bin/env python3\nimport json, sys\n${ytDlpBody}\n`, {mode: 0o755});
        fs.writeFileSync(path.join(tmp, 'argv.json'), '[]');
        const env = {...process.env, PATH: `${tmp}${path.delimiter}${process.env.PATH}`};
        const run = await execFileAsync('python3', [scriptPath, '--search-youtube', 'Singer Amazing Grace'], {env, timeout: 20_000, cwd: tmp})
            .catch(err => err);
        return {answer: JSON.parse(run.stdout), argv: JSON.parse(fs.readFileSync(path.join(tmp, 'argv.json'), 'utf8'))};
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
}

test('the extractor searches YouTube signed out and answers each upload\'s id, title, channel and length', async () => {
    const {answer, argv} = await searchWith(`
json.dump(sys.argv[1:], open("argv.json", "w"))
print(json.dumps({"_type": "playlist", "entries": [
    {"id": "topicaudio1", "title": "Amazing Grace", "channel": "Singer - Topic", "duration": 201, "live_status": None},
    {"id": "livestream1", "title": "Hymns all day", "channel": "Hymn Radio", "duration": None, "live_status": "is_live"},
]}))`);
    assert.deepEqual(answer, {ok: true, results: [{videoId: 'topicaudio1', title: 'Amazing Grace', channel: 'Singer - Topic', duration: 201}]});
    assert.equal(argv.at(-1), 'ytsearch10:Singer Amazing Grace');
    assert.ok(argv.includes('--ignore-config') && !argv.some(arg => arg.startsWith('--cookies')), 'signed out');
});

test('a failed YouTube search is answered with yt-dlp\'s reason', async () => {
    const {answer} = await searchWith(`
json.dump(sys.argv[1:], open("argv.json", "w"))
sys.stderr.write("ERROR: [youtube] Sign in to confirm you're not a bot\\n")
sys.exit(1)`);
    assert.deepEqual(answer, {ok: false, error: 'ERROR: [youtube] Sign in to confirm you\'re not a bot'});
});
