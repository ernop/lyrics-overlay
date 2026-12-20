// Draws the README's pictures of the settings page: the real page in a
// signed-out, headless Firefox with a throwaway profile, driven over
// WebDriver BiDi with Node's own WebSocket. A private service on its own
// session bus, local mock LRCLIB server, stand-in local lyric generator, and
// port serves it with a public-domain English folk song ("Shenandoah") and
// made-up microphones (a stand-in pw-dump), so nothing of this computer's
// devices or listening shows. Every temporary file is deleted at the end.
// It then opens the lead-sheet editor on a second made-up song with a seeded
// score (eighth triplets, so 12/8; two voices; chords) and fails if the
// sheet is not drawn so;
// that picture (build/e2e-artifacts/lead-sheet-editor.png) is a check, not
// a README picture. Run by scripts/update-readme-pictures.sh:
//
//   node scripts/settings-page-picture.mjs [--firefox PATH]
import {execFileSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {dconfServiceDir, freePort, isolatedEnv, startBus} from '../tests/isolated-session.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACTS = path.join(root, 'build', 'e2e-artifacts');
const OUT_LYRICS = path.join(ARTIFACTS, 'readme-settings.png');
const OUT_MAP = path.join(ARTIFACTS, 'readme-settings-map.png');
const OUT_SONG = path.join(ARTIFACTS, 'readme-settings-song.png');
// Not a README picture: proves the sheet editor draws a made-up score in
// eighth triplets as 12/8, with two voices and chords (no test renders its
// SVG otherwise).
const OUT_LEAD_SHEET = path.join(ARTIFACTS, 'lead-sheet-editor.png');
const OUT_RANGE_NOTICE = path.join(ARTIFACTS, 'lead-sheet-range-notice.png');
const OUT_FULL = path.join(ARTIFACTS, 'readme-full-lyrics.png');

const args = process.argv.slice(2);
const firefox = args[0] === '--firefox' ? args[1] : execFileSync('sh', ['-c', 'command -v firefox'], {encoding: 'utf8'}).trim();
const WINDOW = {width: 1280, height: 880};
const READY_WAIT_MS = 60_000;
const FONTS_CHECK_MS = 2_000;
const SEND_LIMIT_MS = 30_000;

const DESK_MIC = 'alsa_input.usb-Example_Audio_Desk_Mic_0001-00.analog-stereo';
const node = (id, mediaClass, name, description) => ({id, type: 'PipeWire:Interface:Node',
    info: {props: {'media.class': mediaClass, 'node.name': name, 'node.description': description}}});
const PW_DUMP = [
    {id: 41, type: 'PipeWire:Interface:Metadata', props: {'metadata.name': 'default'},
        metadata: [{subject: 0, key: 'default.audio.source', type: 'Spa:String:JSON', value: {name: DESK_MIC}}]},
    node(45, 'Audio/Source', DESK_MIC, 'Desk Mic Analog Stereo'),
    node(46, 'Audio/Source', 'alsa_input.pci-0000_00_1f.3.analog-stereo', 'Built-in Audio Analog Stereo'),
];

const VIDEO_ID = 'shenandoah1';
// The lead-sheet probe's own song, so its seeded score leaves the README pictures alone.
const SHEET_VIDEO_ID = 'saltwaterjg';
// A song whose melody extraction was skipped: the extractor found no singing.
const SKIPPED_VIDEO_ID = 'reelandhorn';
const NO_SINGING = 'No singing found in this recording';
const SHENANDOAH_LINES = [
    [6.0, 'Oh Shenandoah, I long to hear you'],
    [13.5, 'Away, you rolling river'],
    [20.5, 'Oh Shenandoah, I long to hear you'],
    [28.0, "Away, we're bound away, 'cross the wide Missouri"],
    [39.0, 'Oh Shenandoah, I love your daughter'],
    [46.5, 'Away, you rolling river'],
    [53.5, 'I will take her across the rolling water'],
    [61.0, "Away, we're bound away, 'cross the wide Missouri"],
    [72.0, "'Tis seven long years since last I saw you"],
    [79.5, 'Away, you rolling river'],
    [86.5, "'Tis seven long years since last I saw you"],
    [94.0, "Away, we're bound away, 'cross the wide Missouri"],
];

/** A made-up melody for the lead sheet: C major, 90 BPM, a two-bar pattern
 * with eighth triplets, a quarter-and-eighth triplet, a second voice and
 * four chords, repeated over the whole track. */
function makeSeededScore(duration) {
    const spb = 60 / 90;
    const beats = Array.from({length: Math.floor(duration / spb)}, (_, i) => i * spb);
    const pattern = [[0, 1 / 3, 64], [1 / 3, 1 / 3, 65], [2 / 3, 1 / 3, 67], [1, 1, 69], [2, 2 / 3, 67], [8 / 3, 1 / 3, 65],
        [3, 1, 64], [4, 2, 72], [6, 1, 71], [7, 2 / 3, 69], [7 + 2 / 3, 1 / 3, 67]];
    const notes = [];
    const chords = [];
    for (let at = 0; (at + 8) * spb < duration; at += 8) {
        for (const [beat, length, pitch] of pattern)
            notes.push({id: notes.length + 1, start: (at + beat) * spb, end: (at + beat + length) * spb - 0.03, pitch, durBeats: length, voice: 1});
        notes.push({id: notes.length + 1, start: (at + 4) * spb, end: (at + 6) * spb - 0.03, pitch: 67, durBeats: 2, voice: 2});
        [[0, 'major', 'C'], [5, 'major', 'F'], [7, '7', 'G7'], [9, 'minor', 'Am']].forEach(([root, quality, symbol], i) =>
            chords.push({start: (at + i * 2) * spb, end: (at + i * 2 + 2) * spb, root, quality, symbol}));
    }
    return {
        version: 2, videoId: SHEET_VIDEO_ID, status: 'ready', quality: 'standard', at: Date.now(), error: '',
        duration, language: 'en', bpm: 90, meter: [4, 4], key: {root: 0, type: 'major', margin: 1},
        tuningCents: 0, medianMidi: 67, beats, downbeats: beats.filter((_, i) => i % 4 === 0),
        // Two voices, as the extractor stores it for a song with a second line.
        chords, notes, voiceCount: 2, words: [], edits: {},
        // Timed to lyrics the song no longer has, so the editor offers to re-time its words.
        alignedLines: [{time: 1, text: 'A line this song no longer uses'}], heardWords: [], wordsAt: Date.now(),
    };
}

function makeFakeTranscript() {
    return {
        ok: true,
        language: 'en',
        duration: 214,
        device: 'cuda',
        segments: SHENANDOAH_LINES.map(([start, text]) => {
            const parts = text.split(' ');
            const step = 4.2 / Math.max(1, parts.length);
            const words = parts.map((w, i) => ({
                start: +(start + i * step).toFixed(2),
                end: +(start + (i + 0.85) * step).toFixed(2),
                word: i === 0 ? w : ` ${w}`,
                probability: 0.96,
            }));
            return {
                start,
                end: +(start + 4.4).toFixed(2),
                text,
                no_speech_prob: 0.01,
                words,
            };
        }),
    };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function printed(child, pattern, what) {
    return new Promise((resolve, reject) => {
        let text = '';
        const onData = data => {
            text += data;
            const match = text.match(pattern);
            if (match)
                resolve(match);
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        child.once('error', reject);
        child.once('exit', code => reject(new Error(`${what} exited (${code}):\n${text}`)));
    });
}

async function bidi(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
        socket.addEventListener('open', resolve, {once: true});
        socket.addEventListener('error', () => reject(new Error(`could not connect to ${url}`)), {once: true});
    });
    const pending = new Map();
    let nextId = 1;
    socket.addEventListener('message', ({data}) => {
        const message = JSON.parse(data);
        const waiting = pending.get(message.id);
        if (!waiting)
            return;
        pending.delete(message.id);
        // A page script that throws still answers "success", with the
        // exception as its result: fail here instead of reading no value.
        if (message.type === 'success' && message.result?.type === 'exception')
            waiting.reject(new Error(`${waiting.method}: the page script threw: ${message.result.exceptionDetails?.text ?? 'an exception'}`));
        else if (message.type === 'success')
            waiting.resolve(message.result);
        else
            waiting.reject(new Error(`${waiting.method}: ${message.error} ${message.message}`));
    });
    return {
        send: (method, params) => new Promise((resolve, reject) => {
            const id = nextId++;
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(new Error(`${method}: no answer in ${SEND_LIMIT_MS / 1000} s`));
            }, SEND_LIMIT_MS);
            const settle = callback => value => {
                clearTimeout(timer);
                callback(value);
            };
            pending.set(id, {method, resolve: settle(resolve), reject: settle(reject)});
            socket.send(JSON.stringify({id, method, params}));
        }),
        close: () => socket.close(),
    };
}

