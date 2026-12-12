import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {AddonVersion} from '../service/addon-version.js';
import {BrowserCommands} from '../service/browser-commands.js';
import {LyricsCore} from '../service/core.js';
import {loadStaticFiles, startHttp} from '../windows/service/http.js';
import {solvePowChallenge} from '../windows/service/lrclib.js';
import {WindowsSettingsStore, parseGSchemaXml} from '../windows/service/settings-store.js';
import {JsonStore} from '../windows/service/store.js';

const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schemaXmlPath = path.join(projectDir, 'shared', 'schemas', 'org.gnome.shell.extensions.lyrics-overlay.gschema.xml');

test('parseGSchemaXml loads canonical keys, defaults, ranges, and choices', () => {
    const schema = parseGSchemaXml(schemaXmlPath);
    assert.equal(schema['overlay-enabled'].type, 'b');
    assert.equal(schema['overlay-enabled'].default, false);
    assert.equal(schema['font-size'].min, 16);
    assert.equal(schema['font-size'].max, 256);
    assert.equal(schema['font-size'].default, 48);
    assert.ok(schema['text-border'].choices.includes('triple'));
    assert.equal(schema['text-border'].default, 'triple');
    assert.deepEqual(schema.box.default, {cx: 0.5, cy: 0.75, width: 0.6, height: 0.14});
});

