// Loopback HTTP server for the Windows Node.js lyrics-overlay service.
// Preserves every route, Host check, Origin guard, and JSON contract from
// service/http.js, plus local SSE and control routes for the Windows desktop
// overlay process.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import {PAGE_COMMAND_OPS} from '../../service/core.js';
import {isReportError, isValidVideoId, parseCommandResult, parseGone, parseReport} from '../../service/report-schema.js';
import {orderMonitors} from '../../shared/overlay-geometry.js';
import {isLeadSheetError} from '../../shared/lead-sheet.js';
import {buildLeadSheet} from '../../shared/lead-sheet-engraver.js';
import {voiceRangeOf} from '../../shared/voice-range.js';
import {isProducerError} from '../../shared/lead-sheet-producer.js';
import {encodeLeadSheetMidi} from '../../shared/score-midi.js';
import {isSettingsError} from './settings-store.js';

const MAX_BODY_BYTES = 256 * 1024;
const EXTENSION_PATHS = new Set(['/api/report', '/api/gone', '/api/commands', '/api/command-result']);
const PAGE_PATHS = new Set(['/api/settings', '/api/settings/reset', '/api/command', '/api/pitch/fit', '/api/publish-lrclib', '/api/score/edit']);
const DESKTOP_POST_PATHS = new Set(['/api/desktop/focus-song', '/api/desktop/open-settings', '/api/desktop/settings', '/api/desktop/monitors', '/api/desktop/fonts']);

const DEFAULT_MONITORS = Object.freeze([
    Object.freeze({index: 0, x: 0, y: 0, width: 1920, height: 1080, scale: 1, primary: true, label: 'Primary (1920\u00d71080)'}),
]);

const DEFAULT_FONTS = Object.freeze([
    'Arial', 'Calibri', 'Cambria', 'Candara', 'Comic Sans MS', 'Consolas',
    'Constantia', 'Corbel', 'Courier New', 'Georgia', 'Impact', 'Segoe UI',
    'Tahoma', 'Times New Roman', 'Trebuchet MS', 'Verdana',
]);

class RequestError extends Error {
    /** `code` is a structured reason for logs and the page, when there is one. */
    constructor(status, text, code = null) {
        super(text);
        this.status = status;
        this.code = code;
    }
}

function respond(res, status, contentType, body, extraHeaders = null) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    const headers = {
        'Content-Type': contentType,
        'Content-Length': String(buf.length),
        'Cache-Control': 'no-store',
        ...(extraHeaders ?? {}),
    };
    res.writeHead(status, headers);
    res.end(buf);
}

function respondJson(res, status, value) {
    respond(res, status, 'application/json', JSON.stringify(value));
}

function respondEmpty(res) {
    res.writeHead(204, {'Cache-Control': 'no-store'});
    res.end();
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let rejected = false;
        req.on('data', chunk => {
            if (rejected)
                return;
            total += chunk.length;
            if (total > MAX_BODY_BYTES) {
                rejected = true;
                reject(new RequestError(413, 'request too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (rejected)
                return;
            try {
                const text = Buffer.concat(chunks).toString('utf8');
                resolve(JSON.parse(text));
            } catch (error) {
                reject(new RequestError(400, error.message));
            }
        });
        req.on('error', error => {
            if (!rejected) {
                rejected = true;
                reject(error);
            }
        });
    });
}

function contentTypeBase(req) {
    const raw = String(req.headers['content-type'] ?? '');
    return raw.split(';')[0].trim().toLowerCase();
}

export function loadStaticFiles(projectDir) {
    const files = new Map();
    const add = (urlPath, relative, type) => {
        const full = path.join(projectDir, ...relative.split('/'));
        files.set(urlPath, {type, body: fs.readFileSync(full)});
    };
    add('/settings', 'service/settings-page/index.html', 'text/html; charset=utf-8');
    add('/settings.css', 'service/settings-page/settings.css', 'text/css; charset=utf-8');
    add('/settings.js', 'service/settings-page/settings.js', 'text/javascript; charset=utf-8');
    add('/preview.js', 'service/settings-page/preview.js', 'text/javascript; charset=utf-8');
    add('/lead-sheet.js', 'service/settings-page/lead-sheet.js', 'text/javascript; charset=utf-8');
    for (const name of ['harmony.js', 'lead-sheet.js', 'lead-sheet-engraver.js', 'lead-sheet-producer.js', 'lyrics-status.js', 'overlay-geometry.js', 'pitch-layout.js', 'scales.js', 'score-layout.js', 'score-midi.js', 'text-ink.js', 'voice-range.js'])
        add(`/shared/${name}`, `shared/${name}`, 'text/javascript; charset=utf-8');
    add('/favicon.svg', 'firefox/icon.svg', 'image/svg+xml');
    return files;
}

function normalizeMonitors(list) {
    if (!Array.isArray(list) || !list.length)
        throw new RequestError(400, 'monitors must be a non-empty array');
    const clean = list.map(entry => {
        if (!entry || typeof entry !== 'object')
            throw new RequestError(400, 'monitor entry must be an object');
        const x = Number(entry.x);
        const y = Number(entry.y);
        const width = Math.max(1, Math.round(Number(entry.width)));
        const height = Math.max(1, Math.round(Number(entry.height)));
        const scale = Number(entry.scale) > 0 ? Number(entry.scale) : 1;
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height))
            throw new RequestError(400, 'monitor dimensions must be finite numbers');
        return {x: Math.round(x), y: Math.round(y), width, height, scale, primary: Boolean(entry.primary)};
    });
    return orderMonitors(clean).map((mon, index) => ({
        index,
        ...mon,
        label: mon.primary ? `Primary (${mon.width}\u00d7${mon.height})` : `Monitor ${index + 1} (${mon.width}\u00d7${mon.height})`,
    }));
}

