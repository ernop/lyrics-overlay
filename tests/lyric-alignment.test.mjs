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
print(json.dumps([gs._romanize_lyric_word(w, alphabet) for w in ["Café", "Don’t", "Straße", "(2)", "夜", "Ночь", "ёлка", "Καλημέρα", "مرحبا", "rock'n'roll,"]]))
`);
    assert.deepEqual(out, ['cafe', "don't", 'strasse', '', null, 'noch', 'yolka', 'kalimera', null, "rock'n'roll"]);
});

test('lines in Japanese, Chinese and Korean become aligner units the display splits the same way', {skip: needsVenv}, async () => {
    const out = await runPython(`
alphabet = set("abcdefghijklmnopqrstuvwxyz'")
japanese = gs._line_readers([], "ja")("かな")
chinese = gs._line_readers([], "zh")("汉字")
print(json.dumps({
    "kanji": gs._lyric_units("東京へ行きました", alphabet, japanese),
    "kana": gs._lyric_units("きゃっと ラーメン、ちょっと!", alphabet, japanese),
    "hanzi": gs._lyric_units("我们的绿色 Song", alphabet, chinese),
    "hangul": gs._lyric_units("한국 노래", alphabet, None),
    "unread": [gs._lyric_units("مرحبا بك", alphabet, None), gs._lyric_units("夜道", alphabet, None)],
}))
`);
    // A kanji run takes its reading; は and へ as particles are read wa and e.
    assert.deepEqual(out.kanji, [['東京', 'toukyou'], ['へ', 'e'], ['行', 'i'], ['き', 'ki'], ['ま', 'ma'], ['し', 'shi'], ['た', 'ta']]);
    // One unit per mora: a small ya joins the kana before it, a small tsu sings
    // the next consonant, the long-vowel mark the vowel before it.
    assert.deepEqual(out.kana, [
        ['きゃ', 'kya'], ['っ', 't'], ['と', 'to'], ['ラ', 'ra'], ['ー', 'a'], ['メ', 'me'], ['ン', 'n'],
        ['、', ''], ['ちょ', 'cho'], ['っ', 't'], ['と', 'to'], ['!', ''],
    ]);
    assert.deepEqual(out.hanzi, [['我', 'wo'], ['们', 'men'], ['的', 'de'], ['绿', 'lu'], ['色', 'se'], ['Song', 'song']]);
    assert.deepEqual(out.hangul, [['한', 'han'], ['국', 'guk'], ['노', 'no'], ['래', 'rae']]);
    assert.deepEqual(out.unread, [null, null], 'Arabic, and hanzi without a reader, are not read');
});

// Codex audit #80: half-width katakana had no reading, so its syllables
// were lost; the display shows it as it is written, so units keep its text.
test('half-width katakana is read as its full-width form, keeping the text as written', {skip: needsVenv}, async () => {
    const out = await runPython(`
import unicodedata
alphabet = set("abcdefghijklmnopqrstuvwxyz'")
japanese = gs._line_readers([], "")("ｶﾞｲﾄﾞ")
try:
    gs._checked_lyric_lines([{"time": 1.0, "text": unicodedata.normalize("NFD", "한국")}], "lyrics file")
    refused = None
except ValueError as error:
    refused = str(error)
print(json.dumps({
    "units": gs._lyric_units("ｶﾞｲﾄﾞ ﾗｰﾒﾝ ﾊﾟ! ｷﾞｬ ｷｯﾄ ﾞｱﾞ", alphabet, japanese),
    "reader": japanese is not None,
    "refused": refused,
}))
`);
    assert.equal(out.reader, true, 'half-width kana makes the song Japanese');
    // A voicing mark joins the kana before it (a voiced contraction stays one
    // mora), a small ｯ sings the next consonant, ｰ the vowel before it; a mark
    // that voices nothing sings nothing.
    assert.deepEqual(out.units, [
        ['ｶﾞ', 'ga'], ['ｲ', 'i'], ['ﾄﾞ', 'do'],
        ['ﾗ', 'ra'], ['ｰ', 'a'], ['ﾒ', 'me'], ['ﾝ', 'n'],
        ['ﾊﾟ', 'pa'], ['!', ''],
        ['ｷﾞｬ', 'gya'], ['ｷ', 'ki'], ['ｯ', 't'], ['ﾄ', 'to'],
        ['ﾞ', ''], ['ｱ', 'a'], ['ﾞ', ''],
    ]);
    assert.equal(out.refused, 'lyrics file: line text must be NFC-composed', 'the service composes lyric text; loose jamo is a fault');
});

// Codex audit #80: the reading was chosen song-wide (any kana made every
// line Japanese; a song without kana was Chinese) and Whisper's language
// was not asked.
test('each line\'s kanji or hanzi are read in that line\'s language', {skip: needsVenv}, async () => {
    const out = await runPython(`
