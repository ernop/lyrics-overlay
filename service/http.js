// Loopback HTTP API for the browser extension and the settings page.
//
// Requests must name an expected Host (DNS-rebinding guard). Extension
// requests (reports, command requests and results) must be
// application/json from an extension origin or no origin: a web
// page cannot send that content type cross-origin without a CORS
// preflight, which this server never approves. Settings page writes must
// be application/json from the page's own origin. No response carries
// CORS headers.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Soup from 'gi://Soup?version=3.0';

import {PAGE_COMMAND_OPS} from './core.js';
import {readMonitors} from './monitors.js';
import {isReportError, isValidVideoId, parseCommandResult, parseGone, parseReport} from './report-schema.js';
import {isSettingsError} from './settings-store.js';
import {LEVELS, isLeadSheetError, reduceToLevel, validateLeadSheet} from '../shared/lead-sheet.js';
import {buildLeadSheet} from '../shared/lead-sheet-engraver.js';
import {voiceRangeOf} from '../shared/voice-range.js';
import {isProducerError, produceLeadSheet} from '../shared/lead-sheet-producer.js';
import {encodeLeadSheetMidi} from '../shared/score-midi.js';

const MAX_BODY_BYTES = 256 * 1024;
const MAX_TELEMETRY_BATCH = 50;
const EXTENSION_PATHS = new Set(['/api/report', '/api/gone', '/api/commands', '/api/command-result']);
const PAGE_PATHS = new Set([
    '/api/settings', '/api/settings/reset', '/api/command', '/api/pitch/fit',
    '/api/publish-lrclib', '/api/score/edit', '/api/telemetry',
    '/api/song-by-name/find', '/api/song-by-name/sheet',
]);
// The song controls the settings page offers (exported alongside LyricsCore.command).
const PAGE_COMMANDS = PAGE_COMMAND_OPS;
// "Fit to my singing" leaves this much room around what was sung.
const FIT_MARGIN = 1;
const FIT_MIN_SPAN = 12;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** @param {string|Uint8Array} body */
function respond(message, status, contentType, body) {
    message.set_status(status, null);
    message.get_response_headers().append('Cache-Control', 'no-store');
    message.set_response(contentType, Soup.MemoryUse.COPY, typeof body === 'string' ? encoder.encode(body) : body);
}

function respondJson(message, status, value) {
    respond(message, status, 'application/json', JSON.stringify(value));
}

// libsoup (3.6, and master as of 2026-11) closes the connection after
// every 204: writing one drops the length header it must not carry, and
// then takes the response for one that ends at EOF. Saying so keeps the
// add-on from sending its next request on a connection that is closing,
// which would reset that request.
function respondEmpty(message) {
    message.set_status(204, null);
    message.get_response_headers().replace('Connection', 'close');
}

class RequestError extends Error {
    /** `code` is a structured reason for logs and the page, when there is one. */
    constructor(status, text, code = null) {
        super(text);
        this.status = status;
        this.code = code;
    }
}

function readJson(message) {
    const body = message.get_request_body().flatten();
    if (body.get_size() > MAX_BODY_BYTES)
        throw new RequestError(413, 'request too large');
    try {
        return JSON.parse(decoder.decode(body.get_data() ?? new Uint8Array()));
    } catch (error) {
        if (error instanceof SyntaxError)
            throw new RequestError(400, error.message);
        throw error;
    }
}

// Ghostscript's symbol fonts, on nearly every Ubuntu desktop: fontconfig
// takes their symbol encoding for Latin-1, so they pass as English fonts,
// but they draw pictures where the letters go.
const PICTURE_FAMILIES = new Set(['D050000L', 'Standard Symbols PS']);

/** Every installed font family that can write English, by name. */
function fontFamilies() {
    const process = Gio.Subprocess.new(['fc-list', '--format', '%{family[0]}\n', ':lang=en'], Gio.SubprocessFlags.STDOUT_PIPE);
    return new Promise((resolve, reject) => {
        process.communicate_utf8_async(null, null, (_process, result) => {
            try {
                const [, stdout] = process.communicate_utf8_finish(result);
                if (!process.get_successful())
                    throw new Error(`fc-list exited with status ${process.get_exit_status()}`);
                resolve([...new Set(stdout.split('\n').filter(family => family && !PICTURE_FAMILIES.has(family)))]
                    .sort((a, b) => a.localeCompare(b)));
            } catch (error) {
                reject(error);
            }
        });
    });
}

