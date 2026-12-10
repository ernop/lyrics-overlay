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
const venvPython = path.join(root, '.venv-score', 'bin', 'python');
const needsVenv = fs.existsSync(venvPython) ? false : 'needs the optional .venv-score (scripts/install-score.sh)';

// Runs a program against generate-score.py's functions (module `gs`); prints its JSON.
async function runPython(body, input = null) {
    const program = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("gs", sys.argv[1])
gs = importlib.util.module_from_spec(spec); spec.loader.exec_module(gs)
${body}
`;
    const child = execFileAsync(venvPython, ['-c', program, path.join(root, 'service', 'generate-score.py')], {timeout: 60_000});
    child.child.stdin.end(input ?? '');
    return JSON.parse((await child).stdout);
}

test('lyric words romanize to the aligner letters, and other scripts are refused', {skip: needsVenv}, async () => {
    const out = await runPython(`
alphabet = set("abcdefghijklmnopqrstuvwxyz'")
print(json.dumps([gs._romanize_lyric_word(w, alphabet) for w in ["Café", "Don’t", "Straße", "(2)", "夜", "Ночь", "rock'n'roll,"]]))
`);
    assert.deepEqual(out, ['cafe', "don't", 'strasse', '', null, null, "rock'n'roll"]);
});

// A made-up emission at 50 frames a second: blank everywhere, except one frame
// per letter where that letter is certain. Each word's letters start at a set time.
const EMISSION = `
import torch
from torchaudio.pipelines import MMS_FA as bundle
d = bundle.get_dict()
spf = 0.02
args = json.loads(sys.stdin.read())
em = torch.full((int(args["seconds"] / spf), len(d)), -12.0)
em[:, 0] = 0.0
for start, word in args["sung"]:
    for i, ch in enumerate(word):
        f = round(start / spf) + 2 * i
        em[f, 0] = -12.0
        em[f, d[ch]] = 0.0
words, unaligned = gs._align_lines_to_emission(em, spf, args["lines"], d)
print(json.dumps({"words": words, "unaligned": unaligned}))
`;

test('each lyric line is aligned inside its own window, and a line in another script is left to Whisper', {skip: needsVenv}, async () => {
    const lines = [
        {time: 1.0, text: 'Down the road'},
        {time: 4.0, text: '夜の道'},
        {time: 6.0, text: 'Down again'},
    ];
    // "down" is also sung at 3.0 s, inside line 1's window: the line takes its own words in order.
    const sung = [[1.2, 'down'], [1.6, 'the'], [2.0, 'road'], [3.0, 'down'], [6.3, 'down'], [6.8, 'again']];
    const out = await runPython(EMISSION, JSON.stringify({seconds: 9, lines, sung}));
    assert.deepEqual(out.unaligned, {1: 'other script'});
    assert.deepEqual(out.words.map(w => w.word), ['Down', 'the', 'road', 'Down', 'again']);
    const starts = out.words.map(w => w.start);
    [1.2, 1.6, 2.0, 6.3, 6.8].forEach((want, i) => assert.ok(Math.abs(starts[i] - want) <= 0.04, `word ${i} at ${starts[i]}, sung at ${want}`));
    // torchaudio sets the letter after the leading star token one frame late, so
    // a line's first word starts 20 ms late with one uncertain letter.
    assert.ok(out.words.every(w => w.score >= 0.75), JSON.stringify(out.words.map(w => w.score)));
});

test('Whisper words fill only the lines the aligner could not read', {skip: needsVenv}, async () => {
    const out = await runPython(`
lines = [{"time": 1.0, "text": "Down the road"}, {"time": 4.0, "text": "夜の道"}, {"time": 6.0, "text": "Down again"}]
aligned = [{"start": 1.2, "end": 1.4, "word": "Down"}, {"start": 6.3, "end": 6.6, "word": "Down"}]
whisper = [{"start": 1.1, "end": 1.3, "word": "down"}, {"start": 4.2, "end": 4.5, "word": "夜の"}, {"start": 6.1, "end": 6.2, "word": "x"}]
print(json.dumps(gs._lyric_line_words(lines, aligned, {1: "other script"}, whisper)))
`);
    assert.deepEqual(out.map(w => [w.start, w.word]), [[1.2, 'Down'], [4.2, '夜の'], [6.3, 'Down']]);
});

test('a lyrics file that breaks the hand-off shape is refused', {skip: needsVenv}, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-file-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const write = (name, data) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
        return file;
    };
    const files = {
        good: write('good.json', {prompt: `  ${'x'.repeat(1300)}  `, lines: [{time: 1, text: 'One'}, {time: 2, text: '  '}, {time: 3, text: 'Two'}]}),
        unordered: write('unordered.json', {prompt: '', lines: [{time: 3, text: 'Two'}, {time: 1, text: 'One'}]}),
        textTime: write('text-time.json', {prompt: '', lines: [{time: '1', text: 'One'}]}),
        noLines: write('no-lines.json', {prompt: ''}),
        notJson: write('not-json.json', 'One\nTwo'),
    };
    const out = await runPython(`
files = json.loads(sys.stdin.read())
result = {}
for name, path in files.items():
    try:
        prompt, lines = gs._read_lyrics_file(path)
        result[name] = {"promptLength": len(prompt), "lines": lines}
    except (ValueError, KeyError) as exc:
        result[name] = {"error": type(exc).__name__}
print(json.dumps(result))
`, JSON.stringify(files));
    assert.deepEqual(out.good, {promptLength: 1200, lines: [{time: 1, text: 'One'}, {time: 3, text: 'Two'}]});
    assert.deepEqual(out.unordered, {error: 'ValueError'});
    assert.deepEqual(out.textTime, {error: 'ValueError'});
    assert.deepEqual(out.noLines, {error: 'KeyError'});
    assert.deepEqual(out.notJson, {error: 'JSONDecodeError'});
});
