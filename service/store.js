// JSON files under the state directory, written atomically:
//   videos/<videoId>.json   per-video lookup, candidates, choice, rejections, offset
//   searches/<sha1>.json    LRCLIB search answers, pruned after SEARCH_CACHE_MS
//   budget.json             request budget windows, so restarts cannot reset them
//   archive/<videoId>.json  what ytarchive has taken for a video (archive-sync.js)
//   archive-outbox.json     videos with something ytarchive has not taken yet
//   keys/<videoId>.json     chroma heard so far for the song's key (song-key.js)
//   scores/<videoId>.json   extracted lead-vocal melody score (score-generator.js)
//   vocals/<videoId>.<run>.flac  a run's lead vocal, 16 kHz mono, kept for
//                           re-timing the words (written by generate-score.py,
//                           through .<videoId>.<run>.flac.partial.flac); the
//                           score names its run (`leadVocalRun`)

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {SEARCH_CACHE_MS} from './core.js';
import {isValidVideoId} from './report-schema.js';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/** A kept lead vocal's file name read back: `{videoId, run, partial}`, or null for any other file. */
function leadVocalName(name) {
    const match = /^(?:([\w-]+)\.(\d+)\.flac|\.([\w-]+)\.(\d+)\.flac\.partial\.flac)$/u.exec(name);
    if (!match)
        return null;
    const videoId = match[1] ?? match[3];
    const run = Number(match[2] ?? match[4]);
    return isValidVideoId(videoId) && Number.isSafeInteger(run) ? {videoId, run, partial: match[3] !== undefined} : null;
}

export function expandHome(path) {
    return path.startsWith('~/') ? GLib.build_filenamev([GLib.get_home_dir(), path.slice(2)]) : path;
}

export class JsonStore {
    constructor(stateDir) {
        this._root = expandHome(stateDir);
        for (const dir of [this._root, this._path('videos'), this._path('searches'), this._path('archive'), this._path('keys'), this._path('scores'), this._path('vocals')]) {
            if (GLib.mkdir_with_parents(dir, 0o700) !== 0)
                throw new Error(`cannot create ${dir}`);
        }
    }

    get root() {
        return this._root;
    }

    /** Where one extraction run keeps a song's lead vocal; the extractor writes it, the re-timer reads it. */
    leadVocalPath(videoId, run) {
        if (!Number.isSafeInteger(run) || run <= 0)
            throw new Error('Invalid lead vocal run');
        return this._videoPath('vocals', videoId, `.${run}.flac`);
    }

    /**
     * Deletes the song's kept lead vocals but run `keep` (null: all), and its
     * partial files; returns how many. Called only while no run of the song
     * is writing.
     */
    pruneLeadVocals(videoId, keep) {
        if (!isValidVideoId(videoId))
            throw new Error('Invalid video id');
        const doomed = this._leadVocalFiles().filter(file => file.videoId === videoId && (file.partial || file.run !== keep));
        const dir = Gio.File.new_for_path(this._path('vocals'));
        for (const {name} of doomed)
            dir.get_child(name).delete(null);
        return doomed.length;
    }

    /** Video ids with a kept lead vocal or a partial one. */
    leadVocalVideoIds() {
        return [...new Set(this._leadVocalFiles().map(file => file.videoId))].sort();
    }

    _leadVocalFiles() {
        const dir = Gio.File.new_for_path(this._path('vocals'));
        // The owner may delete the folder to remove the kept vocals (README).
        if (!dir.query_exists(null))
            return [];
        const children = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        const files = [];
        for (let info = children.next_file(null); info; info = children.next_file(null)) {
            const name = info.get_name();
            const parsed = leadVocalName(name);
            if (parsed)
                files.push({name, ...parsed});
        }
        children.close(null);
        return files;
    }

    /** Video ids of every stored score. */
    listScoreIds() {
        const dir = Gio.File.new_for_path(this._path('scores'));
        const children = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        const ids = [];
        for (let info = children.next_file(null); info; info = children.next_file(null)) {
            const name = info.get_name();
            if (name.endsWith('.json'))
                ids.push(name.slice(0, -'.json'.length));
        }
        children.close(null);
        return ids.sort();
    }

    _path(...parts) {
        return GLib.build_filenamev([this._root, ...parts]);
    }

    _videoPath(dir, videoId, ext = '.json') {
        if (!isValidVideoId(videoId))
            throw new Error('Invalid videoId');
        return this._path(dir, `${videoId}${ext}`);
    }

    _read(path) {
        if (!GLib.file_test(path, GLib.FileTest.EXISTS))
            return null;
        const [, contents] = GLib.file_get_contents(path);
        return JSON.parse(decoder.decode(contents));
    }

    _write(path, value) {
        GLib.file_set_contents_full(path, encoder.encode(`${JSON.stringify(value)}\n`),
            GLib.FileSetContentsFlags.CONSISTENT, 0o600);
    }

    _searchPath(key) {
        return this._path('searches', `${GLib.compute_checksum_for_string(GLib.ChecksumType.SHA1, key, -1)}.json`);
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

    /** Deletes search answers older than the cache period; returns how many. */
    pruneSearches(nowMs) {
        const dir = Gio.File.new_for_path(this._path('searches'));
        const children = dir.enumerate_children('standard::name,time::modified', Gio.FileQueryInfoFlags.NONE, null);
        let removed = 0;
        for (let info = children.next_file(null); info; info = children.next_file(null)) {
            const modifiedMs = info.get_modification_date_time().to_unix() * 1000;
            if (nowMs - modifiedMs > SEARCH_CACHE_MS) {
                dir.get_child(info.get_name()).delete(null);
                removed++;
            }
        }
        children.close(null);
        return removed;
    }
}