/** The fixed pitch range around what was sung lately. */
function fittedRange(sung, limits) {
    let bottom = Math.floor(sung.low) - FIT_MARGIN;
    let top = Math.ceil(sung.high) + FIT_MARGIN;
    const missing = FIT_MIN_SPAN - (top - bottom);
    if (missing > 0) {
        bottom -= Math.floor(missing / 2);
        top += Math.ceil(missing / 2);
    }
    const shift = Math.max(0, limits.min - bottom) - Math.max(0, top - limits.max);
    return {bottom: bottom + shift, top: top + shift};
}

function queryParam(message, name) {
    const query = message.get_uri()?.get_query() ?? '';
    for (const part of query.split('&')) {
        if (!part)
            continue;
        const eq = part.indexOf('=');
        const rawKey = eq >= 0 ? part.slice(0, eq) : part;
        const rawVal = eq >= 0 ? part.slice(eq + 1) : '';
        try {
            if (decodeURIComponent(rawKey.replace(/\+/gu, ' ')) === name)
                return decodeURIComponent(rawVal.replace(/\+/gu, ' '));
        } catch {
            // Malformed percent-encoding; skip this pair.
        }
    }
    return '';
}

/**
 * The caller must keep the returned server until shutdown: only this
 * JavaScript reference holds it, and once collected it stops listening.
 * @param {{port: number, hostname: string, files: Map<string, {type: string, body: Uint8Array}>,
 *          core: import('./core.js').LyricsCore,
 *          browser: import('./browser-commands.js').BrowserCommands,
 *          addon: import('./addon-version.js').AddonVersion,
 *          settings: import('./settings-store.js').SettingsStore,
 *          pitch: import('./pitch-capture.js').PitchCapture,
 *          furigana?: import('./furigana.js').FuriganaWorker,
 *          telemetry?: import('./telemetry.js').TelemetryLog,
 *          log: (message: string) => void}} options
 * @returns {Soup.Server}
 */
