// JSON files under the state directory, written atomically (Node.js port of service/store.js):
//   videos/<videoId>.json   per-video lookup, candidates, choice, rejections, offset
//   searches/<sha1>.json    LRCLIB search answers, pruned after SEARCH_CACHE_MS
//   budget.json             request budget windows, so restarts cannot reset them
//   archive/<videoId>.json  what ytarchive has taken for a video (archive-sync.js)
//   archive-outbox.json     videos with something ytarchive has not taken yet
//   keys/<videoId>.json     chroma heard so far for the song's key (song-key.js)
//   scores/<videoId>.json   extracted lead-vocal melody score (score-generator.js)

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {SEARCH_CACHE_MS} from '../../service/core.js';
import {isValidVideoId} from '../../service/report-schema.js';

export function expandHome(targetPath) {
    if (targetPath.startsWith('~/') || targetPath.startsWith('~\\'))
        return path.join(os.homedir(), targetPath.slice(2));
    return targetPath;
}

export class JsonStore {
    constructor(stateDir) {
        this._root = expandHome(stateDir);
        for (const dir of [this._root, this._path('videos'), this._path('searches'), this._path('archive'), this._path('keys'), this._path('scores')])
            fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    }

    get root() {
        return this._root;
    }

    _path(...parts) {
        return path.join(this._root, ...parts);
    }

    _videoPath(dir, videoId, ext = '.json') {
        if (!isValidVideoId(videoId))
            throw new Error('Invalid videoId');
        return this._path(dir, `${videoId}${ext}`);
    }

    _read(filePath) {
        if (!fs.existsSync(filePath))
            return null;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }

    _write(filePath, value) {
        const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, {encoding: 'utf8', mode: 0o600});
        fs.renameSync(tmp, filePath);
    }

    _searchPath(key) {
        const hash = crypto.createHash('sha1').update(key).digest('hex');
        return this._path('searches', `${hash}.json`);
    }

    loadVideo(videoId) {
        return this._read(this._videoPath('videos', videoId));
    }

    saveVideo(record) {
        this._write(this._videoPath('videos', record.videoId), record);
    }

    loadSearch(key) {
        const entry = this._read(this._searchPath(key));
        return entry && entry.key === key ? {at: entry.at, records: entry.records} : null;
    }

    saveSearch(key, entry) {
        this._write(this._searchPath(key), {key, at: entry.at, records: entry.records});
    }

    loadBudget() {
        return this._read(this._path('budget.json'));
    }

    saveBudget(state) {
        this._write(this._path('budget.json'), state);
    }

    loadArchiveRecord(videoId) {
        return this._read(this._videoPath('archive', videoId));
    }

    saveArchiveRecord(record) {
        this._write(this._videoPath('archive', record.videoId), record);
    }

    loadSongKey(videoId) {
        return this._read(this._videoPath('keys', videoId));
    }

    saveSongKey(record) {
        this._write(this._videoPath('keys', record.videoId), record);
    }

    loadScore(videoId) {
        return this._read(this._videoPath('scores', videoId));
    }

    saveScore(record) {
        this._write(this._videoPath('scores', record.videoId), record);
    }

    loadArchiveOutbox() {
        return this._read(this._path('archive-outbox.json'));
    }

    saveArchiveOutbox(videoIds) {
        this._write(this._path('archive-outbox.json'), videoIds);
    }

    pruneSearches(nowMs) {
        const dir = this._path('searches');
        let removed = 0;
        for (const name of fs.readdirSync(dir)) {
            const full = path.join(dir, name);
            const stat = fs.statSync(full);
            if (!stat.isFile())
                continue;
            if (nowMs - stat.mtimeMs > SEARCH_CACHE_MS) {
                fs.unlinkSync(full);
                removed++;
            }
        }
        return removed;
    }
}