// Audits 240 and 254: a choice since removed ('both' harmony) or a range
// saved broken stopped the Windows service at start. They read as their
// defaults instead, like GSettings on Linux, and the file is rewritten so
// each repair is logged once.
test('WindowsSettingsStore sets retired choices and broken ranges back to defaults at start', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-win-settings-'));
    try {
        const storagePath = path.join(dir, 'ui-settings.json');
        fs.writeFileSync(storagePath, JSON.stringify({
            'score-harmony': 'both', 'font-size': 64, 'voice-range-low': 67, 'voice-range-high': 67, 'voice-range-set': true,
        }));
        const store = new WindowsSettingsStore({schemaXmlPath, storagePath});
        assert.equal(store.get('score-harmony'), 'below');
        assert.equal(store.get('font-size'), 64, 'valid values stay');
        assert.equal(store.get('voice-range-set'), true);
        assert.deepEqual([store.get('voice-range-low'), store.get('voice-range-high')], [48, 67]);
        assert.deepEqual(store.startupRepairs.map(repair => repair.keys), [['score-harmony'], ['voice-range-low', 'voice-range-high']]);
        assert.match(store.startupRepairs[0].reason, /score-harmony must be one of off, below, above/u);
        assert.deepEqual(JSON.parse(fs.readFileSync(storagePath, 'utf8')), {'font-size': 64, 'voice-range-set': true});
        assert.deepEqual(new WindowsSettingsStore({schemaXmlPath, storagePath}).startupRepairs, [], 'repaired once');
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

test('WindowsSettingsStore validates, persists, and resets settings', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-win-settings-'));
    try {
        const storagePath = path.join(dir, 'ui-settings.json');
        const store = new WindowsSettingsStore({schemaXmlPath, storagePath});
        const changed = [];
        store.onChanged(name => changed.push(name));

        store.set({'overlay-enabled': true, 'font-size': 64, 'text-color': 'yellow'});
        assert.equal(store.get('overlay-enabled'), true);
        assert.equal(store.get('font-size'), 64);
        assert.deepEqual(changed, ['overlay-enabled', 'font-size', 'text-color']);

        assert.throws(() => store.set({'font-size': 4}), /from 16 to 256/u);
        assert.throws(() => store.set({'text-color': 'chartreuse'}), /one of/u);
        assert.throws(() => store.set({'pitch-range-bottom': 60, 'pitch-range-top': 62}), /at least 6/u);
        assert.throws(() => store.set({'voice-range-low': 60, 'voice-range-high': 66}), /at least 7 semitones \(a fifth\)/u);
        assert.throws(() => store.set({'voice-range-notice-harmony': 'not a video id!'}), /YouTube video id/u);
        store.set({'voice-range-set': true, 'voice-range-low': 43, 'voice-range-high': 62});
        assert.equal(store.get('voice-range-high'), 62);
        // Audit 254: a reset that would leave the range under a fifth is refused.
        store.set({'voice-range-low': 67, 'voice-range-high': 79});
        assert.throws(() => store.reset(['voice-range-high']), /resetting voice-range-high would break a rule/u);
        assert.equal(store.get('voice-range-high'), 79);
        store.reset(['voice-range-low', 'voice-range-high']);

        const reloaded = new WindowsSettingsStore({schemaXmlPath, storagePath});
        assert.equal(reloaded.get('overlay-enabled'), true);
        assert.equal(reloaded.get('font-size'), 64);

        reloaded.reset(['font-size']);
        assert.equal(reloaded.get('font-size'), 48);
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

// Codex audit 264: a failed write must not leave the unsaved value live.
test('WindowsSettingsStore keeps the saved values when a write or reset cannot be saved', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-win-settings-'));
    t.after(() => {
        fs.chmodSync(dir, 0o700);
        fs.rmSync(dir, {recursive: true, force: true});
    });
    const storagePath = path.join(dir, 'ui-settings.json');
    const store = new WindowsSettingsStore({schemaXmlPath, storagePath});
    store.set({'font-size': 64});
    const changed = [];
    store.onChanged(name => changed.push(name));
    fs.chmodSync(dir, 0o500);
    assert.throws(() => store.set({'font-size': 80}), /EACCES/u);
    assert.throws(() => store.reset(['font-size']), /EACCES/u);
    assert.equal(store.get('font-size'), 64);
    assert.equal(store.values()['font-size'], 64);
    assert.deepEqual(changed, []);
    assert.deepEqual(fs.readdirSync(dir), ['ui-settings.json'], 'no temporary file left');
    fs.chmodSync(dir, 0o700);
    store.set({'font-size': 80});
    assert.equal(new WindowsSettingsStore({schemaXmlPath, storagePath}).get('font-size'), 80);
});

test('solvePowChallenge solves a valid SHA-256 prefix/target challenge', async () => {
    const prefix = 'test-prefix-';
    // Easy target: first byte <= 0x0f (1/16 chance per nonce)
    const targetHex = `0f${'ff'.repeat(31)}`;
    const nonce = await solvePowChallenge(prefix, targetHex);
    assert.match(nonce, /^\d+$/u);
});

test('Windows HTTP server enforces guards, runs extension reports, and pushes SSE events', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-win-http-'));
    const store = new JsonStore(dir);
    const settings = new WindowsSettingsStore({schemaXmlPath, storagePath: path.join(dir, 'ui-settings.json')});
    const timers = {
        set: (cb, ms) => setTimeout(cb, Math.max(0, Math.round(ms))),
        clear: id => clearTimeout(id),
        now: () => performance.now(),
    };
    let serverHandle = null;
    const core = new LyricsCore({
        store,
        search: async () => [{
            id: 42,
            trackName: 'Test Song',
            artistName: 'Test Artist',
            albumName: 'Test Album',
            duration: 180,
            syncedLyrics: '[00:01.00] First test line\n[00:05.00] Second test line',
            plainLyrics: 'First test line\nSecond test line',
        }],
        clock: {now: () => Date.now()},
        timers,
        emit: {
            state: s => serverHandle?.emitState(s),
            line: l => serverHandle?.emitLine(l),
        },
        log: () => {},
    });
    settings.onChanged(() => serverHandle?.emitSettings(settings.values()));
    const browser = new BrowserCommands({timers, log: () => {}});
    const addon = new AddonVersion({current: '1.3.2'});

    serverHandle = startHttp({
        port: 0,
        hostname: 'lyrics.localhost',
        files: loadStaticFiles(projectDir),
        core,
        browser,
        addon,
        settings,
        log: () => {},
    });
    await new Promise(resolve => serverHandle.server.once('listening', resolve));
    const {port} = serverHandle.server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
        // Bad Host is refused (DNS rebinding guard)
        const badHostStatus = await new Promise((resolve, reject) => {
            const req = http.request({host: '127.0.0.1', port, path: '/api/state', headers: {Host: 'evil.example'}}, res => {
                res.resume();
                resolve(res.statusCode);
            });
            req.on('error', reject);
            req.end();
        });
        assert.equal(badHostStatus, 403);

        // Settings page HTML is served
        const pageRes = await fetch(`${baseUrl}/settings`);
        assert.equal(pageRes.status, 200);
        assert.match(await pageRes.text(), /Lyrics overlay/iu);

        // Browser origin refused on desktop endpoint
        const badDesktop = await fetch(`${baseUrl}/api/desktop/settings`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json', 'Origin': 'https://evil.example', 'X-Lyrics-Desktop': '1'},
            body: JSON.stringify({changes: {'overlay-enabled': true}}),
        });
        assert.equal(badDesktop.status, 403);

        // Desktop client updates monitors and settings
        const monRes = await fetch(`${baseUrl}/api/desktop/monitors`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json', 'X-Lyrics-Desktop': '1'},
            body: JSON.stringify({monitors: [{x: 0, y: 0, width: 2256, height: 1504, scale: 1.5, primary: true}]}),
        });
        assert.equal(monRes.status, 200);
        const getMon = await (await fetch(`${baseUrl}/api/monitors`)).json();
        assert.equal(getMon.monitors.length, 1);
        assert.equal(getMon.monitors[0].width, 2256);

        // Connect SSE stream and verify init + live line push on YouTube report
        const sseEvents = [];
        const sseAbort = new AbortController();
        const ssePromise = (async () => {
            const res = await fetch(`${baseUrl}/api/desktop/events`, {
                headers: {'X-Lyrics-Desktop': '1'},
                signal: sseAbort.signal,
            });
            assert.equal(res.status, 200);
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buf = '';
            while (true) {
                const {done, value} = await reader.read();
                if (done)
                    break;
                buf += decoder.decode(value, {stream: true});
                let idx;
                while ((idx = buf.indexOf('\n\n')) >= 0) {
                    const block = buf.slice(0, idx);
                    buf = buf.slice(idx + 2);
                    const evMatch = /^event:\s*(\S+)/mu.exec(block);
                    const dataMatch = /^data:\s*(.+)$/mu.exec(block);
                    if (evMatch && dataMatch)
                        sseEvents.push({event: evMatch[1], data: JSON.parse(dataMatch[1])});
                }
            }
        })().catch(() => {});

        // Wait for init event
        for (let i = 0; i < 40 && !sseEvents.some(e => e.event === 'init'); i++)
            await new Promise(r => setTimeout(r, 25));
        assert.ok(sseEvents.some(e => e.event === 'init'));

        // Send YouTube playback report as Firefox extension
        const reportRes = await fetch(`${baseUrl}/api/report`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json', 'Origin': 'moz-extension://test-id'},
            body: JSON.stringify({
                tabId: 7,
                addonVersion: '1.3.2',
                sampledAt: Date.now(),
                heartbeatMs: 5000,
                media: {
                    videoId: 'dQw4w9WgXcQ',
                    currentTime: 2.0,
                    duration: 180,
                    paused: false,
                    ended: false,
                    stalled: false,
                    playbackRate: 1,
                    muted: false,
                    volume: 1,
                    adShowing: false,
                },
                metadata: {
                    host: 'www.youtube.com',
                    videoId: 'dQw4w9WgXcQ',
                    title: 'Test Artist - Test Song',
                    author: 'Test Artist',
                    lengthSeconds: 180,
                    category: 'Music',
                    musicVideoType: '',
                    description: '',
                    musicCards: [],
                    mediaSession: null,
                    ytmByline: '',
                },
            }),
        });
        assert.equal(reportRes.status, 204);

        // Wait for synced lyric line to arrive over SSE
        for (let i = 0; i < 60 && !sseEvents.some(e => e.event === 'line' && e.data.text === 'First test line'); i++)
            await new Promise(r => setTimeout(r, 25));
        assert.ok(sseEvents.some(e => e.event === 'line' && e.data.text === 'First test line'));

        const stateRes = await (await fetch(`${baseUrl}/api/state`)).json();
        assert.equal(stateRes.line.text, 'First test line');
        assert.equal(stateRes.addon.status, 'current');

        sseAbort.abort();
        await ssePromise;

        // Defense-in-depth: JsonStore rejects path-traversal or malformed videoIds.
        assert.throws(() => store.loadScore('../budget'), /Invalid videoId/u);
        assert.throws(() => store.loadVideo('../budget'), /Invalid videoId/u);
        assert.throws(() => store.saveScore({videoId: '../budget'}), /Invalid videoId/u);
    } finally {
        core.shutdown();
        await serverHandle.close();
        fs.rmSync(dir, {recursive: true, force: true});
    }
});