// LRCLIB returns no lyrics for this folk recording so the local automatic
// lyric timer runs and produces a clean "Transcribed" set in seconds.
async function startMockLrclib() {
    const server = http.createServer((_req, res) => {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end('[]');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const {port} = server.address();
    return {server, url: `http://127.0.0.1:${port}`};
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'firefox', 'manifest.json'), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-overlay-settings-picture-'));
const processes = [];
let mockLrclib = null;
try {
    mockLrclib = await startMockLrclib();
    const env = isolatedEnv(tmp);
    const bus = await startBus(tmp, 'session', env, dconfServiceDir(tmp));
    processes.push(bus.daemon);
    env.DBUS_SESSION_BUS_ADDRESS = bus.address;

    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'pw-dump.json'), JSON.stringify(PW_DUMP));
    fs.writeFileSync(path.join(bin, 'pw-dump'), `#!/bin/sh\nexec cat '${path.join(bin, 'pw-dump.json')}'\n`, {mode: 0o755});
    const fakeGen = path.join(bin, 'fake-gen.mjs');
    fs.writeFileSync(fakeGen, `#!/usr/bin/env node
process.stderr.write('stage:transcribe\\n');
process.stdout.write(${JSON.stringify(JSON.stringify(makeFakeTranscript()))} + '\\n');
`, {mode: 0o755});
    env.PATH = `${bin}:${env.PATH}`;

    const port = await freePort();
    const settingsPath = path.join(tmp, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({
        port,
        hostname: 'lyrics.localhost:8792',
        lrclibBaseUrl: mockLrclib.url,
        ytarchiveUrl: null,
        stateDir: path.join(tmp, 'state', 'lyrics'),
        lyricsGenerator: {
            command: ['node', fakeGen],
            model: 'large-v3',
            device: 'cuda',
            computeType: 'float16',
            maxDurationSeconds: 1200,
            gpuGate: null,
        },
    }));
    const scoresDir = path.join(tmp, 'state', 'lyrics', 'scores');
    fs.mkdirSync(scoresDir, {recursive: true});
    fs.writeFileSync(path.join(scoresDir, `${SHEET_VIDEO_ID}.json`), JSON.stringify(makeSeededScore(214)));
    fs.writeFileSync(path.join(scoresDir, `${SKIPPED_VIDEO_ID}.json`),
        JSON.stringify({version: 2, videoId: SKIPPED_VIDEO_ID, status: 'skipped', at: Date.now(), error: NO_SINGING}));
    const service = spawn('gjs', ['-m', path.join(root, 'service', 'main.js'), '--settings', settingsPath],
        {env, stdio: ['ignore', 'pipe', 'pipe']});
    processes.push(service);
    await printed(service, /listening on/u, 'the service');

    const api = async (method, apiPath, body, headers = {}) => {
        const res = await fetch(`http://localhost:${port}${apiPath}`, {
            method,
            headers: {'Content-Type': 'application/json', ...headers},
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (!res.ok)
            throw new Error(`${method} ${apiPath} -> ${res.status}`);
        return res.status === 204 ? null : res.json();
    };
    await api('POST', '/api/settings', {
        changes: {
            'overlay-enabled': true,
            'pitch-enabled': true,
            'font-size': 56,
            'text-color': 'yellow',
            'text-border': 'triple',
            'text-furigana': false,
            'text-backdrop': 'none',
        },
    }, {Origin: `http://localhost:${port}`});

    const report = (videoId, title, currentTime, paused) => api('POST', '/api/report', {
        tabId: 1,
        addonVersion: manifest.version,
        sampledAt: Date.now(),
        heartbeatMs: 60_000,
        media: {
            videoId,
            currentTime,
            duration: 214,
            playbackRate: 1,
            paused,
            ended: false,
            muted: false,
            volume: 1,
            stalled: false,
            adShowing: false,
        },
        metadata: {
            host: 'www.youtube.com',
            videoId,
            title,
            author: 'Riverside Folk - Topic',
            lengthSeconds: 214,
            category: 'Music',
            musicVideoType: '',
            musicCards: [],
            mediaSession: null,
            ytmByline: '',
            description: `Provided to YouTube by Label\n\n${title} · Riverside Folk\n\nRiver Songs\n\n℗ 2026 Label`,
        },
        next: null,
    });
    const reportTrack = () => report(VIDEO_ID, 'Shenandoah', 29, false);
    await reportTrack();

    // Wait until automatic local timing produces the timed candidate.
    for (let i = 0; i < 60; i++) {
        const st = await api('GET', '/api/state');
        if (st.state.lyrics === 'timed' && st.state.candidates.some(c => c.generated === 'transcribed'))
            break;
        await sleep(100);
    }
    // Freeze at line 4 ("Away, we're bound away, 'cross the wide Missouri") so the
    // Full Lyrics modal highlights a mid-song line cleanly.
    await report(VIDEO_ID, 'Shenandoah', 29.5, true);

    const profile = path.join(tmp, 'profile');
    fs.mkdirSync(profile);
    fs.writeFileSync(path.join(profile, 'user.js'), [
        'user_pref("browser.shell.checkDefaultBrowser", false);',
        'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
        'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
    ].join('\n'));
    const browser = spawn(firefox, ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', '0'],
        {env: {...env, MOZ_HEADLESS_WIDTH: String(WINDOW.width), MOZ_HEADLESS_HEIGHT: String(WINDOW.height)},
            stdio: ['ignore', 'pipe', 'pipe'], detached: true});
    processes.push(browser);
    const [, socketUrl] = await printed(browser, /WebDriver BiDi listening on (ws:\/\/\S+)/u, 'Firefox');

    const session = await bidi(`${socketUrl}/session`);
    await session.send('session.new', {capabilities: {}});
    const {contexts: [{context}]} = await session.send('browsingContext.getTree', {});
    await session.send('browsingContext.navigate', {context, url: `http://localhost:${port}/settings`, wait: 'complete'});

    const ready = `(async () => {
        const fontsLoaded = await Promise.race([document.fonts.ready.then(() => true),
            new Promise(resolve => setTimeout(() => resolve(false), ${FONTS_CHECK_MS}))]);
        // Each part of a filled page, by name, so a timeout says which is missing.
        const checks = {
            fontsLoaded,
            stageCanvas: Boolean(document.querySelector('#stage canvas')),
            fiveSections: document.querySelectorAll('.settings-group').length === 5,
            songPanel: Boolean(document.getElementById('song')),
            fontButtons: document.querySelectorAll('.fonts button').length > 1,
            threeMicrophones: document.querySelectorAll('[aria-label="Microphones"] button').length === 3,
            threeRingChips: document.querySelectorAll('.ring-chip').length === 3,
            noBanner: document.getElementById('banner')?.textContent === '',
        };
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return JSON.stringify({missing: Object.keys(checks).filter(name => !checks[name]),
            banner: document.getElementById('banner')?.textContent ?? null});
    })()`;
    const deadline = Date.now() + READY_WAIT_MS;
    for (;;) {
        const {result} = await session.send('script.evaluate', {expression: ready, target: {context}, awaitPromise: true});
        const state = JSON.parse(result.value);
        if (!state.missing.length)
            break;
        if (Date.now() > deadline)
            throw new Error(`the settings page did not fill in: missing ${state.missing.join(', ')}; banner ${JSON.stringify(state.banner)}`);
        await sleep(250);
    }
    await sleep(300);

    const capture = async outPath => {
        const {data} = await session.send('browsingContext.captureScreenshot', {context, origin: 'viewport'});
        fs.mkdirSync(path.dirname(outPath), {recursive: true});
        fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
        console.log(`wrote ${path.relative(root, outPath)}`);
    };

    // 1. Combined page at its Lyrics section: live English preview + Triple ring controls
    await capture(OUT_LYRICS);

    // 2. Pitch section + Screen map on the sticky left stage
    await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            [...document.querySelectorAll('#stage .stage-bar button')].find(b => b.textContent.trim() === 'Screen map').click();
            document.getElementById('pitch')?.scrollIntoView({block: 'start'});
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            return true;
        })()`,
    });
    await sleep(250);
    await capture(OUT_MAP);

    // 3. Pitch preview + expanded Pitch fine-tune drawer (Microphone & readout controls)
    await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            [...document.querySelectorAll('#stage .stage-bar button')].find(b => b.textContent.trim() === 'Pitch').click();
            document.querySelector('#pitch details.fine-tune')?.setAttribute('open', '');
            window.scrollTo(0, document.body.scrollHeight);
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            return true;
        })()`,
    });
    await sleep(250);
    await capture(OUT_SONG);

    // 4. Full lyrics modal open in Read mode with active line highlighted
    await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            [...document.querySelectorAll('#topbar button')].find(b => b.textContent.trim() === 'Full lyrics').click();
            for (let i = 0; i < 30; i++) {
                if (document.querySelector('.lyric-line-row.is-current'))
                    break;
                await new Promise(r => setTimeout(r, 80));
            }
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            return true;
        })()`,
    });
    await sleep(350);
    await capture(OUT_FULL);

    // 5. The lead-sheet editor on the seeded score of the probe's own song.
    await report(SHEET_VIDEO_ID, 'Saltwater Jig', 2, false);
    const {result: sheet} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            for (let i = 0; i < 80 && !document.getElementById('topbar')?.textContent.includes('Saltwater Jig'); i++)
                await new Promise(r => setTimeout(r, 100));
            [...document.querySelectorAll('#topbar button')].find(b => b.textContent.trim() === 'Lead sheet').click();
            for (let i = 0; i < 80 && !document.querySelector('.ls-system-svg .ls-time-sig'); i++)
                await new Promise(r => setTimeout(r, 100));
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            return JSON.stringify({
                systems: document.querySelectorAll('.ls-system-svg').length,
                timeSignature: [...document.querySelectorAll('.ls-system-svg .ls-time-sig')].map(t => t.textContent).join('/'),
                meta: document.querySelector('.ls-meta')?.textContent ?? '',
                chords: document.querySelectorAll('.ls-system-svg .ls-chord-chip').length,
                harmonyNotes: document.querySelectorAll('.ls-system-svg .ls-harmony-note').length,
                status: document.querySelector('.ls-status:not([hidden])')?.textContent ?? '',
                topbar: document.getElementById('topbar')?.textContent.slice(0, 120) ?? null,
            });
        })()`,
    });
    const drawn = JSON.parse(sheet.value);
    // 90 tracker beats a minute in eighth triplets: 12/8 at 90 dotted quarters,
    // on the melody staff and the harmony staff (harmony 'below' by default).
    if (!drawn.systems || drawn.timeSignature !== '12/8/12/8' || !drawn.meta.includes('90 BPM') || !drawn.chords || !drawn.harmonyNotes) {
        const {state} = await api('GET', '/api/state');
        throw new Error(`the lead-sheet editor did not draw the seeded score: ${sheet.value}; service video ${state.videoId}, score ${JSON.stringify(state.score ?? null)?.slice(0, 200)}`);
    }
    console.log(`lead-sheet editor: ${sheet.value}`);
    await capture(OUT_LEAD_SHEET);

    // 5b. Stale words: the editor says so with "Re-time words", and the Song
    // panel has the same button. This service has no extractor, so the press
    // comes back refused, and the editor shows why.
    const {result: words} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            const bar = document.querySelector('.ls-words-stale');
            // The service finds the song's lyrics shortly after the sheet first
            // draws; until then it says the lyrics are gone, so wait for them.
            for (let i = 0; i < 50 && !(bar && !bar.hidden && bar.textContent.startsWith('The words were timed to other lyrics.')); i++)
                await new Promise(r => setTimeout(r, 100));
            const before = bar && !bar.hidden ? bar.textContent : '';
            const panelButton = [...document.querySelectorAll('button')].some(b => b.textContent === 'Re-time words' && !b.hidden && !b.closest('.ls-modal'));
            [...bar.querySelectorAll('button')].find(b => b.textContent === 'Re-time words').click();
            for (let i = 0; i < 50 && !bar.textContent.includes('failed'); i++)
                await new Promise(r => setTimeout(r, 100));
            return JSON.stringify({before, panelButton, after: bar.hidden ? '' : bar.textContent});
        })()`,
    });
    const stale = JSON.parse(words.value);
    // The song has lyrics on screen, other than the line its words were timed to.
    if (!stale.before.startsWith('The words were timed to other lyrics.') || !stale.panelButton
        || !stale.after.includes('Re-timing failed: vocal sheet music extraction is not configured'))
        throw new Error(`the stale-words notice is not shown or not actionable: ${words.value}`);
    console.log(`lead-sheet editor: stale words offered for re-timing; a refused re-timing is shown`);

    // 6. A refused save (a stand-in 400 from the page's own fetch): the editor
    // says why above the paper and takes the edit back off the sheet.
    const {result: refusal} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            const realFetch = window.fetch;
            window.fetch = (url, init) => String(url).endsWith('/api/score/edit')
                ? Promise.resolve(new Response(JSON.stringify({error: 'stand-in refusal', code: 'probe'}),
                    {status: 400, headers: {'Content-Type': 'application/json'}}))
                : realFetch(url, init);
            const label = () => document.querySelector('.ls-system-svg .ls-note[data-note-id="1"]')?.textContent ?? null;
            const before = label();
            document.querySelector('.ls-system-svg .ls-note[data-note-id="1"]').dispatchEvent(new MouseEvent('click', {bubbles: true}));
            await new Promise(r => setTimeout(r, 100));
            [...document.querySelectorAll('.ls-note-actions button')].find(b => b.textContent === '+1 st').click();
            const bar = document.querySelector('.ls-save-error');
            for (let i = 0; i < 40 && bar.hidden; i++)
                await new Promise(r => setTimeout(r, 50));
            window.fetch = realFetch;
            return JSON.stringify({shown: bar.hidden ? null : bar.textContent, before, after: label(),
                edited: document.querySelectorAll('.ls-system-svg .ls-note-edited').length});
        })()`,
    });
    const refused = JSON.parse(refusal.value);
    if (!refused.shown?.startsWith('Edit not saved: stand-in refusal') || refused.after !== refused.before || refused.edited !== 0)
        throw new Error(`the lead-sheet editor did not show or undo a refused save: ${refusal.value}`);
    console.log('lead-sheet editor: a refused save is shown and undone');

    // 7. Note length in 12/8: note 4 is one tracker beat, a dotted quarter
    // (the extractor's durBeats 1). "Shorter" steps in the sheet's quarters,
    // 1.5 to 1, so the saved end is one quarter (60 / 135 s) after its
    // start, and the readout counts dotted-quarter beats. (Counting the
    // extractor's beats against quarters, it once went to half a quarter.)
    const {result: lengthen} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            const realFetch = window.fetch;
            let body = null;
            window.fetch = (url, init) => {
                if (String(url).endsWith('/api/score/edit'))
                    body = JSON.parse(init.body);
                return realFetch(url, init);
            };
            const readout = () => document.querySelector('.ls-note-readout')?.textContent ?? '';
            document.querySelector('.ls-system-svg .ls-note[data-note-id="4"]').dispatchEvent(new MouseEvent('click', {bubbles: true}));
            await new Promise(r => setTimeout(r, 100));
            const before = readout();
            [...document.querySelectorAll('.ls-note-actions button')].find(b => b.textContent === 'Shorter').click();
            for (let i = 0; i < 40 && !body; i++)
                await new Promise(r => setTimeout(r, 50));
            for (let i = 0; i < 40 && readout() === before; i++)
                await new Promise(r => setTimeout(r, 50));
            window.fetch = realFetch;
            return JSON.stringify({before, after: readout(), override: body?.edits?.noteOverrides?.['4'] ?? null});
        })()`,
    });
    const lengthened = JSON.parse(lengthen.value);
    const noteFour = makeSeededScore(214).notes[3];
    const wantEnd = Math.round((noteFour.start + 60 / 135) * 1000) / 1000;
    if (lengthened.override?.end !== wantEnd || 'durBeats' in (lengthened.override ?? {})
        || !lengthened.before.includes('\u00b7 1 beat \u00b7') || !lengthened.after.includes('\u00b7 0.67 beats \u00b7'))
        throw new Error(`a 12/8 note did not shorten by the sheet's quarters (want end ${wantEnd}): ${lengthen.value}`);
    console.log(`lead-sheet editor: a 12/8 dotted quarter shortens to a quarter (${lengthened.after.split(' \u00b7 ')[2]})`);

    // 8. The second voice, resumed chords, gain envelopes, live Bottom auto-enable,
    // and same-metadata / duration-only score replacements: hidden on the sheet,
    // Play MIDI's "2nd voice" is not a greyed-out dead end; pressing it draws
    // the voice again and sounds it—including live during playback, short resumed
    // chords clip without inflating, gain envelopes stay strictly monotonic,
    // Bottom auto-enables voice 2 live even when the plan signature stays identical,
    // and duration-only /api/score replacements rebuild and refresh audio.
    const {result: voices} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            const button = text => [...document.querySelectorAll('.ls-toolbar button')].find(b => b.textContent === text);
            const sheetToggle = button('Show 2nd voice');
            const midiMelBtn = button('Main voice');
            const midiVoice = button('2nd voice');
            const chordsBtn = button('Chords');
            const harmonyBtn = button('Harmony');
            const playBtn = [...document.querySelectorAll('.ls-toolbar button')].find(b => b.textContent.includes('Play MIDI') || b.textContent.includes('Stop MIDI'));
            const until = async test => {
                for (let i = 0; i < 80 && !test(); i++)
                    await new Promise(r => setTimeout(r, 50));
                return test();
            };
            const seen = {
                shown: Boolean(sheetToggle && midiVoice && !sheetToggle.hidden && !midiVoice.hidden),
                harmonyShown: Boolean(harmonyBtn && !harmonyBtn.hidden),
            };
            if (!seen.shown)
                return JSON.stringify(seen);

            const scheduled = [];
            const gainEnvelopes = [];
            const envelopeErrors = [];
            const proto = (window.AudioContext || window.webkitAudioContext)?.prototype;
            const origCreateOsc = proto?.createOscillator;
            const origCreateGain = proto?.createGain;
            const baseProto = Object.getPrototypeOf(proto || {});
            const ownCurrentTime = Object.getOwnPropertyDescriptor(proto || {}, 'currentTime');
            const currentTimeDesc = ownCurrentTime || Object.getOwnPropertyDescriptor(baseProto || {}, 'currentTime');
            // The audio clock is frozen at its first reading and moves only by
            // virtualOffset, so elapsed real time (a machine with an audio sink,
            // a slow run) cannot change which notes the checks see.
            const frozenAt = new WeakMap();
            let virtualOffset = 0;
            if (proto && currentTimeDesc?.get) {
                Object.defineProperty(proto, 'currentTime', {
                    configurable: true,
                    get() {
                        if (!frozenAt.has(this))
                            frozenAt.set(this, currentTimeDesc.get.call(this));
                        return frozenAt.get(this) + virtualOffset;
                    },
                });
            }
            if (origCreateOsc) {
                proto.createOscillator = function (...args) {
                    const osc = origCreateOsc.apply(this, args);
                    const rec = {type: osc.type, freqs: [], startTime: null, stopTime: null, immediateStop: false};
                    const origSet = osc.frequency.setValueAtTime.bind(osc.frequency);
                    osc.frequency.setValueAtTime = (v, t) => {
                        rec.freqs.push(v);
                        return origSet(v, t);
                    };
                    const origStart = osc.start.bind(osc);
                    osc.start = (...sargs) => {
                        rec.type = osc.type;
                        rec.startTime = sargs.length ? Number(sargs[0]) : (this.currentTime ?? 0);
                        scheduled.push(rec);
                        return origStart(...sargs);
                    };
                    const origStop = osc.stop.bind(osc);
                    osc.stop = (...sargs) => {
                        if (sargs.length === 0)
                            rec.immediateStop = true;
                        else if (rec.stopTime === null)
                            rec.stopTime = Number(sargs[0]);
                        return origStop(...sargs);
                    };
                    return osc;
                };
            }
            if (origCreateGain) {
                proto.createGain = function (...args) {
                    const node = origCreateGain.apply(this, args);
                    const events = [];
                    gainEnvelopes.push(events);
                    for (const method of ['setValueAtTime', 'linearRampToValueAtTime', 'exponentialRampToValueAtTime']) {
                        const orig = node.gain[method].bind(node.gain);
                        node.gain[method] = (v, t) => {
                            events.push({op: method, value: Number(v), time: Number(t)});
                            try {
                                return orig(v, t);
                            } catch (err) {
                                envelopeErrors.push(method + ': ' + (err?.message || String(err)));
                                throw err;
                            }
                        };
                    }
                    return node;
                };
            }
            const findTri = target => scheduled.find(r => r.type === 'triangle' && r.freqs.some(f => Math.abs(f - target) < 2));
            const findSine = target => scheduled.find(r => r.type === 'sine' && r.freqs.some(f => Math.abs(f - target) < 2));
            const hasHz = target => Boolean(findTri(target));
            const barButton = num => [...document.querySelectorAll('.ls-system-svg text')]
                .find(t => t.textContent?.trim().startsWith(num + 'Click to play MIDI from bar ' + num));
            const realFetch = window.fetch;
            try {
                // Mute chords so triangle oscillators are sung parts only.
                if (chordsBtn?.getAttribute('aria-pressed') === 'true')
                    chordsBtn.click();
                // The harmony practice part sounds while its switch is on, and
                // stops with it; it then stays off so triangle oscillators
                // below are the song's own voices.
                const triangles = () => scheduled.filter(r => r.type === 'triangle').length;
                const bar2ForHarmony = barButton(2);
                if (!bar2ForHarmony)
                    return JSON.stringify({...seen, bar2Missing: true});
                scheduled.length = 0;
                bar2ForHarmony.dispatchEvent(new MouseEvent('click', {bubbles: true}));
                await until(() => hasHz(523.25));
                const withHarmony = triangles();
                // Audit 240: fewer oscillators after the switch is not enough;
                // every one scheduled with the part must be stopped at once.
                const batchWithHarmony = scheduled.filter(r => r.type === 'triangle');
                scheduled.length = 0;
                harmonyBtn.click();
                await until(() => hasHz(523.25));
                seen.harmonySounds = harmonyBtn.getAttribute('aria-pressed') === 'false' && withHarmony > triangles();
                seen.harmonyNodesStopped = batchWithHarmony.length > 0 && batchWithHarmony.every(r => r.immediateStop);
                // Turn on 2nd voice and start MIDI from bar 2 (voice 1 = C5 ~523 Hz, voice 2 = G4 ~392 Hz, 1.33 s sustained).
                if (midiVoice.getAttribute('aria-pressed') !== 'true')
                    midiVoice.click();
                const bar2 = barButton(2);
                if (!bar2)
                    return JSON.stringify({...seen, bar2Missing: true});
                scheduled.length = 0;
                bar2.dispatchEvent(new MouseEvent('click', {bubbles: true}));
                await until(() => hasHz(392.0) && hasHz(523.25));
                const initC5 = findTri(523.25);
                const initC5Dur = initC5 && initC5.stopTime !== null && initC5.startTime !== null
                    ? initC5.stopTime - initC5.startTime : null;
                seen.initialVoice2Audio = hasHz(392.0) && hasHz(523.25);
                seen.initC5Dur = initC5Dur;

                // Advance playback 0.45 s past start (0.40 s into the 1.33 s sustained bar-2 note; headless
                // Firefox without an audio sink keeps AudioContext.currentTime at 0 unless stepped).
                virtualOffset += 0.45;
                const batchBeforeMute = [...scheduled];

                // Hide 2nd voice while playing: old oscillators must stop immediately, voice 2 must
                // drop, and resumed C5 must keep only its remaining duration.
                scheduled.length = 0;
                sheetToggle.click();
                seen.hidden = await until(() => sheetToggle.getAttribute('aria-pressed') === 'false');
                await until(() => hasHz(523.25));
                seen.usableWhileHidden = !midiVoice.disabled && midiVoice.getAttribute('aria-pressed') === 'false';
                seen.oldOscsStoppedOnMute = batchBeforeMute.length > 0 && batchBeforeMute.every(r => r.immediateStop);
                const resumedC5 = findTri(523.25);
                const resumedC5Dur = resumedC5 && resumedC5.stopTime !== null && resumedC5.startTime !== null
                    ? resumedC5.stopTime - resumedC5.startTime : null;
                seen.resumedC5Dur = resumedC5Dur;
                seen.resumedDurationShortened = Number.isFinite(initC5Dur) && Number.isFinite(resumedC5Dur)
                    && resumedC5Dur > 0.2 && resumedC5Dur < initC5Dur - 0.3 && resumedC5Dur > initC5Dur - 0.6;
                seen.liveMuteDroppedVoice2 = hasHz(523.25) && !hasHz(392.0);

                // Pressing "2nd voice" while playing stops old oscillators, draws voice 2 again, and schedules it.
                const batchBeforeUnmute = [...scheduled];
                scheduled.length = 0;
                midiVoice.click();
                seen.drawnAgain = await until(() => sheetToggle.getAttribute('aria-pressed') === 'true');
                seen.sounding = await until(() => midiVoice.getAttribute('aria-pressed') === 'true');
                await until(() => hasHz(392.0));
                seen.oldOscsStoppedOnUnmute = batchBeforeUnmute.length > 0 && batchBeforeUnmute.every(r => r.immediateStop);
                seen.liveUnmuteRestoredVoice2 = hasHz(392.0);

                // Short resumed chord check (Chords UNMUTED): play bar 2 (G7 chord [2.667, 3.97], G3 ~196 Hz sine),
                // advance until ~0.073 s remains (below 0.15 s full-chord minDuration), then trigger a live restart.
                // Resumed chord duration must clip (~0.173 s with 0.10 s tail, strictly < 0.21 s, never inflated to 0.25 s).
                if (playBtn?.getAttribute('aria-pressed') === 'true')
                    playBtn.click();
                if (chordsBtn?.getAttribute('aria-pressed') !== 'true')
                    chordsBtn.click();
                scheduled.length = 0;
                barButton(2).dispatchEvent(new MouseEvent('click', {bubbles: true}));
                await until(() => Boolean(findSine(196.0)));
                const initChord = findSine(196.0);
                const initChordDur = initChord && initChord.stopTime !== null && initChord.startTime !== null
                    ? initChord.stopTime - initChord.startTime : null;
                seen.initChordDur = initChordDur;
                virtualOffset += 1.28;
                const batchBeforeShortChord = [...scheduled];
                scheduled.length = 0;
                midiMelBtn.click();
                await until(() => Boolean(findSine(196.0)));
                const resumedChord = findSine(196.0);
                const resumedChordDur = resumedChord && resumedChord.stopTime !== null && resumedChord.startTime !== null
                    ? resumedChord.stopTime - resumedChord.startTime : null;
                seen.resumedChordDur = resumedChordDur;
                seen.oldOscsStoppedOnShortChord = batchBeforeShortChord.length > 0 && batchBeforeShortChord.every(r => r.immediateStop);
                seen.shortResumedChordClipped = Number.isFinite(initChordDur) && initChordDur > 1.2
                    && Number.isFinite(resumedChordDur) && resumedChordDur > 0.11 && resumedChordDur < 0.21;
                if (midiMelBtn?.getAttribute('aria-pressed') !== 'true')
                    midiMelBtn.click();
                if (playBtn?.getAttribute('aria-pressed') === 'true')
                    playBtn.click();
                if (chordsBtn?.getAttribute('aria-pressed') === 'true')
                    chordsBtn.click();

                // Live Bottom auto-enable with IDENTICAL midiPlaybackPlanSignature:
                // serve a non-overlapping two-voice score (voice 1 has no note overlapping bar 2's voice-2 G4),
                // start playing bar 2 in Both with 2nd voice muted (silent), then switch to Bottom LIVE without stopping.
                const headButton = text => [...document.querySelectorAll('.ls-modal .modal-head button')].find(b => b.textContent.includes(text))
                    ?? (() => { throw new Error('the lead-sheet header has no "' + text + '" button'); })();
                const optsBtn = headButton('Sheet options');
                const drawerBtn = text => [...document.querySelectorAll('.ls-config-drawer button')].find(b => b.textContent === text);
                if (midiVoice.getAttribute('aria-pressed') === 'true')
                    midiVoice.click();
                window.fetch = async (url, init) => {
                    const res = await realFetch(url, init);
                    if (String(url).endsWith('/api/score')) {
                        const data = await res.json();
                        if (data?.score?.notes?.length) {
                            data.score = {
                                ...data.score,
                                notes: data.score.notes.filter(n => !(n.voice === 1 && n.pitch === 72)),
                            };
                        }
                        return new Response(JSON.stringify(data), {
                            status: res.status,
                            headers: {'Content-Type': 'application/json'},
                        });
                    }
                    return res;
                };
                await until(() => Boolean(document.querySelector('.ls-meta')?.textContent?.includes('440 notes') && barButton(2)));
                scheduled.length = 0;
                barButton(2).dispatchEvent(new MouseEvent('click', {bubbles: true}));
                await until(() => playBtn?.getAttribute('aria-pressed') === 'true');
                const silentBeforeLiveBottom = !hasHz(392.0) && !hasHz(523.25);
                scheduled.length = 0;
                optsBtn.click();
                drawerBtn('Bottom').click();
                seen.liveBottomAutoEnabled = await until(() => midiVoice.getAttribute('aria-pressed') === 'true');
                seen.liveBottomSoundedWhilePlaying = silentBeforeLiveBottom
                    && playBtn?.getAttribute('aria-pressed') === 'true'
                    && await until(() => hasHz(392.0))
                    && !hasHz(523.25);

                // Restore full overlapping score in Both, verify overlapping Bottom replacement too.
                if (playBtn?.getAttribute('aria-pressed') === 'true')
                    playBtn.click();
                drawerBtn('Both').click();
                window.fetch = realFetch;
                await until(() => Boolean(document.querySelector('.ls-meta')?.textContent?.includes('480 notes') && barButton(2)));
                if (midiVoice.getAttribute('aria-pressed') === 'true')
                    midiVoice.click();
                drawerBtn('Bottom').click();
                seen.bottomEnablesVoice2 = await until(() => midiVoice.getAttribute('aria-pressed') === 'true');
                scheduled.length = 0;
                barButton(2).dispatchEvent(new MouseEvent('click', {bubbles: true}));
                await until(() => hasHz(392.0));
                seen.bottomAudioSoundsVoice2 = hasHz(392.0) && !hasHz(523.25);

                // Switch back to Both, play bar 2, then replace /api/score with same videoId, note count,
                // edits, editedAt, and at, changing voice-1 pitches to D5 (74, ~587.33 Hz): live playback
                // must detect the audio-plan replacement, stop old oscillators, and schedule D5.
                drawerBtn('Both').click();
                optsBtn.click();
                await until(() => Boolean(barButton(2)));
                scheduled.length = 0;
                barButton(2).dispatchEvent(new MouseEvent('click', {bubbles: true}));
                await until(() => hasHz(523.25));
                const batchBeforeReplace = [...scheduled];
                scheduled.length = 0;
                window.fetch = async (url, init) => {
                    const res = await realFetch(url, init);
                    if (String(url).endsWith('/api/score')) {
                        const data = await res.json();
                        if (data?.score?.notes?.length) {
                            data.score = {
                                ...data.score,
                                notes: data.score.notes.map(n => (n.voice === 1 ? {...n, pitch: 74} : n)),
                            };
                        }
                        return new Response(JSON.stringify(data), {
                            status: res.status,
                            headers: {'Content-Type': 'application/json'},
                        });
                    }
                    return res;
                };
                seen.scoreReplaceUpdatedAudio = await until(() => hasHz(587.33));
                seen.oldOscsStoppedOnReplace = batchBeforeReplace.length > 0 && batchBeforeReplace.every(r => r.immediateStop);

                // Duration-only replacement with identical videoId, at, editedAt, wordsAt, notes, chords,
                // beats, downbeats, words, edits, and lyricsLines: extending duration brings a trailing
                // heard lyric word into the last line's window (2 bars -> 6 bars) and refreshes live audio.
                const spb = 60 / 90;
                const durBeats = Array.from({length: 36}, (_, i) => i * spb);
                let servedDuration = 10;
                const fixedScore = () => ({
                    version: 2, videoId: 'saltwaterjg', status: 'ready', quality: 'standard',
                    at: 1700000000000, editedAt: null, wordsAt: 1700000000000, error: '',
                    duration: servedDuration, language: 'en', bpm: 90, meter: [4, 4],
                    key: {root: 0, type: 'major', margin: 1}, tuningCents: 0, medianMidi: 67,
                    beats: durBeats, downbeats: durBeats.filter((_, i) => i % 4 === 0),
                    chords: [{start: 0, end: 2 * spb, root: 0, quality: 'major', symbol: 'C'}],
                    notes: [
                        {id: 1, start: 0, end: 2 * spb - 0.03, pitch: 64, durBeats: 2, voice: 1},
                        {id: 2, start: 4 * spb, end: 6 * spb - 0.03, pitch: 72, durBeats: 2, voice: 1},
                    ],
                    voiceCount: 1,
                    words: [{word: 'alpha', start: 0.2, end: 0.6}, {word: 'omega', start: 14.0, end: 14.4}],
                    edits: {},
                });
                let servedLyrics = [{time: 0, text: 'alpha omega'}];
                let slowStaleAnswer = false;
                window.fetch = async (url, init) => {
                    const res = await realFetch(url, init);
                    if (String(url).endsWith('/api/score')) {
                        const data = await res.json();
                        let score = fixedScore();
                        if (slowStaleAnswer) {
                            // The answer to an older request (the 2-bar score),
                            // arriving after the answers to newer polls.
                            slowStaleAnswer = false;
                            score = {...score, duration: 10};
                            await new Promise(r => setTimeout(r, 2500));
                        }
                        return new Response(JSON.stringify({...data, score, lyricsLines: servedLyrics}), {
                            status: res.status,
                            headers: {'Content-Type': 'application/json'},
                        });
                    }
                    return res;
                };
                await until(() => document.querySelector('.ls-meta')?.textContent?.includes('2 bars'));
                scheduled.length = 0;
                barButton(1).dispatchEvent(new MouseEvent('click', {bubbles: true}));
                await until(() => hasHz(329.63));
                const batchBeforeDurReplace = [...scheduled];
                scheduled.length = 0;
                servedDuration = 18;
                seen.durationOnlyReplaceRebuilt = await until(() => document.querySelector('.ls-meta')?.textContent?.includes('6 bars'));
                seen.durationOnlyReplaceRestartedAudio = await until(() => hasHz(329.63));
                seen.oldOscsStoppedOnDurationReplace = batchBeforeDurReplace.length > 0 && batchBeforeDurReplace.every(r => r.immediateStop);

                // Lyrics replaced by other words with the same number of lines
                // redraw the sheet (no timer redraws it behind this check).
                const paperText = () => document.querySelector('.ls-paper')?.textContent ?? '';
                servedLyrics = [{time: 0, text: 'gamma omega'}];
                seen.sameCountLyricsRedrawn = await until(() => paperText().includes('gamma'));

                // An older request's answer arriving after newer ones is dropped,
                // never drawn over them: the 2-bar score must not show again.
                let staleShown = false;
                const metaWatch = new MutationObserver(() => {
                    if (document.querySelector('.ls-meta')?.textContent?.includes('2 bars'))
                        staleShown = true;
                });
                metaWatch.observe(document.querySelector('.ls-meta'), {childList: true, characterData: true, subtree: true});
                slowStaleAnswer = true;
                await until(() => !slowStaleAnswer);
                await new Promise(r => setTimeout(r, 3200));
                metaWatch.disconnect();
                seen.staleAnswerDropped = !staleShown && Boolean(document.querySelector('.ls-meta')?.textContent?.includes('6 bars'));

                if (playBtn?.getAttribute('aria-pressed') === 'true')
                    playBtn.click();
                if (chordsBtn?.getAttribute('aria-pressed') === 'false')
                    chordsBtn.click();

                const multiPointEnvelopes = gainEnvelopes.filter(e => e.length >= 2);
                const pianoEnvelopes = gainEnvelopes.filter(e => e.length >= 4);
                seen.pianoEnvelopeCount = pianoEnvelopes.length;
                seen.nonMonotonicEnvelopes = multiPointEnvelopes.filter(e => e.some((ev, i) => i > 0 && !(ev.time > e[i - 1].time))).length;
                seen.badExpTargets = multiPointEnvelopes.filter(e => e.some(ev => ev.op === 'exponentialRampToValueAtTime' && !(ev.value > 0))).length;
                seen.envelopeErrors = envelopeErrors;
                seen.envelopesMonotonic = pianoEnvelopes.length > 0 && seen.nonMonotonicEnvelopes === 0
                    && seen.badExpTargets === 0 && envelopeErrors.length === 0;
            } finally {
                window.fetch = realFetch;
                if (proto && currentTimeDesc?.get) {
                    if (ownCurrentTime)
                        Object.defineProperty(proto, 'currentTime', ownCurrentTime);
                    else
                        delete proto.currentTime;
                }
                if (origCreateOsc && proto)
                    proto.createOscillator = origCreateOsc;
                if (origCreateGain && proto)
                    proto.createGain = origCreateGain;
            }
            return JSON.stringify(seen);
        })()`,
    });
    const voiceSteps = JSON.parse(voices.value);
    if (!voiceSteps.shown || !voiceSteps.harmonyShown || !voiceSteps.harmonySounds || !voiceSteps.harmonyNodesStopped
        || !voiceSteps.initialVoice2Audio || !voiceSteps.hidden
        || !voiceSteps.usableWhileHidden || !voiceSteps.oldOscsStoppedOnMute
        || !voiceSteps.resumedDurationShortened || !voiceSteps.liveMuteDroppedVoice2
        || !voiceSteps.drawnAgain || !voiceSteps.sounding || !voiceSteps.oldOscsStoppedOnUnmute
        || !voiceSteps.liveUnmuteRestoredVoice2 || !voiceSteps.oldOscsStoppedOnShortChord
        || !voiceSteps.shortResumedChordClipped || !voiceSteps.liveBottomAutoEnabled
        || !voiceSteps.liveBottomSoundedWhilePlaying || !voiceSteps.bottomEnablesVoice2
        || !voiceSteps.bottomAudioSoundsVoice2 || !voiceSteps.scoreReplaceUpdatedAudio
        || !voiceSteps.oldOscsStoppedOnReplace || !voiceSteps.durationOnlyReplaceRebuilt
        || !voiceSteps.durationOnlyReplaceRestartedAudio || !voiceSteps.oldOscsStoppedOnDurationReplace
        || !voiceSteps.sameCountLyricsRedrawn || !voiceSteps.staleAnswerDropped
        || !voiceSteps.envelopesMonotonic)
        throw new Error(`the second-voice live MIDI, resumed-chord, Bottom, and replacement checks failed: ${voices.value}`);
    console.log(`lead-sheet editor: live MIDI verified (${voiceSteps.pianoEnvelopeCount} monotonic envelopes, short resumed chord ${voiceSteps.resumedChordDur?.toFixed(3)} s, live Bottom auto-enable, pitch, duration-only and same-count lyric replacements, a late older answer dropped)`);

    // 8b. The sheet is drawn only when what it is drawn from changes. A new
    // extraction progress message still shows; a released slider snaps to its
    // rounded value; with the video playing (the overlay line moves on) and
    // the settings polled every second, an unchanged sheet stays as drawn; a
    // narrower window reflows it.
    const {result: idleRes} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            const wrap = document.querySelector('.ls-systems-wrap');
            const until = async (test, tries = 80) => {
                for (let i = 0; i < tries && !test(); i++)
                    await new Promise(r => setTimeout(r, 50));
                return test();
            };
            const seen = {};

            // An extraction still running reports new progress messages.
            const realFetch = window.fetch;
            let message = 'Separating the voice';
            window.fetch = async (url, init) => {
                const res = await realFetch(url, init);
                if (!String(url).endsWith('/api/score'))
                    return res;
                const data = await res.json();
                return new Response(JSON.stringify({...data, status: 'running', message}), {
                    status: res.status,
                    headers: {'Content-Type': 'application/json'},
                });
            };
            const banner = () => wrap.querySelector('.ls-paper-banner')?.textContent ?? '';
            try {
                seen.firstMessage = await until(() => banner().includes('Separating the voice'));
                message = 'Tracking the beats';
                seen.nextMessage = await until(() => banner().includes('Tracking the beats'));
            } finally {
                window.fetch = realFetch;
            }

            // Bars per row rounds to whole bars: let go between two, and the
            // thumb moves to the value kept (4 of 0-12 bars: position 333).
            const bars = [...document.querySelectorAll('input[type="range"]')].find(i => i.getAttribute('aria-label') === 'Bars per row');
            const barsBefore = bars.value;
            // Let go outside the slider: a drag can end anywhere.
            bars.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, pointerId: 3}));
            bars.value = '370';
            bars.dispatchEvent(new Event('input', {bubbles: true}));
            document.body.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, pointerId: 3}));
            seen.thumbSnapped = await until(() => bars.value === '333', 40);
            bars.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, pointerId: 3}));
            bars.value = barsBefore;
            bars.dispatchEvent(new Event('input', {bubbles: true}));
            document.body.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, pointerId: 3}));

            // Stopping Play MIDI with no video time to follow (a song whose
            // clock is missing) takes the playhead and highlights off.
            window.fetch = async (url, init) => {
                const res = await realFetch(url, init);
                if (!String(url).endsWith('/api/score'))
                    return res;
                const data = await res.json();
                return new Response(JSON.stringify({...data, clock: null, title: (data.title || '') + ' (no clock)'}), {
                    status: res.status,
                    headers: {'Content-Type': 'application/json'},
                });
            };
            const title = () => document.querySelector('.ls-modal .modal-title')?.textContent ?? '';
            const marks = () => ({
                bar: Boolean(wrap.querySelector('.ls-measure-bg.ls-bar-active')),
                playhead: Boolean(wrap.querySelector('.ls-playhead[visibility="visible"]')),
                halo: Boolean(wrap.querySelector('.ls-note-active-halo[visibility="visible"]')),
            });
            const playBtn = [...document.querySelectorAll('.ls-toolbar button')].find(b => b.textContent.includes('Play MIDI') || b.textContent.includes('Stop MIDI'));
            try {
                seen.noClock = await until(() => title().includes('(no clock)'));
                [...document.querySelectorAll('.ls-system-svg text')]
                    .find(t => t.textContent?.trim().startsWith('2Click to play MIDI from bar 2'))
                    .dispatchEvent(new MouseEvent('click', {bubbles: true}));
                seen.marksWhilePlaying = await until(() => marks().bar && marks().playhead);
                playBtn.click();
                seen.marksAfterStop = await until(() => !Object.values(marks()).some(Boolean), 40) ? 'none' : JSON.stringify(marks());

                // Scrolled away after stopping, MIDI started again in the same
                // system scrolls back to it.
                const scroller = document.querySelector('.ls-body');
                scroller.scrollTop = scroller.scrollHeight;
                seen.scrolledAway = await until(() => scroller.scrollTop > 400);
                [...document.querySelectorAll('.ls-system-svg text')]
                    .find(t => t.textContent?.trim().startsWith('2Click to play MIDI from bar 2'))
                    .dispatchEvent(new MouseEvent('click', {bubbles: true}));
                seen.scrolledBack = await until(() => scroller.scrollTop < 200);

                // Closing the sheet while MIDI plays leaves no marks behind.
                await until(() => marks().bar);
                const headButton = text => [...document.querySelectorAll('.ls-modal .modal-head button')].find(b => b.textContent.includes(text))
                    ?? (() => { throw new Error('the lead-sheet header has no "' + text + '" button'); })();
                headButton('Close').click();
                seen.closedWithoutMarks = !Object.values(marks()).some(Boolean) && playBtn.getAttribute('aria-pressed') !== 'true';
                [...document.querySelectorAll('#topbar button')].find(b => b.textContent === 'Lead sheet').click();
                seen.reopened = await until(() => !document.querySelector('.ls-modal')?.closest('[hidden]') && title().includes('(no clock)'));
            } finally {
                window.fetch = realFetch;
            }

            // The same on the sample sheet (a song with no score), which
            // follows no video at all.
            window.fetch = async (url, init) => {
                const res = await realFetch(url, init);
                if (!String(url).endsWith('/api/score'))
                    return res;
                const data = await res.json();
                return new Response(JSON.stringify({...data, score: null}), {
                    status: res.status,
                    headers: {'Content-Type': 'application/json'},
                });
            };
            const bar2 = () => [...document.querySelectorAll('.ls-system-svg text')]
                .find(t => t.textContent?.trim().startsWith('2Click to play MIDI from bar 2'));
            try {
                seen.sample = await until(() => !document.querySelector('.ls-meta')?.textContent?.includes('480 notes') && Boolean(bar2()));
                bar2().dispatchEvent(new MouseEvent('click', {bubbles: true}));
                seen.sampleMarksWhilePlaying = await until(() => marks().bar && marks().playhead);
                playBtn.click();
                seen.sampleMarksAfterStop = await until(() => !Object.values(marks()).some(Boolean), 40) ? 'none' : JSON.stringify(marks());
            } finally {
                window.fetch = realFetch;
            }

            // The real score again, drawn as before, then nothing for a while,
            // so the window below sees only redraws nothing asked for.
            seen.restored = await until(() => document.querySelector('.ls-meta')?.textContent?.includes('480 notes')
                && !wrap.querySelector('.ls-paper-banner') && !title().includes('(no clock)'), 160);
            if (!seen.restored || !seen.firstMessage || !seen.nextMessage || !seen.thumbSnapped
                || !seen.noClock || !seen.marksWhilePlaying || seen.marksAfterStop !== 'none'
                || !seen.scrolledAway || !seen.scrolledBack || !seen.closedWithoutMarks || !seen.reopened
                || !seen.sample || !seen.sampleMarksWhilePlaying || seen.sampleMarksAfterStop !== 'none')
                return JSON.stringify(seen);
            await new Promise(r => setTimeout(r, 1500));
            let redraws = 0;
            const watch = new MutationObserver(() => redraws++);
            watch.observe(wrap, {childList: true});
            await new Promise(r => setTimeout(r, 3500));
            watch.disconnect();
            // The sheet's drawn width is the viewBox's third number.
            return JSON.stringify({...seen, redraws, width: Number(wrap.querySelector('.ls-system-svg')?.getAttribute('viewBox')?.split(' ')[2])});
        })()`,
    });
    const idle = JSON.parse(idleRes.value);
    if (!idle.firstMessage || !idle.nextMessage)
        throw new Error(`a running extraction's new progress message was not shown: ${idleRes.value}`);
    if (!idle.thumbSnapped)
        throw new Error(`a released "Bars per row" slider stayed off its rounded value: ${idleRes.value}`);
    if (!idle.noClock || !idle.marksWhilePlaying || idle.marksAfterStop !== 'none')
        throw new Error(`stopping Play MIDI with no video clock left the playhead or highlights on: ${idleRes.value}`);
    if (!idle.scrolledAway || !idle.scrolledBack)
        throw new Error(`MIDI started again in the same system did not scroll back to it: ${idleRes.value}`);
    if (!idle.closedWithoutMarks || !idle.reopened)
        throw new Error(`closing the sheet while MIDI played left marks behind, or it did not reopen: ${idleRes.value}`);
    if (!idle.sample || !idle.sampleMarksWhilePlaying || idle.sampleMarksAfterStop !== 'none')
        throw new Error(`stopping Play MIDI on the sample sheet left the playhead or highlights on: ${idleRes.value}`);
    if (!idle.restored)
        throw new Error(`the real score was not drawn again after the progress check: ${idleRes.value}`);
    if (idle.redraws !== 0)
        throw new Error(`the lead sheet was redrawn ${idle.redraws} times in 3.5 s with nothing changed`);
    await session.send('browsingContext.setViewport', {context, viewport: {width: 700, height: 880}});
    const {result: reflowRes} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            const width = () => Number(document.querySelector('.ls-systems-wrap .ls-system-svg')?.getAttribute('viewBox')?.split(' ')[2]);
            for (let i = 0; i < 40 && width() === ${idle.width}; i++)
                await new Promise(r => setTimeout(r, 50));
            return JSON.stringify({width: width()});
        })()`,
    });
    const reflow = JSON.parse(reflowRes.value);
    if (!(reflow.width < idle.width))
        throw new Error(`a narrower window did not reflow the lead sheet: ${idle.width} px before, ${reflow.width} px after`);
    console.log(`lead-sheet editor: new progress messages shown, released slider snaps, MIDI marks cleared on stop without a clock, on the sample and on close, restart scrolls back, not redrawn while nothing changes, a narrower window reflows it (${idle.width} -> ${reflow.width} px)`);

    // 8c. Slider drags and what polls may change under them. A ring-width
    // drag holds the ring count: another page cutting Triple to Double
    // mid-drag shows only once the pointer is let go (outside the slider),
    // so the drag edits ring 3, never ring 2; then thumb, fill and readout
    // show ring 2 before any input, and input without a pointer (keys) saves
    // ring 2. Cut to None mid-drag likewise. A drag also ends on a move with
    // no button down (its release went elsewhere); a right-button press holds
    // nothing; a second finger on a dragged slider neither holds nor
    // releases. "Held" is read as: a value set elsewhere does not show after
    // two polls of the page, and shows once let go.
    const {result: ringRes} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            const until = async test => {
                for (let i = 0; i < 80 && !(await test()); i++)
                    await new Promise(r => setTimeout(r, 50));
                return test();
            };
            const realFetch = window.fetch;
            let polls = 0;
            window.fetch = async (url, init) => {
                const answer = await realFetch(url, init);
                if (String(url) === '/api/settings' && init?.method === 'GET')
                    polls++;
                return answer;
            };
            const afterPolls = async n => {
                const from = polls;
                await until(() => polls >= from + n);
                // Let the last answer be absorbed and drawn.
                await new Promise(r => setTimeout(r, 50));
                return polls >= from + n;
            };
            const saved = async () => (await (await realFetch('/api/settings')).json()).values;
            const post = changes => realFetch('/api/settings', {
                method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({changes}),
            });
            const before = await saved();
            const chips = () => document.querySelectorAll('.ring-chip');
            const width = [...document.querySelectorAll('input[type="range"]')].find(i => i.getAttribute('aria-label') === 'Ring width');
            const cellOf = width.closest('.cell-slider');
            const label = () => cellOf.querySelector('.label').textContent;
            const readout = () => cellOf.querySelector('.value').textContent;
            const pointer = (type, target, init) => target.dispatchEvent(new PointerEvent(type, {bubbles: true, pointerId: 7, button: 0, buttons: type === 'pointerdown' ? 1 : 0, ...init}));
            const press = init => pointer('pointerdown', width, init);
            const letGoOutside = init => pointer('pointerup', document.body, init);
            const move = value => {
                width.value = value;
                width.dispatchEvent(new Event('input', {bubbles: true}));
            };
            // Ring width from a slider position, as the page computes it (0.02-0.35).
            const widthAt = pos => Number((0.02 + (pos / 1000) * 0.33).toFixed(4));
            const thumbAgrees = () => width.style.getPropertyValue('--pct') === ((Number(width.value) / 1000) * 100) + '%'
                && readout().startsWith(Math.round(widthAt(Number(width.value)) * 100) + '%');
            const seen = {};
            try {
                await post({'text-border': 'triple', 'text-border-2-width': 0.05, 'text-border-3-width': 0.3});
                // Pressed only once the page shows this: a setting changing under
                // a drag (as these would, arriving late) cancels it.
                seen.triple = await until(() => chips().length === 3
                    && chips()[1].textContent.includes('5%') && chips()[2].textContent.includes('30%'));

                chips()[2].click();
                const ring3Label = label();
                press();
                await post({'text-border': 'double'});
                seen.ringKeptWhileDragged = await afterPolls(2) && chips().length === 3 && label() === ring3Label;
                move('900');
                seen.dragEditsRing3 = await until(async () => (await saved())['text-border-3-width'] === widthAt(900));
                seen.ring2Untouched = (await saved())['text-border-2-width'] === 0.05;
                letGoOutside();
                seen.showsRing2 = await until(() => chips().length === 2 && label() !== ring3Label
                    && chips()[1].getAttribute('aria-pressed') === 'true');
                seen.thumbShowsRing2 = readout().startsWith('5%') && thumbAgrees();
                move('500');
                seen.keysSaveRing2 = await until(async () => (await saved())['text-border-2-width'] === widthAt(500));

                chips()[0].click();
                press();
                await post({'text-border': 'none'});
                seen.noneWaitsForLetGo = await afterPolls(2) && !cellOf.hidden;
                letGoOutside();
                seen.noneShown = await until(() => cellOf.hidden);
                await post({'text-border': 'single', 'text-border-1-width': 0.2});
                seen.single = await until(() => chips().length === 1 && readout().startsWith('20%'));

                press();
                pointer('pointermove', document.body);
                await post({'text-border-1-width': 0.15});
                seen.missedReleaseEnds = await until(() => readout().startsWith('15%') && thumbAgrees());

                press();
                window.dispatchEvent(new Event('blur'));
                await post({'text-border-1-width': 0.12});
                seen.blurEnds = await until(() => readout().startsWith('12%') && thumbAgrees());

                press({button: 2, buttons: 2});
                await post({'text-border-1-width': 0.1});
                seen.rightPressHoldsNothing = await until(() => readout().startsWith('10%'));

                // A second finger is ignored: its let-go does not release the
                // drag's hold, and once the first finger is let go nothing
                // stays held for the second.
                press();
                press({pointerId: 9});
                letGoOutside({pointerId: 9});
                await post({'text-border-1-width': 0.25});
                seen.secondFingerLeavesHold = await afterPolls(2) && readout().startsWith('10%');
                letGoOutside();
                seen.firstFingerReleases = await until(() => readout().startsWith('25%') && thumbAgrees());
                press();
                press({pointerId: 9});
                letGoOutside();
                await post({'text-border-1-width': 0.3});
                seen.secondFingerHoldsNothing = await until(() => readout().startsWith('30%'));
                letGoOutside({pointerId: 9});
            } finally {
                window.fetch = realFetch;
                await post({
                    'text-border': before['text-border'],
                    'text-border-1-width': before['text-border-1-width'],
                    'text-border-2-width': before['text-border-2-width'],
                    'text-border-3-width': before['text-border-3-width'],
                });
            }
            seen.restored = await until(async () => JSON.stringify(await saved()) === JSON.stringify(before));
            return JSON.stringify(seen);
        })()`,
    });
    const ring = JSON.parse(ringRes.value);
    if (Object.values(ring).some(v => v !== true))
        throw new Error(`a slider drag let polls change what it edits, or stayed held after it ended: ${ringRes.value}`);
    console.log('settings page: a ring-width drag keeps its ring until let go; drags end on release anywhere or a buttonless move; right presses and second fingers hold nothing');

    // 8d. Your voice: choosing a note sets the range (the other end moves to
    // stay a fifth away), Hear plays the note, and the song's sheet then says
    // once that the harmony part was kept within the range, counts melody
    // notes above it, records the song it said so for, says nothing once
    // another song has had the notice, and its "change" link comes back here.
    await session.send('browsingContext.setViewport', {context, viewport: {width: WINDOW.width, height: WINDOW.height}});
    const {result: voiceRes} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            const until = async (test, tries = 80) => {
                for (let i = 0; i < tries; i++) {
                    if (await test())
                        return true;
                    await new Promise(r => setTimeout(r, 50));
                }
                return false;
            };
            const saved = async () => (await (await fetch('/api/settings')).json()).values;
            const post = changes => fetch('/api/settings', {
                method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({changes}),
            });
            const choose = (select, midi) => {
                select.value = String(midi);
                select.dispatchEvent(new Event('change', {bubbles: true}));
            };
            const seen = {};
            const backdrop = document.querySelector('.ls-modal').closest('.modal-backdrop');
            const wasOpen = !backdrop.hidden;
            const closeButton = [...document.querySelectorAll('.ls-modal button')].find(b => b.textContent.startsWith('Close'));
            if (wasOpen)
                closeButton.click();
            const section = document.getElementById('voice');
            const [low, high] = section.querySelectorAll('select');
            const [hearLow] = [...section.querySelectorAll('button')].filter(b => b.textContent.includes('Hear'));
            const rangeSwitch = section.querySelector('[role="switch"]');
            seen.offAtFirst = rangeSwitch.getAttribute('aria-checked') === 'false';

            // From the default C3 (48), a highest note of E3 (52) moves the lowest to A2 (45).
            choose(high, 52);
            seen.otherEndMoves = await until(async () => {
                const v = await saved();
                return v['voice-range-set'] === true && v['voice-range-low'] === 45 && v['voice-range-high'] === 52;
            });
            seen.switchOn = await until(() => rangeSwitch.getAttribute('aria-checked') === 'true');
            choose(high, 67);
            choose(low, 55);
            seen.rangeSaved = await until(async () => {
                const v = await saved();
                return v['voice-range-low'] === 55 && v['voice-range-high'] === 67;
            });

            const proto = (window.AudioContext || window.webkitAudioContext).prototype;
            const origCreateOsc = proto.createOscillator;
            const freqs = [];
            const oscs = [];
            proto.createOscillator = function (...args) {
                const osc = origCreateOsc.apply(this, args);
                const origSet = osc.frequency.setValueAtTime.bind(osc.frequency);
                osc.frequency.setValueAtTime = (v, t) => {
                    freqs.push(v);
                    return origSet(v, t);
                };
                const origStop = osc.stop.bind(osc);
                osc.stops = 0;
                osc.stop = when => {
                    osc.stops += 1;
                    return origStop(when);
                };
                oscs.push(osc);
                return osc;
            };
            try {
                hearLow.click();
                seen.hearPlaysG3 = await until(() => freqs.some(f => Math.abs(f - 196.0) < 1));
                // Audit 254: a second Hear stops the first tone (its own end
                // was scheduled once; the replacement stops it again now).
                const first = oscs.slice();
                hearLow.click();
                seen.secondHearStopsFirst = first.length > 0 && first.every(osc => osc.stops === 2) && oscs.length === first.length * 2;
            } finally {
                proto.createOscillator = origCreateOsc;
            }
            // Audit 254: the notice is not part of the optional header, so it
            // shows (and is recorded) with the header off too.
            await post({'score-show-header': false});

            [...document.querySelectorAll('#topbar button')].find(b => b.textContent.trim() === 'Lead sheet').click();
            const notice = () => document.querySelector('.ls-paper-notice')?.textContent ?? '';
            seen.noticeShown = await until(() => notice().startsWith('Harmony kept within your range, G3 to G4'));
            seen.noticeShownWithoutHeader = await until(() => document.querySelector('.ls-paper-head').hidden
                && document.querySelector('.ls-paper-notice')?.getBoundingClientRect().height > 0);
            await post({'score-show-header': true});
            await until(() => !document.querySelector('.ls-paper-head').hidden);
            seen.notesAboveCounted = /\\d+ notes? above your range/u.test(document.querySelector('.ls-paper-meta')?.textContent ?? '');
            seen.songRecorded = await until(async () => (await saved())['voice-range-notice-harmony'] === '${SHEET_VIDEO_ID}');
            seen.staysForItsSong = notice() !== '';
            document.querySelector('.ls-paper-head').scrollIntoView({block: 'start'});
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            window.__rangeProbe = {seen, wasOpen};
            return JSON.stringify(seen);
        })()`,
    });
    if (Object.values(JSON.parse(voiceRes.value)).some(v => v !== true))
        throw new Error(`the Your voice section or its one-time sheet notice failed: ${voiceRes.value}`);
    await capture(OUT_RANGE_NOTICE);
    const {result: voiceRes2} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            const until = async (test, tries = 80) => {
                for (let i = 0; i < tries; i++) {
                    if (await test())
                        return true;
                    await new Promise(r => setTimeout(r, 50));
                }
                return false;
            };
            const saved = async () => (await (await fetch('/api/settings')).json()).values;
            const post = changes => fetch('/api/settings', {
                method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({changes}),
            });
            const {seen, wasOpen} = window.__rangeProbe;
            const backdrop = document.querySelector('.ls-modal').closest('.modal-backdrop');
            const closeButton = [...document.querySelectorAll('.ls-modal button')].find(b => b.textContent.startsWith('Close'));
            const section = document.getElementById('voice');
            const notice = () => document.querySelector('.ls-paper-notice')?.textContent ?? '';

            document.querySelector('.ls-paper-notice .link-button').click();
            seen.changeClosesSheet = await until(() => backdrop.hidden);
            seen.changeShowsSection = await until(() => Math.abs(section.getBoundingClientRect().top) < 160);

            await post({'voice-range-notice-harmony': 'otherSong12'});
            [...document.querySelectorAll('#topbar button')].find(b => b.textContent.trim() === 'Lead sheet').click();
            await until(() => document.querySelector('.ls-system-svg .ls-harmony-note'));
            seen.notShownAfterAnotherSong = await until(async () => (await saved())['voice-range-notice-harmony'] === 'otherSong12')
                && await until(() => notice() === '');

            // Audit 264: a refused write of the song's marker is tried once,
            // not again on every draw, and "try again" saves it.
            const pageFetch = window.fetch;
            const refusal = error => Promise.resolve(new Response(JSON.stringify({ok: false, error}),
                {status: 500, headers: {'Content-Type': 'application/json'}}));
            let refusing = true;
            let outage = false;
            let readsDown = false;
            let markerWrites = 0;
            window.fetch = (url, opts) => {
                const settings = String(url) === '/api/settings';
                if (settings && opts?.method === 'POST' && String(opts.body).includes('voice-range-notice-harmony')) {
                    markerWrites++;
                    if (refusing) {
                        readsDown = outage;
                        return refusal('probe refused the write');
                    }
                }
                if (settings && (opts?.method ?? 'GET') === 'GET' && readsDown)
                    return refusal('probe refused the read');
                return pageFetch(url, opts);
            };
            const savedDirect = async () => (await (await pageFetch('/api/settings')).json()).values;
            try {
                await pageFetch('/api/settings', {method: 'POST', headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({changes: {'voice-range-notice-harmony': ''}})});
                const retry = () => [...document.querySelectorAll('.ls-paper-notice .link-button')].find(b => b.textContent === 'try again');
                seen.refusedWriteOffersRetry = await until(() => retry() && notice().includes('not saved'));
                await new Promise(r => setTimeout(r, 1500));
                seen.refusedWriteTriedOnce = markerWrites === 1 || 'wrote ' + markerWrites + ' times';
                refusing = false;
                retry().click();
                seen.retrySaves = await until(async () => (await saved())['voice-range-notice-harmony'] === '${SHEET_VIDEO_ID}')
                    && await until(() => !retry() && notice().startsWith('Harmony kept within your range'));
                const dismiss = [...document.querySelectorAll('#banner button')].find(b => b.textContent === 'Dismiss');
                seen.refusalInBanner = Boolean(dismiss) && document.getElementById('banner').textContent.includes('probe refused the write');
                if (dismiss)
                    dismiss.click();

                // Audit 269: the save refused and every read after it too
                // (the service down), so the page keeps the marker it wrote:
                // "try again" still shows, and the save was tried once.
                markerWrites = 0;
                refusing = true;
                outage = true;
                await pageFetch('/api/settings', {method: 'POST', headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({changes: {'voice-range-notice-harmony': ''}})});
                seen.outageOffersRetry = await until(() => readsDown && retry() && notice().includes('not saved'));
                await new Promise(r => setTimeout(r, 1500));
                seen.outageTriedOnce = markerWrites === 1 || 'wrote ' + markerWrites + ' times';
                refusing = false;
                outage = false;
                readsDown = false;
                if (seen.outageOffersRetry)
                    retry().click();
                seen.outageRetrySaves = await until(async () => (await savedDirect())['voice-range-notice-harmony'] === '${SHEET_VIDEO_ID}')
                    && await until(() => !retry() && notice().startsWith('Harmony kept within your range'));
                const dismissAgain = [...document.querySelectorAll('#banner button')].find(b => b.textContent === 'Dismiss');
                if (dismissAgain)
                    dismissAgain.click();
            } finally {
                window.fetch = pageFetch;
            }

            await post({'voice-range-set': false, 'voice-range-low': 48, 'voice-range-high': 67, 'voice-range-notice-harmony': ''});
            seen.restored = await until(async () => (await saved())['voice-range-set'] === false);
            if (!wasOpen)
                closeButton.click();
            return JSON.stringify(seen);
        })()`,
    });
    const rangeSteps = JSON.parse(voiceRes2.value);
    if (Object.values(rangeSteps).some(v => v !== true))
        throw new Error(`the Your voice section or its one-time sheet notice failed: ${voiceRes2.value}`);
    console.log('settings page: Your voice sets the range from its note lists (other end kept a fifth away), Hear plays the note, and the sheet says once that the harmony part was kept within it, counts notes above it and links back; a refused save of that is tried once and offers "try again", also when the read after it fails');

    // 9. Accessibility & responsive layout checks (Audit #151/#153): all 11 switches
    // use aria-checked with real names, timing buttons explain direction visibly,
    // audition toolbar wraps on mobile, and visible pitch & offset steppers do not clip at 1000 px.
    await session.send('browsingContext.setViewport', {context, viewport: {width: 420, height: 880}});
    await sleep(150);
    const {result: mobileModalRes} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: false,
        expression: `(() => {
            const modal = document.querySelector('.ls-modal');
            const mRect = modal.getBoundingClientRect();
            const overflow = [...document.querySelectorAll('.ls-toolbar .ls-tool-group button')].filter(b => !b.hidden && b.getBoundingClientRect().right > mRect.right + 1).length;
            const modalCheckChips = ['Main voice', '2nd voice', 'Show 2nd voice', 'Chords', 'Click']
                .every(t => [...document.querySelectorAll('.ls-toolbar button')].find(b => b.textContent === t)?.classList.contains('check-chip'));
            return JSON.stringify({overflow, modalCheckChips});
        })()`,
    });
    const mobileModal = JSON.parse(mobileModalRes.value);
    if (mobileModal.overflow !== 0 || !mobileModal.modalCheckChips)
        throw new Error(`lead-sheet modal toolbar overflowed on mobile or lacked check-chip styling: ${mobileModalRes.value}`);

    await session.send('browsingContext.setViewport', {context, viewport: {width: 1000, height: 880}});
    await sleep(150);
    const {result: a11yRes} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            const closeBtn = [...document.querySelectorAll('.ls-modal .modal-head button')].find(b => b.textContent.includes('Close'))
                ?? (() => { throw new Error('the lead-sheet header has no "Close" button'); })();
            closeBtn.click();
            // Switch Pitch -> Notes to Fixed so Highest and Lowest steppers are visible and actually measured.
            const notesCell = [...document.querySelectorAll('#pitch .cell')].find(c => c.querySelector('.label')?.textContent === 'Notes');
            const fixedBtn = [...(notesCell?.querySelectorAll('button') ?? [])].find(b => b.textContent === 'Fixed');
            const followBtn = [...(notesCell?.querySelectorAll('button') ?? [])].find(b => b.textContent === 'Follow voice');
            fixedBtn.click();
            for (let i = 0; i < 40; i++) {
                const visible = [...document.querySelectorAll('.cell-stepper .stepper-group')].filter(g => g.getBoundingClientRect().width > 0).length;
                if (visible >= 2) break;
                await new Promise(r => setTimeout(r, 50));
            }
            const switches = [...document.querySelectorAll('[role="switch"]')];
            const badSwitches = switches.filter(sw => {
                const hasChecked = sw.getAttribute('aria-checked') === 'true' || sw.getAttribute('aria-checked') === 'false';
                const hasPressed = sw.hasAttribute('aria-pressed');
                const label = (sw.getAttribute('aria-label') || sw.querySelector('.switch-label')?.textContent || '').trim();
                const stateHidden = sw.querySelector('.switch-state')?.getAttribute('aria-hidden') === 'true';
                return !hasChecked || hasPressed || !label || label === 'On' || label === 'Off' || !stateHidden;
            }).length;
            const offsetBtns = [...document.querySelectorAll('#song .deck-offset-row button')].map(b => b.textContent);
            const hasTimingLabels = offsetBtns.some(t => t.includes('Too fast')) && offsetBtns.some(t => t.includes('Too slow'));
            const openEditorModal = [...document.querySelectorAll('#score button')].find(b => b.textContent.includes('Open editor'))?.classList.contains('btn-modal');
            const cellSteppers = [...document.querySelectorAll('.cell-stepper .stepper-group')];
            const visibleCellSteppers = cellSteppers.filter(g => g.getBoundingClientRect().width > 0).length;
            const allSteppers = [...document.querySelectorAll('.stepper-group')];
            const visibleSteppers = allSteppers.filter(g => g.getBoundingClientRect().width > 0);
            const clippedSteppers = visibleSteppers.filter(g => {
                const gr = g.getBoundingClientRect();
                const host = g.closest('.cell, .deck-offset-row') || g.parentElement;
                const hr = host.getBoundingClientRect();
                return g.scrollWidth > g.clientWidth + 1
                    || gr.right > hr.right + 1
                    || [...g.querySelectorAll('button')].some(b => {
                        const br = b.getBoundingClientRect();
                        return br.right > gr.right + 1 || br.right > hr.right + 1;
                    });
            }).length;
            followBtn.click();
            return JSON.stringify({
                switchCount: switches.length,
                badSwitches,
                hasTimingLabels,
                openEditorModal,
                cellStepperCount: cellSteppers.length,
                visibleCellSteppers,
                visibleStepperCount: visibleSteppers.length,
                clippedSteppers,
            });
        })()`,
    });
    const a11y = JSON.parse(a11yRes.value);
    if (a11y.switchCount !== 11 || a11y.badSwitches !== 0 || !a11y.hasTimingLabels || !a11y.openEditorModal
        || a11y.cellStepperCount !== 2 || a11y.visibleCellSteppers !== 2
        || a11y.visibleStepperCount < 3 || a11y.clippedSteppers !== 0)
        throw new Error(`settings page accessibility or narrow-layout checks failed: ${a11yRes.value}`);
    console.log(`settings page: all ${a11y.switchCount} switches valid, visible timing labels, ${a11y.visibleStepperCount} visible steppers unclipped at 1000 px, modal toolbar wraps at 420 px`);

    // 10. A ring chosen on this page mid-drag (a second finger on a ring
    // chip, or on fewer rings) cancels the drag: the rest of it writes
    // nothing and the thumb stays on the ring shown. Then real arrow keys
    // (WebDriver input actions) edit the ring shown from its own width.
    const ringEval = async expression => (await session.send('script.evaluate', {target: {context}, awaitPromise: true, expression})).result.value;
    await ringEval(`(() => {
        // Step 4 left the Full lyrics modal open over the page (step 9
        // closed the lead sheet); a modal keeps focus to itself.
        const lyricsClose = [...document.querySelectorAll('.lyrics-modal .modal-head button')].find(b => b.textContent.includes('Close'));
        if (!lyricsClose)
            throw new Error('the Full lyrics modal has no Close button');
        lyricsClose.click();
        const width = [...document.querySelectorAll('input[type="range"]')].find(i => i.getAttribute('aria-label') === 'Ring width');
        const realFetch = window.fetch;
        const probe = {realFetch, posts: 0, polls: 0, width, cellOf: width.closest('.cell-slider'),
            writes: [], writesDone: 0, commands: 0, gate: null, slowGet: null, failNext: ''};
        const WRITE_PATHS = ['/api/settings', '/api/settings/reset', '/api/pitch/fit'];
        const opened = () => {
            let open;
            const promise = new Promise(resolve => { open = resolve; });
            return {promise, open};
        };
        // Settings writes wait here until opened, so the next ones queue in the page.
        probe.gatePosts = () => {
            const {promise, open} = opened();
            probe.gate = {waiting: 0, promise, open: () => { probe.gate = null; open(); }};
            return probe.gate;
        };
        // The next settings poll is asked now and answered when released.
        probe.slowNextGet = () => {
            const {promise, open} = opened();
            probe.slowGet = {state: 'armed', promise, release: open};
            return probe.slowGet;
        };
        window.fetch = async (url, init) => {
            const path = String(url);
            const settings = path === '/api/settings';
            const write = WRITE_PATHS.includes(path) && init?.method === 'POST';
            if (write) {
                probe.writes.push(path);
                if (settings)
                    probe.posts++;
            }
            if (settings && init?.method === 'POST' && probe.gate) {
                const gate = probe.gate;
                gate.waiting++;
                await gate.promise;
            }
            if (write && probe.failNext === path) {
                probe.failNext = '';
                probe.writesDone++;
                return new Response(JSON.stringify({error: 'probe refused'}), {status: 500, headers: {'Content-Type': 'application/json'}});
            }
            const slow = settings && init?.method === 'GET' && probe.slowGet?.state === 'armed' ? probe.slowGet : null;
            if (slow)
                slow.state = 'asked';
            const answer = await realFetch(url, init);
            if (slow) {
                // The answer is in hand (its values read) before the probe lets
                // the page write, so it is certainly older than the write.
                slow.values = (await answer.clone().json()).values;
                slow.state = 'captured';
                await slow.promise;
                slow.state = 'answered';
            }
            if (write)
                probe.writesDone++;
            if (settings && init?.method === 'GET')
                probe.polls++;
            if (path === '/api/command' && answer.ok) {
                // Counted when the page has read the answer: its handling of it
                // runs in the microtasks right after, before the probe looks again.
                const read = answer.json.bind(answer);
                answer.json = async () => {
                    const body = await read();
                    probe.commands++;
                    return body;
                };
            }
            return answer;
        };
        probe.until = async test => {
            for (let i = 0; i < 80 && !(await test()); i++)
                await new Promise(r => setTimeout(r, 50));
            return test();
        };
        probe.afterPolls = async n => {
            const from = probe.polls;
            if (!(await probe.until(() => probe.polls >= from + n)))
                throw new Error('the page did not poll its settings ' + n + ' times in 4 s');
            await new Promise(r => setTimeout(r, 50));
        };
        probe.saved = async () => (await (await realFetch('/api/settings')).json()).values;
        probe.post = changes => realFetch('/api/settings', {
            method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({changes}),
        });
        probe.chips = () => document.querySelectorAll('.ring-chip');
        probe.readout = () => probe.cellOf.querySelector('.value').textContent;
        probe.pointer = (type, target) => target.dispatchEvent(new PointerEvent(type, {bubbles: true, pointerId: 7, button: 0, buttons: type === 'pointerdown' ? 1 : 0}));
        probe.move = value => {
            width.value = value;
            width.dispatchEvent(new Event('input', {bubbles: true}));
        };
        probe.widthAt = pos => Number((0.02 + (pos / 1000) * 0.33).toFixed(4));
        probe.thumbAgrees = () => width.style.getPropertyValue('--pct') === ((Number(width.value) / 1000) * 100) + '%'
            && probe.readout().startsWith(Math.round(probe.widthAt(Number(width.value)) * 100) + '%');
        window.__probeRing = probe;
        return true;
    })()`);
    const ringBefore = JSON.parse(await ringEval(`(async () => JSON.stringify(await window.__probeRing.saved()))()`));
    const ringSeen = {};
    try {
        Object.assign(ringSeen, JSON.parse(await ringEval(`(async () => {
            const p = window.__probeRing;
            const seen = {};
            await p.post({'text-border': 'triple', 'text-border-2-width': 0.05, 'text-border-3-width': 0.3});
            seen.triple = await p.until(() => p.chips().length === 3 && p.chips()[2].textContent.includes('30%'));
            p.chips()[2].click();
            p.pointer('pointerdown', p.width);
            p.chips()[1].click();
            p.posts = 0;
            p.move('900');
            await p.afterPolls(2);
            const values = await p.saved();
            seen.chipCancelsDrag = p.posts === 0 && values['text-border-2-width'] === 0.05 && values['text-border-3-width'] === 0.3;
            seen.thumbOnRing2 = p.readout().startsWith('5%') && p.thumbAgrees();
            p.pointer('pointerup', document.body);
            seen.pos = Number(p.width.value);
            const drawer = p.width.closest('details');
            if (drawer)
                drawer.open = true;
            p.width.scrollIntoView({block: 'center'});
            p.width.focus();
            seen.focused = document.activeElement === p.width;
            return JSON.stringify(seen);
        })()`)));
        const arrows = [];
        for (let i = 0; i < 20; i++)
            arrows.push({type: 'keyDown', value: ''}, {type: 'keyUp', value: ''});
        await session.send('input.performActions', {context, actions: [{type: 'key', id: 'probe-keys', actions: arrows}]});
        Object.assign(ringSeen, JSON.parse(await ringEval(`(async () => {
            const p = window.__probeRing;
            const seen = {};
            const want = p.widthAt(${ringSeen.pos} + 20);
            seen.keysEditRing2 = await p.until(async () => (await p.saved())['text-border-2-width'] === want);
            seen.ring3Kept = (await p.saved())['text-border-3-width'] === 0.3;

            p.chips()[2].click();
            p.pointer('pointerdown', p.width);
            const borderCell = [...document.querySelectorAll('.cell')].find(c => c.querySelector('.label')?.textContent === 'Border');
            [...borderCell.querySelectorAll('button')].find(b => b.textContent === 'Double').click();
            seen.double = await p.until(() => p.chips().length === 2);
            await p.until(() => p.posts > 0);
            await new Promise(r => setTimeout(r, 300));
            p.posts = 0;
            p.move('950');
            await p.afterPolls(2);
            const values = await p.saved();
            seen.fewerRingsCancelsDrag = p.posts === 0 && values['text-border-2-width'] === want && values['text-border-3-width'] === 0.3;
            seen.thumbOnRing2Again = p.thumbAgrees();
            p.pointer('pointerup', document.body);

            // The same ring index under another border: Glow's ring 2 is the Halo.
            const choose = async name => {
                const before = p.posts;
                [...borderCell.querySelectorAll('button')].find(b => b.textContent === name).click();
                await p.until(() => p.posts > before);
                await new Promise(r => setTimeout(r, 300));
            };
            p.chips()[1].click();
            p.pointer('pointerdown', p.width);
            await choose('Glow');
            seen.glow = p.chips()[1]?.textContent.includes('Halo') && p.chips()[1].getAttribute('aria-pressed') === 'true';
            p.posts = 0;
            p.move('950');
            await p.afterPolls(2);
            seen.glowCancelsDrag = p.posts === 0 && (await p.saved())['text-border-2-width'] === want;
            seen.thumbOnHalo = p.thumbAgrees();
            p.pointer('pointerup', document.body);

            p.pointer('pointerdown', p.width);
            await choose('None');
            seen.noneHides = p.cellOf.hidden;
            p.posts = 0;
            p.move('950');
            await p.afterPolls(2);
            seen.noneCancelsDrag = p.posts === 0 && (await p.saved())['text-border-2-width'] === want;
            p.pointer('pointerup', document.body);

            // Auto and Reset rings pressed mid-drag cancel it; Reset's answer
            // would otherwise skip the held width and the drag write over it.
            const customRing2 = async () => {
                await p.post({'text-border': 'triple', 'text-border-2-width': 0.2});
                await p.until(() => p.chips().length === 3 && p.chips()[1].textContent.includes('20%'));
                p.chips()[1].click();
                p.pointer('pointerdown', p.width);
            };
            await customRing2();
            const before = p.posts;
            [...p.cellOf.querySelectorAll('button')].find(b => b.textContent === 'Auto').click();
            await p.until(() => p.posts > before);
            await new Promise(r => setTimeout(r, 300));
            p.posts = 0;
            p.move('950');
            await p.afterPolls(2);
            seen.autoCancelsDrag = p.posts === 0 && (await p.saved())['text-border-2-width'] === 0;
            seen.thumbOnAuto = p.thumbAgrees();
            p.pointer('pointerup', document.body);

            await customRing2();
            [...document.querySelectorAll('button')].find(b => b.textContent === 'Reset rings').click();
            seen.resetSaved = await p.until(async () => (await p.saved())['text-border-2-width'] === 0);
            p.posts = 0;
            p.move('950');
            await p.afterPolls(2);
            seen.resetCancelsDrag = p.posts === 0 && (await p.saved())['text-border-2-width'] === 0;
            seen.thumbOnReset = p.thumbAgrees() && !p.chips()[1].textContent.includes('20%');
            p.pointer('pointerup', document.body);
            return JSON.stringify(seen);
        })()`)));
        // The page's writes, with gates rather than delays. (a) A reset made
        // while a write is out and another waits: one request at a time, and
        // the reset wins. (b) A poll asked before a write and answered after
        // it neither puts the old value back nor ends a drag on another
        // slider. (c) A Reset that changes nothing still ends a drag on its
        // keys. (d) A failed reset: the page shows the service's value again,
        // and the failure stays up after a later write succeeds, until
        // dismissed. (e) Fit waits in the same queue behind a write.
        // Each part is its own page script, so a failing run reports its
        // checks instead of running past the 30 s answer limit.
        const racePrelude = `
            const p = window.__probeRing;
            const seen = {};
            const thicker = document.querySelector('button[aria-label="Thicker ring"]');
            const resetRings = [...document.querySelectorAll('button')].find(b => b.textContent === 'Reset rings');
            const banner = document.getElementById('banner');
            const ring2 = async () => (await p.saved())['text-border-2-width'];
            // Idle: every write answered, and the page polling again (it polls only with nothing to send).
            const settled = async () => {
                const ok = await p.until(() => p.writesDone === p.writes.length);
                await p.afterPolls(2);
                return ok;
            };
            const custom = async () => {
                await p.post({'text-border': 'triple', 'text-border-2-width': 0.2});
                return p.until(() => p.chips().length === 3 && p.chips()[1].textContent.includes('20%'));
            };

            // A missing Dismiss (the banner already gone) is a failed check, not a skipped one.
            const dismiss = () => {
                const button = [...banner.querySelectorAll('button')].find(b => b.textContent === 'Dismiss');
                if (button)
                    button.click();
                return Boolean(button) && banner.hidden;
            };
