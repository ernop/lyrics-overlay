import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import {encodeWav} from '../eval/synthetic.js';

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
async function stdoutAround(modeArgs) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'score-stdout-test-'));
    try {
        const audio = path.join(tmp, 'silence.wav');
        fs.writeFileSync(audio, encodeWav(new Float32Array(22050)));
        const program = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
def noisy(audio_path, **kwargs):
    print("a library's progress line")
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
    }
});