alphabet = set("abcdefghijklmnopqrstuvwxyz'")
def read(lines, language):
    for_line = gs._line_readers([{"text": t} for t in lines], language)
    return [gs._lyric_units(t, alphabet, for_line(t)) for t in lines]
print(json.dumps({
    "chineseSongJapaneseLine": read(["我爱你", "東京へ"], "zh"),
    "japaneseAllKanji": read(["東京"], "ja"),
    "englishSongKanaElsewhere": read(["Night 東京", "かな"], "en"),
    "noLanguageNoKana": read(["東京"], ""),
    "noCjk": gs._line_readers([{"text": "Night"}], "en")("Night") is None,
}))
`);
    const letters = units => units.map(([, l]) => l).join(' ');
    assert.deepEqual(out.chineseSongJapaneseLine.map(letters), ['wo ai ni', 'toukyou e'], 'the kana line is Japanese, the others Chinese');
    assert.deepEqual(out.japaneseAllKanji.map(letters), ['toukyou'], 'Whisper heard Japanese: a line of kanji alone is Japanese');
    assert.deepEqual(out.englishSongKanaElsewhere.map(letters), ['night toukyou', 'ka na']);
    assert.deepEqual(out.noLanguageNoKana.map(letters), ['dong jing']);
    assert.equal(out.noCjk, true);
});

test('a Chinese line is aligned one character at a time', {skip: needsVenv}, async () => {
    const lines = [{time: 1.0, text: '我爱你'}, {time: 3.0, text: 'مرحبا بك'}];
    const sung = [[1.2, 'wo'], [1.5, 'ai'], [1.8, 'ni']];
    const out = await runPython(EMISSION, JSON.stringify({seconds: 5, lines, sung}));
    assert.deepEqual(out.unaligned, {1: 'other script'});
    assert.deepEqual(out.words.map(w => w.word), ['我', '爱', '你']);
    const starts = out.words.map(w => w.start);
    [1.2, 1.5, 1.8].forEach((want, i) => assert.ok(Math.abs(starts[i] - want) <= 0.04, `character ${i} at ${starts[i]}, sung at ${want}`));
});

// A made-up emission at 50 frames a second: blank everywhere, except one frame
// per letter where that letter is certain (or has the given log-probability,
// and the blank the second one given). Each word's letters start at a set time.
const EMISSION = `
import torch
from torchaudio.pipelines import MMS_FA as bundle
d = bundle.get_dict()
spf = 0.02
args = json.loads(sys.stdin.read())
em = torch.full((int(args["seconds"] / spf), len(d)), -12.0)
em[:, 0] = 0.0
em[:, d["*"]] = 0.0  # as in MMS_FA: the star costs nothing on any frame
for start, word, *clarity in args["sung"]:
    letter, blank = (clarity + [-12.0])[:2] if clarity else (0.0, -12.0)
    for i, ch in enumerate(word):
        f = round(start / spf) + 2 * i
        em[f, 0] = blank
        em[f, d[ch]] = letter
