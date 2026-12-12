import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = path.join(root, 'service', 'generate-lyrics.py');

test('gpu-gate wrapper drains stdout concurrently with stderr and never deadlocks on >64 KB transcripts', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-gen-pipe-test-'));
    try {
        const audio = path.join(tmp, 'sample.mp3');
        fs.writeFileSync(audio, Buffer.alloc(8192, 0));

        // Stand-in GPU gate executable that ignores --transcribe-audio and emits
        // stage markers on stderr alongside a >256 KB JSON transcript on stdout
        // (well above Linux's 64 KB pipe buffer).
        const fakeGate = path.join(tmp, 'fake-gpu');
        fs.writeFileSync(fakeGate, `#!/usr/bin/env python3
import json, sys
print("stage:transcribe", file=sys.stderr, flush=True)
segments = [
    {
        "start": i * 2.0,
        "end": i * 2.0 + 1.8,
        "text": f"line {i} with repeated words to exceed pipe buffer",
        "no_speech_prob": 0.01,
        "words": [
            {"start": i * 2.0 + j * 0.2, "end": i * 2.0 + (j + 1) * 0.2, "word": f"word{j}", "probability": 0.95}
            for j in range(8)
        ],
    }
    for i in range(400)
]
payload = json.dumps({"ok": True, "language": "en", "duration": 800.0, "device": "cuda", "segments": segments})
assert len(payload.encode("utf-8")) > 256_000
print(payload, flush=True)
print("gpu: Whisper large-v3 had at most 3.1 GB on the GPU", file=sys.stderr, flush=True)
`, {mode: 0o755});

        const {stdout, stderr} = await execFileAsync('python3', [
            scriptPath,
            '--audio-file', audio,
            '--model', 'large-v3',
            '--device', 'cuda',
            '--compute-type', 'float16',
            '--max-duration', '0',
            '--gpu-gate-json', JSON.stringify({command: fakeGate, name: 'Test', what: 'Test Whisper', gb: 1, lane: 'now', minutes: 1}),
        ], {timeout: 5000, maxBuffer: 8 * 1024 * 1024});

        assert.match(stderr, /stage:gpu-wait/u);
        assert.match(stderr, /stage:transcribe/u);
        const result = JSON.parse(stdout);
        assert.equal(result.ok, true);
        assert.equal(result.segments.length, 400);
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

test('yt-dlp HTTP 403 on primary DASH audio retries once via HLS/progressive, cleans partials, and honors cookiesFromBrowser', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-gen-403-test-'));
    try {
        const fakeBin = path.join(tmp, 'bin');
        fs.mkdirSync(fakeBin);
        const callsLog = path.join(tmp, 'yt-dlp-calls.jsonl');
        const fakeYtDlp = path.join(fakeBin, 'yt-dlp');
        fs.writeFileSync(fakeYtDlp, `#!/usr/bin/env python3
import json, os, sys
from pathlib import Path

args = sys.argv[1:]
with open(${JSON.stringify(callsLog)}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\\n")

fmt = args[args.index("-f") + 1]
out_tpl = args[args.index("-o") + 1]
out_dir = Path(out_tpl).parent
mode = os.environ.get("FAKE_YTDLP_MODE", "403-then-ok")

if mode == "403-then-ok":
    if fmt in ("bestaudio[filesize<100M]/bestaudio", "bestaudio[abr<=96]/bestaudio"):
        (out_dir / "audio.webm.part").write_bytes(b"partial")
        print("ERROR: unable to download video data: HTTP Error 403: Forbidden", file=sys.stderr)
        raise SystemExit(1)
    assert not list(out_dir.glob("audio.*")), f"leftover partial files: {list(out_dir.glob('audio.*'))}"
    (out_dir / "audio.mp4").write_bytes(b"fake-hls-audio" * 512)
    raise SystemExit(0)
if mode == "always-403":
    print("ERROR: unable to download video data: HTTP Error 403: Forbidden", file=sys.stderr)
    raise SystemExit(1)
if mode == "non-403":
    print("ERROR: Video unavailable", file=sys.stderr)
    raise SystemExit(1)
(out_dir / "audio.webm").write_bytes(b"fake-cookie-audio" * 512)
`, {mode: 0o755});

        const fakeGate = path.join(tmp, 'fake-gpu');
        fs.writeFileSync(fakeGate, `#!/usr/bin/env python3
import json, sys
print(json.dumps({"ok": True, "language": "en", "duration": 10.0, "device": "cuda", "segments": []}))
`, {mode: 0o755});

        const runGen = async (mode, extraArgs = [], maxDuration = '900') => {
            fs.rmSync(callsLog, {force: true});
            const {stdout} = await execFileAsync('python3', [
                scriptPath,
                '--video-id', 'dQw4w9WgXcQ',
                '--max-duration', maxDuration,
                '--gpu-gate-json', JSON.stringify({command: fakeGate, name: 'Test', what: 'Test', gb: 1, lane: 'now', minutes: 1}),
                ...extraArgs,
            ], {
                timeout: 5000,
                env: {
                    ...process.env,
                    PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
                    FAKE_YTDLP_MODE: mode,
                },
            });
            const calls = fs.existsSync(callsLog)
                ? fs.readFileSync(callsLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
                : [];
            return {result: JSON.parse(stdout), calls};
        };

        // 1. Automatic short-song run: 100m cap; DASH 403 -> retries once with HLS/progressive format.
        const retried = await runGen('403-then-ok', [], '900');
        assert.equal(retried.result.ok, true);
        assert.equal(retried.calls.length, 2);
        assert.equal(retried.calls[0][retried.calls[0].indexOf('--max-filesize') + 1], '100m');
        assert.equal(retried.calls[0][retried.calls[0].indexOf('-f') + 1], 'bestaudio[filesize<100M]/bestaudio');
        assert.equal(retried.calls[1][retried.calls[1].indexOf('-f') + 1], 'bestaudio[protocol^=m3u8]/best[filesize<100M]/best');

        // 2. Manual forced run (--max-duration 0): no --max-filesize cap and compact abr<=96 stream.
        const manualRetried = await runGen('403-then-ok', [], '0');
        assert.equal(manualRetried.result.ok, true);
        assert.equal(manualRetried.calls.length, 2);
        assert.equal(manualRetried.calls[0].includes('--max-filesize'), false);
        assert.equal(manualRetried.calls[0][manualRetried.calls[0].indexOf('-f') + 1], 'bestaudio[abr<=96]/bestaudio');
        assert.equal(manualRetried.calls[1][manualRetried.calls[1].indexOf('-f') + 1], 'bestaudio[protocol^=m3u8]/best');

        // 3. Non-403 error does NOT retry.
        const non403 = await runGen('non-403', [], '0');
        assert.equal(non403.result.ok, false);
        assert.equal(non403.calls.length, 1);
        assert.match(non403.result.error, /Video unavailable/u);

        // 4. Persistent 403 surfaces actionable cookiesFromBrowser hint.
        const all403 = await runGen('always-403', [], '0');
        assert.equal(all403.result.ok, false);
        assert.equal(all403.calls.length, 2);
        assert.match(all403.result.error, /cookiesFromBrowser/u);

        // 5. --cookies-from-browser passes through to yt-dlp.
        const withCookies = await runGen('ok', ['--cookies-from-browser', 'firefox'], '0');
        assert.equal(withCookies.result.ok, true);
        assert.equal(withCookies.calls.length, 1);
        const cookieIdx = withCookies.calls[0].indexOf('--cookies-from-browser');
        assert.ok(cookieIdx !== -1 && withCookies.calls[0][cookieIdx + 1] === 'firefox');

        // 5. _augmented_env places ~/.local/bin ahead of /usr/bin even if appended later in PATH,
        //    while preserving custom dirs placed before /usr/bin.
        const {stdout: pathCheck} = await execFileAsync('python3', ['-c', `
import importlib.util, json, os
from pathlib import Path
spec = importlib.util.spec_from_file_location("gl", ${JSON.stringify(scriptPath)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
local_bin = str(Path.home() / ".local" / "bin")
os.environ["PATH"] = f"/custom/bin:/usr/bin:/bin:{local_bin}"
parts = m._augmented_env()["PATH"].split(os.pathsep)
print(json.dumps({"parts": parts, "local_bin": local_bin}))
`], {timeout: 5000});
        const {parts, local_bin: localBin} = JSON.parse(pathCheck);
        assert.equal(parts.indexOf('/custom/bin'), 0);
        assert.ok(parts.indexOf(localBin) > 0 && parts.indexOf(localBin) < parts.indexOf('/usr/bin'), JSON.stringify(parts));
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

test('validateGeneratorConfig validates optional cookiesFromBrowser and defaults to null', async () => {
    const loader = `
import {validateGeneratorConfig} from ${JSON.stringify(`file://${path.join(root, 'service', 'lyric-generator.js')}`)};
const base = {command: ['.venv/bin/python', 'service/generate-lyrics.py']};
const results = {
    defaultNull: validateGeneratorConfig(base, 's.json').cookiesFromBrowser,
    firefox: validateGeneratorConfig({...base, cookiesFromBrowser: 'firefox'}, 's.json').cookiesFromBrowser,
    errors: [],
};
for (const bad of ['', '   ', '-flag', 'fire fox', 123]) {
    try {
        validateGeneratorConfig({...base, cookiesFromBrowser: bad}, 's.json');
        results.errors.push('accepted:' + JSON.stringify(bad));
    } catch (e) {
        results.errors.push(e.message);
    }
}
print(JSON.stringify(results));
`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-gen-cfg-test-'));
    try {
        const script = path.join(tmp, 'check.js');
        fs.writeFileSync(script, loader);
        const {stdout} = await execFileAsync('gjs', ['-m', script], {timeout: 5000});
        const parsed = JSON.parse(stdout);
        assert.equal(parsed.defaultNull, null);
        assert.equal(parsed.firefox, 'firefox');
        assert.equal(parsed.errors.length, 5);
        for (const msg of parsed.errors)
            assert.match(msg, /cookiesFromBrowser/u);
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

test('long tracks step down to lane new, scale GPU minutes, yield/resume cleanly, and merge into one result', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-gen-long-test-'));
    try {
        const fakeBin = path.join(tmp, 'bin');
        fs.mkdirSync(fakeBin);
        const audio = path.join(tmp, 'concert.webm');
        fs.writeFileSync(audio, Buffer.alloc(8192, 0));
        const gateLog = path.join(tmp, 'gate-calls.jsonl');

        // Fake ffprobe reporting a 2-hour (7200 s) concert.
        const fakeFfprobe = path.join(fakeBin, 'ffprobe');
        fs.writeFileSync(fakeFfprobe, '#!/usr/bin/env python3\nprint("7200.0")\n', {mode: 0o755});

        // Fake GPU gate that logs argv, yields once at 600 s, then completes on resume.
        const fakeGate = path.join(tmp, 'fake-gpu');
        fs.writeFileSync(fakeGate, `#!/usr/bin/env python3
import json, sys

args = sys.argv[1:]
with open(${JSON.stringify(gateLog)}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\\n")

sep = args.index("--")
child = args[sep + 1:]
start_offset = float(child[child.index("--start-offset") + 1]) if "--start-offset" in child else 0.0

if start_offset == 0.0:
    print("stage:transcribe:600/7200", file=sys.stderr, flush=True)
    print(json.dumps({
        "ok": True,
        "yielded": True,
        "nextOffset": 600.0,
        "language": "en",
        "duration": 7200.0,
        "device": "cuda",
        "segments": [{"start": 10.0, "end": 12.0, "text": "Part one", "no_speech_prob": 0.01, "words": []}],
    }), flush=True)
else:
    print("stage:transcribe:7200/7200", file=sys.stderr, flush=True)
    print(json.dumps({
        "ok": True,
        "yielded": False,
        "nextOffset": 7200.0,
        "language": "en",
        "duration": 7200.0,
        "device": "cuda",
        "segments": [{"start": 610.0, "end": 612.0, "text": "Part two", "no_speech_prob": 0.01, "words": []}],
    }), flush=True)
`, {mode: 0o755});

        const {stdout, stderr} = await execFileAsync('python3', [
            scriptPath,
            '--audio-file', audio,
            '--model', 'large-v3',
            '--device', 'cuda',
            '--compute-type', 'float16',
            '--max-duration', '0',
            '--gpu-gate-json', JSON.stringify({
                command: fakeGate, name: 'Lyrics overlay', what: 'Whisper', gb: 7,
                lane: 'now', minutes: 5, waitMinutes: 1,
            }),
        ], {
            timeout: 8000,
            env: {...process.env, PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`},
        });

        const calls = fs.readFileSync(gateLog, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        assert.equal(calls.length, 2, 'should resume after yielding');
        // Stepped down from lane "now" to "new", scaled minutes from 7200 s, omitted --wait on forced run.
        assert.equal(calls[0][calls[0].indexOf('--lane') + 1], 'new');
        assert.equal(calls[0][calls[0].indexOf('--minutes') + 1], '22');
        assert.equal(calls[0].includes('--wait'), false);
        assert.equal(calls[1][calls[1].indexOf('--minutes') + 1], '21');
        const child0 = calls[0].slice(calls[0].indexOf('--') + 1);
        const child1 = calls[1].slice(calls[1].indexOf('--') + 1);
        assert.deepEqual(
            JSON.parse(child0[child0.indexOf('--yield-check-json') + 1]),
            [fakeGate, 'should-yield', '--lane', 'new', '--name', 'Lyrics overlay'],
        );
        assert.equal(child1[child1.indexOf('--start-offset') + 1], '600.000');

        assert.match(stderr, /stage:transcribe:600\/7200/u);
        assert.match(stderr, /stage:transcribe:7200\/7200/u);
        const result = JSON.parse(stdout);
        assert.equal(result.ok, true);
        assert.equal(result.duration, 7200);
        assert.deepEqual(result.segments.map(s => [s.start, s.text]), [[10, 'Part one'], [610, 'Part two']]);
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

test('sliced _transcribe_audio decodes 16 kHz slices with ffmpeg, offsets timestamps, and honors yield checks', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-gen-slice-test-'));
    try {
        // Generate a real 5-second 16 kHz mono WAV file so real ffmpeg slicing is exercised.
        const wavPath = path.join(tmp, 'five-sec.wav');
        const yieldFlag = path.join(tmp, 'yield-once');
        fs.writeFileSync(yieldFlag, '1');
        const yieldScript = path.join(tmp, 'check-yield');
        fs.writeFileSync(yieldScript, `#!/usr/bin/env python3
from pathlib import Path
flag = Path(${JSON.stringify(yieldFlag)})
if flag.exists():
    flag.unlink()
    raise SystemExit(0)
raise SystemExit(1)
`, {mode: 0o755});

        const pyCode = `
import importlib.util, json, sys, types, wave
from pathlib import Path

with wave.open(${JSON.stringify(wavPath)}, "wb") as wf:
    wf.setnchannels(1)
    wf.setsampwidth(2)
    wf.setframerate(16000)
    wf.writeframes(b"\\x00\\x00" * (16000 * 5))

# Minimal pure-Python numpy/ctranslate2/faster_whisper stand-ins so the test runs
# without needing GPU weights while still calling real ffmpeg and ffprobe.
fake_np = types.ModuleType("numpy")
fake_np.float32 = "f32"
class _Arr:
    def __init__(self, raw):
        self.size = len(raw) // 4
fake_np.frombuffer = lambda raw, dtype=None: _Arr(raw)
sys.modules["numpy"] = fake_np

fake_ct2 = types.ModuleType("ctranslate2")
fake_ct2.get_cuda_device_count = lambda: 0
sys.modules["ctranslate2"] = fake_ct2

slice_sizes = []
class _Word:
    def __init__(self, start, end, word):
        self.start, self.end, self.word, self.probability = start, end, word, 0.9
class _Seg:
    def __init__(self, dur):
        self.start, self.end = 0.2, min(dur, 1.0)
        self.text = f"slice-{round(dur, 1)}"
        self.no_speech_prob = 0.01
        self.words = [_Word(0.2, 0.6, "hello")]
class _Info:
    language = "en"
    duration = 2.0
class _FakeModel:
    def __init__(self, *a, **kw): pass
    def transcribe(self, samples, **kw):
        dur = samples.size / 16000.0
        slice_sizes.append(round(dur, 2))
        return [_Seg(dur)], _Info()

fake_fw = types.ModuleType("faster_whisper")
fake_fw.WhisperModel = _FakeModel
sys.modules["faster_whisper"] = fake_fw
fake_hf = types.ModuleType("huggingface_hub.errors")
class _LocalErr(Exception): pass
fake_hf.LocalEntryNotFoundError = _LocalErr
sys.modules["huggingface_hub"] = types.ModuleType("huggingface_hub")
sys.modules["huggingface_hub.errors"] = fake_hf

spec = importlib.util.spec_from_file_location("gl", ${JSON.stringify(scriptPath)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
env = m._augmented_env()

first = m._transcribe_audio(
    Path(${JSON.stringify(wavPath)}),
    model_name="tiny", device="cpu", compute_type="int8", prompt="", env=env,
    total_duration=5.0, start_offset=0.0, yield_check_cmd=[${JSON.stringify(yieldScript)}], slice_seconds=2.0,
)
second = m._transcribe_audio(
    Path(${JSON.stringify(wavPath)}),
    model_name="tiny", device="cpu", compute_type="int8", prompt="", env=env,
    total_duration=5.0, start_offset=first["nextOffset"], yield_check_cmd=[${JSON.stringify(yieldScript)}], slice_seconds=2.0,
)
print(json.dumps({"first": first, "second": second, "sliceSizes": slice_sizes}))
`;
        const {stdout} = await execFileAsync('python3', ['-c', pyCode], {timeout: 8000});
        const data = JSON.parse(stdout);
        assert.equal(data.first.yielded, true);
        assert.equal(data.first.nextOffset, 2);
        assert.deepEqual(data.first.segments.map(s => [s.start, s.words[0].start]), [[0.2, 0.2]]);
        assert.equal(data.second.yielded, false);
        assert.deepEqual(data.second.segments.map(s => [s.start, s.words[0].start]), [[2.2, 2.2], [4.2, 4.2]]);
        assert.deepEqual(data.sliceSizes, [2, 2, 1]);
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

test('download progress, GPU wait reason, playhead-first slice planning, and NDJSON partial streaming work end to end', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-gen-stream-test-'));
    try {
        const fakeBin = path.join(tmp, 'bin');
        fs.mkdirSync(fakeBin);

        // 1. Verify _plan_slices anchors near playhead and partitions [0, D) disjointly.
        const {stdout: planOut} = await execFileAsync('python3', ['-c', `
import importlib.util, json
spec = importlib.util.spec_from_file_location("gl", ${JSON.stringify(scriptPath)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
print(json.dumps({
    "mid": m._plan_slices(9171.0, 600.0, start_at=1835.0),
    "nearStart": m._plan_slices(1800.0, 600.0, start_at=12.0),
}))
`], {timeout: 5000});
        const plans = JSON.parse(planOut);
        assert.equal(plans.mid[0][0], 1825);
        assert.equal(plans.mid[0][1], 2425);
        assert.equal(plans.mid.at(-1)[1], 1825);
        const totalCovered = plans.mid.reduce((sum, [s, e]) => sum + (e - s), 0);
        assert.equal(Math.round(totalCovered), 9171);
        assert.deepEqual(plans.nearStart, [[0, 600], [600, 1200], [1200, 1800]]);

        // 2. Fake yt-dlp emitting DL: byte progress + fake ffprobe + fake GPU gate
        //    emitting a GPU wait reason and out-of-order NDJSON partial lines.
        const fakeYtDlp = path.join(fakeBin, 'yt-dlp');
        fs.writeFileSync(fakeYtDlp, `#!/usr/bin/env python3
import sys
from pathlib import Path
args = sys.argv[1:]
out_dir = Path(args[args.index("-o") + 1]).parent
print("DL:12000000/73000000", flush=True)
print("DL:73000000/73000000", flush=True)
(out_dir / "audio.webm").write_bytes(b"fake-audio" * 512)
`, {mode: 0o755});
        const fakeFfprobe = path.join(fakeBin, 'ffprobe');
        fs.writeFileSync(fakeFfprobe, '#!/usr/bin/env python3\nprint("7200.0")\n', {mode: 0o755});
        const fakeGate = path.join(tmp, 'fake-gpu');
        fs.writeFileSync(fakeGate, `#!/usr/bin/env python3
import json, sys
print("gpu: Whisper large-v3 waits for the GPU: another job holds 12 GB", file=sys.stderr, flush=True)
print("stage:transcribe:600/7200", file=sys.stderr, flush=True)
print(json.dumps({
    "partial": True, "range": [1825.0, 2425.0], "duration": 7200.0,
    "segments": [{"start": 1835.0, "end": 1838.0, "text": "Playhead line", "no_speech_prob": 0.01, "words": [
        {"start": 1835.0, "end": 1836.5, "word": "Playhead", "probability": 0.95},
        {"start": 1836.6, "end": 1838.0, "word": "line", "probability": 0.95},
    ]}],
}), flush=True)
print(json.dumps({
    "ok": True, "yielded": False, "language": "en", "duration": 7200.0, "device": "cuda",
    "segments": [
        {"start": 1835.0, "end": 1838.0, "text": "Playhead line", "no_speech_prob": 0.01, "words": []},
        {"start": 10.0, "end": 12.0, "text": "Opening line", "no_speech_prob": 0.01, "words": []},
    ],
}), flush=True)
`, {mode: 0o755});

        const {stdout, stderr} = await execFileAsync('python3', [
            scriptPath,
            '--video-id', 'dQw4w9WgXcQ',
            '--max-duration', '0',
            '--start-at', '1835',
            '--stream-partials',
            '--gpu-gate-json', JSON.stringify({command: fakeGate, name: 'Lyrics overlay', what: 'Whisper', gb: 7, lane: 'now', minutes: 5}),
        ], {
            timeout: 8000,
            env: {...process.env, PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`},
        });

        assert.match(stderr, /stage:audio:12000000\/73000000/u);
        assert.match(stderr, /stage:audio:73000000\/73000000/u);
        assert.match(stderr, /stage:gpu-wait:another job holds 12 GB/u);
        assert.doesNotMatch(stderr, /Playhead line|Opening line/u, 'never leak lyric text to stderr');
        const lines = stdout.trim().split('\n').map(l => JSON.parse(l));
        assert.equal(lines.length, 2);
        assert.equal(lines[0].partial, true);
        assert.deepEqual(lines[0].range, [1825, 2425]);
        assert.equal(lines[1].ok, true);
        assert.deepEqual(lines[1].segments.map(s => [s.start, s.text]), [[10, 'Opening line'], [1835, 'Playhead line']]);

        // 3. Verify GJS createLyricGenerator consumes NDJSON partials and final payload cleanly.
        const fakeWorker = path.join(tmp, 'fake-worker.py');
        fs.writeFileSync(fakeWorker, `#!/usr/bin/env python3
import json, sys
print("stage:audio:36000000/72000000", file=sys.stderr, flush=True)
print(json.dumps({
    "partial": True, "range": [1825.0, 2425.0], "duration": 7200.0,
    "segments": [
        {"start": 1835.0, "end": 1837.5, "text": "First early line", "no_speech_prob": 0.01, "words": [
            {"start": 1835.0, "end": 1836.0, "word": "First", "probability": 0.95},
            {"start": 1836.1, "end": 1836.8, "word": "early", "probability": 0.95},
            {"start": 1836.9, "end": 1837.5, "word": "line", "probability": 0.95},
        ]},
        {"start": 1839.0, "end": 1841.5, "text": "Second early line", "no_speech_prob": 0.01, "words": [
            {"start": 1839.0, "end": 1840.0, "word": "Second", "probability": 0.95},
            {"start": 1840.1, "end": 1840.8, "word": "early", "probability": 0.95},
            {"start": 1840.9, "end": 1841.5, "word": "line", "probability": 0.95},
        ]},
    ],
}), flush=True)
print(json.dumps({
    "ok": True, "language": "en", "duration": 7200.0, "device": "cuda",
    "segments": [
        {"start": 10.0, "end": 12.5, "text": "Opening complete line", "no_speech_prob": 0.01, "words": [
            {"start": 10.0, "end": 11.0, "word": "Opening", "probability": 0.95},
            {"start": 11.1, "end": 12.5, "word": "complete", "probability": 0.95},
        ]},
        {"start": 1835.0, "end": 1837.5, "text": "First early line", "no_speech_prob": 0.01, "words": [
            {"start": 1835.0, "end": 1836.0, "word": "First", "probability": 0.95},
            {"start": 1836.1, "end": 1837.5, "word": "early", "probability": 0.95},
        ]},
    ],
}), flush=True)
`, {mode: 0o755});
        const gjsDriver = path.join(tmp, 'driver.js');
        fs.writeFileSync(gjsDriver, `
import GLib from 'gi://GLib';
import {createLyricGenerator, validateGeneratorConfig} from ${JSON.stringify(`file://${path.join(root, 'service', 'lyric-generator.js')}`)};

const loop = new GLib.MainLoop(null, false);
const cfg = validateGeneratorConfig({command: ['python3', ${JSON.stringify(fakeWorker)}]}, 's.json');
const gen = createLyricGenerator({config: cfg, projectDir: ${JSON.stringify(tmp)}, runtimeDir: ${JSON.stringify(tmp)}, ytarchiveUrl: null, log: () => {}});
const stages = [];
const partials = [];
const handle = gen({
    videoId: 'concert0001',
    identity: {title: 'Concert', durationSeconds: 7200},
    plainLyrics: '',
    force: true,
    startAt: 1835,
    onStage: s => stages.push(s),
    onPartial: p => partials.push(p),
});
handle.promise.then(res => {
    print(JSON.stringify({stages, partials, res}));
    loop.quit();
});
loop.run();
`);
        const {stdout: gjsOut} = await execFileAsync('gjs', ['-m', gjsDriver], {timeout: 8000});
        const gjsRes = JSON.parse(gjsOut);
        assert.deepEqual(gjsRes.stages, ['audio:36000000/72000000']);
        assert.equal(gjsRes.partials.length, 1);
        assert.deepEqual(gjsRes.partials[0].coveredRanges, [[1825, 2425]]);
        assert.match(gjsRes.partials[0].lrc, /\[30:35\.00\] First early line/u);
        assert.equal(gjsRes.res.ok, true);
        assert.match(gjsRes.res.lrc, /\[00:10\.00\] Opening complete/u);
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

test('lyric and score generators accept YouTube video IDs starting with a hyphen', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-overlay-hyphen-id-'));
    try {
        const fakeBin = path.join(tmp, 'bin');
        fs.mkdirSync(fakeBin);
        const ytdlpLog = path.join(tmp, 'ytdlp.log');
        fs.writeFileSync(path.join(fakeBin, 'yt-dlp'), `#!/usr/bin/env python3
import json, pathlib, sys
with open(${JSON.stringify(ytdlpLog)}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(sys.argv[1:]) + "\\n")
out_idx = sys.argv.index("-o") + 1
out_dir = pathlib.Path(sys.argv[out_idx]).parent
(out_dir / "audio.webm").write_bytes(b"fake-audio" * 512)
`, {mode: 0o755});
        fs.writeFileSync(path.join(fakeBin, 'ffprobe'), `#!/usr/bin/env python3
print("12.0")
`, {mode: 0o755});

        const fakeLyricsGate = path.join(tmp, 'fake-lyrics-gpu');
        fs.writeFileSync(fakeLyricsGate, `#!/usr/bin/env python3
import json
print(json.dumps({
    "ok": True, "language": "en", "duration": 12.0, "device": "cuda",
    "segments": [
        {"start": 1.0, "end": 3.0, "text": "Hyphen line one", "no_speech_prob": 0.01, "words": [
            {"start": 1.0, "end": 1.8, "word": "Hyphen", "probability": 0.95},
            {"start": 1.9, "end": 2.4, "word": "line", "probability": 0.95},
            {"start": 2.5, "end": 3.0, "word": "one", "probability": 0.95},
        ]},
        {"start": 4.0, "end": 6.0, "text": "Hyphen line two", "no_speech_prob": 0.01, "words": [
            {"start": 4.0, "end": 4.8, "word": "Hyphen", "probability": 0.95},
            {"start": 4.9, "end": 5.4, "word": "line", "probability": 0.95},
            {"start": 5.5, "end": 6.0, "word": "two", "probability": 0.95},
        ]},
    ],
}))
`, {mode: 0o755});

        const scoreWorkerLog = path.join(tmp, 'score-worker.json');
        const fakeScoreGate = path.join(tmp, 'fake-score-gpu');
        fs.writeFileSync(fakeScoreGate, `#!/usr/bin/env python3
import argparse, json, pathlib, sys
sep = sys.argv.index("--")
worker_argv = sys.argv[sep + 1:]
pathlib.Path(${JSON.stringify(scoreWorkerLog)}).write_text(json.dumps(worker_argv), encoding="utf-8")
# Verify generate-score.py's worker argv parses --video-id=-Hyphen1234 cleanly via argparse.
p = argparse.ArgumentParser()
p.add_argument("--video-id", default="")
known, _ = p.parse_known_args(worker_argv[2:])
assert known.video_id == "-Hyphen1234", f"unexpected worker video_id: {known.video_id!r}"
print(json.dumps({
    "ok": True, "videoId": known.video_id, "quality": "standard", "duration": 12.0,
    "bpm": 120.0, "meter": [4, 4], "beats": [0, 0.5, 1.0, 1.5], "downbeats": [0],
    "key": {"root": 0, "type": "major", "margin": 0.25},
    "notes": [{"id": "n1", "start": 0.5, "end": 1.0, "midi": 60, "conf": 0.9, "voice": 0}],
    "chords": [], "voicesDetected": 1,
}))
`, {mode: 0o755});

        const gjsDriver = path.join(tmp, 'hyphen-driver.js');
        fs.writeFileSync(gjsDriver, `
import GLib from 'gi://GLib';
import {createLyricGenerator, validateGeneratorConfig} from ${JSON.stringify(`file://${path.join(root, 'service', 'lyric-generator.js')}`)};
import {createScoreGenerator, validateScoreGeneratorConfig} from ${JSON.stringify(`file://${path.join(root, 'service', 'score-generator.js')}`)};

const loop = new GLib.MainLoop(null, false);
const lCfg = validateGeneratorConfig({
    command: ['python3', ${JSON.stringify(path.join(root, 'service', 'generate-lyrics.py'))}],
    gpuGate: {command: ${JSON.stringify(fakeLyricsGate)}, name: 'Test', what: 'Test', gb: 1, lane: 'now', minutes: 1},
}, 's.json');
const sCfg = validateScoreGeneratorConfig({
    command: ['python3', ${JSON.stringify(path.join(root, 'service', 'generate-score.py'))}],
    gpuGate: {command: ${JSON.stringify(fakeScoreGate)}, name: 'Test', what: 'Test', gb: 1, lane: 'now', minutes: 1},
}, 's.json');

const lGen = createLyricGenerator({config: lCfg, projectDir: ${JSON.stringify(root)}, runtimeDir: ${JSON.stringify(tmp)}, ytarchiveUrl: null, log: () => {}});
const sGen = createScoreGenerator({config: sCfg, projectDir: ${JSON.stringify(root)}, runtimeDir: ${JSON.stringify(tmp)}, ytarchiveUrl: null, log: () => {}});

Promise.all([
    lGen({videoId: '-Hyphen1234', identity: {title: 'Dash Song', durationSeconds: 12}, plainLyrics: '', overrideDurationCap: true}).promise,
    sGen({videoId: '-Hyphen1234', identity: {title: 'Dash Song', durationSeconds: 12}, plainLyrics: '', overrideDurationCap: true}).promise,
]).then(([lyrics, score]) => {
    print(JSON.stringify({lyrics, score}));
    loop.quit();
});
loop.run();
`);
        const {stdout} = await execFileAsync('gjs', ['-m', gjsDriver], {
            timeout: 10_000,
            env: {...process.env, PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`},
        });
        const out = JSON.parse(stdout);
        assert.equal(out.lyrics.ok, true, `lyric generator failed on leading-hyphen ID: ${out.lyrics.error}`);
        assert.match(out.lyrics.lrc, /\[00:01\.00\] Hyphen line one/u);
        assert.equal(out.score.ok, true, `score generator failed on leading-hyphen ID: ${out.score.error}`);
        assert.equal(out.score.videoId, '-Hyphen1234');
        const workerArgv = JSON.parse(fs.readFileSync(scoreWorkerLog, 'utf8'));
        assert.ok(workerArgv.includes('--video-id=-Hyphen1234'), `worker argv uses --video-id=-Hyphen1234: ${JSON.stringify(workerArgv)}`);
        const ytdlpCalls = fs.readFileSync(ytdlpLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
        assert.equal(ytdlpCalls.length, 2);
        assert.ok(ytdlpCalls.every(call => call.at(-1) === 'https://www.youtube.com/watch?v=-Hyphen1234'));
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

test('_transcribe_audio forwards language detection/temperature options and emits confidence metadata while createLyricGenerator/createScoreGenerator prompt only on real plainLyrics', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-confidence-test-'));
    try {
        const wavPath = path.join(tmp, 'tone.wav');
        const pcmSamples = 16000 * 2;
        const header = Buffer.alloc(44);
        header.write('RIFF', 0);
        header.writeUInt32LE(36 + pcmSamples * 2, 4);
        header.write('WAVEfmt ', 8);
        header.writeUInt32LE(16, 16);
        header.writeUInt16LE(1, 20);
        header.writeUInt16LE(1, 22);
        header.writeUInt32LE(16000, 24);
        header.writeUInt32LE(32000, 28);
        header.writeUInt16LE(2, 32);
        header.writeUInt16LE(16, 34);
        header.write('data', 36);
        header.writeUInt32LE(pcmSamples * 2, 40);
        fs.writeFileSync(wavPath, Buffer.concat([header, Buffer.alloc(pcmSamples * 2)]));

        const pyCode = `
import json, sys, types, importlib.util
from pathlib import Path

fake_np = types.ModuleType("numpy")
fake_np.float32 = "f32"
class _Arr:
    def __init__(self, raw):
        self.size = len(raw) // 4
fake_np.frombuffer = lambda raw, dtype=None: _Arr(raw)
sys.modules["numpy"] = fake_np

fake_ct2 = types.ModuleType("ctranslate2")
fake_ct2.get_cuda_device_count = lambda: 0
sys.modules["ctranslate2"] = fake_ct2

seen_kwargs = []
class _Word:
    def __init__(self, s, e, w, p):
        self.start, self.end, self.word, self.probability = s, e, w, p
class _RichSeg:
    def __init__(self):
        self.start, self.end = 0.2, 1.5
        self.text = "Hello world"
        self.no_speech_prob = 0.04
        self.avg_logprob = -0.32
        self.compression_ratio = 1.15
        self.temperature = 0.0
        self.words = [_Word(0.2, 0.8, "Hello", 0.94), _Word(0.9, 1.5, "world", 0.92)]
class _BareSeg:
    def __init__(self):
        self.start, self.end = 0.2, 1.5
        self.text = "Stub line"
        self.no_speech_prob = 0.02
        self.words = [_Word(0.2, 0.8, "Stub", 0.9)]
class _Info:
    def __init__(self, lang="en", lp=0.91):
        self.language = lang
        self.duration = 2.0
        if lp is not None:
            self.language_probability = lp
class _FakeModel:
    mode = "rich"
    def __init__(self, *a, **kw): pass
    def transcribe(self, samples, **kw):
        seen_kwargs.append(kw)
        if _FakeModel.mode == "rich":
            return [_RichSeg()], _Info("en", 0.91)
        return [_BareSeg()], _Info("en", None)

fake_fw = types.ModuleType("faster_whisper")
fake_fw.WhisperModel = _FakeModel
sys.modules["faster_whisper"] = fake_fw
fake_hf = types.ModuleType("huggingface_hub.errors")
class _LocalErr(Exception): pass
fake_hf.LocalEntryNotFoundError = _LocalErr
sys.modules["huggingface_hub"] = types.ModuleType("huggingface_hub")
sys.modules["huggingface_hub.errors"] = fake_hf

spec = importlib.util.spec_from_file_location("gl", ${JSON.stringify(scriptPath)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
env = m._augmented_env()

rich = m._transcribe_audio(Path(${JSON.stringify(wavPath)}), model_name="tiny", device="cpu", compute_type="int8", prompt="", env=env, total_duration=2.0)
prompted = m._transcribe_audio(Path(${JSON.stringify(wavPath)}), model_name="tiny", device="cpu", compute_type="int8", prompt="Real lyric prompt", env=env, total_duration=2.0)
_FakeModel.mode = "bare"
bare = m._transcribe_audio(Path(${JSON.stringify(wavPath)}), model_name="tiny", device="cpu", compute_type="int8", prompt="", env=env, total_duration=2.0)
print(json.dumps({"kwargs": seen_kwargs[0], "promptKwargs": seen_kwargs[1], "rich": rich, "bare": bare}))
`;
        const {stdout: pyOut} = await execFileAsync('python3', ['-c', pyCode], {timeout: 8000});
        const pyData = JSON.parse(pyOut);
        assert.equal(pyData.kwargs.vad_filter, false);
        assert.equal(pyData.kwargs.language_detection_segments, 4);
        assert.equal(pyData.kwargs.temperature, 0.0);
        assert.equal(pyData.kwargs.max_new_tokens, 200);
        assert.equal(pyData.promptKwargs.initial_prompt, 'Real lyric prompt');
        assert.equal('max_new_tokens' in pyData.promptKwargs, false);
        assert.equal(pyData.rich.language_probability, 0.91);
        assert.equal(pyData.rich.segments[0].avg_logprob, -0.32);
        assert.equal(pyData.rich.segments[0].compression_ratio, 1.15);
        assert.equal(pyData.rich.segments[0].temperature, 0.0);
        assert.equal('language_probability' in pyData.bare, false);
        assert.equal('avg_logprob' in pyData.bare.segments[0], false);

        // The lyric generator passes reference lyrics as a prompt file; the score
        // generator passes one lyrics file with the prompt and the synced lines.
        const argvLog = path.join(tmp, 'argv-calls.jsonl');
        const fakeCmd = path.join(tmp, 'fake-gen.py');
        fs.writeFileSync(fakeCmd, `#!/usr/bin/env python3
import json, pathlib, sys
args = sys.argv[1:]
lyrics = json.loads(pathlib.Path(args[args.index("--lyrics-file") + 1]).read_text(encoding="utf-8")) if "--lyrics-file" in args else None
retime = json.loads(pathlib.Path(args[args.index("--retime-words") + 1]).read_text(encoding="utf-8")) if "--retime-words" in args else None
with open(${JSON.stringify(argvLog)}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"args": args, "lyrics": lyrics, "retime": retime}) + "\\n")
if retime is not None:
    print(json.dumps({"ok": True, "words": [{"start": 1.5, "end": 2.0, "word": "Real"}], "lyricAlignment": {"lines": 1, "aligned": 1, "unaligned": {}}}))
elif "--whisper-model" in args:
    print(json.dumps({"ok": True, "videoId": "v1", "quality": "standard", "duration": 10.0, "bpm": 120.0, "meter": [4, 4], "beats": [0], "downbeats": [0], "key": {"root": 0, "type": "major"}, "notes": [{"id": "n1", "start": 0.5, "end": 1.0, "midi": 60, "conf": 0.9, "voice": 0}], "chords": []}))
else:
    print(json.dumps({"ok": True, "language": "en", "language_probability": 0.25, "duration": 10.0, "device": "cpu", "segments": [
        {"start": 1.0, "end": 2.0, "text": "Phantom phrase", "no_speech_prob": 0.65, "avg_logprob": -0.95, "words": [{"start": 1.0, "end": 2.0, "word": "Phantom", "probability": 0.4}]},
    ]}))
`, {mode: 0o755});
        const driver = path.join(tmp, 'prompt-driver.js');
        fs.writeFileSync(driver, `
import GLib from 'gi://GLib';
import {createLyricGenerator, validateGeneratorConfig} from ${JSON.stringify(`file://${path.join(root, 'service', 'lyric-generator.js')}`)};
import {createScoreGenerator, createWordRetimer, validateScoreGeneratorConfig} from ${JSON.stringify(`file://${path.join(root, 'service', 'score-generator.js')}`)};

const loop = new GLib.MainLoop(null, false);
const lCfg = validateGeneratorConfig({command: [${JSON.stringify(fakeCmd)}]}, 's.json');
const sCfg = validateScoreGeneratorConfig({command: [${JSON.stringify(fakeCmd)}]}, 's.json');
const lGen = createLyricGenerator({config: lCfg, projectDir: ${JSON.stringify(root)}, runtimeDir: ${JSON.stringify(tmp)}, ytarchiveUrl: null, log: () => {}});
const sGen = createScoreGenerator({config: sCfg, projectDir: ${JSON.stringify(root)}, runtimeDir: ${JSON.stringify(tmp)}, ytarchiveUrl: null, log: () => {}});
const retimer = createWordRetimer({config: sCfg, projectDir: ${JSON.stringify(root)}, runtimeDir: ${JSON.stringify(tmp)}, log: () => {}});
const gatedCfg = validateScoreGeneratorConfig({command: [${JSON.stringify(fakeCmd)}], gpuGate: {command: 'gpu', lane: 'now', waitMinutes: 1}}, 's.json');
const gatedGen = createScoreGenerator({config: gatedCfg, projectDir: ${JSON.stringify(root)}, runtimeDir: ${JSON.stringify(tmp)}, ytarchiveUrl: null, log: () => {}});
const ident = {artist: 'Acoustic Duo', title: 'Quiet Guitar Piece', durationSeconds: 10};
Promise.all([
    lGen({videoId: 'v1', identity: ident, plainLyrics: '', overrideDurationCap: true}).promise,
    sGen({videoId: 'v1', identity: ident, plainLyrics: '', overrideDurationCap: true}).promise,
    lGen({videoId: 'v2', identity: ident, plainLyrics: 'Real line one\\nReal line two', force: true}).promise,
    sGen({videoId: 'v2', identity: ident, plainLyrics: 'Real line one', lyricLines: [{time: 1.5, text: 'Real line one'}], leadVocalPath: '/kept/v2.flac', overrideDurationCap: true}).promise,
    retimer({videoId: 'v2', leadVocalPath: '/kept/v2.flac', lyricLines: [{time: 1.5, text: 'Real line one'}], heardWords: [{start: 1.4, end: 2.1, word: 'Real'}], language: 'en'}).promise,
    gatedGen({videoId: 'v5', identity: ident, overrideDurationCap: true}).promise,
    gatedGen({videoId: 'v6', identity: ident, overrideDurationCap: true, backfill: true}).promise,
]).then(results => {
    print(JSON.stringify(results));
    loop.quit();
});
loop.run();
`);
        const {stdout: gjsOut} = await execFileAsync('gjs', ['-m', driver], {timeout: 10_000});
        const gjsRes = JSON.parse(gjsOut);
        assert.equal(gjsRes[0].ok, false);
        assert.equal(gjsRes[0].skip, true);
        // The generators run at once, so their log lines arrive in any order.
        const calls = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
        assert.equal(calls.length, 7);
        const retimeCall = calls.find(({retime}) => retime);
        assert.deepEqual(retimeCall.retime, {lines: [{time: 1.5, text: 'Real line one'}], heardWords: [{start: 1.4, end: 2.1, word: 'Real'}], language: 'en'});
        assert.deepEqual(retimeCall.args.slice(retimeCall.args.indexOf('--lead-vocal'), retimeCall.args.indexOf('--lead-vocal') + 2), ['--lead-vocal', '/kept/v2.flac']);
        assert.equal(gjsRes[4].ok, true, 'the re-timer returns the extractor result');
        assert.equal(fs.readdirSync(tmp).some(name => name.startsWith('retime-')), false, 'the re-time hand-off file is deleted');
        const call = (kind, videoId) => {
            const found = calls.filter(({args, retime}) => !retime && args.includes(`--video-id=${videoId}`) && args.includes('--whisper-model') === (kind === 'score'));
            assert.equal(found.length, 1, `one ${kind} call for ${videoId}`);
            return found[0];
        };
        assert.equal(call('lyric', 'v1').args.includes('--prompt-file'), false, 'lyric generator omits prompt without plainLyrics');
        assert.equal(call('score', 'v1').args.includes('--lyrics-file'), false, 'score generator omits the lyrics file without lyrics');
        assert.equal(call('lyric', 'v2').args.includes('--prompt-file'), true, 'lyric generator includes prompt with plainLyrics');
        assert.deepEqual(call('score', 'v2').lyrics, {prompt: 'Real line one', lines: [{time: 1.5, text: 'Real line one'}]},
            'score generator hands over the prompt and the synced lines');
        assert.equal(call('score', 'v2').args[call('score', 'v2').args.indexOf('--keep-lead-vocal') + 1], '/kept/v2.flac');
        assert.equal(call('score', 'v1').args.includes('--keep-lead-vocal'), false);
        const gate = videoId => JSON.parse(call('score', videoId).args[call('score', videoId).args.indexOf('--gpu-gate-json') + 1]);
        assert.deepEqual([gate('v5').lane, gate('v5').waitMinutes], ['now', 1]);
        assert.deepEqual([gate('v6').lane, gate('v6').waitMinutes], ['backfill', 10], 'stored-song batches queue behind interactive GPU work');

        // A result followed by a failing exit is not trusted, and a lyrics
        // file that cannot be written ends the run as a failure.
        const exitThree = path.join(tmp, 'exit-three.py');
        fs.writeFileSync(exitThree, `#!/usr/bin/env python3
import json, sys
print(json.dumps({"ok": True, "videoId": "v3", "notes": [{"id": "n1", "start": 0.5, "end": 1.0, "midi": 60}]}))
sys.exit(3)
`, {mode: 0o755});
        const blocked = path.join(tmp, 'not-a-dir');
        fs.writeFileSync(blocked, '');
        const failDriver = path.join(tmp, 'fail-driver.js');
        fs.writeFileSync(failDriver, `
import GLib from 'gi://GLib';
import {createScoreGenerator, validateScoreGeneratorConfig} from ${JSON.stringify(`file://${path.join(root, 'service', 'score-generator.js')}`)};
const loop = new GLib.MainLoop(null, false);
const ident = {artist: 'Acoustic Duo', title: 'Quiet Guitar Piece', durationSeconds: 10};
const exitGen = createScoreGenerator({config: validateScoreGeneratorConfig({command: [${JSON.stringify(exitThree)}]}, 's.json'), projectDir: ${JSON.stringify(root)}, runtimeDir: ${JSON.stringify(tmp)}, ytarchiveUrl: null, log: () => {}});
const blockedGen = createScoreGenerator({config: validateScoreGeneratorConfig({command: [${JSON.stringify(fakeCmd)}]}, 's.json'), projectDir: ${JSON.stringify(root)}, runtimeDir: ${JSON.stringify(path.join(blocked, 'sub'))}, ytarchiveUrl: null, log: () => {}});
Promise.all([
    exitGen({videoId: 'v3', identity: ident, overrideDurationCap: true}).promise,
    blockedGen({videoId: 'v4', identity: ident, plainLyrics: 'Real line one', overrideDurationCap: true}).promise,
]).then(results => {
    print(JSON.stringify(results));
    loop.quit();
});
loop.run();
`);
        const {stdout: failOut} = await execFileAsync('gjs', ['-m', failDriver], {timeout: 10_000});
        const [exited, unwritable] = JSON.parse(failOut);
        assert.equal(exited.ok, false);
        assert.match(exited.error, /exited with status 3/u);
        assert.equal(unwritable.ok, false, 'a lyrics file that cannot be written fails the run');
        assert.ok(unwritable.error);
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

test('the extractor\'s reason code survives the service\'s adapter, and the YouTube search answers through it', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-overlay-code-'));
    try {
        const standIn = path.join(tmp, 'stand-in.py');
        fs.writeFileSync(standIn, `#!/usr/bin/env python3
import json, sys
searched = [a for a in sys.argv if a.startswith("--search-youtube=")]
if searched:
    print(json.dumps({"ok": True, "results": [{"videoId": "topicaudio1", "title": "Song", "channel": "Singer - Topic", "duration": 201.0}], "query": searched[0].split("=", 1)[1]}))
    sys.exit(0)
print(json.dumps({"ok": False, "skip": True, "code": "no-singing", "error": "No singing found in this recording"}))
sys.exit(1)
`, {mode: 0o755});
        const driver = path.join(tmp, 'code-driver.js');
        fs.writeFileSync(driver, `
import GLib from 'gi://GLib';
import {createScoreGenerator, createYoutubeSearch, validateScoreGeneratorConfig} from ${JSON.stringify(`file://${path.join(root, 'service', 'score-generator.js')}`)};
const loop = new GLib.MainLoop(null, false);
const cfg = validateScoreGeneratorConfig({command: [${JSON.stringify(standIn)}]}, 's.json');
const gen = createScoreGenerator({config: cfg, projectDir: ${JSON.stringify(root)}, runtimeDir: ${JSON.stringify(tmp)}, ytarchiveUrl: null, log: () => {}});
const search = createYoutubeSearch({config: cfg, projectDir: ${JSON.stringify(root)}, log: () => {}});
Promise.all([
    gen({videoId: 'v5', identity: {artist: 'A', title: 'B', durationSeconds: 10}, overrideDurationCap: true}).promise,
    search('--device=cpu Song').promise,
]).then(results => {
    print(JSON.stringify(results));
    loop.quit();
});
loop.run();
`);
        const {stdout} = await execFileAsync('gjs', ['-m', driver], {timeout: 10_000});
        const [skipped, searched] = JSON.parse(stdout);
        assert.deepEqual(skipped, {ok: false, skip: true, busy: false, error: 'No singing found in this recording', code: 'no-singing'});
        assert.equal(searched.ok, true);
        assert.equal(searched.query, '--device=cpu Song', 'a query shaped like an option stays the query');
        assert.deepEqual(searched.results.map(r => r.videoId), ['topicaudio1']);
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

test('a cancelled score extraction settles only once its process has exited', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-overlay-cancel-'));
    try {
        // The stand-in takes a second to stop after SIGTERM and writes a
        // file on the way out, as the extractor's last stage may.
        const marker = path.join(tmp, 'exited');
        const started = path.join(tmp, 'started');
        const slowStop = path.join(tmp, 'slow-stop.py');
        fs.writeFileSync(slowStop, `#!/usr/bin/env python3
import pathlib, signal, sys, time
def stop(signum, frame):
    time.sleep(1)
    pathlib.Path(${JSON.stringify(marker)}).write_text("done")
    sys.exit(143)
signal.signal(signal.SIGTERM, stop)
pathlib.Path(${JSON.stringify(started)}).write_text("yes")
time.sleep(30)
`, {mode: 0o755});
        const driver = path.join(tmp, 'cancel-driver.js');
        fs.writeFileSync(driver, `
import GLib from 'gi://GLib';
import {createScoreGenerator, validateScoreGeneratorConfig} from ${JSON.stringify(`file://${path.join(root, 'service', 'score-generator.js')}`)};
const loop = new GLib.MainLoop(null, false);
const cfg = validateScoreGeneratorConfig({command: [${JSON.stringify(slowStop)}]}, 's.json');
const gen = createScoreGenerator({config: cfg, projectDir: ${JSON.stringify(root)}, runtimeDir: ${JSON.stringify(tmp)}, ytarchiveUrl: null, log: () => {}});
const run = gen({videoId: 'v1', identity: {artist: 'A', title: 'B', durationSeconds: 10}, overrideDurationCap: true});
GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
    if (!GLib.file_test(${JSON.stringify(started)}, GLib.FileTest.EXISTS))
        return GLib.SOURCE_CONTINUE;
    run.cancel();
    return GLib.SOURCE_REMOVE;
});
run.promise.then(result => {
    print(JSON.stringify({result, exitedFirst: GLib.file_test(${JSON.stringify(marker)}, GLib.FileTest.EXISTS)}));
    loop.quit();
});
loop.run();
`);
        const {stdout} = await execFileAsync('gjs', ['-m', driver], {timeout: 15_000});
        const out = JSON.parse(stdout);
        assert.deepEqual(out.result, {ok: false, cancelled: true, error: 'cancelled'});
        assert.equal(out.exitedFirst, true, 'the promise waited for the process to exit');
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

// Runs the score generator on a stand-in extractor; cancels it once
// `cancelOnFile` exists (if given). Prints the result and how long it took.
async function runStandIn(tmp, standIn, {cancelOnFile = null} = {}) {
    const driver = path.join(tmp, `driver-${path.basename(standIn)}.js`);
    fs.writeFileSync(driver, `
import GLib from 'gi://GLib';
import {createScoreGenerator, validateScoreGeneratorConfig} from ${JSON.stringify(`file://${path.join(root, 'service', 'score-generator.js')}`)};
const loop = new GLib.MainLoop(null, false);
const cfg = validateScoreGeneratorConfig({command: [${JSON.stringify(standIn)}]}, 's.json');
const gen = createScoreGenerator({config: cfg, projectDir: ${JSON.stringify(root)}, runtimeDir: ${JSON.stringify(tmp)}, ytarchiveUrl: null, log: () => {}});
const started = GLib.get_monotonic_time();
const run = gen({videoId: 'v1', identity: {artist: 'A', title: 'B', durationSeconds: 10}, overrideDurationCap: true});
const cancelOn = ${JSON.stringify(cancelOnFile)};
if (cancelOn) {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
        if (!GLib.file_test(cancelOn, GLib.FileTest.EXISTS))
            return GLib.SOURCE_CONTINUE;
        run.cancel();
        return GLib.SOURCE_REMOVE;
    });
}
run.promise.then(result => {
    print(JSON.stringify({result, seconds: (GLib.get_monotonic_time() - started) / 1e6}));
    loop.quit();
});
loop.run();
`);
    const {stdout} = await execFileAsync('gjs', ['-m', driver], {timeout: 60_000});
    return JSON.parse(stdout);
}

const alive = pid => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

test('processes a score extractor started are killed a few seconds after it exits, and its result stands', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-overlay-group-'));
    const pidFile = path.join(tmp, 'leftover.pid');
    try {
        const leaver = path.join(tmp, 'leaver.py');
        fs.writeFileSync(leaver, `#!/usr/bin/env python3
import json, pathlib, subprocess
child = subprocess.Popen(["sleep", "30"])
pathlib.Path(${JSON.stringify(pidFile)}).write_text(str(child.pid))
print(json.dumps({"ok": True, "notes": []}), flush=True)
`, {mode: 0o755});
        const out = await runStandIn(tmp, leaver);
        assert.deepEqual(out.result, {ok: true, notes: []});
        assert.ok(out.seconds >= 4.5 && out.seconds < 15, `ended after ${out.seconds} s`);
        assert.equal(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false, 'the leftover was killed');
    } finally {
        if (fs.existsSync(pidFile) && alive(Number(fs.readFileSync(pidFile, 'utf8'))))
            process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

test('a score extraction whose output is held by a process outside its group ends a few seconds after it, with that reason', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-overlay-pipes-'));
    const pidFile = path.join(tmp, 'leftover.pid');
    try {
        const leaver = path.join(tmp, 'leaver.py');
        fs.writeFileSync(leaver, `#!/usr/bin/env python3
import json, pathlib, subprocess
child = subprocess.Popen(["sleep", "30"], start_new_session=True)
pathlib.Path(${JSON.stringify(pidFile)}).write_text(str(child.pid))
print(json.dumps({"ok": True, "notes": []}), flush=True)
`, {mode: 0o755});
        const out = await runStandIn(tmp, leaver);
        assert.deepEqual(out.result, {ok: false, error: 'score extractor exited, but a process it started still holds its output'});
        assert.ok(out.seconds >= 4.5 && out.seconds < 15, `ended after ${out.seconds} s`);
    } finally {
        if (fs.existsSync(pidFile) && alive(Number(fs.readFileSync(pidFile, 'utf8'))))
            process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL');
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

test('a cancelled score extraction settles only once the worker it started has exited, not just itself', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-overlay-tree-'));
    try {
        // Like generate-score.py over the GPU gate: the parent quits on
        // SIGTERM at once, its worker takes a second and writes a file.
        const marker = path.join(tmp, 'worker-exited');
        const started = path.join(tmp, 'started');
        const worker = path.join(tmp, 'worker.py');
        fs.writeFileSync(worker, `#!/usr/bin/env python3
import pathlib, signal, sys, time
def stop(signum, frame):
    time.sleep(1)
    pathlib.Path(${JSON.stringify(marker)}).write_text("done")
    sys.exit(143)
signal.signal(signal.SIGTERM, stop)
pathlib.Path(${JSON.stringify(started)}).write_text("yes")
time.sleep(30)
`, {mode: 0o755});
        const parent = path.join(tmp, 'parent.py');
        fs.writeFileSync(parent, `#!/usr/bin/env python3
import signal, subprocess, sys, time
subprocess.Popen([${JSON.stringify(worker)}], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
time.sleep(30)
`, {mode: 0o755});
        const out = await runStandIn(tmp, parent, {cancelOnFile: started});
        assert.deepEqual(out.result, {ok: false, cancelled: true, error: 'cancelled'});
        assert.equal(fs.existsSync(marker), true, 'the worker had exited when the run ended');
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

test('a process group /proc cannot be read for holds its run open, logged, until it can be read as empty', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-overlay-drain-'));
    try {
        const driver = path.join(tmp, 'drain.js');
        fs.writeFileSync(driver, `
import GLib from 'gi://GLib';
import {drainGroup} from ${JSON.stringify(`file://${path.join(root, 'service', 'score-generator.js')}`)};
const loop = new GLib.MainLoop(null, false);
const logs = [];
let reads = 0;
const countLive = () => {
    reads++;
    if (reads <= 5)
        throw new Error('stand-in /proc read failure');
    return 0;
};
drainGroup(999999, () => logs.push('leftover'), message => logs.push(message), countLive).then(
    () => { print(JSON.stringify({settled: 'resolved', reads, logs})); loop.quit(); },
    error => { print(JSON.stringify({settled: 'rejected', reads, logs, error: error.message})); loop.quit(); });
loop.run();
`);
        const {stdout} = await execFileAsync('gjs', ['-m', driver], {timeout: 10_000});
        const out = JSON.parse(stdout);
        assert.equal(out.settled, 'resolved', 'never rejects: the run ends only when the group reads as empty');
        assert.equal(out.reads, 6, 'it kept reading until the group read as empty');
        assert.equal(out.logs.length, 1, 'one log line a minute while it cannot read');
        assert.match(out.logs[0], /process group 999999 cannot be read from \/proc \(stand-in \/proc read failure\); its run stays open/u);
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});
