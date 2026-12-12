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
const scriptPath = path.join(root, 'service', 'generate-score.py');
const venvPython = path.join(root, '.venv-score', 'bin', 'python');
const needsVenv = fs.existsSync(venvPython) ? false : 'needs the optional .venv-score (scripts/install-score.sh)';

// Runs a program against generate-score.py's functions (module `gs`) in a
// scratch folder (`tmp`); prints its JSON.
async function runPython(body) {
    const program = `
import importlib.util, json, sys, tempfile
from pathlib import Path
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
env = gs._augmented_env()
with tempfile.TemporaryDirectory() as tmp_str:
    tmp = Path(tmp_str)
${body.trim().split('\n').map(line => `    ${line}`).join('\n')}
`;
    const {stdout} = await execFileAsync(venvPython, ['-c', program, scriptPath], {timeout: 60_000});
    return JSON.parse(stdout);
}

test('the lead vocal is kept as 16 kHz mono FLAC, with no partial file left', {skip: needsVenv}, async () => {
    const out = await runPython(`
import numpy as np, soundfile as sf
lead = tmp / "lead.wav"
sf.write(str(lead), np.stack([np.sin(np.arange(44100) / 20)] * 2, axis=1) * 0.3, 44100, subtype="FLOAT")
kept = tmp / "vocals" / "abc.flac"
gs._keep_lead_vocal(lead, kept, env)
info = sf.info(str(kept))
print(json.dumps({"format": info.format, "rate": info.samplerate, "channels": info.channels,
                  "seconds": round(info.duration, 2), "files": sorted(p.name for p in kept.parent.iterdir())}))
`);
    assert.deepEqual(out, {format: 'FLAC', rate: 16000, channels: 1, seconds: 1, files: ['abc.flac']});
});

test('re-timing aligns the lyric lines and keeps Whisper words only where the aligner cannot read', {skip: needsVenv}, async () => {
    const out = await runPython(`
lines = [{"time": 1.0, "text": "hello there"}, {"time": 4.0, "text": "مرحبا بك"}, {"time": 8.0, "text": "goodbye"}]
heard = [{"start": 1.1, "end": 1.4, "word": "hollow"}, {"start": 4.2, "end": 4.6, "word": "marhaba"}, {"start": 8.1, "end": 8.5, "word": "bye"}]
def fake_align(wav, env, lines, device, language):
    assert language == "en"
    return ([{"start": 1.05, "end": 1.3, "word": "hello"}, {"start": 1.3, "end": 1.6, "word": "there"},
             {"start": 8.05, "end": 8.6, "word": "goodbye"}], {1: "other script"})
gs._align_lyric_words = fake_align
gs._device_for = lambda device_arg: "cpu"
vocal = tmp / "v.flac"
vocal.write_bytes(b"stand-in")
result = gs._retime_words(vocal, env, lines, heard, "en", "cpu")
missing = None
try:
    gs._retime_words(tmp / "gone.flac", env, lines, heard, "en", "cpu")
except RuntimeError as exc:
    missing = str(exc)
untimed = gs._timed_words(vocal, env, [], heard, "cpu", "en")
print(json.dumps({"words": [w["word"] for w in result["words"]], "alignment": result["lyricAlignment"],
                  "missing": missing, "untimed": [[w["word"] for w in untimed[0]], untimed[1]]}))
`);
    assert.deepEqual(out.words, ['hello', 'there', 'marhaba', 'goodbye']);
    assert.deepEqual(out.alignment, {lines: 3, aligned: 2, unaligned: {'other script': 1}});
    assert.equal(out.missing, 'the kept lead vocal is missing; extract the melody again');
    assert.deepEqual(out.untimed, [['hollow', 'marhaba', 'bye'], null], 'without synced lyrics the words are Whisper\'s');
});

test('the re-time hand-off is checked, and its failures come back as results', {skip: needsVenv}, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'retime-test-'));
    try {
        const run = async (input, extra = []) => {
            const file = path.join(tmp, 'retime.json');
            fs.writeFileSync(file, JSON.stringify(input));
            const result = await execFileAsync(venvPython, [scriptPath, '--retime-words', file, '--device', 'cpu', ...extra], {timeout: 60_000})
                .catch(error => error);
            return JSON.parse(result.stdout.trim().split('\n').at(-1));
        };
        const good = {lines: [{time: 1, text: 'hello'}], heardWords: [{start: 1, end: 1.2, word: 'hello'}], language: 'en'};
        assert.equal((await run(good)).error, '--retime-words needs --lead-vocal');
        assert.equal((await run({...good, heardWords: [{start: 'soon', end: 1, word: 'x'}]}, ['--lead-vocal', path.join(tmp, 'v.flac')])).error,
            're-time file: heardWords must be words with a finite start, end and text');
        assert.equal((await run({...good, lines: [{time: 2, text: 'b'}, {time: 1, text: 'a'}]}, ['--lead-vocal', path.join(tmp, 'v.flac')])).error,
            're-time file: lines must be in time order');
        assert.equal((await run({...good, language: null}, ['--lead-vocal', path.join(tmp, 'v.flac')])).error,
            're-time file: language must be text');
        assert.deepEqual(await run(good, ['--lead-vocal', path.join(tmp, 'v.flac')]),
            {ok: false, error: 'the kept lead vocal is missing; extract the melody again'});
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});

test('a failed extraction does not overwrite the existing kept lead vocal', {skip: needsVenv}, async () => {
    const out = await runPython(`
import numpy as np, soundfile as sf
mix = tmp / "mix.wav"
sf.write(str(mix), np.zeros((16000, 2), dtype=np.float32), 44100)
kept = tmp / "vocals" / "song0001.flac"
kept.parent.mkdir(parents=True, exist_ok=True)
kept.write_bytes(b"original-kept-vocal")

gs._device_for = lambda d: "cpu"
gs._probe_duration = lambda p, e: 1.0
gs._convert_wav = lambda src, dst, e, rate=44100, channels=2: mix
def fake_sep(mix_wav, work_dir, sep_dir, **_):
    lead = work_dir / "lead.wav"
    sf.write(str(lead), np.sin(np.arange(16000) / 20).astype(np.float32) * 0.3, 16000)
    return gs.SeparatedStems(lead, lead, lead, None, [], [[0.0, 1.0]])
gs._separate_lead_vocal = fake_sep
def boom_beats(_mix, _dev):
    raise RuntimeError("beat tracker boom")
gs._track_beats = boom_beats

failed = None
try:
    gs._analyze_audio(
        mix, video_id="song0001", env=env, game_repo=tmp, game_model=tmp,
        separator_dir=tmp, vocal_model="v", karaoke_model="k", whisper_model="w",
        device_arg="cpu", lyric_lines=[], keep_stems=None, keep_lead_vocal=kept,
    )
except RuntimeError as exc:
    failed = str(exc)

print(json.dumps({
    "failed": failed,
    "keptBytes": kept.read_text(encoding="ascii"),
    "files": sorted(p.name for p in kept.parent.iterdir()),
}))
`);
    assert.deepEqual(out, {failed: 'beat tracker boom', keptBytes: 'original-kept-vocal', files: ['song0001.flac']});
});
