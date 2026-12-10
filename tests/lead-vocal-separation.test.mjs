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

// Runs `_separate_lead_vocal` with a stand-in audio-separator whose models in
// `failing` raise (or, for "empty:<model>", return no stem); prints what it
// returned or the error it raised.
async function separate(failing) {
    const program = `
import importlib.util, json, sys, tempfile, types
from pathlib import Path
import numpy as np, soundfile as sf

failing = json.loads(sys.argv[2])
class Separator:
    def __init__(self, output_dir, **_):
        self.out = Path(output_dir)
    def load_model(self, model_filename):
        self.model = model_filename
        if model_filename in failing:
            raise RuntimeError(f"cannot load {model_filename}")
    def separate(self, path):
        if "empty:" + self.model in failing:
            return []
        name = f"{self.model}.wav"
        t = np.arange(16000) / 16000
        sf.write(str(self.out / name), 0.3 * np.sin(2 * np.pi * 220 * t), 16000)
        return [name]
module = types.ModuleType("audio_separator.separator")
module.Separator = Separator
sys.modules["audio_separator"] = types.ModuleType("audio_separator")
sys.modules["audio_separator.separator"] = module

spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
with tempfile.TemporaryDirectory() as tmp:
    work = Path(tmp)
    mix = work / "mix.wav"
    sf.write(str(mix), np.zeros(16000), 16000)
    try:
        lead, vocals, backing, errors = gs._separate_lead_vocal(
            mix, work, work / "models", vocal_model="vocals.ckpt", karaoke_model=gs.DEFAULT_KARAOKE_MODEL)
        print(json.dumps({"lead": lead.name, "leadIsVocals": lead == vocals, "errors": errors}))
    except RuntimeError as exc:
        print(json.dumps({"raised": str(exc)}))
`;
    const {stdout} = await execFileAsync(venvPython, ['-c', program, path.join(root, 'service', 'generate-score.py'), JSON.stringify(failing)], {timeout: 60_000});
    return JSON.parse(stdout.trim().split('\n').at(-1));
}

const FIRST = 'mel_band_roformer_karaoke_becruily.ckpt';
const SECOND = 'mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt';

test('the karaoke pass gives a lead apart from the backing singers', {skip: needsVenv}, async () => {
    assert.deepEqual(await separate([]), {lead: 'lead_adaptive.wav', leadIsVocals: false, errors: []});
});

test('a failed first karaoke model is reported when the second one splits the lead', {skip: needsVenv}, async () => {
    const out = await separate([FIRST]);
    assert.equal(out.leadIsVocals, false);
    assert.deepEqual(out.errors, [`${FIRST}: RuntimeError: cannot load ${FIRST}`]);
});

// The whole vocal stem used to become the lead without a word, so backing
// singers went into the melody (docs/product.md, "A failed lead-vocal split
// fails the run").
test('when every karaoke model fails, the run fails with each reason', {skip: needsVenv}, async () => {
    const out = await separate([FIRST, `empty:${SECOND}`]);
    assert.equal(out.raised, `lead-vocal separation failed with every karaoke model (${FIRST}: RuntimeError: cannot load ${FIRST}; ${SECOND}: produced no lead vocal stem)`);
});