export function startHttp({port, hostname, files, core, browser, addon, settings, pitch, furigana, telemetry = null, log}) {
    // lyrics.localhost:<port> is the browser add-on's address; `hostname` is an extra name, such as a proxy's.
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `lyrics.localhost:${port}`, hostname]);
    const server = new Soup.Server({});

    /** Holds the extension's request open until a command comes or the hold ends. */
    const awaitCommand = message => {
        message.pause();
        browser.listen(outcome => {
            if ('command' in outcome)
                respondJson(message, 200, outcome.command);
            else if (outcome.ended === 'replaced')
                respondJson(message, 409, {error: 'a newer request from a browser took this one’s place'});
            else
                respondEmpty(message);
            message.unpause();
        });
    };

    /** Answers once the promise settles; a rejection is a 500 the log explains. */
    const respondLater = (message, path, promise) => {
        message.pause();
        promise.then(value => respondJson(message, 200, value), error => {
            log(`${path} failed: ${error.message}`);
            respondJson(message, 500, {error: error.message});
        }).finally(() => message.unpause());
    };

    const handleExtension = (message, headers, path) => {
        const origin = headers.get_one('Origin');
        const crossSite = origin === null && headers.get_one('Sec-Fetch-Site') === 'cross-site';
        if (crossSite || (origin !== null && !origin.startsWith('moz-extension://')))
            throw new RequestError(403, 'only the browser extension may call this');
        const [contentType] = headers.get_content_type();
        if (contentType !== 'application/json')
            throw new RequestError(415, 'extension requests are application/json');
        const json = readJson(message);
        switch (path) {
        case '/api/report': {
            const {tabId, addonVersion, message: report} = parseReport(json, Date.now());
            addon.heard(addonVersion);
            core.report(tabId, report);
            break;
        }
        case '/api/gone':
            core.tabGone(parseGone(json));
            break;
        case '/api/commands':
            awaitCommand(message);
            return;
        case '/api/command-result': {
            const {id, result} = parseCommandResult(json);
            if (!browser.answer(id, result))
                throw new RequestError(409, 'that command is no longer waiting');
            break;
        }
        }
        respondEmpty(message);
    };

    const handlePage = (message, headers, path) => {
        if (headers.get_one('Origin') !== `http://${headers.get_one('Host')}`)
            throw new RequestError(403, 'only the settings page may call this');
        const [contentType] = headers.get_content_type();
        if (contentType !== 'application/json')
            throw new RequestError(415, 'settings page requests are application/json');
        const json = readJson(message);
        switch (path) {
        case '/api/telemetry': {
            const batch = Array.isArray(json?.events)
                ? json.events.slice(0, MAX_TELEMETRY_BATCH)
                : (json && typeof json === 'object' ? [json] : []);
            telemetry?.recordBatch(batch, 'settings');
            respondEmpty(message);
            return;
        }
        case '/api/settings': {
            const before = settings.values();
            settings.set(json.changes);
            const after = settings.values();
            for (const key of Object.keys(json.changes))
                telemetry?.recordSettingChange({source: 'settings', key, before: before[key], after: after[key]});
            respondJson(message, 200, {values: after});
            return;
        }
        case '/api/settings/reset': {
            for (const key of json.keys)
                telemetry?.flushSettingKey('settings', key);
            const prev = settings.values();
            settings.reset(json.keys);
            const next = settings.values();
            const before = {};
            const after = {};
            for (const key of json.keys) {
                before[key] = prev[key];
                after[key] = next[key];
            }
            telemetry?.record({
                source: 'settings',
                action: 'setting.reset',
                target: json.keys.join(','),
                before,
                after,
                meta: {keys: json.keys},
            });
            respondJson(message, 200, {values: next});
            return;
        }
        case '/api/command': {
            if (!PAGE_COMMANDS.has(json.op))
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
            else if (json.op === 'retimeWords' || json.op === 'reextractStored')
                cmd = {op: json.op, videoId: typeof json.videoId === 'string' ? json.videoId : null};
            else if (json.op === 'editScore')
                cmd = {
                    op: 'editScore',
                    videoId: typeof json.videoId === 'string' ? json.videoId : null,
                    patch: json.patch,
                    edits: json.edits,
                };
            const outcome = core.command(cmd);
            const meta = {ok: outcome?.ok !== false, error: outcome?.error ?? null};
            if (cmd.op === 'choose') meta.id = cmd.id;
            else if (cmd.op === 'generateScore') Object.assign(meta, {quality: cmd.quality, force: cmd.force, freshAudio: cmd.freshAudio});
            else if (cmd.op === 'analyzeSong' || cmd.op === 'refreshAll') meta.quality = cmd.quality;
            else if (cmd.op === 'searchQuery') Object.assign(meta, {hasArtist: Boolean(cmd.artist), hasTitle: Boolean(cmd.title)});
            else if (cmd.op === 'importLyrics') meta.filename = cmd.filename ?? null;
            else if (cmd.op === 'editScore') meta.editKeys = Object.keys(cmd.patch ?? cmd.edits ?? {});
            telemetry?.record({
                source: 'settings',
                action: `command.${cmd.op}`,
                target: cmd.videoId ?? core.state().videoId ?? undefined,
                meta,
            });
            respondJson(message, 200, outcome);
            return;
        }
        case '/api/song-by-name/find':
        case '/api/song-by-name/sheet': {
            // Answers carry their HTTP status; a refusal is logged with its
            // code (never the song's name) like any other.
            const asked = path.endsWith('/find') ? core.findSongByName(json) : core.makeSheetByName(json);
            message.pause();
            asked.then(answer => {
                const {status = 200, ...body} = answer;
                if (status >= 400) {
                    log(`${path} (${status} ${body.code})`);
                    telemetry?.record({source: 'service', action: 'http.reject', target: path, meta: {status, code: body.code}});
                }
                respondJson(message, status, body);
            }, error => {
                log(`${path} failed: ${error.message}`);
                telemetry?.record({source: 'service', action: 'http.reject', target: path, meta: {status: 500, code: 'internal'}});
                respondJson(message, 500, {ok: false, code: 'internal', error: error.message});
            }).finally(() => message.unpause());
            return;
        }
        case '/api/publish-lrclib': {
            message.pause();
            core.publishToLrclib(json).then(outcome => {
                const status = outcome.status ?? (outcome.ok ? 201 : 400);
                telemetry?.record({
                    source: 'service',
                    action: 'lrclib.publish',
                    target: core.state().videoId ?? undefined,
                    meta: {ok: Boolean(outcome.ok), status, error: outcome.error ?? null},
                });
                respondJson(message, status, outcome);
            }, error => {
                log(`${path} failed: ${error.message}`);
                telemetry?.record({
                    source: 'service',
                    action: 'lrclib.publish',
                    target: core.state().videoId ?? undefined,
                    meta: {ok: false, status: 500, error: error.message},
                });
                respondJson(message, 500, {ok: false, error: error.message});
            }).finally(() => message.unpause());
            return;
        }
        case '/api/pitch/fit': {
            const sung = pitch.recentRange();
            if (!sung)
                throw new RequestError(409, 'nothing was sung in the last 30 seconds');
            const range = fittedRange(sung, settings.describe()['pitch-range-bottom']);
            settings.set({'pitch-range': 'fixed', 'pitch-range-bottom': range.bottom, 'pitch-range-top': range.top});
            telemetry?.record({
                source: 'settings',
                action: 'pitch.fit_range',
                meta: {bottom: range.bottom, top: range.top},
            });
            respondJson(message, 200, {values: settings.values()});
            return;
        }
        case '/api/score/edit': {
            if (!json || typeof json !== 'object' || Array.isArray(json))
                throw new RequestError(400, 'score edit must be a JSON object');
            const targetId = typeof json.videoId === 'string' ? json.videoId : null;
            const outcome = core.editScore({
                videoId: targetId,
                edits: json.edits ?? {},
            });
            telemetry?.record({
                source: 'settings',
                action: 'score.edit',
                target: targetId ?? core.state().videoId ?? undefined,
                meta: {ok: Boolean(outcome.ok), editKeys: Object.keys(json.edits ?? {}), error: outcome.error ?? null},
            });
            if (!outcome.ok)
                throw new RequestError(400, outcome.error, outcome.code);
            respondJson(message, 200, outcome);
            return;
        }
        }
    };

    const handle = (message, path) => {
        const headers = message.get_request_headers();
        if (!allowedHosts.has(headers.get_one('Host') ?? ''))
            throw new RequestError(403, 'unexpected Host');
        const method = message.get_method();
        if (method === 'GET') {
            if (path === '/') {
                message.set_redirect(303, '/settings');
                // Without a length Soup would end the answer by closing the connection.
                message.get_response_headers().set_content_length(0);
                return;
            }
            const file = files.get(path);
            if (file) {
                respond(message, 200, file.type, file.body);
                return;
            }
            switch (path) {
            case '/api/state':
                respondJson(message, 200, {
                    state: core.state(),
                    line: core.line(),
                    addon: addon.describe(),
                    furigana: furigana?.status() ?? {available: false, dict: '', error: ''},
                });
                return;
            case '/api/lyrics':
                respondJson(message, 200, core.activeLyrics());
                return;
            case '/api/score': {
                const videoId = queryParam(message, 'videoId');
                if (videoId) {
                    if (!isValidVideoId(videoId))
                        throw new RequestError(400, 'videoId is not a valid YouTube video id', 'bad_video_id');
                    respondJson(message, 200, core.scoreFor(videoId));
                    return;
                }
                respondJson(message, 200, core.activeScore());
                return;
            }
            case '/api/stored-scores':
                respondJson(message, 200, core.storedScores());
                return;
            case '/api/lead-sheet': {
                const videoId = queryParam(message, 'videoId');
                const level = queryParam(message, 'level');
                if (!videoId)
                    throw new RequestError(400, 'name the song: /api/lead-sheet?videoId=<id>&level=L1|L2|L3', 'no_video_id');
                if (!isValidVideoId(videoId))
                    throw new RequestError(400, 'videoId is not a valid YouTube video id', 'bad_video_id');
                if (!LEVELS.includes(level))
                    throw new RequestError(400, `level must be one of ${LEVELS.join(', ')}`, 'bad_level');
                const source = core.leadSheetSource(videoId);
                if (!source)
                    throw new RequestError(404, 'no extracted score for this song; extract its melody first', 'no_score');
                let produced;
                try {
                    produced = produceLeadSheet(source.score, {
                        lyricLines: source.lyricLines,
                        scaleSnap: settings.values()['score-scale-snap'],
                        song: source.song,
                        source: {kind: 'youtube', videoId},
                        generatedAt: new Date().toISOString(),
                    });
                } catch (error) {
                    if (isProducerError(error) || isLeadSheetError(error))
                        throw new RequestError(422, `lead sheet cannot be made from this score: ${error.message}`, 'unproducible');
                    throw error;
                }
                if (LEVELS.indexOf(level) > LEVELS.indexOf(produced.sheet.level))
                    throw new RequestError(422, `this song's sheet goes up to ${produced.sheet.level}`, 'level_above_sheet');
                respondJson(message, 200, validateLeadSheet(reduceToLevel(produced.sheet, level)));
                return;
            }
            case '/api/score/midi': {
                const videoId = queryParam(message, 'videoId');
                if (videoId && !isValidVideoId(videoId))
                    throw new RequestError(400, 'videoId is not a valid YouTube video id', 'bad_video_id');
                const payload = videoId ? core.scoreFor(videoId) : core.activeScore();
                if (!payload?.score || payload.status !== 'ready') {
                    respondJson(message, 404, {error: videoId ? 'no extracted score for this song yet' : 'no extracted score for the active song yet'});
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
                    respondJson(message, 404, {error: 'score has no notes to export'});
                    return;
                }
                const safeSlug = String(payload.title || payload.videoId || 'lead-sheet')
                    .replace(/[^a-z0-9._-]+/giu, '-')
                    .replace(/^-+|-+$/gu, '')
                    .slice(0, 64) || 'lead-sheet';
                telemetry?.record({
                    source: 'settings',
                    action: 'score.export_midi',
                    target: payload.videoId ?? undefined,
                    meta: {noteCount: sheet.noteCount},
                });
                message.set_status(200, null);
                const headers = message.get_response_headers();
                headers.append('Cache-Control', 'no-store');
                headers.append('Content-Disposition', `attachment; filename="${safeSlug}.mid"`);
                message.set_response('audio/midi', Soup.MemoryUse.COPY, bytes);
                return;
            }
            case '/api/settings':
                respondJson(message, 200, {schema: settings.describe(), values: settings.values()});
                return;
            case '/api/telemetry': {
                const limit = Number(queryParam(message, 'limit')) || 200;
                respondJson(message, 200, {events: telemetry?.readRecent(limit) ?? []});
                return;
            }
            case '/api/furigana': {
                const text = queryParam(message, 'text').slice(0, 500);
                if (!furigana) {
                    respondJson(message, 200, {segments: null, status: {available: false, dict: '', error: 'furigana unavailable'}});
                    return;
                }
                respondLater(message, path, furigana.annotate(text).then(segments => ({
                    segments,
                    status: furigana.status(),
                })));
                return;
            }
            case '/api/fonts':
                respondLater(message, path, fontFamilies().then(families => ({families})));
                return;
            case '/api/microphones':
                respondLater(message, path, pitch.microphones());
                return;
            case '/api/monitors':
                respondLater(message, path, readMonitors().then(monitors => ({monitors})));
                return;
            }
        }
        if (method === 'POST' && EXTENSION_PATHS.has(path)) {
            handleExtension(message, headers, path);
            return;
        }
        if (method === 'POST' && PAGE_PATHS.has(path)) {
            handlePage(message, headers, path);
            return;
        }
        throw new RequestError(404, 'not found');
    };

    server.add_handler(null, (_server, message, path) => {
        try {
            handle(message, path);
        } catch (error) {
            if (error instanceof RequestError) {
                log(`${path} (${error.status}${error.code ? ` ${error.code}` : ''}): ${error.message}`);
                telemetry?.record({source: 'service', action: 'http.reject', target: path, meta: {status: error.status, code: error.code, error: error.message}});
                respondJson(message, error.status, {error: error.message, code: error.code});
            } else if (isReportError(error) || isSettingsError(error)) {
                log(`refused ${path}: ${error.message}`);
                telemetry?.record({source: 'service', action: 'http.reject', target: path, meta: {status: 400, error: error.message}});
                respondJson(message, 400, {error: error.message});
            } else {
                throw error;
            }
        }
    });

    server.listen_local(port, Soup.ServerListenOptions.IPV4_ONLY);
    log(`listening on 127.0.0.1:${port} (${hostname})`);
    return server;
}

