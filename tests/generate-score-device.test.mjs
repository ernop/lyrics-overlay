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

// docs/benchmark.md, "No singing": 0.1 s frames above -50 dBFS and within
// 20 dB of the band around them, 8 s of them in all.
test('singing is 8 s of vocal stem near the band, wherever it is; bleed, bursts and noise are not', {skip: needsVenv}, async () => {
    const program = `
import importlib.util, json, sys, tempfile, os
import numpy as np, soundfile as sf
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
sr = 22050
def tone(seconds, amp, hz, start=0.0, stop=None, stereo_phase=1.0):
    t = np.arange(int(seconds * sr)) / sr
    x = amp * np.sin(2 * np.pi * hz * t)
    x[(t < start) | (t >= (seconds if stop is None else stop))] = 0
    return np.stack([x, stereo_phase * x], axis=1).astype(np.float32)
band = tone(300, 0.3, 110)
# A sparse band: two loud hits in five minutes, silence between.
hits = tone(300, 0.9, 110, 100, 101) + tone(300, 0.9, 110, 200, 201)
quiet = tone(300, 0, 110)
def bursts(count, seconds, every):
    return sum(tone(300, 0.5, 440, 10 + k * every, 10 + k * every + seconds) for k in range(count))
cases = {
    "sung throughout": (tone(300, 0.2, 440), band),
    "10 s of singing in 5 min": (tone(300, 0.2, 440, 140, 150), band),
    "6 s of an instrument's bursts": (tone(300, 0.2, 440, 140, 146), band),
    "eight 0.1 s bursts": (bursts(8, 0.1, 5), band),
    "twenty 0.3 s bursts": (bursts(20, 0.3, 5), band),
    "ninety 0.1 s syllables": (bursts(90, 0.1, 0.2), band),
    "bleed 37 dB under the band": (tone(300, 0.3 * 0.014, 440), band),
    "silent vocal stem": (quiet, band),
    "a cappella": (tone(300, 0.2, 440), quiet),
    "noise over a silent band": (tone(300, 0.002, 440), quiet),
    "voice in opposite phase": (tone(300, 0.2, 440, stereo_phase=-1.0), band),
    "singing over a sparse band": (tone(300, 0.05, 440), hits),
}
out = {}
with tempfile.TemporaryDirectory() as tmp:
    def files(voc, inst):
        v, i = os.path.join(tmp, "v.wav"), os.path.join(tmp, "i.wav")
        sf.write(v, voc, sr); sf.write(i, inst, sr)
        return v, i
    for name, (voc, inst) in cases.items():
        out[name] = gs._has_singing(gs._sung_frames(*files(voc, inst)))
    try:
        gs._sung_frames(*files(tone(300, 0.2, 440), tone(200, 0.3, 110)))
        out["different lengths"] = "answered"
    except RuntimeError as exc:
        out["different lengths"] = str(exc)
    out["spans of 10 s in 5 min"] = gs._singing_spans(gs._sung_frames(*files(tone(300, 0.2, 440, 140, 150), band)))
    # Shorter than a frame, one frame, five frames: no crash, each frame judged.
    for seconds in (0.05, 0.1, 0.5):
        sung = gs._sung_frames(*files(tone(seconds, 0.2, 440), tone(seconds, 0.3, 110)))
        out[f"{seconds} s sung"] = [len(sung), bool(gs._has_singing(sung))]
    # A steady band and a vocal just under, then just over, a tenth of it:
    # the frames at the two ends are judged like the rest.
    out["just under the band, frames sung"] = int(gs._sung_frames(*files(tone(30, 0.3 * 0.09, 440), tone(30, 0.3, 110))).sum())
    out["just over the band, frames sung"] = int(gs._sung_frames(*files(tone(30, 0.3 * 0.11, 440), tone(30, 0.3, 110))).sum())
out["spans join adjacent frames only"] = gs._singing_spans(np.array([1, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1], dtype=bool))
print(json.dumps(out))
`;
    const {stdout} = await execFileAsync(venvPython, ['-c', program, scriptPath], {timeout: 60_000});
    assert.deepEqual(JSON.parse(stdout), {
        'sung throughout': true,
        '10 s of singing in 5 min': true,
        '6 s of an instrument\'s bursts': false,
        'eight 0.1 s bursts': false,
        'twenty 0.3 s bursts': false,
        'ninety 0.1 s syllables': true,
        'bleed 37 dB under the band': false,
        'silent vocal stem': false,
        'a cappella': true,
        'noise over a silent band': false,
        'voice in opposite phase': true,
        'singing over a sparse band': true,
        'different lengths': 'vocal separation pass 1 wrote stems of different lengths (300.0 s and 200.0 s)',
        'spans of 10 s in 5 min': [[140, 150]],
        '0.05 s sung': [0, false],
        '0.1 s sung': [1, false],
        '0.5 s sung': [5, false],
        'just under the band, frames sung': 0,
        'just over the band, frames sung': 300,
        'spans join adjacent frames only': [[0, 0.2], [0.5, 0.6], [1.2, 1.3]],
    });
});