words, unaligned = gs._align_lines_to_emission(em, spf, args["lines"], d, args.get("language", ""))
print(json.dumps({"words": words, "unaligned": unaligned}))
`;

test('each lyric line is aligned inside its own window, and a line in another script is left to Whisper', {skip: needsVenv}, async () => {
    const lines = [
        {time: 1.0, text: 'Down the road'},
        {time: 4.0, text: 'مرحبا بك'},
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

test('lines sharing a time are one passage, no audio is used twice, and punctuation lines are not counted aligned', {skip: needsVenv}, async () => {
    const lines = [
        {time: 1.0, text: 'Down the'},
        {time: 1.0, text: 'road'},
        {time: 1.9, text: '---'},
        {time: 1.9, text: 'road'},
    ];
    // "road" is sung at 2.0 s and again, less clearly, at 3.0 s. The second
    // "road" line's time falls before the first "road" ends: it must not take
    // that audio again, though it is the clearer match.
    const sung = [[1.2, 'down'], [1.6, 'the'], [2.0, 'road'], [3.0, 'road', -1.0]];
    const out = await runPython(EMISSION, JSON.stringify({seconds: 6, lines, sung}));
    assert.deepEqual(out.unaligned, {2: 'no letters'});
    assert.deepEqual(out.words.map(w => w.word), ['Down', 'the', 'road', 'road']);
    const starts = out.words.map(w => w.start);
    [1.2, 1.6, 2.0, 3.0].forEach((want, i) => assert.ok(Math.abs(starts[i] - want) <= 0.04, `word ${i} at ${starts[i]}, sung at ${want}`));
});

test("a line's last word does not take the next line's opening sound", {skip: needsVenv}, async () => {
    const lines = [
        {time: 1.0, text: 'Go home'},
        {time: 2.0, text: 'Home again'},
    ];
    // Line 1's "home" is sung unclearly at 1.5 s (weak letters, and frames
    // the aligner may pass over cheaply); line 2's "home" at 2.0 s is clear
    // and lies inside line 1's window too.
    const sung = [[1.2, 'go'], [1.5, 'home', -2.0, -0.5], [2.0, 'home'], [2.4, 'again']];
    const out = await runPython(EMISSION, JSON.stringify({seconds: 5, lines, sung}));
    assert.deepEqual(out.words.map(w => w.word), ['Go', 'home', 'Home', 'again']);
    const starts = out.words.map(w => w.start);
    [1.2, 1.5, 2.0, 2.4].forEach((want, i) => assert.ok(Math.abs(starts[i] - want) <= 0.04, `word ${i} at ${starts[i]}, sung at ${want}`));
});

test('the emission is chunked on whole 20 ms frames, so frame k is at k * 20 ms anywhere in the song', {skip: needsVenv}, async () => {
    const out = await runPython(`
import torch
class Fake:
    # Each frame carries the song sample it starts at, as wav2vec2 frames it.
    def __call__(self, w):
        n = w.shape[1]
        frames = (n - gs.ALIGN_RECEPTIVE_SAMPLES) // gs.ALIGN_FRAME_SAMPLES + 1
        first = w[0, 0].item()
        return torch.tensor([[[first + j * gs.ALIGN_FRAME_SAMPLES] for j in range(frames)]], dtype=torch.float64), None
song = torch.arange(16000 * 75, dtype=torch.float64).unsqueeze(0)  # 75 s: three chunks
em = gs._ctc_emission(Fake(), song, "cpu", 16000)
starts = em[:, 0].tolist()
try:
    gs._ctc_emission(Fake(), song[:, :8000], "cpu", 16000)
    short = "accepted"
except RuntimeError as exc:
    short = str(exc)
print(json.dumps({"frames": len(starts), "drift": max(abs(s - 320 * k) for k, s in enumerate(starts)), "short": short}))
`);
    assert.equal(out.drift, 0);
    assert.ok(out.frames >= 75 * 50 - 1 && out.frames <= 75 * 50, `${out.frames} frames for 75 s`);
    assert.match(out.short, /too short to align/u);
});

test('Whisper words fill only the lines in another script', {skip: needsVenv}, async () => {
    const out = await runPython(`
lines = [{"time": 1.0, "text": "Down the road"}, {"time": 4.0, "text": "مرحبا بك"}, {"time": 6.0, "text": "Down again"}, {"time": 8.0, "text": "And home"}]
aligned = [{"start": 1.2, "end": 1.4, "word": "Down"}, {"start": 6.3, "end": 6.6, "word": "Down"}]
whisper = [{"start": 1.1, "end": 1.3, "word": "down"}, {"start": 4.2, "end": 4.5, "word": "مرحبا"}, {"start": 6.1, "end": 6.2, "word": "x"}, {"start": 8.2, "end": 8.4, "word": "and"}]
print(json.dumps(gs._lyric_line_words(lines, aligned, {1: "other script", 3: "window too short"}, whisper)))
`);
    assert.deepEqual(out.map(w => [w.start, w.word]), [[1.2, 'Down'], [4.2, 'مرحبا'], [6.3, 'Down']]);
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
        boolTime: write('bool-time.json', {prompt: '', lines: [{time: true, text: 'One'}]}),
        nanTime: write('nan-time.json', '{"prompt": "", "lines": [{"time": NaN, "text": "One"}]}'),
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
    assert.deepEqual(out.boolTime, {error: 'ValueError'});
    assert.deepEqual(out.nanTime, {error: 'ValueError'});
    assert.deepEqual(out.noLines, {error: 'KeyError'});
    assert.deepEqual(out.notJson, {error: 'JSONDecodeError'});
});