/**
 * The files the server sends as they are, by path.
 * @param {string} projectDir
 * @returns {Map<string, {type: string, body: Uint8Array}>}
 */
export function loadStaticFiles(projectDir) {
    const files = new Map();
    const add = (path, relative, type) => {
        const [, body] = GLib.file_get_contents(GLib.build_filenamev([projectDir, ...relative.split('/')]));
        files.set(path, {type, body});
    };
    add('/settings', 'service/settings-page/index.html', 'text/html; charset=utf-8');
    add('/settings.css', 'service/settings-page/settings.css', 'text/css; charset=utf-8');
    add('/settings.js', 'service/settings-page/settings.js', 'text/javascript; charset=utf-8');
    add('/preview.js', 'service/settings-page/preview.js', 'text/javascript; charset=utf-8');
    add('/lead-sheet.js', 'service/settings-page/lead-sheet.js', 'text/javascript; charset=utf-8');
    for (const name of ['harmony.js', 'lead-sheet.js', 'lead-sheet-engraver.js', 'lead-sheet-producer.js', 'lyrics-status.js', 'overlay-geometry.js', 'pitch-layout.js', 'scales.js', 'score-layout.js', 'score-midi.js', 'text-ink.js', 'voice-range.js'])
        add(`/shared/${name}`, `shared/${name}`, 'text/javascript; charset=utf-8');
    // The extension's icon is the product's one mark, so the favicon is that file.
    add('/favicon.svg', 'firefox/icon.svg', 'image/svg+xml');
    return files;
}