export function startHttp({port, hostname, files, core, browser, addon, settings, log}) {
    const allowedHosts = new Set([hostname]);
    const registerPortHosts = boundPort => {
        allowedHosts.add(`127.0.0.1:${boundPort}`);
        allowedHosts.add(`localhost:${boundPort}`);
        allowedHosts.add(`lyrics.localhost:${boundPort}`);
    };
    if (port > 0)
        registerPortHosts(port);
    /** @type {Set<http.ServerResponse>} */
    const sseClients = new Set();
    let monitors = [...DEFAULT_MONITORS];
    let fonts = [...DEFAULT_FONTS];

    function broadcast(eventName, payload) {
        if (!sseClients.size)
            return;
        const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
        for (const client of [...sseClients]) {
            try {
                client.write(frame);
            } catch {
                sseClients.delete(client);
            }
        }
    }

    function requireDesktopClient(req) {
        if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined)
            throw new RequestError(403, 'desktop endpoint refuses browser requests');
        if (req.headers['x-lyrics-desktop'] !== '1')
            throw new RequestError(403, 'missing desktop client header');
    }

    async function handleExtension(req, res, urlPath) {
        const origin = req.headers.origin ?? null;
        const crossSite = origin === null && req.headers['sec-fetch-site'] === 'cross-site';
        if (crossSite || (origin !== null && !origin.startsWith('moz-extension://')))
            throw new RequestError(403, 'only the browser extension may call this');
        if (contentTypeBase(req) !== 'application/json')
            throw new RequestError(415, 'extension requests are application/json');
        const json = await readJsonBody(req);
        switch (urlPath) {
        case '/api/report': {
            const {tabId, addonVersion, message: report} = parseReport(json, Date.now());
            addon.heard(addonVersion);
            core.report(tabId, report);
            respondEmpty(res);
            return;
        }
        case '/api/gone':
            core.tabGone(parseGone(json));
            respondEmpty(res);
            return;
        case '/api/commands':
            browser.listen(outcome => {
                if (res.writableEnded)
                    return;
                if ('command' in outcome)
                    respondJson(res, 200, outcome.command);
                else if (outcome.ended === 'replaced')
                    respondJson(res, 409, {error: 'a newer request from a browser took this one\u2019s place'});
                else
                    respondEmpty(res);
            });
            return;
        case '/api/command-result': {
            const {id, result} = parseCommandResult(json);
            if (!browser.answer(id, result))
                throw new RequestError(409, 'that command is no longer waiting');
            respondEmpty(res);
            return;
        }
        }
    }

    async function handlePage(req, res, urlPath) {
        const host = req.headers.host ?? '';
        if (req.headers.origin !== `http://${host}`)
            throw new RequestError(403, 'only the settings page may call this');
        if (contentTypeBase(req) !== 'application/json')
            throw new RequestError(415, 'settings page requests are application/json');
        const json = await readJsonBody(req);
        switch (urlPath) {
        case '/api/settings':
            settings.set(json.changes);
            respondJson(res, 200, {values: settings.values()});
            return;
        case '/api/settings/reset':
            settings.reset(json.keys);
            respondJson(res, 200, {values: settings.values()});
            return;
        case '/api/command': {
            if (!PAGE_COMMAND_OPS.has(json.op))
                throw new RequestError(400, `the page cannot send ${JSON.stringify(json.op)}`);
            let cmd = {op: json.op};
            if (json.op === 'choose')
                cmd = {op: 'choose', id: json.id};
            else if (json.op === 'searchQuery')
                cmd = {op: 'searchQuery', artist: json.artist, title: json.title};
            else if (json.op === 'importLyrics')
                cmd = {op: 'importLyrics', filename: json.filename, text: json.text};
            else if (json.op === 'saveEditedLyrics')
                cmd = {
                    op: 'saveEditedLyrics',
                    artistName: json.artistName,
                    trackName: json.trackName,
                    albumName: json.albumName,
                    duration: json.duration,
                    text: json.text,
                };
            else if (json.op === 'generateScore')
                cmd = {
                    op: 'generateScore',
                    force: Boolean(json.force),
                    quality: json.quality,
                    freshAudio: Boolean(json.freshAudio),
                };
            else if (json.op === 'analyzeSong' || json.op === 'refreshAll')
                cmd = {op: json.op, quality: json.quality};
            else if (json.op === 'editScore')
                cmd = {
                    op: 'editScore',
                    videoId: typeof json.videoId === 'string' ? json.videoId : null,
                    patch: json.patch,
                    edits: json.edits,
                };
            respondJson(res, 200, core.command(cmd));
            return;
        }
        case '/api/publish-lrclib': {
            const outcome = await core.publishToLrclib(json);
            respondJson(res, outcome.status ?? (outcome.ok ? 201 : 400), outcome);
            return;
        }
        case '/api/pitch/fit':
            throw new RequestError(409, 'pitch capture is not enabled on Windows');
        case '/api/score/edit': {
            if (!json || typeof json !== 'object' || Array.isArray(json))
                throw new RequestError(400, 'score edit must be a JSON object');
            const outcome = core.editScore({
                videoId: typeof json.videoId === 'string' ? json.videoId : null,
                edits: json.edits ?? {},
            });
            if (!outcome.ok)
                throw new RequestError(400, outcome.error, outcome.code);
            respondJson(res, 200, outcome);
            return;
        }
        }
    }

    async function handleDesktopPost(req, res, urlPath) {
        requireDesktopClient(req);
        if (contentTypeBase(req) !== 'application/json')
            throw new RequestError(415, 'desktop requests are application/json');
        const json = await readJsonBody(req);
        switch (urlPath) {
        case '/api/desktop/focus-song': {
            const tabId = core.activeTabId();
            if (tabId === null) {
                respondJson(res, 200, {ok: false, error: 'no song is playing'});
                return;
            }
            const result = await browser.send({op: 'focusTab', tabId});
            respondJson(res, 200, result);
            return;
        }
        case '/api/desktop/open-settings': {
            const result = await browser.send({op: 'openSettings'});
            respondJson(res, 200, result);
            return;
        }
        case '/api/desktop/settings':
            settings.set(json.changes);
            respondJson(res, 200, {values: settings.values()});
            return;
        case '/api/desktop/monitors':
            monitors = normalizeMonitors(json.monitors);
            respondJson(res, 200, {monitors});
            return;
        case '/api/desktop/fonts': {
            if (!Array.isArray(json.families) || !json.families.every(f => typeof f === 'string'))
                throw new RequestError(400, 'families must be an array of font names');
            fonts = [...new Set(json.families.map(f => f.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
            respondJson(res, 200, {count: fonts.length});
            return;
        }
        }
    }

    const server = http.createServer(async (req, res) => {
        const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
        const urlPath = parsed.pathname;
        try {
            const host = req.headers.host ?? '';
            if (!allowedHosts.has(host))
                throw new RequestError(403, 'unexpected Host');
            if (req.method === 'GET') {
                if (urlPath === '/') {
                    res.writeHead(303, {Location: '/settings', 'Content-Length': '0', 'Cache-Control': 'no-store'});
                    res.end();
                    return;
                }
                const file = files.get(urlPath);
                if (file) {
                    respond(res, 200, file.type, file.body);
                    return;
                }
                switch (urlPath) {
                case '/api/state':
                    respondJson(res, 200, {
                        state: core.state(),
                        line: core.line(),
                        addon: addon.describe(),
                        furigana: {available: false, dict: '', error: ''},
                    });
                    return;
                case '/api/lyrics':
                    respondJson(res, 200, core.activeLyrics());
                    return;
                case '/api/score': {
                    const videoId = parsed.searchParams.get('videoId') ?? '';
                    if (videoId) {
                        if (!isValidVideoId(videoId))
                            throw new RequestError(400, 'videoId is not a valid YouTube video id', 'bad_video_id');
                        respondJson(res, 200, core.scoreFor(videoId));
                        return;
                    }
                    respondJson(res, 200, core.activeScore());
                    return;
                }
                case '/api/score/midi': {
                    const videoId = parsed.searchParams.get('videoId') ?? '';
                    if (videoId && !isValidVideoId(videoId))
                        throw new RequestError(400, 'videoId is not a valid YouTube video id', 'bad_video_id');
                    const payload = videoId ? core.scoreFor(videoId) : core.activeScore();
                    if (!payload?.score || payload.status !== 'ready') {
                        respondJson(res, 404, {error: videoId ? 'no extracted score for this song yet' : 'no extracted score for the active song yet'});
                        return;
                    }
                    const vals = settings.values();
                    let sheet;
                    try {
                        sheet = buildLeadSheet(payload.score, {
                            lyricLines: payload.lyricsLines ?? [],
                            scaleSnap: vals['score-scale-snap'],
                            harmony: vals['score-harmony'],
                            voiceRange: voiceRangeOf(vals),
                            voiceMode: vals['score-voices'],
                        });
                    } catch (error) {
                        if (isProducerError(error) || isLeadSheetError(error))
                            throw new RequestError(422, `lead sheet cannot be made from this score: ${error.message}`);
                        throw error;
                    }
                    const bytes = encodeLeadSheetMidi(sheet, {title: payload.title || 'Lead Sheet'});
                    if (!bytes) {
                        respondJson(res, 404, {error: 'score has no notes to export'});
                        return;
                    }
                    const safeSlug = String(payload.title || payload.videoId || 'lead-sheet')
                        .replace(/[^a-z0-9._-]+/giu, '-')
                        .replace(/^-+|-+$/gu, '')
                        .slice(0, 64) || 'lead-sheet';
                    respond(res, 200, 'audio/midi', Buffer.from(bytes), {
                        'Content-Disposition': `attachment; filename="${safeSlug}.mid"`,
                    });
                    return;
                }
                case '/api/settings':
                    respondJson(res, 200, {schema: settings.describe(), values: settings.values()});
                    return;
                case '/api/furigana':
                    respondJson(res, 200, {segments: null, status: {available: false, dict: '', error: 'furigana unavailable'}});
                    return;
                case '/api/fonts':
                    respondJson(res, 200, {families: fonts});
                    return;
                case '/api/microphones':
                    respondJson(res, 200, {microphones: [], defaultName: ''});
                    return;
                case '/api/monitors':
                    respondJson(res, 200, {monitors});
                    return;
                case '/api/desktop/events': {
                    requireDesktopClient(req);
                    res.writeHead(200, {
                        'Content-Type': 'text/event-stream; charset=utf-8',
                        'Cache-Control': 'no-store',
                        'Connection': 'keep-alive',
                    });
                    sseClients.add(res);
                    const init = {state: core.state(), line: core.line(), settings: settings.values()};
                    res.write(`event: init\ndata: ${JSON.stringify(init)}\n\n`);
                    const keepAlive = setInterval(() => {
                        if (!res.writableEnded)
                            res.write(': keepalive\n\n');
                    }, 20_000);
                    keepAlive.unref();
                    req.on('close', () => {
                        clearInterval(keepAlive);
                        sseClients.delete(res);
                    });
                    return;
                }
                }
            }
            if (req.method === 'POST' && EXTENSION_PATHS.has(urlPath)) {
                await handleExtension(req, res, urlPath);
                return;
            }
            if (req.method === 'POST' && PAGE_PATHS.has(urlPath)) {
                await handlePage(req, res, urlPath);
                return;
            }
            if (req.method === 'POST' && DESKTOP_POST_PATHS.has(urlPath)) {
                await handleDesktopPost(req, res, urlPath);
                return;
            }
            throw new RequestError(404, 'not found');
        } catch (error) {
            if (res.writableEnded)
                return;
            if (error instanceof RequestError) {
                log(`${urlPath} (${error.status}${error.code ? ` ${error.code}` : ''}): ${error.message}`);
                respondJson(res, error.status, {error: error.message, code: error.code});
            } else if (isReportError(error) || isSettingsError(error)) {
                log(`refused ${urlPath}: ${error.message}`);
                respondJson(res, 400, {error: error.message});
            } else {
                log(`${urlPath} failed: ${error.message}`);
                respondJson(res, 500, {error: error.message});
            }
        }
    });

    server.listen(port, '127.0.0.1', () => {
        const boundPort = server.address().port;
        registerPortHosts(boundPort);
        log(`listening on 127.0.0.1:${boundPort} (${hostname})`);
    });

    return {
        server,
        emitState: state => broadcast('state', state),
        emitLine: line => broadcast('line', line),
        emitSettings: values => broadcast('settings', values),
        close: () => {
            for (const client of [...sseClients]) {
                try {
                    client.end();
                } catch {
                    // Ignore closed stream during shutdown.
                }
            }
            sseClients.clear();
            return new Promise(resolve => {
                server.close(() => resolve());
                server.closeAllConnections();
            });
        },
    };
}
