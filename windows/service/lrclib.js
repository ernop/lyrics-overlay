// LRCLIB search and anonymous publish client for Node.js (Windows service).
// Carries only track metadata/lyrics and a generic browser User-Agent.

import crypto from 'node:crypto';
import {Worker} from 'node:worker_threads';

import {ProviderRateLimit, retryAtFromHeader} from '../../shared/budget.js';

const TIMEOUT_MS = 15_000;
const HTTP_OK = 200;
const HTTP_TOO_MANY_REQUESTS = 429;
const USER_AGENT = 'Mozilla/5.0';

function jsonErrorDetail(status, bodyText) {
    try {
        const parsed = JSON.parse(bodyText);
        if (typeof parsed?.message === 'string' && parsed.message.trim())
            return `HTTP ${status}: ${parsed.message.trim()}`;
    } catch {
        // Non-JSON error body; fall back to HTTP status below.
    }
    return `HTTP ${status}`;
}

const POW_WORKER_CODE = `
import crypto from 'node:crypto';
import {parentPort, workerData} from 'node:worker_threads';
const {prefix, targetHex} = workerData;
const target = Buffer.from(targetHex.trim(), 'hex');
if (target.length !== 32)
    throw new Error('target must be 32 bytes (64 hex chars)');
for (let nonce = 0; ; nonce++) {
    const digest = crypto.createHash('sha256').update(prefix + String(nonce)).digest();
    if (Buffer.compare(digest, target) <= 0) {
        parentPort.postMessage(String(nonce));
        break;
    }
}
`;

export function solvePowChallenge(prefix, targetHex) {
    const target = Buffer.from(String(targetHex).trim(), 'hex');
    if (target.length !== 32)
        return Promise.reject(new Error(`target must be 32 bytes (64 hex chars), got ${target.length}`));
    // Quick synchronous pass for easy challenges (such as tests).
    for (let nonce = 0; nonce < 10_000; nonce++) {
        const digest = crypto.createHash('sha256').update(`${prefix}${nonce}`).digest();
        if (Buffer.compare(digest, target) <= 0)
            return Promise.resolve(String(nonce));
    }
    return new Promise((resolve, reject) => {
        const worker = new Worker(POW_WORKER_CODE, {
            eval: true,
            workerData: {prefix: String(prefix), targetHex: String(targetHex)},
        });
        let settled = false;
        worker.on('message', nonce => {
            settled = true;
            worker.terminate();
            resolve(String(nonce));
        });
        worker.on('error', error => {
            if (!settled) {
                settled = true;
                reject(error);
            }
        });
        worker.on('exit', code => {
            if (!settled) {
                settled = true;
                reject(new Error(`proof-of-work worker exited with code ${code}`));
            }
        });
    });
}

export function createLrclibSearch(baseUrl) {
    const root = baseUrl.replace(/\/+$/u, '');
    return async ({artist, title}) => {
        const params = new URLSearchParams({track_name: title});
        if (artist)
            params.set('artist_name', artist);
        const response = await fetch(`${root}/api/search?${params.toString()}`, {
            headers: {'Accept': 'application/json', 'User-Agent': USER_AGENT},
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (response.status === HTTP_TOO_MANY_REQUESTS)
            throw new ProviderRateLimit(retryAtFromHeader(response.headers.get('retry-after'), Date.now()));
        if (response.status !== HTTP_OK)
            throw new Error(`HTTP ${response.status}`);
        const answer = await response.json();
        if (!Array.isArray(answer))
            throw new Error('answer is not a list');
        return answer;
    };
}

export function createLrclibPublisher(baseUrl) {
    const root = baseUrl.replace(/\/+$/u, '');
    return async ({trackName, artistName, albumName, duration, plainLyrics, syncedLyrics}) => {
        const challengeRes = await fetch(`${root}/api/request-challenge`, {
            method: 'POST',
            headers: {'Accept': 'application/json', 'Content-Type': 'application/json', 'User-Agent': USER_AGENT},
            body: '',
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const challengeText = await challengeRes.text();
        if (challengeRes.status === HTTP_TOO_MANY_REQUESTS)
            throw new ProviderRateLimit(retryAtFromHeader(challengeRes.headers.get('retry-after'), Date.now()));
        if (challengeRes.status < 200 || challengeRes.status >= 300)
            throw new Error(`LRCLIB challenge failed (${jsonErrorDetail(challengeRes.status, challengeText)})`);
        let challenge;
        try {
            challenge = JSON.parse(challengeText);
        } catch {
            throw new Error('LRCLIB challenge returned invalid JSON');
        }
        if (typeof challenge?.prefix !== 'string' || typeof challenge?.target !== 'string')
            throw new Error('LRCLIB challenge lacked prefix or target');

        const nonce = await solvePowChallenge(challenge.prefix, challenge.target);

        const publishRes = await fetch(`${root}/api/publish`, {
            method: 'POST',
            headers: {
                'Accept': 'application/json',
                'Content-Type': 'application/json',
                'User-Agent': USER_AGENT,
                'X-Publish-Token': `${challenge.prefix}:${nonce}`,
            },
            body: JSON.stringify({trackName, artistName, albumName, duration, plainLyrics, syncedLyrics}),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const publishText = await publishRes.text();
        if (publishRes.status === HTTP_TOO_MANY_REQUESTS)
            throw new ProviderRateLimit(retryAtFromHeader(publishRes.headers.get('retry-after'), Date.now()));
        if (publishRes.status < 200 || publishRes.status >= 300)
            throw new Error(`LRCLIB publish failed (${jsonErrorDetail(publishRes.status, publishText)})`);
        return {ok: true, status: publishRes.status};
    };
}
