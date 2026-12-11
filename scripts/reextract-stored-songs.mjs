#!/usr/bin/env node
// Re-extracts the melody of every stored song extracted before a given time,
// after a change to the extractor (docs/operations.md, "Re-extract stored
// songs"). The running service does the work (`reextractStored`), one song at
// a time in the GPU gate's backfill lane; this script only picks the songs,
// starts each and waits for it. Prints video ids, never lyrics.
//
//   node scripts/reextract-stored-songs.mjs --extracted-before <date-time> [--list] [--max N] [--before-each "<command>"] [--service-url <url>]
//
// --extracted-before  songs whose sheet is older than this (ISO 8601, e.g. 2026-12-10T17:00)
// --list              print what would be re-extracted and stop
// --max N             stop after N songs
// --before-each       a command run before each song; the batch stops when it fails (exit status 2)
// --service-url       the service to drive (tests); default: this computer, settings.json's port
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const POLL_MS = 3000;
const BUSY_WAIT_MS = 30_000;
// A standard extraction takes one to three minutes; a song past this is stuck.
const SONG_LIMIT_MS = 30 * 60_000;

function parseArgs(argv) {
    const args = {list: false, max: Infinity, beforeEach: '', before: NaN, serviceUrl: ''};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--list')
            args.list = true;
        else if (arg === '--extracted-before') {
            args.before = Date.parse(argv[++i] ?? '');
            if (!Number.isFinite(args.before))
                throw new Error('--extracted-before needs a date and time, like 2026-12-10T17:00');
        }
        else if (arg === '--max') {
            args.max = Number(argv[++i]);
            if (!Number.isInteger(args.max) || args.max < 1)
                throw new Error('--max needs a whole number of songs');
        } else if (arg === '--service-url') {
            args.serviceUrl = argv[++i] ?? '';
            if (!/^http:\/\/127\.0\.0\.1:\d+$/u.test(args.serviceUrl))
                throw new Error('--service-url takes http://127.0.0.1:<port>');
        } else if (arg === '--before-each') {
            args.beforeEach = argv[++i] ?? '';
            if (!args.beforeEach)
                throw new Error('--before-each needs a command');
        } else {
            throw new Error(`unknown argument ${arg}`);
        }
    }
    if (!Number.isFinite(args.before))
        throw new Error('name which sheets to re-extract: --extracted-before <date-time>');
    return args;
}

const args = parseArgs(process.argv.slice(2));
function servicePort() {
    const settings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
    if (!Number.isInteger(settings.port))
        throw new Error('settings.json has no port for the service');
    return settings.port;
}
const base = args.serviceUrl || `http://127.0.0.1:${servicePort()}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function api(method, apiPath, body) {
    const res = await fetch(`${base}${apiPath}`, {
        method,
        // Page commands are taken only from the service's own origin.
        headers: {'Content-Type': 'application/json', Origin: base},
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new Error(`${method} ${apiPath}: HTTP ${res.status}, not JSON: ${text.slice(0, 120)}`);
    }
    // A refused command (400) carries its reason; the caller reads it.
    if (!res.ok && !(res.status === 400 && parsed && parsed.ok === false))
        throw new Error(`${method} ${apiPath}: HTTP ${res.status} ${parsed?.error ?? ''}`);
    return parsed;
}

const stored = () => api('GET', '/api/stored-scores');
const pending = list => list.songs.filter(song => song.status === 'ready' && song.at < args.before);
const clock = () => new Date().toTimeString().slice(0, 8);

const first = await stored();
const todo = pending(first);
console.log(`${first.songs.length} stored scores, ${todo.length} to re-extract`);
if (args.list) {
    for (const song of todo)
        console.log(`  ${song.videoId}`);
    process.exit(0);
}

const failed = [];
let done = 0;
let stoppedBy = '';
for (const {videoId} of todo) {
    if (done >= args.max)
        break;
    if (args.beforeEach) {
        try {
            execFileSync('sh', ['-c', args.beforeEach], {stdio: 'inherit'});
        } catch (error) {
            stoppedBy = `"${args.beforeEach}" exited with status ${error.status}`;
            console.log(`${clock()} stopping: ${stoppedBy}`);
            break;
        }
    }
    const started = Date.now();
    let outcome = null;
    while (!outcome) {
        if (Date.now() - started > SONG_LIMIT_MS)
            throw new Error(`${videoId} has not finished in ${SONG_LIMIT_MS / 60_000} minutes; the batch stops here`);
        const before = (await stored()).songs.find(song => song.videoId === videoId);
        const answer = await api('POST', '/api/command', {op: 'reextractStored', videoId});
        if (!answer.ok) {
            if (!answer.busy)
                throw new Error(`${videoId}: the service refused to re-extract it: ${answer.error}`);
            console.log(`${clock()} ${videoId}: waiting (${answer.error})`);
            await sleep(BUSY_WAIT_MS);
            continue;
        }
        console.log(`${clock()} ${videoId}: extracting`);
        let after;
        do {
            await sleep(POLL_MS);
            const list = await stored();
            after = list.songs.find(song => song.videoId === videoId);
            // `waiting`: accepted, starting once a cancelled run has exited.
            if (list.extracting !== videoId && list.waiting !== videoId)
                break;
        } while (Date.now() - started < SONG_LIMIT_MS);
        if (after.failure && after.failure.at > (before.failure?.at ?? 0)) {
            if (after.failure.busy) {
                console.log(`${clock()} ${videoId}: the GPU stayed busy; trying again`);
                await sleep(BUSY_WAIT_MS);
                continue;
            }
            outcome = {ok: false, error: after.failure.error};
        } else if (after.at !== before.at && after.status === 'ready' && after.retimable) {
            outcome = {ok: true};
        } else if (after.at !== before.at) {
            throw new Error(`${videoId}: re-extracted, but the score is ${after.status} and ${after.retimable ? '' : 'cannot be re-timed'}`);
        } else if (after.yieldedAt !== null && after.yieldedAt > (before.yieldedAt ?? 0)) {
            // It stepped aside for the song playing; try again once that is done.
            console.log(`${clock()} ${videoId}: stepped aside for the song playing`);
        } else {
            // Cancelled from the page, or the service restarted: nothing says why.
            throw new Error(`${videoId}: the run ended with no outcome the service reported (cancelled, or the service restarted?); the batch stops here`);
        }
    }
    done++;
    const seconds = Math.round((Date.now() - started) / 1000);
    if (outcome.ok) {
        console.log(`${clock()} ${videoId}: done in ${seconds} s (${done} of ${todo.length})`);
    } else {
        failed.push({videoId, error: outcome.error});
        console.log(`${clock()} ${videoId}: failed after ${seconds} s, its sheet is kept: ${outcome.error}`);
    }
}

const left = pending(await stored()).length;
console.log(`${done} songs tried, ${failed.length} failed, ${left} still to re-extract`);
for (const {videoId, error} of failed)
    console.log(`  failed ${videoId}: ${error}`);
if (stoppedBy)
    console.log(`stopped early: ${stoppedBy}`);
process.exit(stoppedBy ? 2 : failed.length ? 1 : 0);
