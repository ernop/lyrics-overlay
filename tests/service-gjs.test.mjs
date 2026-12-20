// Runs the real gjs service in an isolated session (temporary HOME, a
// private bus that activates nothing) against a stub LRCLIB.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn, execFile} from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import {dconfServiceDir, freePort, isolatedEnv, realDconf, startBus} from './isolated-session.mjs';
import {PAGE_COMMAND_OPS} from '../service/core.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const run = promisify(execFile);
// The service writes only the extension's settings.
const WRITTEN_DCONF = '/org/gnome/shell/extensions/lyrics-overlay/';

const LRC = '[00:01.00] One\n[00:03.00] Two\n[00:30.00] Three';
const TOPIC = 'Provided to YouTube by Label\n\nStub Song · Stub Band\n\nStub Album\n\n℗ 2003 Label';

/** Stub LRCLIB (GET /api/search) and stub ytarchive (POST /api/get, /api/lyrics, /api/played-stop) on one port. */
function startStubLrclib() {
    const requests = [];
    const archived = [];
    const server = http.createServer((request, response) => {
        const url = new URL(request.url, 'http://stub');
        if (request.method === 'POST' && ['/api/get', '/api/lyrics', '/api/played-stop'].includes(url.pathname)) {
            let body = '';
            request.on('data', chunk => { body += chunk; });
            request.on('end', () => {
                archived.push({path: url.pathname, body: JSON.parse(body), origin: request.headers.origin,
                    host: request.headers.host, type: request.headers['content-type']});
                response.writeHead(url.pathname === '/api/get' ? 202 : 200, {'Content-Type': 'application/json'});
                const reply = url.pathname === '/api/get'
                    ? {status: 'queued'}
                    : url.pathname === '/api/lyrics'
                        ? {lyrics: 'pending'}
                        : {status: 'stopping'};
                response.end(JSON.stringify(reply));
            });
            return;
        }
        requests.push({path: url.pathname, track: url.searchParams.get('track_name'), artist: url.searchParams.get('artist_name'), agent: request.headers['user-agent']});
        if (url.searchParams.get('track_name') === 'Busy Song') {
            response.writeHead(429, {'Retry-After': '120'});
            response.end();
            return;
        }
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify(url.searchParams.get('track_name') === 'Stub Song' ? [{
            id: 77, trackName: 'Stub Song', artistName: 'Stub Band', albumName: 'Stub Album', duration: 180,
            instrumental: false, plainLyrics: 'One\nTwo\nThree', syncedLyrics: LRC,
        }] : []));
    });
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({server, requests, archived, port: server.address().port})));
}

let serviceLog = '';

async function waitFor(check, what) {
    const deadline = Date.now() + 10000;
    for (;;) {
        const value = await check();
        if (value)
            return value;
        if (Date.now() > deadline)
            throw new Error(`timed out waiting for ${what}; service log:\n${serviceLog}`);
        await new Promise(resolve => setTimeout(resolve, 50));
    }
}

function request(port, {method = 'GET', urlPath = '/api/state', headers = {}, body} = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({host: '127.0.0.1', port, method, path: urlPath, agent: false, headers: {Host: `127.0.0.1:${port}`, ...headers}}, response => {
            let data = '';
            response.on('data', chunk => { data += chunk; });
            response.on('end', () => resolve({status: response.statusCode, body: data, headers: response.headers}));
        });
        req.on('error', reject);
        if (body !== undefined)
            req.write(body);
        req.end();
    });
}

const EXTENSION_HEADERS = {'Content-Type': 'application/json', Origin: 'moz-extension://abc'};

const report = (port, payload, headers = {}) => request(port, {
    method: 'POST', urlPath: '/api/report', body: JSON.stringify(payload), headers: {...EXTENSION_HEADERS, ...headers},
});

const DCONF_PATH = '/org/gnome/shell/extensions/lyrics-overlay/';

/**
 * The real service on a private bus; stopped and removed when the test ends.
 * `seed` writes settings (gsettings syntax) into the private dconf first;
 * `rawSeed` writes there with dconf, past the schema's checks.
 */
async function startService(t, extraSettings = {}, seed = {}, rawSeed = {}) {
    const stub = await startStubLrclib();
    const realDconfBefore = await realDconf(WRITTEN_DCONF);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-overlay-test-'));
    const env = isolatedEnv(dir);
    const bus = await startBus(dir, 'session', env, dconfServiceDir(dir));
    env.DBUS_SESSION_BUS_ADDRESS = bus.address;
    // Cleanup is registered before anything that can fail, so a failed seed
    // or start never leaves the private bus running.
    let service = null;
    t.after(async () => {
        service?.kill('SIGTERM');
        bus.daemon.kill();
        stub.server.close();
        fs.rmSync(dir, {recursive: true, force: true});
        assert.equal(await realDconf(WRITTEN_DCONF), realDconfBefore, 'the real session’s lyrics overlay settings changed; restore them');
    });
    if (Object.keys(seed).length) {
        const schemaDir = path.join(dir, 'seed-schemas');
        fs.mkdirSync(schemaDir);
        await run('glib-compile-schemas', ['--strict', `--targetdir=${schemaDir}`, path.join(root, 'shared', 'schemas')]);
        for (const [key, value] of Object.entries(seed))
            await run('gsettings', ['set', 'org.gnome.shell.extensions.lyrics-overlay', key, value], {env: {...env, GSETTINGS_SCHEMA_DIR: schemaDir}});
    }
    for (const [key, value] of Object.entries(rawSeed))
        await run('dconf', ['write', `${DCONF_PATH}${key}`, value], {env});
    const port = await freePort();
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({
        port, hostname: 'lyrics.localhost', lrclibBaseUrl: `http://127.0.0.1:${stub.port}`,
        ytarchiveUrl: `http://127.0.0.1:${stub.port}`, stateDir: path.join(dir, 'service-state'),
        ...extraSettings,
    }));
    serviceLog = '';
    service = spawn('gjs', ['-m', path.join(root, 'tests/service-under-gc.js'), '--settings', settingsPath], {env, stdio: ['ignore', 'inherit', 'pipe']});
    service.stderr.on('data', data => { serviceLog += data; });

    await waitFor(async () => (await request(port).catch(() => null))?.status === 200, 'the service to listen');
    const gdbus = async (method, ...args) => {
        const {stdout} = await run('gdbus', ['call', '--session', '--dest', 'net.fuseki.LyricsOverlay', '--object-path', '/net/fuseki/LyricsOverlay',
            '--method', `net.fuseki.LyricsOverlay1.${method}`, ...args], {env});
        const trimmed = stdout.trim();
        if (trimmed === '()')
            return undefined;
        return JSON.parse(JSON.parse(`"${trimmed.replace(/^\('|',\)$/gu, '').replaceAll('"', '\\"')}"`));
    };
    // What the shell reads: the setting as stored in the session's dconf.
    const stored = async key => (await run('gsettings', ['get', 'org.gnome.shell.extensions.lyrics-overlay', key],
        {env: {...env, GSETTINGS_SCHEMA_DIR: path.join(env.XDG_RUNTIME_DIR, 'lyrics-overlay', 'schemas')}})).stdout.trim();
    const storedRaw = async key => (await run('dconf', ['read', `${DCONF_PATH}${key}`], {env})).stdout.trim();
    return {stub, dir, port, gdbus, stored, storedRaw};
}