`;
        Object.assign(ringSeen, JSON.parse(await ringEval(`(async () => {
            ${racePrelude}
            seen.raceSetup = await custom();
            p.chips()[1].click();
            const gate = p.gatePosts();
            let out = p.writes.length;
            thicker.click();
            seen.firstWriteHeld = await p.until(() => gate.waiting === 1);
            thicker.click();
            resetRings.click();
            // Nothing else may go out while a write is held (the page does not
            // poll then either), so this is a window, not a signal.
            await new Promise(r => setTimeout(r, 300));
            seen.oneRequestAtATime = p.writes.length === out + 1;
            gate.open();
            seen.queueDrained = await settled();
            seen.resetWinsOverQueuedWrite = await ring2() === 0;

            seen.lateSetup = await custom();
            const slow = p.slowNextGet();
            seen.oldAnswerCaptured = await p.until(() => slow.state === 'captured') && slow.values['text-border-2-width'] === 0.2;
            const done = p.writesDone;
            thicker.click();
            seen.writeDone = await p.until(() => p.writesDone > done);
            seen.writeSaved = await ring2() === 0.21;
            const size = [...document.querySelectorAll('input[type="range"]')].find(i => i.getAttribute('aria-label') === 'Size');
            size.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, pointerId: 7, button: 0, buttons: 1}));
            slow.release();
            seen.pollAnswered = await p.until(() => slow.state === 'answered');
            await p.afterPolls(1);
            seen.oldAnswerDropped = p.chips()[1].textContent.includes('21%');
            p.posts = 0;
            size.value = String(Number(size.value) + 40);
            size.dispatchEvent(new Event('input', {bubbles: true}));
            seen.dragOnOtherSliderLives = await p.until(() => p.posts > 0);
            document.body.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, pointerId: 7, button: 0}));

            return JSON.stringify(seen);
        })()`)));
        Object.assign(ringSeen, JSON.parse(await ringEval(`(async () => {
            ${racePrelude}
            resetRings.click();
            seen.atDefaults = await settled() && await ring2() === 0;
            p.chips()[1].click();
            p.pointer('pointerdown', p.width);
            resetRings.click();
            seen.equalResetSettled = await settled();
            p.posts = 0;
            p.move('950');
            await p.afterPolls(2);
            seen.equalResetEndsDrag = p.posts === 0 && await ring2() === 0;
            p.pointer('pointerup', document.body);

            seen.failSetup = await custom();
            p.failNext = '/api/settings/reset';
            resetRings.click();
            seen.failureShown = await p.until(() => !banner.hidden && banner.textContent.includes('Not reset') && banner.textContent.includes('probe refused'));
            seen.serviceValueBack = await p.until(() => p.chips()[1].textContent.includes('20%'));
            thicker.click();
            seen.writeAfterFailure = await p.until(async () => await ring2() === 0.21);
            // The page has handled that write's answer once it polls again.
            seen.writeHandled = await settled();
            const tooFast = [...document.querySelectorAll('button')].find(b => b.textContent.startsWith('Too fast'));
            const tooSlow = [...document.querySelectorAll('button')].find(b => b.textContent.startsWith('Too slow'));
            const commandsBefore = p.commands;
            tooFast.click();
            seen.commandAnswered = await p.until(() => p.commands > commandsBefore) && await settled();
            tooSlow.click();
            seen.commandUndone = await p.until(() => p.commands > commandsBefore + 1) && await settled();
            seen.failureStays = !banner.hidden && banner.textContent.includes('Not reset');
            seen.dismissed = dismiss();

            return JSON.stringify(seen);
        })()`)));
        Object.assign(ringSeen, JSON.parse(await ringEval(`(async () => {
            ${racePrelude}
            // A drag's own write refused: the drag ends and the page shows the
            // service's value while the pointer is still down.
            seen.refusedDragSetup = await custom();
            p.chips()[1].click();
            p.pointer('pointerdown', p.width);
            p.failNext = '/api/settings';
            p.move('900');
            seen.refusedDragBanner = await p.until(() => !banner.hidden && banner.textContent.includes('Not saved'));
            seen.refusedDragShowsService = await p.until(() => p.chips()[1].textContent.includes('20%') && p.thumbAgrees());
            await p.afterPolls(1);
            p.posts = 0;
            p.move('950');
            await p.afterPolls(2);
            seen.refusedDragEnded = p.posts === 0 && await ring2() === 0.2;
            p.pointer('pointerup', document.body);
            seen.refusedDismissed = dismiss();

            // A drag begun while the page re-reads after a refused write: the
            // service's value still lands, and ends that drag.
            seen.secondDragSetup = await custom();
            p.chips()[1].click();
            p.pointer('pointerdown', p.width);
            p.failNext = '/api/settings';
            const recovery = p.slowNextGet();
            p.move('900');
            seen.recoveryReadHeld = await p.until(() => recovery.state === 'captured')
                && recovery.values['text-border-2-width'] === 0.2;
            p.pointer('pointerup', document.body);
            p.pointer('pointerdown', p.width);
            recovery.release();
            seen.serviceValueLandsUnderNewDrag = await p.until(() => p.chips()[1].textContent.includes('20%') && p.thumbAgrees());
            p.posts = 0;
            p.move('950');
            await p.afterPolls(2);
            seen.newDragEnded = p.posts === 0 && await ring2() === 0.2;
            p.pointer('pointerup', document.body);
            seen.secondRefusedDismissed = dismiss();

            // An older write refused after a newer drag queued its own write to
            // the same key: the newer write supersedes it, and the drag goes on.
            seen.supersedeSetup = await custom();
            p.chips()[1].click();
            const held = p.gatePosts();
            p.failNext = '/api/settings';
            thicker.click();
            seen.olderWriteHeld = await p.until(() => held.waiting === 1);
            p.pointer('pointerdown', p.width);
            p.move('900');
            held.open();
            seen.olderRefused = await p.until(() => !banner.hidden && banner.textContent.includes('Not saved'));
            seen.newerWriteSaved = await p.until(async () => await ring2() === p.widthAt(900));
            p.move('950');
            seen.dragGoesOn = await p.until(async () => await ring2() === p.widthAt(950));
            p.pointer('pointerup', document.body);
            seen.supersedeDismissed = dismiss();

            const fit = [...document.querySelectorAll('button')].find(b => b.textContent === 'Fit to last 30 s');
            const gate2 = p.gatePosts();
            const out = p.writes.length;
            thicker.click();
            seen.writeHeldBeforeFit = await p.until(() => gate2.waiting === 1);
            fit.click();
            await new Promise(r => setTimeout(r, 300));
            seen.fitWaitsInQueue = p.writes.length === out + 1;
            gate2.open();
            seen.fitAfterWrite = await p.until(() => p.writes.length === out + 2 && p.writes[out + 1] === '/api/pitch/fit');
            seen.fitFailureShown = await p.until(() => !banner.hidden && banner.textContent.includes('Not fitted'));
            seen.fitDismissed = dismiss();
            seen.fitSettled = await settled();
            return JSON.stringify(seen);
        })()`)));
    } finally {
        await session.send('input.releaseActions', {context});
        await ringEval(`(async () => {
            const p = window.__probeRing;
            window.fetch = p.realFetch;
            await p.post(${JSON.stringify({
                'text-border': ringBefore['text-border'],
                'text-border-2-width': ringBefore['text-border-2-width'],
                'text-border-3-width': ringBefore['text-border-3-width'],
                'font-size': ringBefore['font-size'],
                'pitch-range': ringBefore['pitch-range'],
                'pitch-range-bottom': ringBefore['pitch-range-bottom'],
                'pitch-range-top': ringBefore['pitch-range-top'],
            })});
            return true;
        })()`);
    }
    delete ringSeen.pos;
    if (Object.values(ringSeen).some(v => v !== true))
        throw new Error(`a ring or border chosen on this page mid-drag did not cancel the drag, or arrow keys did not edit the ring shown: ${JSON.stringify(ringSeen)}`);
    console.log('settings page: a ring chip, Double, Glow, None, Auto or Reset rings chosen on this page mid-drag cancels the drag; real arrow keys then edit the ring shown; one write at a time, in order: a reset wins over a queued write, Fit waits behind a write; a poll answered after a write is dropped; a Reset that changes nothing ends a drag; a failed reset shows the service value and stays up, through a later write and a command, until dismissed; a refused drag write ends the drag, a drag begun during the re-read still gets the service value, and an older refused write does not end a drag whose newer write supersedes it');

    // 11. Screen-map drags with a real mouse (WebDriver input actions, so
    // pointer capture is real), on the score box placed where nothing else
    // is. The score box shares "score-bars-per-system" with the Bars per row
    // slider, so a value set elsewhere showing on that slider means the
    // map's hold is gone. (a) Another pointer's up does not end the drag;
    // after the canvas loses capture (released by script, standing in for
    // the browser taking it) a release outside the map ends it: later moves
    // only hover, and the hold is gone. (b) The score box turned off
    // elsewhere mid-drag ends the drag: the rest of it writes nothing, and
    // the hold is gone before the button comes up.
    const mapEval = async expression => (await session.send('script.evaluate', {target: {context}, awaitPromise: true, expression})).result.value;
    const mapBefore = JSON.parse(await mapEval(`(async () => {
        const values = (await (await fetch('/api/settings')).json()).values;
        return JSON.stringify(Object.fromEntries(['score-enabled', 'score-box', 'score-bars-per-system',
            'pitch-enabled', 'pitch-dock', 'pitch-box', 'pitch-docked-height', 'font-size', 'box'].map(key => [key, values[key]])));
    })()`));
    const mapAt = JSON.parse(await mapEval(`(async () => {
        [...document.querySelectorAll('#stage .stage-bar button')].find(b => b.textContent.trim() === 'Screen map').click();
        window.scrollTo(0, 0);
        const canvas = document.querySelector('canvas[aria-label="Interactive screen placement map"]');
        const pageFetch = window.fetch;
        const probe = {pageFetch, realFetch: pageFetch.bind(window), posts: 0, polls: 0, canvas};
        window.fetch = async (url, init) => {
            if (String(url) === '/api/settings' && init?.method === 'POST')
                probe.posts++;
            const answer = await probe.realFetch(url, init);
            if (String(url) === '/api/settings' && init?.method === 'GET')
                probe.polls++;
            return answer;
        };
        probe.until = async test => {
            for (let i = 0; i < 80 && !(await test()); i++)
                await new Promise(r => setTimeout(r, 50));
            return test();
        };
        probe.afterPolls = async n => {
            const from = probe.polls;
            if (!(await probe.until(() => probe.polls >= from + n)))
                throw new Error('the page did not poll its settings ' + n + ' times in 4 s');
            await new Promise(r => setTimeout(r, 50));
        };
        probe.saved = async () => (await (await probe.realFetch('/api/settings')).json()).values;
        probe.post = changes => probe.realFetch('/api/settings', {
            method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({changes}),
        });
        const bars = [...document.querySelectorAll('input[type="range"]')].find(i => i.getAttribute('aria-label') === 'Bars per row');
        probe.barsShown = () => bars.closest('.cell-slider').querySelector('.value').textContent;
        // Where the score box's middle is on screen, from its saved place.
        probe.middleOf = async () => {
            const box = (await probe.saved())['score-box'];
            const rect = canvas.getBoundingClientRect();
            return {x: Math.round(rect.left + box.cx * rect.width), y: Math.round(rect.top + box.cy * rect.height)};
        };
        canvas.addEventListener('pointerdown', e => { probe.pointerId = e.pointerId; }, {capture: true});
        window.__probeMap = probe;
        await probe.post({'score-enabled': true, 'score-box': {cx: 0.22, cy: 0.25, width: 0.3, height: 0.3}, 'score-bars-per-system': 4});
        await probe.until(() => probe.barsShown() === '4 bars');
        const at = await probe.middleOf();
        const rect = canvas.getBoundingClientRect();
        const found = await probe.until(() => {
            canvas.dispatchEvent(new PointerEvent('pointermove', {bubbles: true, clientX: at.x, clientY: at.y}));
            return canvas.style.cursor === 'move';
        });
        if (!found || document.elementFromPoint(at.x, at.y) !== canvas)
            return JSON.stringify({error: 'the score box placed on the screen map is not where a real pointer reaches it', at});
        return JSON.stringify({...at, outsideX: Math.round(rect.right + 40), outsideY: Math.round(rect.bottom + 40),
            stage: Math.round(rect.width) + 'x' + Math.round(rect.height)});
    })()`));
    if (mapAt.error)
        throw new Error(`screen map probe: ${mapAt.error} ${JSON.stringify(mapAt.at)}`);
    const mouse = actions => session.send('input.performActions', {
        context,
        actions: [{type: 'pointer', id: 'probe-mouse', parameters: {pointerType: 'mouse'}, actions}],
    });
    const writesSince = `(async () => {
        const p = window.__probeMap;
        await p.afterPolls(2);
        const posts = p.posts;
        p.posts = 0;
        return posts;
    })()`;
    const scoreBox = `(async () => JSON.stringify((await window.__probeMap.saved())['score-box']))()`;
    const barsShowElsewhere = n => `(async () => {
        const p = window.__probeMap;
        await p.post({'score-bars-per-system': ${n}});
        return p.until(() => p.barsShown() === '${n} bars');
    })()`;
    const mapSeen = {};
    try {
        await mapEval(`(() => { window.__probeMap.posts = 0; return true; })()`);
        await mouse([
            {type: 'pointerMove', x: mapAt.x, y: mapAt.y},
            {type: 'pointerDown', button: 0},
            {type: 'pointerMove', x: mapAt.x + 15, y: mapAt.y + 10, duration: 50},
        ]);
        const boxPlaced = await mapEval(scoreBox);
        mapSeen.dragWrites = await mapEval(writesSince) > 0;
        await mapEval(`(() => {
            const {canvas} = window.__probeMap;
            canvas.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, pointerId: 99, button: 0, clientX: ${mapAt.x}, clientY: ${mapAt.y}}));
            return true;
        })()`);
        await mouse([{type: 'pointerMove', x: mapAt.x + 30, y: mapAt.y + 20, duration: 50}]);
        mapSeen.otherPointerUpIgnored = await mapEval(writesSince) > 0 && await mapEval(scoreBox) !== boxPlaced;
        mapSeen.captureReleased = await mapEval(`(() => {
            const {canvas, pointerId} = window.__probeMap;
            if (pointerId === undefined || !canvas.hasPointerCapture(pointerId))
                return false;
            canvas.releasePointerCapture(pointerId);
            return true;
        })()`);
        await mouse([
            {type: 'pointerMove', x: mapAt.outsideX, y: mapAt.outsideY, duration: 50},
            {type: 'pointerUp', button: 0},
            {type: 'pointerMove', x: mapAt.x, y: mapAt.y, duration: 50},
            {type: 'pointerMove', x: mapAt.x + 40, y: mapAt.y + 30, duration: 50},
        ]);
        mapSeen.hoverWritesNothing = await mapEval(writesSince) === 0;
        mapSeen.lostCaptureReleasesHold = await mapEval(barsShowElsewhere(6));

        const middle = JSON.parse(await mapEval(`(async () => JSON.stringify(await window.__probeMap.middleOf()))()`));
        await mouse([
            {type: 'pointerMove', x: middle.x, y: middle.y},
            {type: 'pointerDown', button: 0},
            {type: 'pointerMove', x: middle.x + 15, y: middle.y + 10, duration: 50},
        ]);
        mapSeen.secondDragWrites = await mapEval(writesSince) > 0;
        await mapEval(`(async () => { await window.__probeMap.post({'score-enabled': false}); return true; })()`);
        // The post itself is not a write of the page's; wait for the page to see it.
        await mapEval(`(async () => { await window.__probeMap.afterPolls(2); window.__probeMap.posts = 0; return true; })()`);
        await mouse([
            {type: 'pointerMove', x: middle.x + 35, y: middle.y + 25, duration: 50},
            {type: 'pointerMove', x: middle.x + 55, y: middle.y + 35, duration: 50},
        ]);
        mapSeen.turnedOffWritesNothing = await mapEval(writesSince) === 0;
        mapSeen.turnedOffReleasesHold = await mapEval(barsShowElsewhere(8));
        await mouse([{type: 'pointerUp', button: 0}]);

        // (c) A pitch-panel resize writes a size for the dock it started
        // in; the dock changed on the page mid-resize ends it.
        const edge = JSON.parse(await mapEval(`(async () => {
            const p = window.__probeMap;
            await p.post({'pitch-enabled': true, 'pitch-dock': 'separate', 'pitch-box': {cx: 0.75, cy: 0.25, width: 0.2, height: 0.25}});
            const rect = p.canvas.getBoundingClientRect();
            const at = {x: Math.round(rect.left + 0.85 * rect.width) - 1, y: Math.round(rect.top + 0.25 * rect.height)};
            const found = await p.until(() => {
                p.canvas.dispatchEvent(new PointerEvent('pointermove', {bubbles: true, clientX: at.x, clientY: at.y}));
                return p.canvas.style.cursor === 'ew-resize';
            });
            if (!found || document.elementFromPoint(at.x, at.y) !== p.canvas)
                throw new Error('the right edge of the separate pitch panel is not where a real pointer reaches it');
            p.posts = 0;
            return JSON.stringify(at);
        })()`));
        await mouse([
            {type: 'pointerMove', x: edge.x, y: edge.y},
            {type: 'pointerDown', button: 0},
            {type: 'pointerMove', x: edge.x + 12, y: edge.y, duration: 50},
        ]);
        mapSeen.resizeWrites = await mapEval(writesSince) > 0;
        await mapEval(`(async () => {
            const p = window.__probeMap;
            const placement = [...document.querySelectorAll('#pitch .cell')].find(c => c.querySelector('.label')?.textContent === 'Placement');
            [...placement.querySelectorAll('button')].find(b => b.textContent === 'Below').click();
            await p.until(() => p.posts > 0);
            await p.afterPolls(2);
            p.posts = 0;
            return true;
        })()`);
        await mouse([{type: 'pointerMove', x: edge.x + 30, y: edge.y + 5, duration: 50}]);
        mapSeen.dockChangeEndsResize = await mapEval(writesSince) === 0;
        mapSeen.dockChangeReleasesHold = await mapEval(`(async () => {
            const p = window.__probeMap;
            await p.post({'pitch-docked-height': 0.3});
            const docked = [...document.querySelectorAll('input[type="range"]')].find(i => i.getAttribute('aria-label') === 'Docked height');
            return p.until(() => docked.closest('.cell-slider').querySelector('.value').textContent === '30%');
        })()`);
        await mouse([{type: 'pointerUp', button: 0}]);

        // (d) A pitch-panel move keeps writing across moves, and a dock
        // chosen on the page mid-move ends it: the move does not write
        // Separate back over it.
        await mapEval(`(async () => {
            const p = window.__probeMap;
            await p.post({'pitch-enabled': true, 'pitch-dock': 'separate', 'pitch-box': {cx: 0.75, cy: 0.25, width: 0.2, height: 0.25}});
            await p.afterPolls(2);
            p.posts = 0;
            return true;
        })()`);
        const panel = {x: edge.x - Math.round(0.1 * Number(mapAt.stage.split('x')[0])), y: edge.y};
        await mouse([
            {type: 'pointerMove', x: panel.x, y: panel.y},
            {type: 'pointerDown', button: 0},
            {type: 'pointerMove', x: panel.x - 20, y: panel.y + 20, duration: 50},
        ]);
        mapSeen.panelMoveWrites = await mapEval(writesSince) > 0;
        await mouse([{type: 'pointerMove', x: panel.x - 30, y: panel.y + 30, duration: 50}]);
        mapSeen.panelMoveKeepsWriting = await mapEval(writesSince) > 0;
        await mapEval(`(async () => {
            const p = window.__probeMap;
            const placement = [...document.querySelectorAll('#pitch .cell')].find(c => c.querySelector('.label')?.textContent === 'Placement');
            [...placement.querySelectorAll('button')].find(b => b.textContent === 'Below').click();
            await p.until(() => p.posts > 0);
            await p.afterPolls(2);
            p.posts = 0;
            return true;
        })()`);
        await mouse([{type: 'pointerMove', x: panel.x - 50, y: panel.y + 40, duration: 50}]);
        mapSeen.manualDockEndsMove = await mapEval(writesSince) === 0
            && await mapEval(`(async () => (await window.__probeMap.saved())['pitch-dock'])()`) === 'below';
        await mouse([{type: 'pointerUp', button: 0}]);

        // (e) A lyric drag ends when the font size changes on the page
        // mid-drag (its box height was taken at the start).
        const lyricAt = JSON.parse(await mapEval(`(async () => {
            const p = window.__probeMap;
            await p.post({'pitch-enabled': false, 'score-enabled': false});
            await p.afterPolls(2);
            const rect = p.canvas.getBoundingClientRect();
            for (let gy = 1; gy < 12; gy++) {
                for (let gx = 1; gx < 20; gx++) {
                    const x = Math.round(rect.left + rect.width * gx / 20);
                    const y = Math.round(rect.top + rect.height * gy / 12);
                    p.canvas.dispatchEvent(new PointerEvent('pointermove', {bubbles: true, clientX: x, clientY: y}));
                    if (p.canvas.style.cursor === 'move' && document.elementFromPoint(x, y) === p.canvas) {
                        p.posts = 0;
                        return JSON.stringify({x, y});
                    }
                }
            }
            throw new Error('no lyric box found on the screen map');
        })()`));
        await mouse([
            {type: 'pointerMove', x: lyricAt.x, y: lyricAt.y},
            {type: 'pointerDown', button: 0},
            {type: 'pointerMove', x: lyricAt.x + 10, y: lyricAt.y - 10, duration: 50},
        ]);
        mapSeen.lyricDragWrites = await mapEval(writesSince) > 0;
        await mapEval(`(async () => {
            const p = window.__probeMap;
            document.querySelector('button[aria-label="Increase Size"]').click();
            await p.until(() => p.posts > 0);
            await p.afterPolls(2);
            p.posts = 0;
            return true;
        })()`);
        await mouse([{type: 'pointerMove', x: lyricAt.x + 25, y: lyricAt.y - 20, duration: 50}]);
        mapSeen.fontChangeEndsLyricDrag = await mapEval(writesSince) === 0;
        await mouse([{type: 'pointerUp', button: 0}]);
    } finally {
        await session.send('input.releaseActions', {context});
        await mapEval(`(async () => {
            const p = window.__probeMap;
            window.fetch = p.pageFetch;
            await p.post(${JSON.stringify(mapBefore)});
            return true;
        })()`);
    }
    mapSeen.restored = await mapEval(`(async () => {
        const values = (await (await fetch('/api/settings')).json()).values;
        return JSON.stringify(Object.fromEntries(Object.keys(${JSON.stringify(mapBefore)}).map(k => [k, values[k]])));
    })()`) === JSON.stringify(mapBefore);
    if (Object.values(mapSeen).some(v => v !== true))
        throw new Error(`a screen-map drag was ended by another pointer, outlived its capture or its box, or kept its hold: ${JSON.stringify({...mapSeen, at: mapAt})}`);
    console.log(`settings page: real-mouse screen-map drags (${mapAt.stage} map) keep their pointer and keep writing, end when capture is lost or a setting they did not write changes (box off, dock, font size), and let go of their hold`);

    // 12. The score window's "Your range" opens /settings#voice: the page,
    // built after load, shows that section (last: it loads the page again).
    await session.send('browsingContext.navigate', {context, url: 'about:blank', wait: 'complete'});
    await session.send('browsingContext.navigate', {context, url: `http://localhost:${port}/settings#voice`, wait: 'complete'});
    const {result: hashRes} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            for (let i = 0; i < 100 && !document.getElementById('voice'); i++)
                await new Promise(r => setTimeout(r, 50));
            await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            const section = document.getElementById('voice');
            // Built far down the page (after Lyrics and Lead sheet): scrolled to
            // means at the top, or as far as the page goes with it in view.
            const page = document.scrollingElement;
            const top = section ? Math.round(section.getBoundingClientRect().top) : null;
            const atEnd = page.scrollTop > 0 && page.scrollTop + page.clientHeight >= page.scrollHeight - 2;
            const ok = top !== null && (Math.abs(top) < 160 || (atEnd && top >= 0 && top < page.clientHeight / 2));
            return JSON.stringify({ok, top, scrollTop: page.scrollTop, atEnd});
        })()`,
    });
    if (JSON.parse(hashRes.value).ok !== true)
        throw new Error(`/settings#voice did not open at the Your voice section: ${hashRes.value}`);
    console.log('settings page: /settings#voice opens at Your voice');

    // 13. A skipped melody says why: the reason is in the song's status note.
    await report(SKIPPED_VIDEO_ID, 'Reel and Horn', 5, false);
    const {result: skipRes} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            const note = () => document.querySelector('.song-status-note');
            for (let i = 0; i < 100 && !(note() && !note().hidden && note().textContent.includes('Melody:')); i++)
                await new Promise(r => setTimeout(r, 50));
            return JSON.stringify({hidden: note()?.hidden ?? null, text: note()?.textContent ?? null});
        })()`,
    });
    const skipSeen = JSON.parse(skipRes.value);
    if (skipSeen.hidden !== false || !skipSeen.text.includes(`Melody: ${NO_SINGING}`))
        throw new Error(`a skipped melody did not show its reason: ${skipRes.value}`);
    console.log('settings page: a skipped melody shows its reason (no singing)');

    // 14. Sheet from a song name: Find -> picked upload with length beside song's ->
    // Use another fixed-column table -> Make sheet (409 busy recovery -> running ->
    // ready auto-opens the sheet pinned to that videoId) -> 422 no_recording_of_that_length
    // lists the non-matching candidates.
    const {result: sbnRes} = await session.send('script.evaluate', {
        target: {context},
        awaitPromise: true,
        expression: `(async () => {
            const box = document.getElementById('song-by-name');
            if (!box)
                throw new Error('missing #song-by-name section');
            const realFetch = window.fetch.bind(window);
            const until = async (fn, ms = 5000) => {
                const end = Date.now() + ms;
                while (Date.now() < end) {
                    if (fn()) return true;
                    await new Promise(r => setTimeout(r, 40));
                }
                return false;
            };
            const btnIn = label => [...box.querySelectorAll('button')].find(b => b.textContent.trim().startsWith(label));
            const titleIn = document.getElementById('song-by-name-title');
            const artistIn = document.getElementById('song-by-name-artist');
            const findBtn = box.querySelector('button[type="submit"]');

            // Stub /api/song-by-name/* and /api/score?videoId=sbnalt00002 to drive
            // deterministic UI transitions while keeping the real page & modal rendering.
            let sheetCalls = 0;
            let scorePolls = 0;
            const realSheetPayload = await (await realFetch('/api/score?videoId=${SHEET_VIDEO_ID}')).json();
            const altScorePayload = {
                ...realSheetPayload,
                active: true,
                videoId: 'sbnalt00002',
                title: 'Folk Singer - Harbor Reel',
                status: 'ready',
                score: {...realSheetPayload.score, videoId: 'sbnalt00002'},
                clock: null,
            };
            const jsonResp = (status, body) => new Response(JSON.stringify(body), {
                status,
                headers: {'Content-Type': 'application/json'},
            });
            window.fetch = async (url, init) => {
                const s = String(url);
                if (s.endsWith('/api/song-by-name/find')) {
                    const req = JSON.parse(init?.body ?? '{}');
                    if (req.title === 'No Match Song') {
                        return jsonResp(422, {
                            ok: false,
                            code: 'no_recording_of_that_length',
                            error: 'No upload is within 3 s of the song\\u2019s 3:20',
                            song: {artist: 'Folk Singer', title: 'No Match Song', album: '', duration: 200, lyrics: 'timed', lrclibId: 9},
                            candidates: [
                                {videoId: 'nomatch0001', title: 'No Match Song (Live)', channel: 'Live Channel', duration: 245, offBy: 45, fits: false, topic: false},
                            ],
                        });
                    }
                    return jsonResp(200, {
                        ok: true,
                        song: {artist: 'Folk Singer', title: 'Harbor Reel', album: 'Sea Songs', duration: 195, lyrics: 'timed', lrclibId: 42},
                        picked: 'sbntopic001',
                        candidates: [
                            {videoId: 'sbntopic001', title: 'Harbor Reel', channel: 'Folk Singer - Topic', duration: 196, offBy: 1, fits: true, topic: true},
                            {videoId: 'sbnalt00002', title: 'Harbor Reel (Official Audio)', channel: 'Folk Archive', duration: 195, offBy: 0, fits: true, topic: false},
                            {videoId: 'sbnlive0003', title: 'Harbor Reel (Live)', channel: 'Concert Stage', duration: 240, offBy: 45, fits: false, topic: false},
                        ],
                    });
                }
                if (s.endsWith('/api/song-by-name/sheet')) {
                    sheetCalls++;
                    const req = JSON.parse(init?.body ?? '{}');
                    if (sheetCalls === 1)
                        return jsonResp(409, {ok: false, code: 'busy', busy: true, error: 'Another melody is being extracted; try again when it is done.'});
                    return jsonResp(200, {
                        ok: true,
                        videoId: req.videoId,
                        song: {artist: 'Folk Singer', title: 'Harbor Reel', album: 'Sea Songs', duration: 195, lyrics: 'timed', lrclibId: 42},
                        recording: {videoId: req.videoId, title: 'Harbor Reel (Official Audio)', channel: 'Folk Archive', duration: 195, offBy: 0, fits: true, topic: false},
                    });
                }
                if (s.includes('/api/score?videoId=sbnalt00002')) {
                    scorePolls++;
                    if (scorePolls === 1) {
                        return jsonResp(200, {
                            active: true, videoId: 'sbnalt00002', title: 'Folk Singer - Harbor Reel',
                            status: 'running', quality: null, stage: 'vocal', message: 'Separating lead vocal\\u2026',
                            score: null, wordTiming: null, lyricsLines: [], clock: null,
                        });
                    }
                    return jsonResp(200, altScorePayload);
                }
                return realFetch(url, init);
            };

            try {
                // 14a. Find -> picked upload shown with length beside song's.
                titleIn.value = 'Harbor Reel';
                artistIn.value = 'Folk Singer';
                findBtn.click();
                const pickedShown = await until(() => box.querySelector('.sbn-picked-title')?.textContent === 'Harbor Reel');
                const lengthShown = box.querySelector('.sbn-picked-length')?.textContent ?? '';
                const topicShown = box.querySelector('.sbn-picked .pill')?.textContent === 'Topic';

                // 14b. Use another -> fixed-column table lists only other fitting upload, and Use switches.
                const useAnotherBtn = btnIn('Use another');
                if (!useAnotherBtn) throw new Error('missing Use another button');
                useAnotherBtn.click();
                const table = box.querySelector('.sbn-table');
                const tableLayout = table ? getComputedStyle(table).tableLayout : '';
                const otherRows = box.querySelectorAll('.sbn-table tbody tr').length;
                const pickUseBtn = box.querySelector('.sbn-table tbody button');
                if (!pickUseBtn) throw new Error('missing Use button in candidates table');
                pickUseBtn.click();
                const switchedTitle = box.querySelector('.sbn-picked-title')?.textContent ?? '';

                // 14c. Make sheet -> 409 busy shows inline error + Try again; retry starts extraction ->
                // auto-opens the lead-sheet modal pinned to sbnalt00002 once ready.
                const makeBtn = btnIn('Make sheet');
                if (!makeBtn) throw new Error('missing Make sheet button');
                makeBtn.click();
                const busyShown = await until(() => !box.querySelector('.sbn-error').hidden
                    && box.querySelector('.sbn-error').textContent.includes('Another melody'));
                const retryBtn = box.querySelector('.sbn-error button');
                if (!retryBtn) throw new Error('missing Try again button after 409 busy');
                retryBtn.click();
                const openedModal = await until(() => {
                    const modal = document.querySelector('.ls-modal');
                    const backdrop = modal?.closest('.modal-backdrop');
                    return Boolean(backdrop && !backdrop.hidden
                        && modal.querySelector('.modal-title')?.textContent === 'Folk Singer - Harbor Reel'
                        && modal.querySelectorAll('.ls-system-svg').length > 0);
                }, 8000);
                const pinnedUrl = new URL(window.location.href).searchParams.get('videoId');
                const openAgainVisible = Boolean(btnIn('Open sheet'));
                // Close modal before refusal check.
                document.querySelector('.ls-modal .modal-head-right button:last-child').click();

                // 14d. 422 no_recording_of_that_length lists non-matching candidates in the table.
                titleIn.value = 'No Match Song';
                artistIn.value = 'Folk Singer';
                findBtn.click();
                const refusalShown = await until(() => !box.querySelector('.sbn-error').hidden
                    && box.querySelector('.sbn-error').textContent.includes('within 3 s')
                    && box.querySelectorAll('.sbn-table tbody tr').length === 1);

                return JSON.stringify({
                    pickedShown,
                    lengthShown,
                    topicShown,
                    tableLayout,
                    otherRows,
                    switchedTitle,
                    busyShown,
                    openedModal,
                    pinnedUrl,
                    openAgainVisible,
                    refusalShown,
                });
            } finally {
                window.fetch = realFetch;
            }
        })()`,
    });
    const sbnSeen = JSON.parse(sbnRes.value);
    if (!sbnSeen.pickedShown || !sbnSeen.lengthShown.includes('3:16') || !sbnSeen.lengthShown.includes('3:15')
        || !sbnSeen.topicShown || sbnSeen.tableLayout !== 'fixed' || sbnSeen.otherRows !== 1
        || sbnSeen.switchedTitle !== 'Harbor Reel (Official Audio)'
        || !sbnSeen.busyShown || !sbnSeen.openedModal || sbnSeen.pinnedUrl !== 'sbnalt00002'
        || !sbnSeen.openAgainVisible || !sbnSeen.refusalShown)
        throw new Error(`sheet-from-a-song-name UI check failed: ${sbnRes.value}`);
    console.log('settings page: Sheet from a song name verified (Find, length comparison, fixed-column Use another table, 409 busy retry, auto-open pinned sheet on ready, and 422 no-match candidates)');

    await session.send('session.end', {});
    session.close();
} finally {
    mockLrclib?.server.close();
    for (const child of processes.reverse()) {
        try {
            process.kill(child.detached ? -child.pid : child.pid);
        } catch (error) {
            if (error.code !== 'ESRCH')
                throw error;
        }
    }
    await sleep(500);
    fs.rmSync(tmp, {recursive: true, force: true});
}