test('the lead blend hears a voice in opposite phase on the two channels', {skip: needsVenv}, async () => {
    const program = `
import importlib.util, json, sys, tempfile, os
import numpy as np, soundfile as sf
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
sr = 22050
t = np.arange(10 * sr) / sr
def stereo(x, phase=1.0):
    return np.stack([x, phase * x], axis=1).astype(np.float32)
voice = 0.3 * np.sin(2 * np.pi * 330 * t)
out = {}
with tempfile.TemporaryDirectory() as tmp:
    def blend(voc, lead):
        v, l, o = (os.path.join(tmp, n) for n in ("v.wav", "l.wav", "o.wav"))
        sf.write(v, voc, sr); sf.write(l, lead, sr)
        try:
            gs._blend_adaptive_lead_vocal(v, l, o)
        except RuntimeError as exc:
            return str(exc)
        mixed, _ = sf.read(o, always_2d=True)
        return "lead" if np.allclose(mixed[:, 0], -mixed[:, 1], atol=1e-3) else "vocals"
    out["opposite-phase vocals, silent lead"] = blend(stereo(voice, -1.0), stereo(0 * voice))
    out["opposite-phase lead"] = blend(stereo(voice), stereo(voice, -1.0))
print(json.dumps(out))
`;
    const {stdout} = await execFileAsync(venvPython, ['-c', program, scriptPath], {timeout: 60_000});
    assert.deepEqual(JSON.parse(stdout), {
        'opposite-phase vocals, silent lead': 'lead vocal stem is silent where the vocal stem has sound',
        'opposite-phase lead': 'lead',
    });
});

// A stand-in yt-dlp that answers a search as YouTube's flat search does.
async function searchWith(ytDlpBody) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'score-search-test-'));
    try {
        fs.writeFileSync(path.join(tmp, 'yt-dlp'), `#!/usr/bin/env python3\nimport json, sys\n${ytDlpBody}\n`, {mode: 0o755});
        fs.writeFileSync(path.join(tmp, 'argv.json'), '[]');
        const env = {...process.env, PATH: `${tmp}${path.delimiter}${process.env.PATH}`};
        const run = await execFileAsync('python3', [scriptPath, '--search-youtube=Singer Amazing Grace'], {env, timeout: 20_000, cwd: tmp})
            .catch(err => err);
        return {answer: JSON.parse(run.stdout), argv: JSON.parse(fs.readFileSync(path.join(tmp, 'argv.json'), 'utf8'))};
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
}

test('a repeated sung note stays two notes: same-pitch notes that touch are not joined', {skip: needsVenv}, async () => {
    const program = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
beats = [k * 0.5 for k in range(16)]
notes = [
    {"start": 1.0, "end": 1.5, "pitch": 64.0, "voice": 1},
    {"start": 1.5, "end": 2.0, "pitch": 64.0, "voice": 1},
    {"start": 2.03, "end": 2.5, "pitch": 64.1, "voice": 1},
]
print(json.dumps([[n["start"], n["end"]] for n in gs._quantize_notes_to_beats(notes, beats, beats[::4], 120.0, [4, 4])]))
`;
    const {stdout} = await execFileAsync(venvPython, ['-c', program, scriptPath], {timeout: 60_000});
    assert.deepEqual(JSON.parse(stdout), [[1, 1.5], [1.5, 2], [2.03, 2.5]]);
});

test('the extractor searches YouTube signed out and answers each upload\'s id, title, channel and length', async () => {
    const {answer, argv} = await searchWith(`
json.dump(sys.argv[1:], open("argv.json", "w"))
print(json.dumps({"_type": "playlist", "entries": [
    {"id": "topicaudio1", "title": "Amazing Grace", "channel": "Singer - Topic", "duration": 201, "live_status": None},
    {"id": "livestream1", "title": "Hymns all day", "channel": "Hymn Radio", "duration": None, "live_status": "is_live"},
    {"id": "nochannel01", "title": "Amazing Grace", "channel": None, "duration": 200},
    {"id": "UCchannelid", "title": "Singer", "_type": "url"},
]}))`);
    assert.deepEqual(answer, {ok: true, results: [{videoId: 'topicaudio1', title: 'Amazing Grace', channel: 'Singer - Topic', duration: 201}]});
    assert.equal(argv.at(-1), 'ytsearch10:Singer Amazing Grace');
    assert.ok(argv.includes('--ignore-config') && !argv.some(arg => arg.startsWith('--cookies')), 'signed out');
});

test('a YouTube search answer without a list of results is a failed search', async () => {
    const {answer} = await searchWith(`print(json.dumps({"_type": "playlist", "entries": None}))`);
    assert.deepEqual(answer, {ok: false, error: 'yt-dlp\'s search answer has no list of results'});
});

test('a failed YouTube search is answered with yt-dlp\'s reason', async () => {
    const {answer} = await searchWith(`
json.dump(sys.argv[1:], open("argv.json", "w"))
sys.stderr.write("ERROR: [youtube] Sign in to confirm you're not a bot\\n")
sys.exit(1)`);
    assert.deepEqual(answer, {ok: false, error: 'ERROR: [youtube] Sign in to confirm you\'re not a bot'});
});