const pagePost = (port, urlPath, body, headers = {}) => request(port, {method: 'POST', urlPath, body: JSON.stringify(body),
    headers: {'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}`, ...headers}});

test('the gjs service looks up lyrics, serves state and accepts shell commands', async t => {
    const {stub, dir, port, gdbus} = await startService(t);

    // Guards: Host, Origin, content type, shape.
    assert.equal((await request(port, {headers: {Host: 'evil.example'}})).status, 403);
    assert.equal((await request(port, {headers: {Host: `lyrics.localhost:${port}`}})).status, 200, 'the browser add-on’s address');
    const current = JSON.parse(fs.readFileSync(path.join(root, 'firefox/manifest.json'), 'utf8')).version;
    const addonStatus = async () => JSON.parse((await request(port)).body).addon;
    assert.deepEqual(await addonStatus(), {status: 'unheard', current});
    const media = {videoId: 'abcdefghijk', currentTime: 0.5, duration: 180, paused: false, ended: false, stalled: false, playbackRate: 1, muted: false, volume: 1, adShowing: false};
    const metadata = {host: 'www.youtube.com', videoId: 'abcdefghijk', title: 'Stub Song', author: 'Stub Band - Topic', lengthSeconds: 180,
        category: 'Music', musicVideoType: '', description: TOPIC, musicCards: [], mediaSession: null, ytmByline: ''};
    assert.equal((await report(port, {tabId: 3, sampledAt: Date.now(), heartbeatMs: 5000, media}, {Origin: 'https://evil.example'})).status, 403);
    assert.equal((await report(port, {tabId: 3, sampledAt: Date.now(), heartbeatMs: 5000, media}, {Origin: 'null'})).status, 403);
    const withoutOrigin = siteHeader => request(port, {method: 'POST', urlPath: '/api/report',
        body: JSON.stringify({tabId: 4, sampledAt: Date.now(), heartbeatMs: 5000, media}), headers: {'Content-Type': 'application/json', ...siteHeader}});
    assert.equal((await withoutOrigin({'Sec-Fetch-Site': 'cross-site'})).status, 403);
    assert.equal((await withoutOrigin({})).status, 204, 'a local client sends no Origin');
    assert.deepEqual(await addonStatus(), {status: 'unnamed', current}, 'a report naming no version, as before 1.3.0');
    assert.equal((await request(port, {method: 'POST', urlPath: '/api/gone', body: JSON.stringify({tabId: 4}), headers: {'Content-Type': 'application/json'}})).status, 204);
    assert.equal((await request(port, {method: 'POST', urlPath: '/api/report', body: '{}', headers: {'Content-Type': 'text/plain'}})).status, 415);
    assert.equal((await report(port, {tabId: 3, sampledAt: Date.now(), heartbeatMs: 5000, media: {...media, videoId: '../../etc'}})).status, 400);
    assert.equal((await report(port, {tabId: 3, sampledAt: 0, heartbeatMs: 5000, media})).status, 400);
    assert.equal((await request(port)).headers['access-control-allow-origin'], undefined);

    assert.equal((await report(port, {tabId: 3, sampledAt: Date.now(), heartbeatMs: 5000, media, addonVersion: 'latest'})).status, 400);
    assert.equal((await report(port, {tabId: 3, sampledAt: Date.now(), heartbeatMs: 5000, media, metadata, next: null, addonVersion: current})).status, 204);
    assert.deepEqual(await addonStatus(), {status: 'current', version: current, current});
    const state = await waitFor(async () => {
        const answer = JSON.parse((await request(port)).body);
        return answer.state.lyrics === 'timed' ? answer : null;
    }, 'timed lyrics');
    assert.equal(state.state.identityText, 'Stub Band - Stub Song - 2003 - Stub Album');
    assert.equal(stub.requests.length, 1);
    assert.deepEqual(stub.requests[0], {path: '/api/search', track: 'Stub Song', artist: 'Stub Band', agent: 'Mozilla/5.0'});
    assert.equal(state.line.text, 'One', 'no identity intro: the first line, led by 0.75 s');

    await waitFor(async () => JSON.parse((await request(port)).body).line.text === 'Two', 'the second line on time');

    assert.deepEqual(await gdbus('Command', JSON.stringify({op: 'tooFast'})), {ok: true});
    assert.equal((await gdbus('GetState')).offsetSeconds, -0.5);
    assert.deepEqual(await gdbus('Command', JSON.stringify({op: 'reject'})), {ok: true});
    assert.equal((await gdbus('GetState')).lyrics, 'none');
    assert.deepEqual(await gdbus('Command', JSON.stringify({op: 'choose', id: 77})), {ok: true});
    assert.equal((await gdbus('GetState')).chosen.id, 77);

    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'service-state', 'videos', 'abcdefghijk.json'), 'utf8'));
    assert.deepEqual([saved.offsetSeconds, saved.chosenId, saved.rejectedIds], [-0.5, 77, []]);
    assert.equal(fs.statSync(path.join(dir, 'service-state', 'videos', 'abcdefghijk.json')).mode & 0o077, 0);

    const home = await request(port, {urlPath: '/'});
    assert.equal(home.status, 303);
    assert.equal(home.headers.location, `http://127.0.0.1:${port}/settings`, 'the settings page, on the address asked for');
    const page = await request(port, {urlPath: '/settings'});
    assert.equal(page.status, 200);
    assert.match(page.body, /<title>Lyrics overlay settings<\/title>/u, 'the shell raises the window by this title');
    assert.doesNotMatch(page.body, /role="tablist"/u, 'Lyrics, Pitch, and Song share one continuous page');
    const settingsScript = await request(port, {urlPath: '/settings.js'});
    assert.match(settingsScript.body, /pageSection\('lyrics'.*pageSection\('pitch'/su);
    assert.match(settingsScript.body, /buildSongDeck\(\)/u);
    assert.match(settingsScript.body, /Generate from scratch/u);
    // Every command the settings page posts must be accepted by /api/command
    // (single allowlist shared with LyricsCore).
    const pageOps = [...new Set([...settingsScript.body.matchAll(/\{op:\s*'([a-zA-Z]+)'/gu)].map(m => m[1]))];
    assert.ok(pageOps.includes('generateFromScratch'), 'settings page wires generateFromScratch');
    for (const op of pageOps)
        assert.ok(PAGE_COMMAND_OPS.has(op), `PAGE_COMMAND_OPS must allow settings page command "${op}"`);
    for (const script of ['/preview.js', '/lead-sheet.js', '/shared/scales.js', '/shared/text-ink.js',
        '/shared/lyrics-status.js', '/shared/overlay-geometry.js', '/shared/pitch-layout.js',
        '/shared/score-layout.js', '/shared/score-midi.js'])
        assert.match((await request(port, {urlPath: script})).headers['content-type'], /^text\/javascript/u, script);
    assert.match(settingsScript.headers['content-type'], /^text\/javascript/u, '/settings.js');
    const icon = await request(port, {urlPath: '/favicon.svg'});
    assert.equal(icon.headers['content-type'], 'image/svg+xml');
    assert.equal(icon.body, fs.readFileSync(new URL('../firefox/icon.svg', import.meta.url), 'utf8'));

    // The shell's FocusSong reaches the extension through its open request,
    // and the extension's answer returns to the shell.
    const commandRequest = headers => request(port, {method: 'POST', urlPath: '/api/commands', body: '{}', headers});
    assert.equal((await commandRequest({...EXTENSION_HEADERS, Origin: 'https://evil.example'})).status, 403);
    assert.equal((await commandRequest({...EXTENSION_HEADERS, 'Content-Type': 'text/plain'})).status, 415);
    // A newer request takes a held one's place, and the held one is told so
    // rather than answered empty: asking again at once would only take the
    // place back, and two listening browsers would trade it without pause.
    const displaced = commandRequest(EXTENSION_HEADERS);
    await new Promise(resolve => setTimeout(resolve, 200));
    const waiting = commandRequest(EXTENSION_HEADERS);
    const displacedAnswer = await displaced;
    assert.equal(displacedAnswer.status, 409);
    assert.match(JSON.parse(displacedAnswer.body).error, /newer request/u);
    const focused = gdbus('FocusSong');
    const delivered = await waiting;
    assert.equal(delivered.status, 200);
    const command = JSON.parse(delivered.body);
    assert.deepEqual(command, {op: 'focusTab', tabId: 3, id: 1});
    const title = 'Stub Song - YouTube — Mozilla Firefox';
    const answer = result => request(port, {method: 'POST', urlPath: '/api/command-result', body: JSON.stringify(result), headers: EXTENSION_HEADERS});
    assert.equal((await answer({id: command.id, ok: true, windowTitle: 123})).status, 400, 'non-text windowTitle is refused');
    assert.equal((await answer({id: command.id, ok: true, windowTitle: title})).status, 204);
    assert.deepEqual(await focused, {ok: true, windowTitle: title});
    assert.equal((await answer({id: command.id, ok: true, windowTitle: title})).status, 409, 'answered once');

    // When Firefox omits window.title (no tabs permission during a tab switch),
    // the service accepts the answer with an empty windowTitle instead of HTTP 400.
    const waitingUntitled = commandRequest(EXTENSION_HEADERS);
    const focusedUntitled = gdbus('FocusSong');
    const untitledCmd = JSON.parse((await waitingUntitled).body);
    assert.equal((await answer({id: untitledCmd.id, ok: true})).status, 204);
    assert.deepEqual(await focusedUntitled, {ok: true, windowTitle: ''});

    assert.deepEqual(await gdbus('FocusSong'), {ok: false, error: 'the browser extension is not listening'});

    // A right-click on the lyric or the indicator asks for the one settings tab.
    const opening = gdbus('OpenSettings');
    const settingsCommand = JSON.parse((await commandRequest(EXTENSION_HEADERS)).body);
    assert.deepEqual(settingsCommand, {op: 'openSettings', id: 4});
    const settingsTitle = 'Lyrics overlay settings — Mozilla Firefox';
    assert.equal((await answer({id: settingsCommand.id, ok: true, windowTitle: settingsTitle})).status, 204);
    assert.deepEqual(await opening, {ok: true, windowTitle: settingsTitle});

    assert.equal((await request(port, {method: 'POST', urlPath: '/api/gone', body: JSON.stringify({tabId: 3}), headers: {'Content-Type': 'application/json'}})).status, 204);
    assert.deepEqual(await gdbus('FocusSong'), {ok: false, error: 'no song is playing'});
    assert.equal(JSON.parse((await request(port)).body).state.active, false);
    assert.doesNotMatch(serviceLog, /CRITICAL|WARNING|Error/u, serviceLog);
});

test('a connection the service will close is announced, and every other one is kept', async t => {
    const {port, gdbus} = await startService(t);
    // Browsers send the next request on a connection they kept; one the
    // service closes unannounced resets that request.
    const agent = new http.Agent({keepAlive: true, maxSockets: 1});
    t.after(() => agent.destroy());
    let announcedClose = true;
    const send = async ({method = 'GET', urlPath = '/api/state', headers = {}, body} = {}) => {
        const answer = await new Promise((resolve, reject) => {
            const req = http.request({host: '127.0.0.1', port, method, path: urlPath, agent, headers: {Host: `127.0.0.1:${port}`, ...headers}}, response => {
                let data = '';
                response.on('data', chunk => { data += chunk; });
                response.on('end', () => resolve({status: response.statusCode, body: data, reused: req.reusedSocket,
                    closes: response.headers.connection === 'close'}));
            });
            req.on('error', reject);
            req.end(body);
        });
        assert.equal(answer.reused, !announcedClose, `${method} ${urlPath}: sent on the kept connection, or a new one after an announced close`);
        announcedClose = answer.closes;
        return answer;
    };
    const extensionPost = (urlPath, value) => send({method: 'POST', urlPath, body: JSON.stringify(value), headers: EXTENSION_HEADERS});

    assert.equal((await send()).status, 200);
    assert.equal((await send({urlPath: '/'})).status, 303);
    assert.equal((await send({urlPath: '/settings'})).status, 200);
    assert.equal((await send({urlPath: '/nothing-here'})).status, 404);
    assert.equal((await extensionPost('/api/gone', {tabId: 4})).status, 204);
    assert.equal((await extensionPost('/api/command-result', {id: 9, ok: false, error: 'late'})).status, 409);
    const opening = gdbus('OpenSettings');
    const command = JSON.parse((await extensionPost('/api/commands', {})).body);
    const windowTitle = 'Lyrics overlay settings — Mozilla Firefox';
    assert.equal((await extensionPost('/api/command-result', {id: command.id, ok: true, windowTitle})).status, 204);
    assert.deepEqual(await opening, {ok: true, windowTitle});
    assert.equal((await send()).status, 200);
});

test('the settings page reads and writes the settings the shell reads, and only the page may write them', async t => {
    const {port, stored} = await startService(t);
    const {schema, values} = JSON.parse((await request(port, {urlPath: '/api/settings'})).body);
    assert.deepEqual(schema['font-size'], {type: 'd', writable: true, default: 48, min: 16, max: 256});
    assert.deepEqual(schema['text-border'].choices, ['none', 'single', 'double', 'triple', 'quad', 'glow']);
    assert.deepEqual(schema['text-align'].choices, ['center', 'left', 'right']);
    assert.deepEqual(schema.transition.choices, ['instant', 'fade-in']);
    assert.equal(schema.box.writable, true, 'the settings page can position and resize the box');
    assert.equal(schema['pitch-box'].writable, true, 'the settings page can position and resize the separate pitch panel');
    assert.equal(values['font-size'], 48);

    const written = await pagePost(port, '/api/settings', {changes: {
        'font-size': 72, 'pitch-line-color': '#ff8800', 'pitch-dock': 'left',
        'box': {cx: 0.7, cy: 0.85, width: 0.4, height: 0.16},
        'text-align': 'right', 'text-border': 'glow',
        'text-backdrop': 'pill', 'text-custom-color': '#12ab34',
    }});
    assert.equal(written.status, 200);
    const writtenValues = JSON.parse(written.body).values;
    assert.equal(writtenValues['font-size'], 72);
    assert.deepEqual(writtenValues.box, {cx: 0.7, cy: 0.85, width: 0.4, height: 0.16});
    assert.equal(writtenValues['text-backdrop'], 'pill');
    assert.equal(writtenValues['text-border'], 'glow');
    // dconf-service writes its database a moment after the service's call.
    await waitFor(async () => await stored('font-size') === '72.0', 'the size in dconf');
    assert.equal(await stored('pitch-dock'), "'left'");
    assert.equal(await stored('text-align'), "'right'");
    assert.equal(await stored('text-border'), "'glow'");

    const refusals = [
        [{'font-size': 999}, /font-size must be from 16 to 256/u],
        [{'text-color': 'teal'}, /text-color must be one of/u],
        [{'text-custom-color': 'yellow'}, /#rrggbb/u],
        [{'pitch-line-color': 'orange'}, /#rrggbb/u],
        [{'box': {cx: 0.5, cy: 0.5, width: 0.01, height: 0.5}}, /box\.width must be/u],
        [{'box': {cx: 0.5, cy: 0.5, width: 0.5}}, /must hold exactly/u],
        [{'pitch-range-top': 50}, /at least 6 semitones/u],
        [{'voice-range-high': 50}, /at least 7 semitones \(a fifth\) above the lowest/u],
        [{'voice-range-low': 39}, /from 40 to 84/u],
        [{'voice-range-notice-harmony': '../x'}, /empty or a YouTube video id/u],
        [{'no-such-key': true}, /no setting named/u],
    ];
    for (const [changes, why] of refusals) {
        const refused = await pagePost(port, '/api/settings', {changes});
        assert.equal(refused.status, 400, JSON.stringify(changes));
        assert.match(JSON.parse(refused.body).error, why);
    }
    assert.equal((await pagePost(port, '/api/settings', {changes: {'font-size': 20}}, {Origin: 'https://evil.example'})).status, 403);
    assert.equal((await pagePost(port, '/api/settings', {changes: {'font-size': 20}}, {Origin: `http://127.0.0.1:${port + 1}`})).status, 403);
    assert.equal((await pagePost(port, '/api/settings', {changes: {'font-size': 20}}, {'Content-Type': 'text/plain'})).status, 415);
    assert.equal((await request(port, {method: 'POST', urlPath: '/api/settings', body: '{"changes":{"font-size":20}}',
        headers: {'Content-Type': 'application/json'}})).status, 403, 'no Origin: not the page');
    assert.equal(await stored('font-size'), '72.0', 'nothing refused was written');

    const reset = await pagePost(port, '/api/settings/reset', {keys: ['font-size', 'pitch-dock']});
    assert.equal(reset.status, 200);
    await waitFor(async () => await stored('font-size') === '48.0', 'the reset size in dconf');

    // Audit 254: resetting one end of the range to its default (G4) under a
    // lowest note of G4 would leave no range; refused, and nothing changes.
    assert.equal((await pagePost(port, '/api/settings', {changes: {'voice-range-low': 67, 'voice-range-high': 79}})).status, 200);
    const breaking = await pagePost(port, '/api/settings/reset', {keys: ['voice-range-high']});
    assert.equal(breaking.status, 400);
    assert.match(JSON.parse(breaking.body).error, /resetting voice-range-high would break a rule: the highest note of your range must be at least 7/u);
    assert.equal(await stored('voice-range-high'), '79');
    assert.equal((await pagePost(port, '/api/settings/reset', {keys: ['voice-range-low', 'voice-range-high']})).status, 200, 'both ends together');
    await waitFor(async () => await stored('voice-range-low') === '48', 'the reset range in dconf');

    assert.deepEqual(JSON.parse((await pagePost(port, '/api/command', {op: 'tooSlow'})).body), {ok: false}, 'no song playing');
    const freshIdle = await pagePost(port, '/api/command', {op: 'generateFromScratch'});
    assert.equal(freshIdle.status, 200, 'generateFromScratch is accepted by /api/command');
    assert.deepEqual(JSON.parse(freshIdle.body), {ok: false, error: 'automatic lyric timing is not configured'});
    assert.equal((await pagePost(port, '/api/command', {op: 'pitch', wanted: true})).status, 400, 'the microphone is the shell’s');
    assert.equal((await pagePost(port, '/api/pitch/fit', {})).status, 409, 'nothing sung yet');

    const fonts = JSON.parse((await request(port, {urlPath: '/api/fonts'})).body).families;
    assert.ok(fonts.length > 0 && fonts.every(family => typeof family === 'string' && family), 'installed families by name');
    assert.deepEqual(fonts, [...fonts].sort((a, b) => a.localeCompare(b)));

    const monitors = JSON.parse((await request(port, {urlPath: '/api/monitors'})).body).monitors;
    assert.ok(Array.isArray(monitors) && monitors.length >= 1 && monitors[0].width > 0 && monitors[0].height > 0, 'monitor dimensions');
});

test('an LRCLIB rate-limit refusal pauses lookups for the time it names instead of failing them', async t => {
    const {stub, dir, port} = await startService(t);
    const media = {videoId: 'busybusybus', currentTime: 0.5, duration: 180, paused: false, ended: false, stalled: false, playbackRate: 1, muted: false, volume: 1, adShowing: false};
    const metadata = {host: 'www.youtube.com', videoId: 'busybusybus', title: 'Busy Song', author: 'Stub Band - Topic', lengthSeconds: 180,
        category: 'Music', musicVideoType: '', description: 'Provided to YouTube by Label\n\nBusy Song · Stub Band\n\nStub Album\n\n℗ 2003 Label',
        musicCards: [], mediaSession: null, ytmByline: ''};
    const sentAt = Date.now();
    assert.equal((await report(port, {tabId: 5, sampledAt: sentAt, heartbeatMs: 5000, media, metadata, next: null})).status, 204);
    await waitFor(() => serviceLog.includes('LRCLIB refused for its rate limit (HTTP 429); resuming lookups at '), 'the pause');
    assert.equal(JSON.parse((await request(port)).body).state.lyrics, 'waiting');
    assert.equal(stub.requests.length, 1);
    const budget = JSON.parse(fs.readFileSync(path.join(dir, 'service-state', 'budget.json'), 'utf8'));
    assert.ok(budget.pausedUntil >= sentAt + 120_000 && budget.pausedUntil <= Date.now() + 120_000, JSON.stringify(budget));
    assert.doesNotMatch(serviceLog, /not a valid value|CRITICAL|WARNING|Error/u, serviceLog);
});

test('a video that starts sounding is handed to ytarchive once, then the lyrics found for it', async t => {
    const {stub, dir, port} = await startService(t);
    const media = {videoId: 'handoffvid1', currentTime: 0.5, duration: 180, paused: true, ended: false, stalled: false, playbackRate: 1, muted: false, volume: 1, adShowing: false};
    const metadata = {host: 'www.youtube.com', videoId: 'handoffvid1', title: 'Stub Song', author: 'Stub Band - Topic', lengthSeconds: 180,
        category: 'Music', musicVideoType: '', description: TOPIC, musicCards: [], mediaSession: null, ytmByline: ''};
    assert.equal((await report(port, {tabId: 6, sampledAt: Date.now(), heartbeatMs: 5000, media, metadata, next: null})).status, 204);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.deepEqual(stub.archived, [], 'a paused video was not heard');

    assert.equal((await report(port, {tabId: 6, sampledAt: Date.now(), heartbeatMs: 5000, media: {...media, paused: false}, metadata, next: null})).status, 204);
    await waitFor(() => stub.archived.length === 2, 'the add and the lyrics');
    // ytarchive trusts these because they are local and carry no Origin.
    assert.deepEqual(stub.archived[0], {path: '/api/get', body: {url: 'https://www.youtube.com/watch?v=handoffvid1', via: 'played'},
        origin: undefined, host: `127.0.0.1:${stub.port}`, type: 'application/json'});
    assert.deepEqual(stub.archived[1].body, {video_id: 'handoffvid1',
        lrc: `[ar:Stub Band]\n[ti:Stub Song]\n[al:Stub Album]\n[length:03:00]\n${LRC}\n`});

    assert.equal((await report(port, {tabId: 6, sampledAt: Date.now(), heartbeatMs: 5000, media: {...media, paused: false, currentTime: 2}, metadata, next: null})).status, 204);
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(stub.archived.length, 2, 'once per video, not per report');
    const record = JSON.parse(fs.readFileSync(path.join(dir, 'service-state', 'archive', 'handoffvid1.json'), 'utf8'));
    assert.deepEqual(record, {version: 1, videoId: 'handoffvid1', added: true, lyricsKey: '1:77'});
    assert.equal((await request(port, {method: 'POST', urlPath: '/api/archive', body: '{}', headers: EXTENSION_HEADERS})).status, 404);
    assert.match(serviceLog, /ytarchive: added handoffvid1/u);

    // Closing the tab immediately notifies ytarchive so an active live recording can finish.
    assert.equal((await request(port, {method: 'POST', urlPath: '/api/gone', body: JSON.stringify({tabId: 6}),
        headers: EXTENSION_HEADERS})).status, 204);
    await waitFor(() => stub.archived.some(req => req.path === '/api/played-stop' && req.body.video_id === 'handoffvid1'),
        'played-stop sent on tab close');
    const stopReq = stub.archived.find(req => req.path === '/api/played-stop' && req.body.video_id === 'handoffvid1');
    assert.deepEqual(stopReq, {path: '/api/played-stop', body: {video_id: 'handoffvid1'},
        origin: undefined, host: `127.0.0.1:${stub.port}`, type: 'application/json'});
    assert.doesNotMatch(serviceLog, /CRITICAL|WARNING|failed|unreachable/u, serviceLog);
});

test('the gjs service runs the configured lyric generator when LRCLIB has no synced lyrics and hands the LRC to ytarchive', async t => {
    const genDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-gen-stub-'));
    t.after(() => fs.rmSync(genDir, {recursive: true, force: true}));
    const stubScript = path.join(genDir, 'stub-gen.mjs');
    fs.writeFileSync(stubScript, `
process.stderr.write('stage:audio\\n');
setTimeout(() => {
    process.stderr.write('stage:transcribe\\n');
    setTimeout(() => {
        process.stdout.write(JSON.stringify({
            ok: true,
            language: 'en',
            duration: 60,
            segments: [
                {start: 2.0, end: 4.0, text: 'Generated opening line', no_speech_prob: 0.02, words: [
                    {start: 2.0, end: 2.6, word: 'Generated', probability: 0.95},
                    {start: 2.7, end: 3.3, word: 'opening', probability: 0.94},
                    {start: 3.4, end: 4.0, word: 'line', probability: 0.96},
                ]},
                {start: 6.0, end: 8.0, text: 'Second generated line', no_speech_prob: 0.02, words: [
                    {start: 6.0, end: 6.6, word: 'Second', probability: 0.95},
                    {start: 6.7, end: 7.3, word: 'generated', probability: 0.94},
                    {start: 7.4, end: 8.0, word: 'line', probability: 0.96},
                ]},
            ],
        }) + '\\n');
    }, 150);
}, 150);
`);
    const {stub, port} = await startService(t, {
        lyricsGenerator: {
            command: [process.execPath, stubScript],
            model: 'large-v3',
            device: 'cpu',
            computeType: 'int8',
            maxDurationSeconds: 900,
            gpuGate: null,
        },
    });
    const media = {videoId: 'genvid12345', currentTime: 2.2, duration: 60, paused: false, ended: false, stalled: false, playbackRate: 1, muted: false, volume: 1, adShowing: false};
    const metadata = {host: 'www.youtube.com', videoId: 'genvid12345', title: 'Rare Song', author: 'Indie Band - Topic', lengthSeconds: 60,
        category: 'Music', musicVideoType: '', description: 'Provided to YouTube by Label\n\nRare Song \u00b7 Indie Band\n\nIndie Album\n\n\u2117 2026 Label',
        musicCards: [], mediaSession: null, ytmByline: ''};
    assert.equal((await report(port, {tabId: 9, sampledAt: Date.now(), heartbeatMs: 5000, media, metadata, next: null})).status, 204);

    const timed = await waitFor(async () => {
        const answer = JSON.parse((await request(port)).body);
        return answer.state.lyrics === 'timed' ? answer : null;
    }, 'generated timed lyrics');
    assert.equal(timed.state.generation.available, true);
    assert.equal(timed.state.generation.status, 'ready');
    assert.equal(timed.state.generation.mode, 'transcribed');
    assert.equal(timed.line.text, 'Generated opening line');
    assert.ok(timed.state.candidates.some(c => c.generated === 'transcribed' && c.current && c.timed));
    // ArchiveSync automatically sends the newly generated LRC to ytarchive.
    await waitFor(() => stub.archived.some(req => req.path === '/api/lyrics' && req.body.video_id === 'genvid12345' &&
        req.body.lrc?.includes('[00:02.00] Generated opening line')), 'generated LRC sent to ytarchive');
    // Manual regenerate and generate-from-scratch both work through /api/command.
    const regen = await pagePost(port, '/api/command', {op: 'generate'});
    assert.equal(regen.status, 200);
    assert.deepEqual(JSON.parse(regen.body), {ok: true});
    await waitFor(async () => JSON.parse((await request(port)).body).state.lyrics === 'timed', 'regenerated lyrics');
    const fresh = await pagePost(port, '/api/command', {op: 'generateFromScratch'});
    assert.equal(fresh.status, 200);
    assert.deepEqual(JSON.parse(fresh.body), {ok: true});
    await waitFor(async () => JSON.parse((await request(port)).body).state.lyrics === 'generating', 'from-scratch generation started');
    await waitFor(async () => JSON.parse((await request(port)).body).state.lyrics === 'timed', 'from-scratch lyrics finished');
    assert.doesNotMatch(serviceLog, /Generated opening line/u, 'service logs must never print lyric text');
    assert.doesNotMatch(serviceLog, /CRITICAL|WARNING|Error/u, serviceLog);
});

test('the gjs service forwards generateScore quality via /api/command and saves edits via /api/score/edit', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-overlay-score-http-'));
    t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
    const stubScore = path.join(dir, 'stub-score.mjs');
    const argvLog = path.join(dir, 'argv.json');
    fs.writeFileSync(stubScore, `#!/usr/bin/env node
import fs from 'node:fs';
const qIdx = process.argv.indexOf('--quality');
const quality = qIdx >= 0 ? process.argv[qIdx + 1] : 'standard';
const log = fs.existsSync(${JSON.stringify(argvLog)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(argvLog)}, 'utf8')) : [];
log.push({quality, freshAudio: process.argv.includes('--fresh-audio')});
fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(log));
const keepAt = process.argv.indexOf('--keep-lead-vocal');
if (keepAt >= 0)
    fs.writeFileSync(process.argv[keepAt + 1], 'lead vocal');
process.stderr.write('stage:melody\\n');
process.stdout.write(JSON.stringify({
    ok: true,
    version: 2,
    quality,
    duration: 24,
    bpm: 120,
    meter: [4, 4],
    beats: [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5],
    downbeats: [0, 2],
    key: {root: 0, type: 'major', margin: 0.25},
    notes: [
        {id: 1, start: 0, end: 0.95, pitch: 60, beat: 0, durBeats: 2, bar: 1},
        {id: 2, start: 1, end: 1.95, pitch: 64, beat: 2, durBeats: 2, bar: 1},
    ],
    chords: [{bar: 1, beatInBar: 0, start: 0, end: 2, root: 0, quality: 'major', symbol: 'C'}],
    voicesDetected: 1,
    keptLeadVocal: keepAt >= 0,
}) + '\\n');
`);
    const {port, dir: serviceDir} = await startService(t, {
        scoreGenerator: {
            command: [process.execPath, stubScore],
            device: 'cpu',
            whisperModel: 'large-v3',
            maxDurationSeconds: 900,
            gpuGate: null,
        },
    });
    const media = {videoId: 'scorevid123', currentTime: 0.5, duration: 24, paused: false, ended: false, stalled: false, playbackRate: 1, muted: false, volume: 1, adShowing: false};
    const metadata = {host: 'www.youtube.com', videoId: 'scorevid123', title: 'Piano Etude', author: 'Studio Band - Topic', lengthSeconds: 24,
        category: 'Music', musicVideoType: '', description: 'Provided to YouTube by Label\n\nPiano Etude \u00b7 Studio Band\n\nStudies\n\n\u2117 2026 Label',
        musicCards: [], mediaSession: null, ytmByline: ''};
    assert.equal((await report(port, {tabId: 11, sampledAt: Date.now(), heartbeatMs: 5000, media, metadata, next: null})).status, 204);

    const hq = await pagePost(port, '/api/command', {op: 'generateScore', force: true, quality: 'high'});
    assert.equal(hq.status, 200);
    assert.deepEqual(JSON.parse(hq.body), {ok: true});
    const ready = await waitFor(async () => {
        const answer = JSON.parse((await request(port)).body);
        return answer.state.score?.status === 'ready' ? answer : null;
    }, 'high-quality score extraction');
    assert.equal(ready.state.score.quality, 'high', '/api/command must forward quality="high" to generateScore');
    assert.deepEqual(JSON.parse(fs.readFileSync(argvLog, 'utf8')), [{quality: 'high', freshAudio: false}]);
    const vocalsDir = path.join(serviceDir, 'service-state', 'vocals');
    const keptVocals = () => fs.readdirSync(vocalsDir).sort();
    const storedRun = () => JSON.parse(fs.readFileSync(path.join(serviceDir, 'service-state', 'scores', 'scorevid123.json'), 'utf8')).leadVocalRun;
    assert.deepEqual(keptVocals(), [`scorevid123.${storedRun()}.flac`], 'the score names the lead vocal its run kept');
    // Extracted again: the new run's vocal replaces the old one once its score is saved.
    const firstRun = storedRun();
    assert.deepEqual(JSON.parse((await pagePost(port, '/api/command', {op: 'generateScore', force: true, quality: 'standard'})).body), {ok: true});
    await waitFor(() => storedRun() !== firstRun, 'the second extraction');
    assert.deepEqual(keptVocals(), [`scorevid123.${storedRun()}.flac`]);

    const edit = await pagePost(port, '/api/score/edit', {videoId: 'scorevid123', edits: {tempoMul: 2}});
    assert.equal(edit.status, 200);
    const editBody = JSON.parse(edit.body);
    assert.equal(editBody.ok, true);
    assert.equal(editBody.score.edits.tempoMul, 2);

    // A chord the sheet cannot read is refused, logged with its code and
    // place (not its text), and nothing of that edit is stored.
    const badChord = await pagePost(port, '/api/score/edit', {videoId: 'scorevid123', edits: {tempoMul: 1, chordOverrides: {'3:1.5': 'my riff'}}});
    assert.equal(badChord.status, 400);
    assert.deepEqual(JSON.parse(badChord.body), {
        error: 'the chord edit at bar 3 beat 2.5 is not a chord symbol the sheet can read (like C, F#m7, Bb/D)',
        code: 'unreadable_chord',
    });
    await waitFor(async () => /\/api\/score\/edit \(400 unreadable_chord\): the chord edit at bar 3 beat 2\.5/u.test(serviceLog), 'the refused chord edit in the log');
    assert.doesNotMatch(serviceLog, /my riff/u);
    const kept = JSON.parse((await request(port, {urlPath: '/api/score'})).body);
    assert.equal(kept.score.edits.tempoMul, 2);
    assert.equal(kept.score.edits.chordOverrides, undefined);

    // GET /api/score?videoId= serves a stored score by id and rejects invalid ids loudly.
    const byId = await request(port, {urlPath: '/api/score?videoId=scorevid123'});
    assert.equal(byId.status, 200);
    const byIdBody = JSON.parse(byId.body);
    assert.equal(byIdBody.videoId, 'scorevid123');
    assert.equal(byIdBody.status, 'ready');
    assert.equal(byIdBody.score.edits.tempoMul, 2);
    const badScoreId = await request(port, {urlPath: '/api/score?videoId=../budget'});
    assert.equal(badScoreId.status, 400);
    assert.equal(JSON.parse(badScoreId.body).code, 'bad_video_id');
    const midiById = await request(port, {urlPath: '/api/score/midi?videoId=scorevid123'});
    assert.equal(midiById.status, 200);
    assert.equal(midiById.body.slice(0, 4), 'MThd');
    const badMidiId = await request(port, {urlPath: '/api/score/midi?videoId=../budget'});
    assert.equal(badMidiId.status, 400);
    assert.equal(JSON.parse(badMidiId.body).code, 'bad_video_id');

    // The stored-song batch: the listing, and commands that name their song.
    const listing = JSON.parse((await request(port, {urlPath: '/api/stored-scores'})).body);
    assert.deepEqual(listing.songs.map(song => [song.videoId, song.status]), [['scorevid123', 'ready']]);
    assert.equal(listing.extracting, null);
    assert.deepEqual(JSON.parse((await pagePost(port, '/api/command', {op: 'reextractStored', videoId: 'notstored01'})).body),
        {ok: false, error: 'No stored sheet for this song'}, 'the command carries its videoId to the service');

    // The canonical lead sheet of a stored song, at the level asked for.
    const sheetAt = async query => {
        const answer = await request(port, {urlPath: `/api/lead-sheet?${query}`});
        return {status: answer.status, body: JSON.parse(answer.body)};
    };
    const l2 = await sheetAt('videoId=scorevid123&level=L2');
    assert.equal(l2.status, 200);
    assert.deepEqual([l2.body.format, l2.body.level, l2.body.source, l2.body.song],
        ['lead-sheet', 'L2', {kind: 'youtube', videoId: 'scorevid123'}, {title: 'Piano Etude', artist: 'Studio Band'}]);
    assert.deepEqual([l2.body.melody.length, l2.body.chords.length, l2.body.accompaniment.length], [2, 1, 0]);
    const l3 = await sheetAt('videoId=scorevid123&level=L3');
    assert.equal(l3.body.level, 'L3');
    assert.ok(l3.body.accompaniment.length > 0, 'L3 carries the piano left hand');
    assert.deepEqual((await sheetAt('videoId=scorevid123&level=L1')).body.melody, []);
    assert.deepEqual(await sheetAt('videoId=scorevid123&level=L4'), {status: 400, body: {error: 'level must be one of L1, L2, L3', code: 'bad_level'}});
    assert.deepEqual(await sheetAt('videoId=../budget&level=L2'),
        {status: 400, body: {error: 'videoId is not a valid YouTube video id', code: 'bad_video_id'}});
    assert.deepEqual(JSON.parse((await pagePost(port, '/api/command', {op: 'reextractStored', videoId: '../budget'})).body),
        {ok: false, code: 'bad_video_id', error: 'Invalid video id'});
    assert.deepEqual(JSON.parse((await pagePost(port, '/api/command', {op: 'retimeWords', videoId: '../budget'})).body),
        {ok: false, code: 'bad_video_id', error: 'Invalid video id'});
    const badEditId = await pagePost(port, '/api/score/edit', {videoId: '../budget', edits: {tempoMul: 1}});
    assert.equal(badEditId.status, 400);
    assert.equal(JSON.parse(badEditId.body).code, 'bad_video_id');
    assert.deepEqual(await sheetAt('videoId=notstored01&level=L1'),
        {status: 404, body: {error: 'no extracted score for this song; extract its melody first', code: 'no_score'}});
    await waitFor(async () => /\/api\/lead-sheet \(400 bad_video_id\)/u.test(serviceLog), 'the refused traversal videoId in the log');
    await waitFor(async () => /\/api\/lead-sheet \(404 no_score\)/u.test(serviceLog), 'the refused lead-sheet request in the log');
});

test('telemetry logs user actions locally with coalescing and stripping, and CycleSong cycles playing tabs', async t => {
    const {dir, port, gdbus} = await startService(t);
    const commandRequest = () => request(port, {method: 'POST', urlPath: '/api/commands', body: '{}', headers: EXTENSION_HEADERS});
    const answer = result => request(port, {method: 'POST', urlPath: '/api/command-result', body: JSON.stringify(result), headers: EXTENSION_HEADERS});

    // Coalesce rapid setting edits into one record in <stateDir>/events/YYYY-MM.jsonl.
    assert.equal((await pagePost(port, '/api/settings', {changes: {'font-size': 54}})).status, 200);
    assert.equal((await pagePost(port, '/api/settings', {changes: {'font-size': 62}})).status, 200);
    assert.equal((await pagePost(port, '/api/telemetry', {
        events: [{action: 'ui.stage_switch', target: 'pitch', meta: {plainLyrics: 'secret', ok: true}}],
    })).status, 204);
    await gdbus('RecordEvent', JSON.stringify({source: 'desktop', action: 'tray.toggle', target: 'overlay-enabled', before: false, after: true}));

    const events = await waitFor(async () => {
        const list = JSON.parse((await request(port, {urlPath: '/api/telemetry?limit=50'})).body).events;
        return list.some(e => e.action === 'setting.change' && e.target === 'font-size') && list;
    }, 'coalesced setting.change event in telemetry');

    const settingEv = events.find(e => e.action === 'setting.change' && e.target === 'font-size');
    assert.equal(settingEv.before, 48);
    assert.equal(settingEv.after, 62);
    assert.equal(settingEv.meta.steps, 2);

    const uiEv = events.find(e => e.action === 'ui.stage_switch');
    assert.equal(uiEv.source, 'settings');
    assert.equal(uiEv.meta.plainLyrics, undefined);

    assert.ok(events.some(e => e.source === 'desktop' && e.action === 'tray.toggle'));

    const eventsDir = path.join(dir, 'service-state', 'events');
    const jsonlFiles = fs.readdirSync(eventsDir).filter(f => f.endsWith('.jsonl'));
    assert.equal(jsonlFiles.length, 1);
    assert.equal(fs.statSync(path.join(eventsDir, jsonlFiles[0])).mode & 0o077, 0);

    // Report two active playing tabs and verify CycleSong alternates cleanly across them.
    const makeMedia = (videoId, currentTime) => ({
        videoId, currentTime, duration: 180, paused: false, ended: false, stalled: false,
        playbackRate: 1, muted: false, volume: 1, adShowing: false,
    });
    const makeMeta = (videoId, title) => ({
        host: 'www.youtube.com', videoId, title, author: 'Stub Band - Topic', lengthSeconds: 180,
        category: 'Music', musicVideoType: '', musicCards: [], mediaSession: null, ytmByline: '',
        description: `Provided to YouTube by Label\n\n${title} \u00b7 Stub Band\n\nAlbum\n\n\u2117 2024 Label`,
    });
    assert.equal((await report(port, {tabId: 10, sampledAt: Date.now(), heartbeatMs: 5000,
        media: makeMedia('tab10vid001', 1), metadata: makeMeta('tab10vid001', 'First Song'), next: null})).status, 204);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal((await report(port, {tabId: 11, sampledAt: Date.now(), heartbeatMs: 5000,
        media: makeMedia('tab11vid002', 1), metadata: makeMeta('tab11vid002', 'Second Song'), next: null})).status, 204);

    const expectedTabs = [];
    for (let i = 0; i < 3; i++) {
        const held = commandRequest();
        const cyc = gdbus('CycleSong');
        const cmd = JSON.parse((await held).body);
        assert.equal(cmd.op, 'focusTab');
        expectedTabs.push(cmd.tabId);
        assert.equal((await answer({id: cmd.id, ok: true, windowTitle: `Window ${cmd.tabId}`})).status, 204);
        const res = await cyc;
        assert.equal(res.ok, true);
        assert.equal(res.tabCount, 2);
    }
    assert.deepEqual(expectedTabs, [11, 10, 11]);
});

// Audit 254: a range stored broken (by an older version, or written around
// the service) blocked every later write. The service now sets it back to
// the defaults at start and says so in its log.
test('the gjs service repairs a broken stored range and a removed choice at start and logs them', async t => {
    const {port, stored, storedRaw} = await startService(t, {}, {'voice-range-low': '67', 'voice-range-high': '67'},
        {'score-harmony': "'both'"});
    assert.equal(await stored('voice-range-low'), '48');
    assert.equal(await stored('voice-range-high'), '67');
    assert.match(serviceLog, /settings: set voice-range-low, voice-range-high back to the default at start: the highest note of your range must be at least 7/u);
    // Audit 264: GSettings read the removed 'both' as the default but kept it stored, unlogged.
    assert.equal(await storedRaw('score-harmony'), '');
    assert.match(serviceLog, /settings: set score-harmony back to the default at start: it held 'both', and score-harmony must be one of off, below, above/u);
    assert.equal((await pagePost(port, '/api/settings', {changes: {'font-size': 50}})).status, 200);
    await waitFor(async () => await stored('font-size') === '50.0', 'the size in dconf');
});
