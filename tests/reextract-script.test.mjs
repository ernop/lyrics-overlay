import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts', 'reextract-stored-songs.mjs');

// A stand-in service: one stored song; `onRun(state, n)` decides how the
// n-th run (from 1) ends, by changing `state.song` after the first poll.
async function standIn(t, onRun) {
    const state = {
        song: {videoId: 'storedA0001', status: 'ready', at: 1000, retimable: true, failure: null, yieldedAt: null},
        extracting: null,
        waiting: null,
        runs: 0,
        // How many polls a run first spends waiting for a cancelled run to exit.
        waitPolls: 0,
    };
    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            if (req.method === 'GET' && req.url === '/api/stored-scores') {
                const answer = {extracting: state.extracting, waiting: state.waiting, songs: [structuredClone(state.song)]};
                if (state.waiting && state.waitPolls-- <= 1) {
                    state.extracting = state.waiting;
                    state.waiting = null;
                } else if (state.extracting) {
                    // The run ends between this answer and the next poll.
                    state.extracting = null;
                    onRun(state, state.runs);
                }
                res.end(JSON.stringify(answer));
            } else if (req.method === 'POST' && req.url === '/api/command' && JSON.parse(body).op === 'reextractStored') {
                state.runs++;
                if (state.waitPolls)
                    state.waiting = state.song.videoId;
                else
                    state.extracting = state.song.videoId;
                res.end(JSON.stringify({ok: true}));
            } else {
                res.statusCode = 404;
                res.end(JSON.stringify({error: 'not here'}));
            }
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    return {state, url: `http://127.0.0.1:${server.address().port}`};
}

function run(url, extra = []) {
    return new Promise(resolve => {
        execFile(process.execPath, [script, '--extracted-before', '2026-01-01T00:00', '--service-url', url, ...extra],
            {timeout: 60_000}, (error, stdout, stderr) => resolve({code: error ? error.code : 0, stdout, stderr}));
    });
}

test('the stored-song batch exits 2 when its --before-each check fails', async t => {
    const {state, url} = await standIn(t, () => {});
    const out = await run(url, ['--before-each', 'exit 3']);
    assert.equal(out.code, 2);
    assert.match(out.stdout, /stopped early: "exit 3" exited with status 3/u);
    assert.equal(state.runs, 0);
});

test('the stored-song batch tries a song again only when the service says it stepped aside', async t => {
    const {state, url} = await standIn(t, (s, n) => {
        if (n === 1)
            s.song.yieldedAt = 5000;
        else
            s.song.at = 9000;
    });
    const out = await run(url);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /storedA0001: stepped aside for the song playing/u);
    assert.match(out.stdout, /storedA0001: done in/u);
    assert.equal(state.runs, 2);
});

test('the stored-song batch stops on a run that ends with no reported outcome', async t => {
    const {state, url} = await standIn(t, () => {});
    const out = await run(url);
    assert.notEqual(out.code, 0);
    assert.match(out.stderr, /storedA0001: the run ended with no outcome the service reported/u);
    assert.equal(state.runs, 1, 'not retried');
});

test('the stored-song batch waits through a run the service accepted but has not started yet', async t => {
    const {state, url} = await standIn(t, s => { s.song.at = 9000; });
    state.waitPolls = 2;
    const out = await run(url);
    assert.equal(out.code, 0, out.stderr);
    assert.match(out.stdout, /storedA0001: done in/u);
    assert.equal(state.runs, 1);
});
