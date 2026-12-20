// The lyrics service's decisions, free of GNOME and network code so they
// run under both gjs (service/main.js) and node (tests).
//
// Inputs: playback reports from the browser extension, commands from the
// shell extension. Outputs: a state summary and the one line to show, each
// emitted only when it changes. All persistence goes through `store`;
// LRCLIB is reached only through `search`, behind the shared budget.

import {LRCLIB_WINDOWS, ProviderRateLimit, loadedBudgetState, pauseBudget, takeBudget} from '../shared/budget.js';
import {parseSyncedLyrics, plainLyricsFromSynced, shiftSyncedLyrics} from '../shared/lrc.js';
import {generateLrcFromTranscript} from '../shared/lyric-align.js';
import {OFFSET_STEP_SECONDS, displayAt, nudgedOffset} from '../shared/lyric-display.js';
import {
    buildLookupCandidates, candidateKey, chooseAutomatic, isSearchableTitle, normalizeComparisonText, rankRecords,
    recordHasTimed, searchSettlesLookup,
} from '../shared/lyric-text.js';
import {parseChordSymbol} from '../shared/lead-sheet.js';
import {CHORD_OVERRIDE_KEY} from '../shared/lead-sheet-producer.js';
import {isValidVideoId} from './report-schema.js';
import {MAX_LENGTH_DIFF_SECONDS, checkedSearchResults, rankRecordings} from './song-by-name.js';
import {SCALES} from '../shared/scales.js';
import {deriveIdentity, deriveNextIdentity, describeIdentity} from '../shared/song-identity.js';
import {countScoreVoices, projectAnalysisState} from './analyzer.js';
import {
    buildVocalFusedCandidate, patchScoreEdits, preserveSongLevelEdits, referenceLyricLines, referencePlainLyrics,
    selectReferenceLyrics, summarizeIngest, upsertVocalFusedCandidate,
} from './ingest.js';

// v2: enforce ±2 s timed duration gate, demote moderate mismatches to plain,
// reject gross duration mismatches, and rank against exact playback duration.
export const SEARCH_VERSION = 2;
export const DURATION_RESCORE_THRESHOLD_SECONDS = 0.25;
export const GENERATE_VERSION = 1;
export const SCORE_VERSION = 2;
// The indicator stays this long after YouTube stops sounding.
export const SOUNDING_GRACE_MS = 120_000;
// A tab that promised a heartbeat (report heartbeatMs) and misses this many
// is gone: the browser quit, crashed or slept without saying goodbye.
export const MISSED_HEARTBEATS = 3;
// LRCLIB answers change only when someone contributes lyrics.
export const SEARCH_CACHE_MS = 7 * 24 * 3600 * 1000;
export const MISS_RECHECK_MS = 7 * 24 * 3600 * 1000;
export const ERROR_RECHECK_MS = 10 * 60 * 1000;
export const GENERATE_ERROR_RECHECK_MS = 10 * 60 * 1000;

function compareSessionRankDesc(a, b) {
    if (a.tier !== b.tier)
        return b.tier - a.tier;
    if (a.time !== b.time)
        return b.time - a.time;
    if (a.sounding !== b.sounding)
        return b.sounding - a.sounding;
    return b.tabId - a.tabId;
}
export const SCORE_ERROR_RECHECK_MS = 10 * 60 * 1000;
// The aligner looks for a line's words from ALIGN_PAD_SECONDS (1 s) before
// its time (generate-score.py), so lyrics moved by less than that still had
// their words inside the windows they were timed in; more offers re-timing.
export const RETIME_SHIFT_SECONDS = 1.0;
export const DEFAULT_MAX_GENERATE_DURATION_SECONDS = 900;
// Above MIN_ACCEPT_SCORE (0.58) so an auto-timed set wins over untimed LRCLIB
// text, below strong LRCLIB timed matches so a later LRCLIB timed match wins.
export const GENERATED_CANDIDATE_SCORE = 0.62;
export const MAX_STORED_CANDIDATES = 20;
// Song by name: YouTube searches (signed out, through the extractor) are
// cached like LRCLIB's, at most one every YOUTUBE_SEARCH_GAP_MS; after a
// failed one (a bot check, a network fault) none for YOUTUBE_PAUSE_MS.
export const YOUTUBE_SEARCH_GAP_MS = 10_000;
export const YOUTUBE_PAUSE_MS = 10 * 60 * 1000;
const MAX_SONG_NAME = 200;
const STOPPING = Object.freeze({ok: false, status: 503, code: 'stopping', error: 'The service is stopping; try again once it has started again'});

const LRC_META_TAG = /^\s*\[(ar|ti|al|length|by|re|ve|offset):([^\]]*)\]\s*$/iu;
const KANJI_RE = /[\u4e00-\u9fff\u3400-\u4dbf\u3005]/u;
const SYNTHETIC_ALBUM_RE = /^(?:Auto-transcribed from audio|Auto-timed from lyrics|Vocal-isolated(?:\s*\u00b7\s*.*)?|Local file|Edited lyrics|File:\s.*)$/iu;

function realAlbumName(candidateAlbum, identityAlbum) {
    const clean = String(candidateAlbum ?? '').trim();
    if (clean && !SYNTHETIC_ALBUM_RE.test(clean))
        return clean;
    return String(identityAlbum ?? '').trim();
}

function parseEditedText(rawText) {
    const normalized = String(rawText ?? '').replace(/\r\n?/gu, '\n').trim();
    if (!normalized)
        return {ok: false, error: 'Lyrics cannot be empty'};
    const bodyLines = normalized.split('\n').filter(line => !LRC_META_TAG.test(line));
    const body = bodyLines.join('\n').trim();
    if (!body)
        return {ok: false, error: 'Lyrics cannot be empty'};
    const timedLines = parseSyncedLyrics(body);
    const timed = timedLines.length > 0;
    const syncedLyrics = timed ? shiftSyncedLyrics(body, 0) : '';
    const plainLyrics = timed ? plainLyricsFromSynced(syncedLyrics) : body;
    if (!plainLyrics.trim())
        return {ok: false, error: 'Lyrics have no sung lines'};
    const lineCount = timed
        ? timedLines.filter(line => line.text.trim()).length
        : plainLyrics.split('\n').filter(line => line.trim()).length;
    return {ok: true, timed, syncedLyrics, plainLyrics, lineCount};
}

function parseLrcLengthTag(value) {
    const match = /^(\d+):(\d{1,2})(?:\.\d+)?$/u.exec(String(value ?? '').trim());
    return match ? Number(match[1]) * 60 + Number(match[2]) : 0;
}

function parseImportedLyrics(filename, rawText, identity) {
    const normalized = String(rawText ?? '').replace(/\r\n?/gu, '\n').trim();
    if (!normalized)
        return {ok: false, error: 'Lyric file is empty'};
    const meta = {artist: '', title: '', album: '', duration: 0};
    const bodyLines = [];
    for (const line of normalized.split('\n')) {
        const tag = LRC_META_TAG.exec(line);
        if (tag) {
            const key = tag[1].toLowerCase();
            const val = tag[2].trim();
            if (key === 'ar' && val)
                meta.artist = val;
            else if (key === 'ti' && val)
                meta.title = val;
            else if (key === 'al' && val)
                meta.album = val;
            else if (key === 'length' && val)
                meta.duration = parseLrcLengthTag(val);
            continue;
        }
        bodyLines.push(line);
    }
    const body = bodyLines.join('\n').trim();
    if (!body)
        return {ok: false, error: 'Lyric file has no lyrics'};
    const timedLines = parseSyncedLyrics(body);
    const timed = timedLines.length > 0;
    const plainLyrics = timed
        ? timedLines.map(line => line.text).filter(Boolean).join('\n')
        : body;
    const cleanName = String(filename ?? '').trim().replace(/^.*[/\\]/u, '');
    const stem = cleanName.replace(/\.(?:lrc|txt)$/iu, '').trim();
    return {
        ok: true,
        timed,
        syncedLyrics: timed ? body : null,
        plainLyrics,
        trackName: meta.title || stem || identity?.title || identity?.videoTitle || 'Imported lyrics',
        artistName: meta.artist || identity?.artist || '',
        albumName: cleanName ? `File: ${cleanName}` : (meta.album || 'Local file'),
        duration: meta.duration || Math.round(Number(identity?.durationSeconds) || 0),
    };
}

function exactDurationFor(session, identity) {
    const metaDur = Number(identity?.durationSeconds) || 0;
    if (!(metaDur > 0))
        return 0;
    const media = session?.media;
    const mediaDur = media && media.videoId === session.videoId && !media.adShowing
        ? (Number(media.duration) || 0)
        : 0;
    // Prefer the player's float duration when it agrees with YouTube's rounded
    // lengthSeconds, avoiding ad or mid-switch durations and live DVR drift.
    if (mediaDur > 0 && Math.abs(mediaDur - metaDur) <= 2)
        return mediaDur;
    return metaDur;
}

/**
 * A lookup's new candidates, with the lyrics the owner chose, typed or
 * had generated kept after them.
 */
function withPinnedCandidates(kept, record) {
    const pinned = (record.candidates ?? []).filter(candidate =>
        (candidate.id === record.chosenId || candidate.generated || candidate.custom) && !kept.some(k => k.id === candidate.id));
    return [...kept, ...pinned];
}

function storedCandidate(entry) {
    const {record} = entry;
    const synced = recordHasTimed(record) ? record.syncedLyrics : null;
    const plain = (record.plainLyrics || '').trim() || (synced ? plainLyricsFromSynced(synced) : '');
    return {
        id: record.id,
        trackName: record.trackName || record.name || '',
        artistName: record.artistName || '',
        albumName: record.albumName || '',
        duration: Number(record.duration) || 0,
        instrumental: Boolean(record.instrumental),
        plainLyrics: plain,
        syncedLyrics: entry.timed ? synced : null,
        score: Math.round(entry.score * 1000) / 1000,
        matches: entry.matches,
        timed: entry.timed,
    };
}

function formatDuration(seconds) {
    const whole = Math.round(seconds);
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

export function candidateLabel(candidate) {
    return [candidate.artistName, candidate.trackName, candidate.albumName, candidate.duration ? formatDuration(candidate.duration) : '']
        .filter(Boolean)
        .join(' - ');
}

function newVideoRecord(videoId) {
    return {version: 1, videoId, identity: null, lookup: null, generated: null, candidates: [], chosenId: null, rejectedIds: [], offsetSeconds: 0, userRequested: false};
}

function formatProgressClock(seconds) {
    const total = Math.max(0, Math.floor(seconds));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hours > 0)
        return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    return `${minutes}:${String(secs).padStart(2, '0')}`;
}

function formatBytesProgress(done, total) {
    if (total > 0) {
        const pct = Math.min(100, Math.round((Math.min(done, total) / total) * 100));
        if (total >= 1_000_000) {
            const digits = total >= 10_000_000 ? 0 : 1;
            return `${(done / 1_000_000).toFixed(digits)} / ${(total / 1_000_000).toFixed(digits)} MB (${pct}%)`;
        }
        return `${Math.round(done / 1_000)} / ${Math.round(total / 1_000)} kB (${pct}%)`;
    }
    if (done >= 1_000_000)
        return `${(done / 1_000_000).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(done / 1_000))} kB`;
}

function generationStageMessage(hasPlain, stage) {
    const verb = hasPlain ? 'Aligning lyrics' : 'Timing lyrics';
    const raw = String(stage ?? '');
    const audioProgress = /^audio:(\d+)\/(\d+)$/u.exec(raw);
    if (audioProgress) {
        const done = Number(audioProgress[1]);
        const total = Number(audioProgress[2]);
        if (Number.isFinite(done) && Number.isFinite(total) && (done > 0 || total > 0))
            return `${verb} \u00b7 loading audio ${formatBytesProgress(done, total)}`;
    }
    if (raw.startsWith('gpu-wait:')) {
        const why = raw.slice('gpu-wait:'.length).trim();
        if (why)
            return `${verb} \u00b7 waiting for GPU (${why})`;
    }
    const progress = /^transcribe:(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/u.exec(raw);
    if (progress) {
        const done = Number(progress[1]);
        const total = Number(progress[2]);
        if (Number.isFinite(done) && Number.isFinite(total) && total > 0) {
            const clamped = Math.min(total, Math.max(0, done));
            const pct = Math.min(100, Math.round((clamped / total) * 100));
            return `${verb} \u00b7 ${formatProgressClock(clamped)} / ${formatProgressClock(total)} (${pct}%)`;
        }
    }
    switch (raw) {
    case 'audio':
        return `${verb} \u00b7 loading audio`;
    case 'gpu-wait':
        return `${verb} \u00b7 waiting for GPU`;
    case 'transcribe':
    default:
        return `${verb}\u2026`;
    }
}

function scoreStageMessage(stage) {
    const raw = String(stage ?? '');
    const audioProgress = /^audio:(\d+)\/(\d+)$/u.exec(raw);
    if (audioProgress) {
        const done = Number(audioProgress[1]);
        const total = Number(audioProgress[2]);
        if (Number.isFinite(done) && Number.isFinite(total) && (done > 0 || total > 0))
            return `Extracting melody \u00b7 loading audio ${formatBytesProgress(done, total)}`;
    }
    if (raw.startsWith('gpu-wait:')) {
        const why = raw.slice('gpu-wait:'.length).trim();
        if (why)
            return `Extracting melody \u00b7 waiting for GPU (${why})`;
    }
    switch (raw) {
    case 'stopping':
        return 'Extracting melody \u00b7 waiting for the previous run to stop';
    case 'audio':
        return 'Extracting melody \u00b7 loading audio';
    case 'gpu-wait':
        return 'Extracting melody \u00b7 waiting for GPU';
    case 'separate':
        return 'Extracting melody \u00b7 isolating lead vocal';
    case 'beats':
        return 'Extracting melody \u00b7 tracking beats';
    case 'words':
        return 'Extracting melody \u00b7 timing words';
    case 'melody':
        return 'Extracting melody \u00b7 transcribing vocal notes';
    case 'harmony':
        return 'Extracting melody \u00b7 detecting harmonizing voices';
    case 'quantize':
        return 'Extracting melody \u00b7 fitting key & rhythm';
    case 'chords':
        return 'Extracting melody \u00b7 recognizing chords';
    default:
        return 'Extracting melody\u2026';
    }
}

const MAX_CHORD_EDITS = 2000;
const MAX_CHORD_SYMBOL = 16;

/**
 * Why a set of chord edits cannot be stored, or null. Each key is
 * "bar:quarters" and each symbol one `parseChordSymbol` reads (empty removes
 * the chord): a chord the sheet cannot read would be dropped when the sheet
 * is made, after the owner saw it saved. Names the place, never the text.
 */
function chordEditProblem(chordOverrides) {
    if (chordOverrides === undefined)
        return null;
    if (!chordOverrides || typeof chordOverrides !== 'object' || Array.isArray(chordOverrides))
        return 'chord edits must be an object of chord symbols by bar';
    const entries = Object.entries(chordOverrides);
    if (entries.length > MAX_CHORD_EDITS)
        return `at most ${MAX_CHORD_EDITS} chord edits per song`;
    for (const [key, symbol] of entries) {
        const place = CHORD_OVERRIDE_KEY.exec(key);
        if (!place)
            return 'a chord edit is not keyed by bar and beat';
        const where = `bar ${place[1]} beat ${Number(place[2]) + 1}`;
        if (typeof symbol !== 'string')
            return `the chord edit at ${where} is not text`;
        const text = symbol.trim();
        if (text.length > MAX_CHORD_SYMBOL || (text && !parseChordSymbol(text)))
            return `the chord edit at ${where} is not a chord symbol the sheet can read (like C, F#m7, Bb/D)`;
    }
    return null;
}

function sanitizeScoreEdits(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return {};
    const out = {};
    if (raw.tempoMul === 0.5 || raw.tempoMul === 1 || raw.tempoMul === 2)
        out.tempoMul = raw.tempoMul;
    if (Array.isArray(raw.meter) && raw.meter.length === 2) {
        const num = Math.round(Number(raw.meter[0]));
        const den = Math.round(Number(raw.meter[1]));
        if ([2, 3, 4, 5, 6].includes(num) && (den === 4 || den === 8))
            out.meter = [num, den];
    }
    if (raw.keyOverride && typeof raw.keyOverride === 'object') {
        const root = Math.round(Number(raw.keyOverride.root));
        const type = String(raw.keyOverride.type ?? '');
        if (root >= 0 && root <= 11 && type in SCALES)
            out.keyOverride = {root, type};
    }
    if (raw.clef === 'auto' || raw.clef === 'treble' || raw.clef === 'treble-8vb')
        out.clef = raw.clef;
    if (Number.isFinite(Number(raw.beatShift))) {
        const shift = Math.max(-8, Math.min(8, Math.round(Number(raw.beatShift))));
        if (shift !== 0)
            out.beatShift = shift;
    }
    if (raw.noteOverrides && typeof raw.noteOverrides === 'object' && !Array.isArray(raw.noteOverrides)) {
        const clean = {};
        let count = 0;
        for (const [k, v] of Object.entries(raw.noteOverrides)) {
            if (++count > 4000 || !v || typeof v !== 'object')
                continue;
            const entry = {};
            if (Number.isFinite(Number(v.pitch)))
                entry.pitch = Math.max(24, Math.min(108, Number(v.pitch)));
            if (Number.isFinite(Number(v.start)))
                entry.start = Math.max(0, Number(v.start));
            if (Number.isFinite(Number(v.end)))
                entry.end = Math.max(0, Number(v.end));
            if (Object.keys(entry).length)
                clean[String(k)] = entry;
        }
        if (Object.keys(clean).length)
            out.noteOverrides = clean;
    }
    if (Array.isArray(raw.deletedNoteIds)) {
        const deleted = [...new Set(raw.deletedNoteIds.map(id => String(id)).filter(Boolean))].slice(0, 4000);
        if (deleted.length)
            out.deletedNoteIds = deleted;
    }
    if (Array.isArray(raw.addedNotes)) {
        const added = [];
        for (const n of raw.addedNotes.slice(0, 1000)) {
            if (!n || typeof n !== 'object')
                continue;
            const id = String(n.id ?? '').trim();
            const start = Number(n.start);
            const end = Number(n.end);
            const pitch = Number(n.pitch);
            if (!id || !Number.isFinite(start) || !Number.isFinite(end) || end <= start || !Number.isFinite(pitch))
                continue;
            added.push({
                id,
                start: Math.max(0, start),
                end: Math.max(0.05, end),
                pitch: Math.max(24, Math.min(108, pitch)),
            });
        }
        if (added.length)
            out.addedNotes = added;
    }
    if (raw.chordOverrides) {
        const chords = Object.fromEntries(Object.entries(raw.chordOverrides).map(([k, v]) => [k, v.trim()]));
        if (Object.keys(chords).length)
            out.chordOverrides = chords;
    }
    return out;
}

function normalizeLoadedScore(record) {
    if (!record || typeof record !== 'object')
        return null;
    if (record.status === 'ready' && Array.isArray(record.notes)) {
        let needsIds = false;
        for (const n of record.notes) {
            if (n.id == null) {
                needsIds = true;
                break;
            }
        }
        if (needsIds) {
            record = {
                ...record,
                notes: record.notes.map((n, idx) => (n.id == null ? {id: idx + 1, ...n} : n)),
            };
        }
        if (!Array.isArray(record.chords))
            record = {...record, chords: []};
        if (!record.edits || typeof record.edits !== 'object')
            record = {...record, edits: {}};
    }
    return record;
}

// Song commands accepted from the settings page (/api/command) and D-Bus.
export const PAGE_COMMAND_OPS = new Set([
    'tooFast', 'tooSlow', 'resetOffset', 'choose', 'reject',
    'searchAgain', 'lookUp', 'searchQuery', 'importLyrics', 'saveEditedLyrics',
    'generate', 'generateFromScratch', 'cancelGenerate',
    'generateScore', 'cancelScore', 'refreshAll', 'analyzeSong', 'editScore', 'retimeWords', 'reextractStored',
]);

/** Lyric lines on the video's clock, the way the sheet places them. */
function sheetLyricLines(lines, offsetSeconds) {
    return lines.filter(l => l.text).map(l => ({time: Math.round((l.time - offsetSeconds) * 1000) / 1000, text: l.text}));
}

/** A score as the views get it: what only re-timing its words reads stays in the service. */
function drawnScore({alignedLines: _lines, heardWords: _heard, leadVocalRun: _run, ...drawn}) {
    return drawn;
}

/** Whether a score's words can be timed again: its lines, Whisper's words and the lead vocal it was made with. */
function retimable(score) {
    return Array.isArray(score?.alignedLines) && Array.isArray(score?.heardWords) && Number.isSafeInteger(score?.leadVocalRun);
}

/**
 * Whether a score's words still belong to the lyrics: `aligned` are the lines
 * its words were aligned to, `current` the ones an alignment would use now
 * (both on the video's clock). Null when they still match.
 */
export function staleWordsReason(aligned, current) {
    if (aligned.length !== current.length || aligned.some((line, i) => line.text !== current[i].text))
        return current.length ? 'The words were timed to other lyrics.' : 'The words were timed to lyrics this song no longer uses.';
    // Whole milliseconds: 2.3 - 1.3 is a hair under 1 in floating point.
    const shiftMs = Math.max(0, ...aligned.map((line, i) => Math.round(Math.abs(current[i].time - line.time) * 1000)));
    return shiftMs >= RETIME_SHIFT_SECONDS * 1000 ? `The lyrics moved ${(shiftMs / 1000).toFixed(1)} s since the words were timed.` : null;
}

export class LyricsCore {
    /**
     * @param {{
     *   store: {loadVideo(id: string): object|null, saveVideo(record: object): void,
     *           loadSearch(key: string): {at: number, records: object[]}|null,
     *           saveSearch(key: string, entry: {at: number, records: object[]}): void,
     *           loadBudget(): object|null, saveBudget(state: object): void},
     *   search: (candidate: {artist: string, title: string}) => Promise<object[]>,
     *   generate?: (request: {videoId: string, identity: object, plainLyrics: string,
     *                         onStage: (stage: string) => void}) => {promise: Promise<object>, cancel: () => void},
     *   maxGenerateDurationSeconds?: number,
     *   retimeWords?: (request: {videoId: string, leadVocalPath: string, lyricLines: object[], heardWords: object[],
     *                            language: string, backfill?: boolean,
     *                            onStage: (stage: string) => void}) => {promise: Promise<object>, cancel: () => void},
     *   furigana?: {cached(text: string): Array<[string, string]>|null,
     *               annotate(text: string): Promise<Array<[string, string]>|null>,
     *               warm(lines: string[]): Promise<boolean>},
     *   furiganaEnabled?: boolean,
     *   clock: {now(): number},
     *   timers: {set(callback: () => void, delayMs: number): unknown, clear(handle: unknown): void},
     *   emit: {state(state: object): void, line(line: {text: string, key: string, ruby?: Array<[string, string]>}): void,
     *          presence?: (presence: {sounding: string[], open: string[]}) => void},
     *   log: (message: string) => void,
     *   budgetWindows?: ReadonlyArray<{seconds: number, limit: number}>,
     * }} deps
     */
    constructor(deps) {
        for (const name of ['store', 'search', 'clock', 'timers', 'emit', 'log']) {
            if (!deps[name])
                throw new Error(`LyricsCore needs ${name}`);
        }
        this._deps = deps;
        this._budgetWindows = deps.budgetWindows ?? LRCLIB_WINDOWS;
        this._maxGenerateDurationSeconds = deps.maxGenerateDurationSeconds ?? DEFAULT_MAX_GENERATE_DURATION_SECONDS;
        this._maxScoreDurationSeconds = deps.maxScoreDurationSeconds ?? DEFAULT_MAX_GENERATE_DURATION_SECONDS;
        this._furiganaEnabled = Boolean(deps.furiganaEnabled);
        this._scoreEnabled = Boolean(deps.scoreEnabled);
        this._furiganaWarmedKey = '';
        this._budget = loadedBudgetState(deps.store.loadBudget());
        this._sessions = new Map();
        this._videos = new Map();
        this._scores = new Map();
        this._lines = new Map();
        this._queue = [];
        this._running = null;
        this._generating = null;
        this._scoring = null;
        this._scoreCancelling = null; // a cancelled job until its extractor has exited
        this._scoreAfterCancel = null; // {videoId, identity, options}: started once it has
        this._retimeCancelling = new Set(); // cancelled re-timing jobs until their process has exited
        this._stopping = false;
        // Lookups and song-name searches under way: shutdown waits for them,
        // so what LRCLIB answered is saved before the store closes.
        this._lrclibUsers = new Set();
        this._retiming = null; // {videoId, lines, handle}
        this._retimeError = null; // {videoId, error}: the last failed re-timing, shown until the next try
        this._scoreFailures = new Map(); // videoId -> {error, at, busy}: the last failed re-extraction of a song that kept its sheet
        this._scoreYielded = new Map(); // videoId -> when its batch re-extraction stepped aside for the song playing
        this._generateSeq = 0;
        this._customSeq = 0;
        this._userRequestedNow = null;
        this._pendingRefreshAll = null; // {videoId, identity, quality} queued after fresh LRCLIB check
        this._waitingUntil = 0;
        this._youtubeSearching = false;
        // The running YouTube search's {promise, cancel}, for shutdown.
        this._youtubeSearch = null;
        this._youtubeNextAt = 0; // no YouTube search before this (the gap, or the pause after a failure)
        this._timers = {line: null, activity: null, budget: null};
        this._lastState = '';
        this._lastPresence = '';
        this._lastLine = {text: '', key: 'none'};
        this._lastLineJson = JSON.stringify(this._lastLine);
        this._lastScore = {active: false, videoId: null, title: '', status: 'idle', stage: null, message: '', score: null, lyricsLines: [], clock: null};
        this._lastScoreStableJson = JSON.stringify({...this._lastScore, clock: null});
        this._lastScoreClock = null;
        this._pitch = {capturing: false, error: '', microphone: ''};
        /** @type {{videoId: string, root: number, type: 'major'|'minor'}|null} */
        this._songKey = null;
        this._lastFocusedTabId = null;
    }

    /**
     * Stops lyric generation, melody extraction and re-timing on service
     * shutdown; resolves when the extractor and re-timer have exited, so
     * their files are cleaned up before the service does.
     */
    shutdown() {
        this._stopping = true;
        const running = [this._scoring, this._scoreCancelling, this._retiming, ...this._retimeCancelling]
            .filter(job => job?.handle?.promise).map(job => job.handle.promise);
        running.push(...this._lrclibUsers);
        if (this._youtubeSearch) {
            running.push(this._youtubeSearch.promise);
            this._youtubeSearch.cancel();
        }
        this._cancelGeneration('service stopping');
        this._cancelScore('service stopping');
        this._cancelRetime('service stopping');
        return Promise.allSettled(running).then(() => {});
    }

    /**
     * Deletes kept lead vocals no stored score names, left by runs the
     * service did not see end (a crash, a kill); called at start.
     */
    reconcileLeadVocals() {
        for (const videoId of this._deps.store.leadVocalVideoIds())
            this._pruneLeadVocals(videoId);
    }

    /**
     * Deletes the song's kept lead vocals but the one its saved score names.
     * The saved record decides, not the cache: deleting the file a score on
     * disk names would break its re-timing for good. A failed delete leaves
     * a file the next prune tries again, so it is logged, not raised.
     */
    _pruneLeadVocals(videoId) {
        const {store, log} = this._deps;
        try {
            const deleted = store.pruneLeadVocals(videoId, store.loadScore(videoId)?.leadVocalRun ?? null);
            if (deleted)
                log(`score ${videoId}: deleted ${deleted} lead vocal file${deleted === 1 ? '' : 's'} no score names`);
        } catch (error) {
            log(`score ${videoId}: could not delete old lead vocals: ${error.message}`);
        }
    }

    // ----- browser reports

    /**
     * @param {number} tabId
     * @param {{sampledAt: number, heartbeatMs: number|null, media: object, metadata?: object, next?: object}} message
     */
    report(tabId, message) {
        const now = this._deps.clock.now();
        const media = message.media;
        if (!media.videoId) {
            this._sessions.delete(tabId);
            this._refresh();
            return;
        }
        let session = this._sessions.get(tabId);
        if (!session || session.videoId !== media.videoId) {
            session = {
                tabId,
                videoId: media.videoId,
                identity: null,
                next: null,
                media: null,
                heartbeatMs: null,
                receivedAt: now,
                soundingSince: 0,
                lastSoundingAt: 0,
            };
            this._sessions.set(tabId, session);
        }
        const wasSounding = this._sounding(session);
        // Every report carries metadata so a restarted service recovers at
        // once; the record is written only when the identity changes.
        if (message.metadata && message.metadata.videoId === media.videoId) {
            session.identity = deriveIdentity(message.metadata);
            const record = this._video(media.videoId);
            if (JSON.stringify(record.identity) !== JSON.stringify(session.identity)) {
                record.identity = session.identity;
                this._deps.store.saveVideo(record);
            }
        }
        if (message.next !== undefined)
            session.next = message.next && message.next.videoId !== media.videoId ? message.next : null;
        session.media = {...media, sampledAt: message.sampledAt};
        session.heartbeatMs = message.heartbeatMs;
        session.receivedAt = now;
        // Paused, muted and background tabs report too; only the song being
        // heard (and the one after it) is worth a lookup. soundingSince tracks
        // when playback actually started (never overwritten by heartbeats) so
        // simultaneously playing tabs never ping-pong on every heartbeat.
        if (this._sounding(session)) {
            if (!wasSounding)
                session.soundingSince = now;
            session.lastSoundingAt = now;
            this._requestLookups(session);
        }
        this._refresh();
    }

    tabGone(tabId) {
        if (this._lastFocusedTabId === tabId)
            this._lastFocusedTabId = null;
        if (this._sessions.delete(tabId))
            this._refresh();
    }

    // ----- shell commands

    command(command) {
        // Shutdown waits for what runs; nothing new is taken meanwhile.
        if (this._stopping)
            return {ok: false, code: 'stopping', error: 'The service is stopping.'};
        const session = this._activeSession();
        const record = session ? this._video(session.videoId) : null;
        switch (command.op) {
        // Too fast: each line appears before it is sung, so lower the
        // offset to show every line later (voice-wei's convention).
        case 'tooFast':
        case 'tooSlow':
            if (!record)
                return {ok: false};
            record.offsetSeconds = nudgedOffset(record.offsetSeconds,
                command.op === 'tooFast' ? -OFFSET_STEP_SECONDS : OFFSET_STEP_SECONDS);
            break;
        case 'resetOffset':
            if (!record)
                return {ok: false};
            record.offsetSeconds = 0;
            break;
        case 'choose': {
            const chosen = record?.candidates.find(candidate => candidate.id === command.id);
            if (!record || !chosen)
                return {ok: false};
            record.chosenId = command.id;
            record.rejectedIds = record.rejectedIds.filter(id => id !== command.id);
            if (chosen.timed && this._generating?.videoId === session.videoId)
                this._cancelGeneration('timed lyrics selected');
            break;
        }
        case 'reject': {
            const effective = record ? this._effective(record) : null;
            if (!effective)
                return {ok: false};
            record.rejectedIds = [...new Set([...record.rejectedIds, effective.id])];
            if (record.chosenId === effective.id)
                record.chosenId = null;
            break;
        }
        case 'searchAgain':
        case 'lookUp':
            if (!record || !session.identity)
                return {ok: false};
            record.userRequested = true;
            this._userRequestedNow = session.videoId;
            this._deps.store.saveVideo(record);
            this._enqueue({
                videoId: session.videoId,
                identity: session.identity,
                duration: exactDurationFor(session, session.identity),
                force: command.op === 'searchAgain',
                current: true,
            });
            if (session.next) {
                const nextIdentity = this._video(session.next.videoId).identity ?? deriveNextIdentity(session.next);
                if (nextIdentity.musical) {
                    this._enqueue({
                        videoId: session.next.videoId,
                        identity: nextIdentity,
                        duration: Number(nextIdentity.durationSeconds) || 0,
                        force: false,
                        current: false,
                    });
                }
            }
            this._refresh();
            return {ok: true};
        case 'searchQuery': {
            if (!record || !session.identity)
                return {ok: false, error: 'No active video'};
            const artist = String(command.artist ?? '').trim();
            const title = String(command.title ?? '').trim();
            if (!title)
                return {ok: false, error: 'Enter a song title to search LRCLIB'};
            if (!isSearchableTitle(title))
                return {ok: false, error: 'Enter a song title with letters or digits to search LRCLIB'};
            record.userRequested = true;
            this._userRequestedNow = session.videoId;
            this._deps.store.saveVideo(record);
            this._enqueue({
                videoId: session.videoId,
                identity: session.identity,
                duration: exactDurationFor(session, session.identity),
                force: false,
                current: true,
                customCandidates: [{artist, title}],
            });
            this._refresh();
            return {ok: true};
        }
        case 'importLyrics': {
            if (!record)
                return {ok: false, error: 'No active video'};
            const parsed = parseImportedLyrics(command.filename, command.text, session.identity);
            if (!parsed.ok)
                return parsed;
            const now = this._deps.clock.now();
            const candidateId = `file:${now}-${++this._customSeq}`;
            const candidate = {
                id: candidateId,
                trackName: parsed.trackName,
                artistName: parsed.artistName,
                albumName: parsed.albumName,
                duration: parsed.duration,
                instrumental: false,
                plainLyrics: parsed.plainLyrics,
                syncedLyrics: parsed.syncedLyrics,
                score: 1,
                matches: true,
                timed: parsed.timed,
                custom: true,
            };
            record.candidates = [candidate, ...record.candidates];
            record.chosenId = candidateId;
            record.rejectedIds = record.rejectedIds.filter(id => id !== candidateId);
            record.userRequested = true;
            if (this._generating?.videoId === session.videoId)
                this._cancelGeneration(parsed.timed ? 'timed lyrics imported' : 'plain lyrics imported');
            if (!parsed.timed) {
                if (record.generated?.status === 'ready')
                    record.generated = null;
                this._userRequestedNow = session.videoId;
            }
            this._deps.store.saveVideo(record);
            this._refresh();
            return {ok: true, id: candidateId, timed: parsed.timed};
        }
        case 'saveEditedLyrics': {
            if (!record)
                return {ok: false, error: 'No active video'};
            const parsed = parseEditedText(command.text);
            if (!parsed.ok)
                return parsed;
            const now = this._deps.clock.now();
            const candidateId = `edit:${now}-${++this._customSeq}`;
            const current = this._effective(record);
            const trackName = String(command.trackName ?? '').trim()
                || current?.trackName || session.identity?.title || session.identity?.videoTitle || 'Edited lyrics';
            const artistName = String(command.artistName ?? '').trim()
                || current?.artistName || session.identity?.artist || '';
            const albumName = String(command.albumName ?? '').trim()
                || realAlbumName(current?.albumName, session.identity?.album) || 'Edited lyrics';
            const rawDuration = Number(command.duration);
            const duration = Number.isFinite(rawDuration) && rawDuration > 0
                ? Math.round(rawDuration)
                : Math.round(Number(current?.duration) || Number(session.identity?.durationSeconds) || 0);
            const candidate = {
                id: candidateId,
                trackName,
                artistName,
                albumName,
                duration,
                instrumental: false,
                plainLyrics: parsed.plainLyrics,
                syncedLyrics: parsed.timed ? parsed.syncedLyrics : null,
                score: 1,
                matches: true,
                timed: parsed.timed,
                custom: true,
            };
            record.candidates = [candidate, ...record.candidates];
            record.chosenId = candidateId;
            record.rejectedIds = record.rejectedIds.filter(id => id !== candidateId);
            record.offsetSeconds = 0;
            record.userRequested = true;
            if (this._generating?.videoId === session.videoId)
                this._cancelGeneration('edited lyrics saved');
            this._deps.store.saveVideo(record);
            this._refresh();
            return {ok: true, id: candidateId, timed: parsed.timed, lineCount: parsed.lineCount};
        }
        case 'generate':
        case 'generateFromScratch': {
            if (!this._deps.generate)
                return {ok: false, error: 'automatic lyric timing is not configured'};
            if (!record || !session.identity)
                return {ok: false};
            const fromScratch = command.op === 'generateFromScratch';
            if (this._generating?.videoId === session.videoId) {
                if (fromScratch && this._generating.hasPlain)
                    this._cancelGeneration('switched to transcribing from scratch');
                else
                    return {ok: true};
            } else if (this._generating) {
                this._cancelGeneration('replaced by user request');
            }
            record.userRequested = true;
            this._deps.store.saveVideo(record);
            this._startGeneration(session.videoId, session.identity, record, {
                force: true,
                fromScratch,
                startAt: this._mediaTime(session, this._deps.clock.now()),
            });
            this._refresh();
            return {ok: true};
        }
        case 'cancelGenerate': {
            if (!this._generating)
                return {ok: true, cancelled: false};
            const {videoId} = this._generating;
            this._cancelGeneration('cancelled by user');
            const target = this._video(videoId);
            if (!target.generated || (target.generated.status !== 'ready' && target.generated.status !== 'skipped')) {
                target.generated = {
                    version: GENERATE_VERSION,
                    status: 'skipped',
                    mode: null,
                    at: this._deps.clock.now(),
                    error: 'Cancelled',
                    candidateId: null,
                };
                this._deps.store.saveVideo(target);
            }
            this._refresh();
            return {ok: true, cancelled: true};
        }
        case 'generateScore': {
            if (!this._deps.generateScore)
                return {ok: false, error: 'vocal sheet music extraction is not configured'};
            if (!record || !session.identity)
                return {ok: false, error: 'No active video'};
            const quality = command.quality === 'high' ? 'high' : 'standard';
            const freshAudio = Boolean(command.freshAudio);
            if (this._scoring?.videoId === session.videoId && this._scoring.quality === quality && !freshAudio)
                return {ok: true};
            if (this._scoring)
                this._cancelScore('replaced by user request');
            record.userRequested = true;
            this._deps.store.saveVideo(record);
            this._startScore(session.videoId, session.identity, {force: true, overrideDurationCap: true, quality, freshAudio});
            this._refresh();
            return {ok: true};
        }
        case 'analyzeSong':
        case 'refreshAll': {
            if (!record || !session.identity)
                return {ok: false, error: 'No active video'};
            const quality = command.quality === 'high' ? 'high' : 'standard';
            record.userRequested = true;
            this._userRequestedNow = session.videoId;
            this._deps.store.saveVideo(record);
            if (this._generating)
                this._cancelGeneration('replaced by full refresh');
            if (this._scoring)
                this._cancelScore('replaced by full refresh');
            if (this._deps.generateScore) {
                this._pendingRefreshAll = {videoId: session.videoId, identity: session.identity, quality};
            }
            // Consult LRCLIB fresh (within rate-limit budget) first so its words & timing
            // hints fuse with the vocal-isolated audio run.
            this._enqueue({
                videoId: session.videoId,
                identity: session.identity,
                duration: exactDurationFor(session, session.identity),
                force: true,
                current: true,
            });
            this._maybeRunPendingRefreshAll();
            this._refresh();
            return {ok: true};
        }
        case 'editScore': {
            const targetId = command.videoId || session?.videoId;
            if (!targetId)
                return {ok: false, code: 'no_active_video', error: 'No active video'};
            if (!isValidVideoId(targetId))
                return {ok: false, code: 'bad_video_id', error: 'Invalid video id'};
            const existing = this._score(targetId);
            if (!existing || existing.status !== 'ready')
                return {ok: false, code: 'no_score', error: 'No extracted score for this song yet'};
            const merged = command.patch && typeof command.patch === 'object'
                ? patchScoreEdits(existing.edits, command.patch)
                : (command.edits && typeof command.edits === 'object' ? command.edits : {});
            return this.editScore({videoId: targetId, edits: merged});
        }
        case 'retimeWords':
            return this._retimeWords(command.videoId || session?.videoId);
        case 'reextractStored':
            return this._reextractStored(command.videoId);
        case 'cancelScore': {
            if (this._pendingRefreshAll?.videoId === session?.videoId)
                this._pendingRefreshAll = null;
            // The run going, or the one waiting for a cancelled run to exit.
            const videoId = this._scoring?.videoId ?? this._scoreAfterCancel?.videoId;
            if (!videoId)
                return {ok: true, cancelled: false};
            this._cancelScore('cancelled by user');
            const existing = this._score(videoId);
            if (!existing || existing.status !== 'ready') {
                const next = {
                    version: SCORE_VERSION,
                    videoId,
                    status: 'skipped',
                    at: this._deps.clock.now(),
                    error: 'Cancelled',
                };
                this._scores.set(videoId, next);
                this._deps.store.saveScore?.(next);
            }
            this._refresh();
            return {ok: true, cancelled: true};
        }
        default:
            return {ok: false, error: `unknown command ${command.op}`};
        }
        this._deps.store.saveVideo(record);
        this._refresh();
        return {ok: true};
    }

    /** @param {{capturing: boolean, error: string, microphone: string}} pitch */
    setPitchStatus(pitch) {
        this._pitch = {capturing: pitch.capturing, error: pitch.error, microphone: pitch.microphone};
        this._refresh();
    }

    /** The key heard in a video's sound (song-key.js), or null when nothing is listening. */
    setSongKey(key) {
        this._songKey = key && {videoId: key.videoId, root: key.root, type: key.type};
        this._refresh();
    }

    /** Turns offline Japanese furigana annotation on or off for emitted lyric lines. */
    setFuriganaEnabled(enabled) {
        const next = Boolean(enabled);
        if (this._furiganaEnabled === next)
            return;
        this._furiganaEnabled = next;
        if (!next)
            this._furiganaWarmedKey = '';
        this._refresh();
    }

    /** Turns lead-vocal rough sheet music extraction & per-line score emission on or off. */
    setScoreEnabled(enabled) {
        const next = Boolean(enabled);
        if (this._scoreEnabled === next)
            return;
        this._scoreEnabled = next;
        this._refresh();
    }

    /** Full active lead-sheet payload (`GET /api/score` & D-Bus `GetScore` / `ScoreChanged`). */
    scorePayload() {
        return {...this._lastScore};
    }

    /** Backwards-compatible alias for `scorePayload()`. */
    activeScore() {
        return this.scorePayload();
    }

    /**
     * Lead-sheet payload for a stored or extracting video (`GET /api/score?videoId=`),
     * matching `activeScore()`'s shape without mutating the video/score caches.
     * Delegates to `scorePayload()` (with live clock) when `videoId` is the active song.
     */
    scoreFor(videoId) {
        if (typeof videoId !== 'string' || !isValidVideoId(videoId))
            return null;
        if (this._activeSession()?.videoId === videoId)
            return this.scorePayload();
        const record = this._videos.get(videoId) ?? this._deps.store.loadVideo(videoId);
        const existing = this._scores.has(videoId)
            ? this._scores.get(videoId)
            : normalizeLoadedScore(this._deps.store.loadScore?.(videoId) ?? null);
        const running = this._scoring?.videoId === videoId
            ? {stage: this._scoring.stage, message: scoreStageMessage(this._scoring.stage), label: this._scoring.label}
            : (this._scoreAfterCancel?.videoId === videoId
                ? {stage: 'stopping', message: scoreStageMessage('stopping'), label: this._scoreAfterCancel.label}
                : null);
        const failure = this._scoreFailures.get(videoId) ?? null;
        const effective = record ? this._effective(record) : null;
        const lines = effective?.timed ? this._linesFor(effective) : [];
        const lyricsLines = sheetLyricLines(lines, Number(record?.offsetSeconds) || 0);
        const title = record?.identity ? describeIdentity(record.identity) : (running?.label || videoId);
        const status = running ? 'running'
            : existing ? existing.status
                : failure ? 'error' : 'idle';
        const message = running ? running.message
            : existing ? (existing.error ?? '')
                : (failure?.error ?? '');
        const active = Boolean(running || existing || record?.identity || failure);
        return {
            active,
            videoId,
            title,
            status,
            quality: existing?.quality ?? null,
            stage: running?.stage ?? null,
            message,
            score: existing?.status === 'ready' ? drawnScore(existing) : null,
            wordTiming: existing?.status === 'ready' ? this._wordTiming(videoId, existing) : null,
            lyricsLines,
            clock: null,
        };
    }

    /** Persists non-destructive user edits onto the cached score record for `videoId` (or active video). */
    editScore({videoId = null, edits = {}}) {
        const targetId = videoId || this._activeSession()?.videoId;
        if (!targetId)
            return {ok: false, code: 'no_active_video', error: 'No active video'};
        if (!isValidVideoId(targetId))
            return {ok: false, code: 'bad_video_id', error: 'Invalid video id'};
        const existing = this._score(targetId);
        if (!existing || existing.status !== 'ready')
            return {ok: false, code: 'no_score', error: 'No extracted score for this song yet'};
        const chordProblem = chordEditProblem(edits?.chordOverrides);
        if (chordProblem)
            return {ok: false, code: 'unreadable_chord', error: chordProblem};
        const nextEdits = sanitizeScoreEdits(edits);
        const updated = {...existing, edits: nextEdits, editedAt: this._deps.clock.now()};
        this._scores.set(targetId, updated);
        this._deps.store.saveScore?.(updated);
        this._refresh();
        return {ok: true, score: drawnScore(updated)};
    }

    /**
     * Complete active lyric set for the Full Lyrics reader and Review/Publish
     * editor (`GET /api/lyrics`).
     */
    activeLyrics() {
        const session = this._activeSession();
        if (!session)
            return {active: false, videoId: null, identity: null, offsetSeconds: 0, currentLineKey: 'none', currentLineIndex: -1, publishedAt: null, candidate: null};
        const record = this._video(session.videoId);
        const effective = this._effective(record);
        const currentLineKey = this._lastLine?.key ?? 'none';
        const indexMatch = /:line:(\d+)$/u.exec(currentLineKey);
        const currentLineIndex = indexMatch ? Number(indexMatch[1]) : -1;
        const identity = session.identity ? {
            artist: session.identity.artist || '',
            title: session.identity.title || session.identity.videoTitle || '',
            album: session.identity.album || '',
            durationSeconds: Math.round(Number(session.identity.durationSeconds) || Number(session.media?.duration) || 0),
        } : null;
        if (!effective) {
            return {
                active: true,
                videoId: session.videoId,
                identity,
                offsetSeconds: record.offsetSeconds,
                currentLineKey,
                currentLineIndex,
                publishedAt: record.publishedAt ?? null,
                candidate: null,
            };
        }
        const rubyFor = text => (this._furiganaEnabled && this._deps.furigana && text && KANJI_RE.test(text)
            ? this._deps.furigana.cached(text)
            : null);
        let lines;
        if (effective.timed) {
            lines = this._linesFor(effective).map((entry, index) => {
                const ruby = rubyFor(entry.text);
                return {
                    index,
                    time: entry.time,
                    effectiveTime: Math.max(0, entry.time - record.offsetSeconds),
                    text: entry.text,
                    ...(ruby ? {ruby} : {}),
                };
            });
        } else {
            const plainLines = String(effective.plainLyrics ?? '')
                .replace(/\r\n?/gu, '\n')
                .split('\n')
                .map(text => text.trim());
            if (this._furiganaEnabled && this._deps.furigana) {
                const warmKey = `${session.videoId}:${effective.id}:plain`;
                if (warmKey !== this._furiganaWarmedKey) {
                    this._furiganaWarmedKey = warmKey;
                    this._deps.furigana.warm(plainLines.filter(Boolean)).then(added => {
                        if (added && this._furiganaEnabled)
                            this._refresh();
                    }).catch(() => {});
                }
            }
            lines = plainLines.map((text, index) => {
                const ruby = rubyFor(text);
                return {
                    index,
                    time: null,
                    effectiveTime: null,
                    text,
                    ...(ruby ? {ruby} : {}),
                };
            });
        }
        const bakedSyncedLyrics = effective.timed && effective.syncedLyrics
            ? shiftSyncedLyrics(effective.syncedLyrics, record.offsetSeconds)
            : '';
        return {
            active: true,
            videoId: session.videoId,
            identity,
            offsetSeconds: record.offsetSeconds,
            currentLineKey,
            currentLineIndex,
            publishedAt: record.publishedAt ?? null,
            candidate: {
                id: effective.id,
                label: candidateLabel(effective),
                artistName: effective.artistName || identity?.artist || '',
                trackName: effective.trackName || identity?.title || '',
                albumName: effective.albumName || '',
                realAlbumName: realAlbumName(effective.albumName, identity?.album),
                duration: Math.round(Number(effective.duration) || identity?.durationSeconds || 0),
                timed: Boolean(effective.timed),
                custom: Boolean(effective.custom),
                generated: effective.generated ?? null,
                syncedLyrics: effective.timed ? (effective.syncedLyrics ?? '') : '',
                bakedSyncedLyrics,
                plainLyrics: effective.plainLyrics || (bakedSyncedLyrics ? plainLyricsFromSynced(bakedSyncedLyrics) : ''),
                lines,
            },
        };
    }

    /**
     * Publishes user-reviewed lyrics anonymously to LRCLIB behind the shared
     * persistent rate-limit budget. Never called automatically.
     */
    async publishToLrclib(input) {
        if (!this._deps.publish)
            return {ok: false, status: 501, error: 'LRCLIB publishing is not configured'};
        const trackName = String(input?.trackName ?? '').trim();
        const artistName = String(input?.artistName ?? '').trim();
        const albumName = String(input?.albumName ?? '').trim();
        const duration = Math.round(Number(input?.duration));
        if (!artistName)
            return {ok: false, status: 400, error: 'Enter the artist name before publishing to LRCLIB'};
        if (!trackName)
            return {ok: false, status: 400, error: 'Enter the track title before publishing to LRCLIB'};
        if (!albumName)
            return {ok: false, status: 400, error: 'Enter the album (or single) name before publishing to LRCLIB'};
        if (SYNTHETIC_ALBUM_RE.test(albumName))
            return {ok: false, status: 400, error: 'Replace the placeholder album name with the real release or single name'};
        if (!Number.isFinite(duration) || duration <= 0)
            return {ok: false, status: 400, error: 'Duration must be a positive number of seconds'};
        const parsed = parseEditedText(input?.text ?? input?.syncedLyrics ?? input?.plainLyrics);
        if (!parsed.ok)
            return {ok: false, status: 400, error: parsed.error};

        const {store, clock, log} = this._deps;
        const now = clock.now();
        // Publishing sends two HTTP requests (/api/request-challenge + /api/publish).
        for (let i = 0; i < 2; i++) {
            const decision = takeBudget(this._budget, this._budgetWindows, now);
            this._budget = decision.state;
            store.saveBudget(this._budget);
            if (!decision.allowed) {
                const waitSec = Math.max(1, Math.ceil((decision.retryAtMs - now) / 1000));
                return {ok: false, status: 429, error: `LRCLIB request budget spent; try again in ${waitSec} s`};
            }
        }

        const startedAt = clock.now();
        try {
            await this._deps.publish({
                trackName,
                artistName,
                albumName,
                duration,
                plainLyrics: parsed.plainLyrics,
                syncedLyrics: parsed.timed ? parsed.syncedLyrics : '',
            });
        } catch (error) {
            if (error instanceof ProviderRateLimit) {
                this._budget = pauseBudget(this._budget, error.retryAtMs);
                store.saveBudget(this._budget);
                const waitSec = Math.max(1, Math.ceil((error.retryAtMs - clock.now()) / 1000));
                return {ok: false, status: 429, error: `LRCLIB rate-limited the publish request; try again in ${waitSec} s`};
            }
            log(`lrclib: publish failed: ${error.message}`);
            return {ok: false, status: 502, error: error.message};
        }

        const publishedAt = clock.now();
        const session = this._activeSession();
        const videoId = session?.videoId ?? null;
        if (videoId) {
            const record = this._video(videoId);
            record.publishedAt = publishedAt;
            store.saveVideo(record);
            this._refresh();
        }
        log(`lrclib: published ${videoId ?? 'manual'} (${parsed.timed ? 'timed' : 'plain'}, ${parsed.lineCount} lines, ${publishedAt - startedAt} ms)`);
        return {ok: true, status: 201, timed: parsed.timed, lineCount: parsed.lineCount, publishedAt};
    }

    state() {
        return JSON.parse(this._lastState || this._stateJson(this._deps.clock.now()));
    }

    /** The browser tab whose song the overlay shows, or null. */
    activeTabId() {
        return this._activeSession()?.tabId ?? null;
    }

    /** Records the tab most recently raised by a lyric click so tray cycling steps onward. */
    noteFocusedTab(tabId) {
        this._lastFocusedTabId = tabId;
    }

    /** Kept sessions ordered highest priority first (active song at index 0). */
    rankedSessions() {
        this._pruneSessions(this._deps.clock.now());
        return [...this._sessions.values()]
            .map(session => ({session, rank: this._sessionRank(session)}))
            .sort((a, b) => compareSessionRankDesc(a.rank, b.rank))
            .map(entry => entry.session);
    }

    /** Tab IDs eligible for right-click tray focus/cycling: sounding tabs first, else kept paused tabs. */
    cycleTabIds() {
        const ranked = this.rankedSessions();
        const sounding = ranked.filter(session => this._sounding(session));
        return (sounding.length ? sounding : ranked).map(session => session.tabId);
    }

    /** Selects the active tab on first call, then cycles through tracked tabs. */
    nextCycleTab() {
        const tabs = this.cycleTabIds();
        if (!tabs.length)
            return null;
        if (tabs.length === 1) {
            this._lastFocusedTabId = tabs[0];
            return {tabId: tabs[0], tabCount: 1, tabIndex: 0};
        }
        const idx = tabs.indexOf(this._lastFocusedTabId);
        const nextIdx = idx >= 0 ? (idx + 1) % tabs.length : 0;
        this._lastFocusedTabId = tabs[nextIdx];
        return {tabId: tabs[nextIdx], tabCount: tabs.length, tabIndex: nextIdx};
    }

    /** The stored lyrics candidate the overlay uses for a video, or null. */
    lyricsFor(videoId) {
        return this._effective(this._video(videoId));
    }

    line() {
        return {...this._lastLine};
    }

    // ----- sessions and time

    _sounding(session) {
        const media = session.media;
        return Boolean(media) && !media.paused && !media.ended && !media.muted && media.volume > 0;
    }

    /**
     * Forgets a tab that broke its heartbeat promise, so its clock never
     * runs on unreported, and one quiet past the grace period. A later
     * report starts it afresh from the stored records.
     */
    _pruneSessions(now) {
        for (const [tabId, session] of this._sessions) {
            const lapsed = session.heartbeatMs !== null && now - session.receivedAt > MISSED_HEARTBEATS * session.heartbeatMs;
            const quiet = !this._sounding(session) && now - session.lastSoundingAt >= SOUNDING_GRACE_MS;
            if (lapsed || quiet)
                this._sessions.delete(tabId);
        }
    }

    _isMusical(session) {
        return Boolean(session.identity?.musical || this._video(session.videoId).userRequested);
    }

    /**
     * Ranks kept sessions without using heartbeat timestamps:
     * - Tier 2: sounding musical tabs, ordered by when playback started
     *   (soundingSince), so a background non-music tab (webcam, livestream)
     *   never steals from a playing song and two playing songs never ping-pong.
     * - Tier 1: paused musical tabs in grace (lastSoundingAt) vs sounding
     *   non-music tabs (soundingSince), so an older background stream never
     *   hijacks a just-paused song while a newly started video takes over.
     * - Tier 0: paused non-music tabs (lastSoundingAt).
     */
    _sessionRank(session) {
        const sounding = this._sounding(session);
        const musical = this._isMusical(session);
        if (sounding && musical)
            return {tier: 2, time: session.soundingSince, sounding: 1, tabId: session.tabId};
        if (sounding || musical)
            return {tier: 1, time: sounding ? session.soundingSince : session.lastSoundingAt, sounding: sounding ? 1 : 0, tabId: session.tabId};
        return {tier: 0, time: session.lastSoundingAt, sounding: 0, tabId: session.tabId};
    }

    /** Every kept session is sounding or within its grace period (see _pruneSessions). */
    _activeSession() {
        let best = null;
        let bestRank = null;
        for (const session of this._sessions.values()) {
            const rank = this._sessionRank(session);
            if (!bestRank || compareSessionRankDesc(rank, bestRank) < 0) {
                best = session;
                bestRank = rank;
            }
        }
        return best;
    }

    _mediaTime(session, now) {
        const media = session.media;
        if (media.paused || media.ended || media.stalled || media.adShowing)
            return media.currentTime;
        return media.currentTime + (now - media.sampledAt) / 1000 * media.playbackRate;
    }

    _advancing(session) {
        const media = session.media;
        return !media.paused && !media.ended && !media.stalled && !media.adShowing && media.playbackRate > 0;
    }

    // ----- video records and lyrics

    _video(videoId) {
        let record = this._videos.get(videoId);
        if (!record) {
            record = this._deps.store.loadVideo(videoId) ?? newVideoRecord(videoId);
            this._videos.set(videoId, record);
        }
        return record;
    }

    _score(videoId) {
        if (this._scores.has(videoId))
            return this._scores.get(videoId);
        const loaded = normalizeLoadedScore(this._deps.store.loadScore?.(videoId) ?? null);
        this._scores.set(videoId, loaded);
        return loaded;
    }

    _effective(record) {
        const rejected = new Set(record.rejectedIds);
        if (record.chosenId !== null && !rejected.has(record.chosenId)) {
            const chosen = record.candidates.find(candidate => candidate.id === record.chosenId);
            if (chosen)
                return chosen;
        }
        const ranked = record.candidates.map(candidate => ({record: candidate, score: candidate.score, matches: candidate.matches, timed: candidate.timed}));
        const id = chooseAutomatic(ranked, record.rejectedIds);
        return id === null ? null : record.candidates.find(candidate => candidate.id === id);
    }

    _linesFor(candidate) {
        if (!candidate?.timed)
            return [];
        const key = `${candidate.id}`;
        let lines = this._lines.get(key);
        if (!lines) {
            lines = parseSyncedLyrics(candidate.syncedLyrics);
            this._lines.set(key, lines);
        }
        return lines;
    }

    _lookupWanted(record, identity, force, now, {duration = 0, current = true} = {}) {
        if (force || !record.lookup || record.lookup.version !== SEARCH_VERSION)
            return true;
        const keys = buildLookupCandidates(identity).map(candidateKey);
        if (keys.some(key => !record.lookup.queries.includes(key)) && record.lookup.status !== 'timed')
            return true;
        // Re-rank cached results once playback supplies a sharper duration
        // than a preloaded "next" listing (whose lengthText is often +1 s).
        if (current && duration > 0 && record.candidates.length > 0 && record.lookup.status !== 'error') {
            const prevDuration = record.lookup.duration;
            if (!Number.isFinite(prevDuration) || Math.abs(prevDuration - duration) >= DURATION_RESCORE_THRESHOLD_SECONDS)
                return true;
        }
        if (record.lookup.status === 'error')
            return now - record.lookup.at > ERROR_RECHECK_MS;
        if (record.lookup.status === 'none' || record.lookup.status === 'plain')
            return now - record.lookup.at > MISS_RECHECK_MS;
        return false;
    }

    _requestLookups(session) {
        if (!session.identity)
            return;
        const record = this._video(session.videoId);
        if (session.identity.musical || record.userRequested) {
            this._enqueue({
                videoId: session.videoId,
                identity: session.identity,
                duration: exactDurationFor(session, session.identity),
                force: false,
                current: true,
            });
        }
        if ((session.identity.musical || record.userRequested) && session.next) {
            const nextIdentity = this._video(session.next.videoId).identity ?? deriveNextIdentity(session.next);
            if (nextIdentity.musical) {
                this._enqueue({
                    videoId: session.next.videoId,
                    identity: nextIdentity,
                    duration: Number(nextIdentity.durationSeconds) || 0,
                    force: false,
                    current: false,
                });
            }
        }
    }

    /** @param {{videoId: string, identity: object, duration?: number, force: boolean, current: boolean, customCandidates?: Array<{artist: string, title: string}>}} request */
    _enqueue(request) {
        const now = this._deps.clock.now();
        const isCustom = Array.isArray(request.customCandidates) && request.customCandidates.length > 0;
        const duration = Number(request.duration) || Number(request.identity?.durationSeconds) || 0;
        if (!isCustom && this._running?.videoId === request.videoId && !request.force)
            return;
        if (!isCustom && !this._lookupWanted(this._video(request.videoId), request.identity, request.force, now,
            {duration, current: Boolean(request.current)}))
            return;
        let job = {...request, duration, queuedAt: now};
        const existing = this._queue.findIndex(entry => entry.videoId === request.videoId);
        if (existing >= 0) {
            const earlier = this._queue[existing];
            job = {
                ...job,
                force: earlier.force || request.force,
                current: earlier.current || request.current,
                duration: request.current ? duration : (earlier.current ? earlier.duration : (duration || earlier.duration)),
                queuedAt: earlier.queuedAt,
                customCandidates: job.customCandidates ?? earlier.customCandidates,
            };
            this._queue.splice(existing, 1);
        }
        if (job.current)
            this._queue.unshift(job);
        else
            this._queue.push(job);
        this._pump();
    }

    /** Videos a kept session plays or plays next: the only ones worth a lookup. */
    _wantedVideos() {
        const wanted = new Set();
        for (const session of this._sessions.values()) {
            wanted.add(session.videoId);
            if (session.next)
                wanted.add(session.next.videoId);
        }
        return wanted;
    }

    _dropUnwantedJobs() {
        const wanted = this._wantedVideos();
        const kept = this._queue.filter(job => wanted.has(job.videoId));
        if (kept.length === this._queue.length)
            return;
        this._deps.log(`dropped ${this._queue.length - kept.length} queued lookups for videos no longer playing`);
        this._queue = kept;
    }

    _pump() {
        const {clock, log} = this._deps;
        if (this._stopping || this._running || !this._queue.length || this._waitingUntil > clock.now())
            return;
        const job = this._queue.shift();
        this._running = job;
        this._refresh();
        const startedAt = clock.now();
        this._usingLrclib(this._runJob(job)).then(({outcome, searched, cached}) => {
            log(`lookup ${job.videoId}: ${outcome}; ${searched} searched, ${cached} cached, ` +
                `${clock.now() - startedAt} ms after ${startedAt - job.queuedAt} ms queued`);
        }).catch(error => {
            log(`lookup for ${job.videoId} failed: ${error.message}`);
        }).finally(() => {
            this._running = null;
            this._maybeRunPendingRefreshAll();
            this._refresh();
            this._pump();
        });
    }

    _maybeRunPendingRefreshAll() {
        const pending = this._pendingRefreshAll;
        if (!pending || !this._deps.generateScore)
            return;
        if (this._running?.videoId === pending.videoId || this._queue.some(j => j.videoId === pending.videoId))
            return;
        this._pendingRefreshAll = null;
        if (this._scoring)
            this._cancelScore('replaced by full refresh');
        this._startScore(pending.videoId, pending.identity, {
            force: true,
            overrideDurationCap: true,
            quality: pending.quality,
            freshAudio: true,
            activateLyrics: true,
        });
    }

    /**
     * One LRCLIB search, through the cache and the request budget (the only
     * way this service asks LRCLIB anything).
     * @returns {Promise<{records: object[], cached: boolean, error?: undefined, wait?: undefined}
     *   | {wait: {retryAtMs: number, reason: string, outcome: string}}
     *   | {error: Error, cached: false}
     *   | {stopped: true}>}
     */
    async _searchLrclib(candidate, {force}) {
        const {store, search, clock, log} = this._deps;
        if (this._stopping)
            return {stopped: true};
        const key = candidateKey(candidate);
        const cached = store.loadSearch(key);
        if (cached && !force && clock.now() - cached.at < SEARCH_CACHE_MS)
            return {records: cached.records, cached: true};
        const decision = takeBudget(this._budget, this._budgetWindows, clock.now());
        this._budget = decision.state;
        store.saveBudget(this._budget);
        if (!decision.allowed)
            return {wait: {retryAtMs: decision.retryAtMs, reason: 'LRCLIB request budget spent', outcome: 'waiting for the request budget'}};
        try {
            const records = await search(candidate);
            store.saveSearch(key, {at: clock.now(), records});
            return {records, cached: false};
        } catch (error) {
            if (error instanceof ProviderRateLimit) {
                this._budget = pauseBudget(this._budget, error.retryAtMs);
                store.saveBudget(this._budget);
                return {wait: {retryAtMs: error.retryAtMs, reason: 'LRCLIB refused for its rate limit (HTTP 429)', outcome: 'paused by LRCLIB'}};
            }
            log(`LRCLIB search "${candidate.artist}" / "${candidate.title}" failed: ${error.message}`);
            return {error, cached: false};
        }
    }

    /**
     * Searches the job's queries in order until one settles the lookup.
     * @returns {Promise<{outcome: string, searched: number, cached: number}>}
     */
    async _runJob(job) {
        const {store, clock} = this._deps;
        const isCustom = Array.isArray(job.customCandidates) && job.customCandidates.length > 0;
        const candidates = isCustom ? job.customCandidates : buildLookupCandidates(job.identity);
        const duration = job.duration > 0 ? job.duration : (Number(job.identity.durationSeconds) || 0);
        const answered = [];
        let searched = 0;
        let cachedCount = 0;
        let failures = 0;
        for (const candidate of candidates) {
            // The song can end or be skipped while a search is out; the
            // record stays unlooked-up, so a later play finishes the lookup.
            if (!this._wantedVideos().has(job.videoId))
                return {outcome: 'stopped, no longer playing', searched, cached: cachedCount};
            const searchedNow = await this._searchLrclib(candidate, {force: job.force});
            // The record stays unlooked-up; the next start finishes the lookup.
            if (searchedNow.stopped)
                return {outcome: 'stopped, service stopping', searched, cached: cachedCount};
            if (searchedNow.wait) {
                this._waitFor(searchedNow.wait.retryAtMs, job, searchedNow.wait.reason);
                return {outcome: searchedNow.wait.outcome, searched, cached: cachedCount};
            }
            if (searchedNow.cached)
                cachedCount++;
            else
                searched++;
            if (searchedNow.error) {
                failures++;
                continue;
            }
            const {records} = searchedNow;
            answered.push({candidate, records});
            if (!isCustom && searchSettlesLookup(records, candidate, duration))
                break;
        }

        const record = this._video(job.videoId);
        const queries = candidates.map(candidateKey);
        const mergedQueries = isCustom
            ? [...new Set([...(record.lookup?.queries ?? []), ...queries])]
            : queries;
        if (!answered.length) {
            const status = failures ? 'error' : 'none';
            if (!isCustom || !record.lookup)
                record.lookup = {status, at: clock.now(), queries: mergedQueries, version: SEARCH_VERSION, duration};
            store.saveVideo(record);
            return {outcome: status, searched, cached: cachedCount};
        }
        const ranked = rankRecords(answered, duration);
        const kept = ranked.slice(0, MAX_STORED_CANDIDATES).map(storedCandidate);
        if (isCustom) {
            for (const existing of record.candidates) {
                if (kept.some(candidate => candidate.id === existing.id))
                    continue;
                const pinned = existing.id === record.chosenId || existing.generated || existing.custom;
                if (pinned || kept.length < MAX_STORED_CANDIDATES)
                    kept.push(existing);
            }
        }
        record.candidates = isCustom ? kept : withPinnedCandidates(kept, record);
        const rankedAll = kept.map(candidate => ({record: candidate, score: candidate.score, matches: candidate.matches, timed: candidate.timed}));
        const autoId = chooseAutomatic(isCustom ? rankedAll : ranked, []);
        const auto = kept.find(candidate => candidate.id === autoId);
        record.lookup = {status: auto ? (auto.timed ? 'timed' : 'plain') : 'none', at: clock.now(), queries: mergedQueries, version: SEARCH_VERSION, duration};
        store.saveVideo(record);
        return {outcome: record.lookup.status, searched, cached: cachedCount};
    }

    // ----- automatic lyric timing / generation

    _cancelGeneration(reason) {
        const active = this._generating;
        if (!active)
            return;
        this._generating = null;
        this._deps.log(`generate ${active.videoId}: cancelled (${reason})`);
        active.handle.cancel();
    }

    _plainCandidateFor(record) {
        const effective = this._effective(record);
        if (effective && !effective.timed && !effective.instrumental && effective.plainLyrics)
            return effective;
        const rejected = new Set(record.rejectedIds);
        return record.candidates.find(candidate =>
            !candidate.generated && !candidate.timed && !candidate.instrumental &&
            candidate.plainLyrics && candidate.matches && !rejected.has(candidate.id)) ?? null;
    }

    _generationWanted(session, record, now) {
        if (!this._deps.generate || !session.identity)
            return false;
        const requestedNow = this._userRequestedNow === session.videoId;
        if (!this._sounding(session) && !requestedNow)
            return false;
        if (!session.identity.musical && !record.userRequested)
            return false;
        if (this._running?.videoId === session.videoId || this._queue.some(job => job.videoId === session.videoId))
            return false;
        const effective = this._effective(record);
        if (effective?.timed || effective?.instrumental)
            return false;
        const hasCustomPlain = Boolean(effective?.custom && !effective.timed && effective.plainLyrics);
        if (!hasCustomPlain && (!record.lookup || record.lookup.status === 'error'))
            return false;
        const gen = record.generated;
        if (gen && gen.version === GENERATE_VERSION) {
            if (gen.status === 'ready')
                return false;
            if (gen.status === 'skipped') {
                const duration = Number(session.identity.durationSeconds) || Number(session.media?.duration) || 0;
                const wasDurationSkip = Boolean(gen.maxDurationSeconds) || /^Video is longer than /u.test(gen.error ?? '');
                const nowWithinCap = wasDurationSkip && duration > 0
                    && (this._maxGenerateDurationSeconds <= 0 || duration <= this._maxGenerateDurationSeconds);
                if (!nowWithinCap)
                    return false;
            }
            if (gen.status === 'error' && now - gen.at <= GENERATE_ERROR_RECHECK_MS)
                return false;
        }
        return true;
    }

    _syncGeneration(session, now) {
        if (!this._deps.generate)
            return;
        if (this._userRequestedNow && (!session || session.videoId !== this._userRequestedNow))
            this._userRequestedNow = null;
        if (this._generating && !this._generating.force && (!session || session.videoId !== this._generating.videoId))
            this._cancelGeneration(session ? 'switched to another video' : 'playback ended');
        if (this._generating && session && session.videoId === this._generating.videoId && !this._generating.force) {
            if (this._effective(this._video(session.videoId))?.timed)
                this._cancelGeneration('timed lyrics available');
        }
        if (this._generating || !session)
            return;
        const record = this._video(session.videoId);
        if (!this._generationWanted(session, record, now))
            return;
        if (this._userRequestedNow === session.videoId)
            this._userRequestedNow = null;
        const duration = Number(session.identity.durationSeconds) || Number(session.media?.duration) || 0;
        if (this._maxGenerateDurationSeconds > 0 && duration > this._maxGenerateDurationSeconds) {
            const mins = Math.round(this._maxGenerateDurationSeconds / 60);
            record.generated = {
                version: GENERATE_VERSION,
                status: 'skipped',
                mode: null,
                at: now,
                error: `Video is longer than ${mins} minutes`,
                maxDurationSeconds: this._maxGenerateDurationSeconds,
                candidateId: null,
            };
            this._deps.store.saveVideo(record);
            this._deps.log(`generate ${session.videoId}: skipped (${record.generated.error})`);
            return;
        }
        this._startGeneration(session.videoId, session.identity, record, {
            force: false,
            startAt: this._mediaTime(session, now),
        });
    }

    _startGeneration(videoId, identity, record, {force, fromScratch = false, startAt = 0}) {
        const plainCandidate = fromScratch ? null : this._plainCandidateFor(record);
        const plainLyrics = plainCandidate?.plainLyrics ?? '';
        const startedAt = this._deps.clock.now();
        const job = {
            videoId,
            label: describeIdentity(identity) || videoId,
            force,
            fromScratch: Boolean(fromScratch),
            hasPlain: Boolean(plainLyrics),
            stage: 'audio',
            partial: null,
            handle: null,
        };
        this._generating = job;
        const handle = this._deps.generate({
            videoId,
            identity,
            plainLyrics,
            force,
            startAt,
            onStage: stage => {
                if (this._generating !== job || job.stage === stage)
                    return;
                job.stage = stage;
                this._refresh();
            },
            onPartial: partial => {
                if (this._generating !== job || !partial?.lrc)
                    return;
                const lines = parseSyncedLyrics(partial.lrc);
                if (!lines.length)
                    return;
                job.partial = {
                    lrc: partial.lrc,
                    lines,
                    coveredRanges: Array.isArray(partial.coveredRanges) ? partial.coveredRanges : [],
                    lineCount: Number(partial.lineCount) || lines.length,
                };
                this._refresh();
            },
        });
        job.handle = handle;
        handle.promise.then(result => {
            if (this._generating !== job)
                return;
            this._generating = null;
            this._finishGeneration(videoId, identity, plainCandidate, result, {force, elapsedMs: this._deps.clock.now() - startedAt});
        }).catch(error => {
            if (this._generating !== job)
                return;
            this._generating = null;
            this._finishGeneration(videoId, identity, plainCandidate, {ok: false, error: error.message},
                {force, elapsedMs: this._deps.clock.now() - startedAt});
        });
    }

    _finishGeneration(videoId, identity, plainCandidate, result, {force, elapsedMs}) {
        const {store, clock, log} = this._deps;
        const now = clock.now();
        const record = this._video(videoId);
        if (result?.cancelled)
            return;
        if (!result?.ok || !result.lrc) {
            const status = result?.skip ? 'skipped' : 'error';
            const error = String(result?.error || 'Could not generate timed lyrics');
            let removedStale = false;
            if (result?.skip) {
                const staleIds = new Set(record.candidates.filter(c => c.generated).map(c => c.id));
                if (staleIds.size) {
                    removedStale = true;
                    record.candidates = record.candidates.filter(c => !staleIds.has(c.id));
                    record.rejectedIds = (record.rejectedIds ?? []).filter(id => !staleIds.has(id));
                    if (staleIds.has(record.chosenId))
                        record.chosenId = null;
                }
            }
            record.generated = {version: GENERATE_VERSION, status, mode: null, at: now, error, candidateId: null};
            store.saveVideo(record);
            if (removedStale)
                this._deps.emit.videoUpdated?.(videoId);
            log(`generate ${videoId}: ${status} (${error}), ${elapsedMs} ms`);
            this._refresh();
            return;
        }

        const seq = `${now}-${++this._generateSeq}`;
        const candidateId = `gen:${result.mode}:${seq}`;
        const candidate = {
            id: candidateId,
            trackName: plainCandidate?.trackName || identity.title || identity.videoTitle || '',
            artistName: plainCandidate?.artistName || identity.artist || identity.channel || '',
            albumName: result.mode === 'aligned' ? 'Auto-timed from lyrics' : 'Auto-transcribed from audio',
            duration: Math.round(Number(result.duration) || Number(identity.durationSeconds) || 0),
            instrumental: false,
            plainLyrics: String(result.plainText ?? '').trim(),
            syncedLyrics: result.lrc,
            score: GENERATED_CANDIDATE_SCORE,
            matches: true,
            timed: true,
            generated: result.mode,
        };
        const previousGeneratedIds = new Set(record.candidates.filter(c => c.generated).map(c => c.id));
        record.candidates = [...record.candidates.filter(c => !c.generated), candidate];
        record.rejectedIds = record.rejectedIds.filter(id => !previousGeneratedIds.has(id) && id !== candidateId);
        if (force || previousGeneratedIds.has(record.chosenId) || (plainCandidate && record.chosenId === plainCandidate.id))
            record.chosenId = candidateId;
        record.generated = {
            version: GENERATE_VERSION,
            status: 'ready',
            mode: result.mode,
            at: now,
            error: '',
            candidateId,
        };
        store.saveVideo(record);
        this._deps.emit.videoUpdated?.(videoId);
        const alignedNote = result.coverage !== undefined ? `, ${Math.round(result.coverage * 100)}% aligned` : '';
        log(`generate ${videoId}: ${result.mode}, ${result.lineCount} lines${alignedNote}, ${elapsedMs} ms`);
        this._refresh();
    }

    // ----- automatic lead-vocal melody score extraction

    _cancelScore(reason) {
        if (this._scoreAfterCancel) {
            this._deps.log(`score ${this._scoreAfterCancel.videoId}: waiting request dropped (${reason})`);
            this._scoreAfterCancel = null;
        }
        const active = this._scoring;
        if (!active)
            return;
        this._scoring = null;
        // Until the extractor has exited it may still write this run's lead
        // vocal, so nothing new starts before then.
        this._scoreCancelling = active;
        this._deps.log(`score ${active.videoId}: cancelled (${reason})`);
        active.handle.cancel();
    }

    _scoreWanted(session, record, now) {
        if (!this._scoreEnabled || !this._deps.generateScore || !session.identity)
            return false;
        if (!this._sounding(session))
            return false;
        if (!session.identity.musical && !record.userRequested)
            return false;
        // Let active lyric timing finish first so both don't contend on the GPU.
        if (this._generating)
            return false;
        const existing = this._score(session.videoId);
        if (existing && existing.version === SCORE_VERSION) {
            if (existing.status === 'ready')
                return false;
            if (existing.status === 'skipped') {
                const duration = Number(session.identity.durationSeconds) || Number(session.media?.duration) || 0;
                const wasDurationSkip = Boolean(existing.maxDurationSeconds) || /^Video is longer than /u.test(existing.error ?? '');
                const nowWithinCap = wasDurationSkip && duration > 0
                    && (this._maxScoreDurationSeconds <= 0 || duration <= this._maxScoreDurationSeconds);
                if (!nowWithinCap)
                    return false;
            }
            if (existing.status === 'error' && now - existing.at <= SCORE_ERROR_RECHECK_MS)
                return false;
        }
        return true;
    }

    _syncScore(session, now) {
        if (!this._deps.generateScore)
            return;
        if (this._scoring && !this._scoring.force && (!this._scoreEnabled || !session || session.videoId !== this._scoring.videoId))
            this._cancelScore(!this._scoreEnabled ? 'sheet music disabled' : (session ? 'switched to another video' : 'playback ended'));
        // A stored song re-extracted in the background steps aside for the
        // song playing; its batch tries it again later.
        if (this._scoring?.backfill && session && session.videoId !== this._scoring.videoId
            && this._scoreWanted(session, this._video(session.videoId), now)) {
            // The batch reads this to try the song again (scripts/reextract-stored-songs.mjs).
            this._scoreYielded.set(this._scoring.videoId, now);
            this._cancelScore('yielded to the song playing');
        }
        if (this._scoring || this._cancelledStillRunning() || !session)
            return;
        // Wait for an active LRCLIB lookup on this song before auto-starting score
        // extraction, so LRCLIB wording & reference timing feed into the vocal pass.
        if (this._running?.videoId === session.videoId || this._queue.some(j => j.videoId === session.videoId))
            return;
        const record = this._video(session.videoId);
        if (!this._scoreWanted(session, record, now))
            return;
        const duration = Number(session.identity.durationSeconds) || Number(session.media?.duration) || 0;
        if (this._maxScoreDurationSeconds > 0 && duration > this._maxScoreDurationSeconds) {
            const mins = Math.round(this._maxScoreDurationSeconds / 60);
            const skipped = {
                version: SCORE_VERSION,
                videoId: session.videoId,
                status: 'skipped',
                at: now,
                error: `Video is longer than ${mins} minutes`,
                maxDurationSeconds: this._maxScoreDurationSeconds,
            };
            this._scores.set(session.videoId, skipped);
            this._deps.store.saveScore?.(skipped);
            this._deps.log(`score ${session.videoId}: skipped (${skipped.error})`);
            return;
        }
        this._startScore(session.videoId, session.identity, {force: false});
    }

    /**
     * Best non-generated reference lyrics (LRCLIB or user-supplied) for fusing
     * canonical wording & relative timing with isolated-vocal audio extraction.
     */
    _referenceLyricsFor(record) {
        return selectReferenceLyrics(record, record ? this._effective(record) : null);
    }

    /**
     * The synced lyric lines the extractor aligns words to, on the video's
     * clock: the lyrics currently on screen (including vocal-fused or
     * vocal-transcribed generated lyrics), moved by the active offset.
     */
    _alignmentLines(record) {
        const effective = record ? this._effective(record) : null;
        if (!effective?.timed)
            return [];
        return referenceLyricLines(effective, Number(record.offsetSeconds) || 0);
    }

    /** Whether a cancelled extractor or re-timer has yet to exit; nothing new starts until then. */
    _cancelledStillRunning() {
        return Boolean(this._scoreCancelling) || this._retimeCancelling.size > 0;
    }

    /** Starts the request that waited for cancelled runs to exit, once they all have. */
    _startWaitingScore() {
        if (this._cancelledStillRunning())
            return;
        const next = this._scoreAfterCancel;
        this._scoreAfterCancel = null;
        if (next)
            this._startScore(next.videoId, next.identity, next.options);
        this._refresh();
    }

    _startScore(videoId, identity, options) {
        if (this._stopping)
            return;
        // A new extraction times the words itself, and the re-timer's words
        // would land on the new score; the run starts once it has exited.
        if (this._retiming?.videoId === videoId)
            this._cancelRetime('the melody is being extracted again');
        if (this._cancelledStillRunning()) {
            this._scoreAfterCancel = {videoId, identity, options};
            return;
        }
        // force: the run goes on whatever plays; overrideDurationCap: the
        // owner asked for this song, so its length is not held against it.
        const {force, overrideDurationCap = false, quality = 'standard', freshAudio = false, activateLyrics = false, backfill = false} = options;
        const startedAt = this._deps.clock.now();
        const record = this._video(videoId);
        const refPlain = referencePlainLyrics(this._referenceLyricsFor(record));
        const alignedLines = this._alignmentLines(record);
        this._scoreFailures.delete(videoId);
        const job = {
            videoId,
            label: describeIdentity(identity) || videoId,
            force: Boolean(force),
            freshAudio: Boolean(freshAudio),
            activateLyrics: Boolean(activateLyrics),
            quality: quality === 'high' ? 'high' : 'standard',
            backfill: Boolean(backfill),
            stage: 'audio',
            // Names this run's kept lead vocal, so it never replaces the file
            // the stored score was made with (docs/architecture.md).
            vocalRun: startedAt,
            handle: null,
        };
        this._scoring = job;
        const finish = result => {
            if (this._scoreCancelling === job) {
                this._scoreCancelling = null;
                this._pruneLeadVocals(videoId);
                this._startWaitingScore();
                return;
            }
            if (this._scoring !== job)
                return;
            this._scoring = null;
            this._finishScore(videoId, identity, result, {
                elapsedMs: this._deps.clock.now() - startedAt,
                quality: job.quality,
                activateLyrics: job.activateLyrics,
                alignedLines,
                vocalRun: job.vocalRun,
                backfill: job.backfill,
            });
        };
        let handle;
        try {
            handle = this._deps.generateScore({
                videoId,
                identity,
                plainLyrics: refPlain,
                lyricLines: alignedLines,
                leadVocalPath: this._deps.store.leadVocalPath(videoId, job.vocalRun),
                overrideDurationCap: Boolean(overrideDurationCap),
                freshAudio: Boolean(freshAudio),
                quality: job.quality,
                backfill: job.backfill,
                onStage: stage => {
                    if (this._scoring !== job || job.stage === stage)
                        return;
                    job.stage = stage;
                    this._refresh();
                },
            });
        } catch (error) {
            // The generator reports failures through its promise; one that
            // throws instead must still end the job, or scoring stays busy.
            finish({ok: false, error: error.message});
            return;
        }
        job.handle = handle;
        // Two-argument then: an error thrown while finishing is not caught
        // here, where the job is already cleared and it would vanish.
        handle.promise.then(finish, error => finish({ok: false, error: error.message})).catch(error => {
            // Storing the result failed (a full disk): the song keeps what
            // was saved before, and says why the run was lost.
            this._deps.log(`score ${videoId}: could not store the extraction: ${error.message}`);
            this._scoreFailures.set(videoId, {error: `could not store the extraction: ${error.message}`, at: this._deps.clock.now(), busy: false});
            this._pruneLeadVocals(videoId);
            this._refresh();
        });
    }

    _finishScore(videoId, identity, result, {elapsedMs, quality = 'standard', activateLyrics = false, alignedLines, vocalRun, backfill = false}) {
        const {store, clock, log} = this._deps;
        const now = clock.now();
        if (!result?.ok || !Array.isArray(result.notes) || !result.notes.length) {
            // A run that did not make the stored score leaves no lead vocal.
            this._pruneLeadVocals(videoId);
            if (result?.cancelled)
                return;
            const status = result?.skip ? 'skipped' : 'error';
            const error = String(result?.error || 'Could not extract vocal melody');
            // A failed re-extraction keeps the sheet the song had (docs/product.md,
            // "A failed re-extraction keeps the sheet"); the failure is shown beside it.
            if (this._score(videoId)?.status === 'ready') {
                this._scoreFailures.set(videoId, {error, at: now, busy: Boolean(result?.busy)});
                log(`score ${videoId}: re-extraction ${status} (${error}), kept the sheet it had, ${elapsedMs} ms`);
                this._refresh();
                return;
            }
            const record = {version: SCORE_VERSION, videoId, status, at: now, error, ...(result?.code ? {code: result.code} : {})};
            this._scores.set(videoId, record);
            store.saveScore?.(record);
            log(`score ${videoId}: ${status} (${error}), ${elapsedMs} ms`);
            this._refresh();
            return;
        }
        const prev = this._score(videoId);
        const preservedEdits = preserveSongLevelEdits(prev?.edits);
        const notes = result.notes.map((n, idx) => (n.id == null ? {id: idx + 1, ...n} : n));
        const voiceCount = Number.isFinite(result.voiceCount) && result.voiceCount >= 1
            ? Math.round(result.voiceCount)
            : countScoreVoices({status: 'ready', notes});
        const record = {
            version: SCORE_VERSION,
            videoId,
            status: 'ready',
            quality: result.quality === 'high' ? 'high' : quality,
            at: now,
            error: '',
            duration: Number(result.duration) || 0,
            language: String(result.language ?? ''),
            bpm: Number(result.bpm) || 120,
            meter: Array.isArray(result.meter) && result.meter.length === 2 ? result.meter : [4, 4],
            key: result.key ?? {root: 0, type: 'major'},
            tuningCents: Number(result.tuningCents) || 0,
            medianMidi: Number(result.medianMidi) || 64,
            voiceCount,
            beats: Array.isArray(result.beats) ? result.beats : [],
            downbeats: Array.isArray(result.downbeats) ? result.downbeats : [],
            chords: Array.isArray(result.chords) ? result.chords : [],
            notes,
            words: Array.isArray(result.words) ? result.words : [],
            // What re-timing the words needs: the lines they were aligned to
            // and Whisper's own words, for lines the aligner cannot read.
            alignedLines,
            ...(Array.isArray(result.heardWords) ? {heardWords: result.heardWords} : {}),
            ...(result.keptLeadVocal === true ? {leadVocalRun: vocalRun} : {}),
            wordsAt: now,
            edits: preservedEdits,
        };
        if (this._retimeError?.videoId === videoId)
            this._retimeError = null;
        this._scoreFailures.delete(videoId);
        // Saved before it is cached: a failed save must not leave the cache
        // naming a run the record on disk does not.
        store.saveScore(record);
        this._scores.set(videoId, record);
        // Only now, with the new score saved, does the old lead vocal go.
        this._pruneLeadVocals(videoId);

        // Reuse the isolated lead-vocal Whisper transcript to produce fused
        // lyrics (combining LRCLIB's exact words & relative timing with the
        // exact isolated-vocal audio timestamps) at zero extra GPU cost.
        let lyricNote = '';
        if (Array.isArray(result.segments) && result.segments.length) {
            const videoRec = this._video(videoId);
            const refCandidate = this._referenceLyricsFor(videoRec);
            const fused = buildVocalFusedCandidate({
                segments: result.segments,
                refCandidate,
                identity,
                duration: record.duration,
                languageProbability: result.language_probability ?? null,
                now,
                seq: ++this._generateSeq,
                generatedCandidateScore: GENERATED_CANDIDATE_SCORE,
            });
            if (fused) {
                upsertVocalFusedCandidate(videoRec, fused.candidate, {
                    effective: this._effective(videoRec),
                    activateLyrics,
                    generateVersion: GENERATE_VERSION,
                    now,
                });
                store.saveVideo(videoRec);
                this._deps.emit.videoUpdated?.(videoId);
                const cov = fused.built.coverage !== undefined ? `, ${Math.round(fused.built.coverage * 100)}% fused` : '';
                lyricNote = `, lyrics ${fused.candidate.generated} (${fused.built.lineCount} lines${cov})`;
            }
        }

        // The words were aligned to the lyrics on screen when the run began,
        // and the run may have put its own there: then they are aligned
        // again, once, to the lines now shown (docs/architecture.md).
        let retimeNote = '';
        if (this._wordTiming(videoId, record)?.state === 'stale') {
            const answer = this._retimeWords(videoId, {backfill});
            retimeNote = answer.ok ? ', words re-timed to the lyrics now shown' : `, words left stale (${answer.error})`;
        }

        const voiceNote = voiceCount >= 2 ? `, ${voiceCount} voices` : '';
        const alignment = result.lyricAlignment;
        const harmonyNote = Array.isArray(result.harmonyErrors) && result.harmonyErrors.length
            ? `, second voice failed (${result.harmonyErrors.join('; ')})`
            : '';
        const karaokeNote = Array.isArray(result.karaokeErrors) && result.karaokeErrors.length
            ? `, first karaoke model failed (${result.karaokeErrors.join('; ')})`
            : '';
        const alignNote = alignment
            ? `, words aligned in ${alignment.aligned} of ${alignment.lines} lyric lines${Object.entries(alignment.unaligned ?? {}).map(([why, n]) => `, ${n} not (${why})`).join('')}`
            : '';
        log(`score ${videoId}: ready (${record.quality}), ${record.notes.length} notes${voiceNote}, ${record.chords.length} chords, ${record.bpm} BPM${lyricNote}${alignNote}${harmonyNote}${karaokeNote}${retimeNote}, ${elapsedMs} ms`);
        this._refresh();
    }

    // ----- re-extracting stored songs (scripts/reextract-stored-songs.mjs)

    /**
     * Extracts a stored song again without it playing: in the GPU gate's
     * backfill lane, one at a time, keeping its sheet if it fails, and
     * stepping aside for the song playing.
     */
    _reextractStored(videoId) {
        if (!this._deps.generateScore)
            return {ok: false, error: 'vocal sheet music extraction is not configured'};
        if (typeof videoId !== 'string' || !videoId)
            return {ok: false, code: 'no_video_id', error: 'reextractStored needs a videoId'};
        if (!isValidVideoId(videoId))
            return {ok: false, code: 'bad_video_id', error: 'Invalid video id'};
        const score = this._score(videoId);
        if (!score || score.status !== 'ready')
            return {ok: false, error: 'No stored sheet for this song'};
        if (this._scoring || this._cancelledStillRunning())
            return {ok: false, busy: true, error: 'Another melody is being extracted.'};
        const identity = this._video(videoId).identity;
        if (!identity)
            return {ok: false, error: 'The stored song has no identity to extract it by'};
        const session = this._activeSession();
        if (session && session.videoId !== videoId && this._scoreWanted(session, this._video(session.videoId), this._deps.clock.now()))
            return {ok: false, busy: true, error: 'The song playing needs its melody first.'};
        this._startScore(videoId, identity, {force: true, overrideDurationCap: true, quality: score.quality === 'high' ? 'high' : 'standard', backfill: true});
        this._refresh();
        return {ok: true};
    }

    // ----- a song by name (docs/product.md, "A song by name uses the recording of matching length")

    /**
     * The first step of a song by name: LRCLIB's song for an artist and
     * title, and the YouTube uploads of its length, the one to use first.
     * Answers `{ok: true, song, picked, candidates}`, or `{ok: false,
     * status, code, error}` with `song` and `candidates` when the song was
     * found but no upload has its length.
     */
    async findSongByName(request) {
        const {answered: _answered, queries: _queries, ...answer} = await this._usingLrclib(this._findSong(request));
        if (answer.ok)
            this._deps.log(`song by name: ${answer.candidates.filter(c => c.fits).length} of ${answer.candidates.length} uploads fit, picked ${answer.picked}`);
        return answer;
    }

    /**
     * The second step: extracts the sheet of the upload chosen from the
     * first step's fitting candidates, as if it had been played; the sheet
     * is then at `GET /api/lead-sheet?videoId=`. A song whose sheet is
     * ready is not extracted again (`ready: true`), and the duration cap
     * holds as for a song played. A video this service knew before keeps
     * its identity and lyrics; one without reference lyrics takes LRCLIB's.
     */
    async makeSheetByName(request) {
        if (!this._deps.generateScore)
            return {ok: false, status: 503, code: 'not_configured', error: 'vocal sheet music extraction is not configured'};
        const videoId = request?.videoId;
        if (typeof videoId !== 'string' || !isValidVideoId(videoId))
            return {ok: false, status: 400, code: 'bad_video_id', error: 'name the upload by its YouTube video id'};
        const found = await this._usingLrclib(this._findSong(request));
        if (this._stopping)
            return STOPPING;
        if (!found.candidates)
            return found;
        const recording = found.candidates.find(candidate => candidate.videoId === videoId);
        if (!recording?.fits) {
            return {ok: false, status: 422, code: 'not_a_match', error: recording
                ? `That upload is ${Math.abs(recording.offBy)} s ${recording.offBy > 0 ? 'longer' : 'shorter'} than the song: another recording`
                : 'That upload is not among the ones found for this song'};
        }
        const existing = this._score(videoId);
        if (existing?.status === 'ready')
            return {ok: true, videoId, song: found.song, recording, ready: true};
        if (existing?.status === 'skipped' && existing.code === 'no-singing')
            return {ok: false, status: 422, code: 'no_singing', error: existing.error};
        const cap = this._maxScoreDurationSeconds;
        if (cap > 0 && recording.duration > cap) {
            return {ok: false, status: 422, code: 'too_long',
                error: `That upload is ${formatDuration(recording.duration)}; sheets are made for songs up to ${formatDuration(cap)} (scoreGenerator.maxDurationSeconds in settings.json)`};
        }
        if (this._scoring || this._cancelledStillRunning())
            return {ok: false, status: 409, code: 'busy', busy: true, error: 'Another melody is being extracted; try again when it is done.'};
        const now = this._deps.clock.now();
        const session = this._activeSession();
        if (session && session.videoId !== videoId && this._scoreWanted(session, this._video(session.videoId), now))
            return {ok: false, status: 409, code: 'busy', busy: true, error: 'The song playing needs its melody first.'};
        const record = this._video(videoId);
        if (!record.identity) {
            const {song} = found;
            record.identity = {
                videoTitle: recording.title, channel: recording.channel, durationSeconds: recording.duration, musical: true,
                title: song.title, artist: song.artist, album: song.album, year: '', source: 'song-name', reliable: true,
            };
        }
        if (!this._referenceLyricsFor(record)) {
            // Ranked against this upload's length, as a lookup while it
            // played would: the timed lyrics must fit it. Lyrics the owner
            // chose, typed or had generated stay among the candidates.
            const ranked = rankRecords(found.answered, recording.duration);
            const auto = ranked.find(entry => entry.record.id === chooseAutomatic(ranked, []));
            record.candidates = withPinnedCandidates(ranked.slice(0, MAX_STORED_CANDIDATES).map(storedCandidate), record);
            record.lookup = {status: auto ? (auto.timed ? 'timed' : 'plain') : 'none', at: now, queries: found.queries,
                version: SEARCH_VERSION, duration: recording.duration};
        }
        this._deps.store.saveVideo(record);
        this._deps.log(`song by name: extracting ${videoId}`);
        // Not cancelled by what plays; the duration cap holds (checked above, and by the extractor).
        this._startScore(videoId, record.identity, {force: true});
        this._refresh();
        return {ok: true, videoId, song: found.song, recording};
    }

    /** Keeps `work`, which may ask LRCLIB, for shutdown to wait for. */
    _usingLrclib(work) {
        this._lrclibUsers.add(work);
        const done = () => this._lrclibUsers.delete(work);
        work.then(done, done);
        return work;
    }

    /** findSongByName, with the LRCLIB searches' answers (`answered`) and queries for makeSheetByName. */
    async _findSong(request) {
        const artist = String(request?.artist ?? '').trim();
        const title = String(request?.title ?? '').trim();
        if (!artist || !title)
            return {ok: false, status: 400, code: 'bad_request', error: 'Name the song and its artist'};
        if (artist.length > MAX_SONG_NAME || title.length > MAX_SONG_NAME)
            return {ok: false, status: 400, code: 'bad_request', error: `A song or artist name is at most ${MAX_SONG_NAME} characters`};

        const candidates = buildLookupCandidates({reliable: true, artist, title, videoTitle: '', channel: ''});
        if (!candidates.length)
            return {ok: false, status: 400, code: 'bad_request', error: 'Name the song in words: the title given has none to search for'};
        const answered = [];
        let failure = null;
        for (const candidate of candidates) {
            const searched = await this._searchLrclib(candidate, {force: false});
            if (searched.stopped)
                return STOPPING;
            if (searched.wait) {
                const seconds = Math.max(1, Math.ceil((searched.wait.retryAtMs - this._deps.clock.now()) / 1000));
                return {ok: false, status: 503, code: 'lrclib_wait', retryAt: searched.wait.retryAtMs,
                    error: `${searched.wait.reason}; try again in ${seconds} s`};
            }
            if (searched.error) {
                failure = searched.error;
                continue;
            }
            answered.push({candidate, records: searched.records});
            if (searchSettlesLookup(searched.records, candidate, 0))
                break;
        }
        if (!answered.length)
            return {ok: false, status: 502, code: 'lrclib_failed', error: `LRCLIB search failed: ${failure.message}`};
        const ranked = rankRecords(answered, 0);
        const chosenId = chooseAutomatic(ranked, []);
        if (chosenId === null)
            return {ok: false, status: 404, code: 'song_not_found', error: `LRCLIB has no song "${title}" by ${artist}`};
        const entry = ranked.find(item => item.record.id === chosenId);
        const {record} = entry;
        const song = {
            artist: record.artistName || '', title: record.trackName || '', album: record.albumName || '',
            duration: Number(record.duration) || 0, lyrics: entry.timed ? 'timed' : 'plain', lrclibId: record.id,
        };
        if (record.instrumental)
            return {ok: false, status: 422, code: 'instrumental', song, error: 'LRCLIB lists this song as an instrumental: there is no singing to write down'};
        if (!(song.duration > 0))
            return {ok: false, status: 422, code: 'no_length', song, error: 'LRCLIB has no length for this song, so no upload can be matched to it'};

        const searched = await this._searchYoutube(`${song.artist} ${song.title}`);
        if (!searched.ok)
            return {...searched, song};
        const recordings = rankRecordings(song.duration, searched.results);
        const queries = candidates.map(candidateKey);
        if (!recordings[0]?.fits) {
            return {ok: false, status: 422, code: 'no_recording_of_that_length', song, candidates: recordings, answered, queries,
                error: `No upload is within ${MAX_LENGTH_DIFF_SECONDS} s of the song's ${formatDuration(song.duration)}`};
        }
        return {ok: true, song, picked: recordings[0].videoId, candidates: recordings, answered, queries};
    }

    /** A signed-out YouTube search through the extractor, cached, spaced, paused after a failure. */
    async _searchYoutube(query) {
        const {store, clock, log, searchYoutube} = this._deps;
        if (!searchYoutube)
            return {ok: false, status: 503, code: 'not_configured', error: 'Searching YouTube needs the melody extractor (scoreGenerator in settings.json)'};
        if (this._stopping)
            return STOPPING;
        const key = `youtube:${normalizeComparisonText(query)}`;
        const cached = store.loadSearch(key);
        if (cached && clock.now() - cached.at < SEARCH_CACHE_MS)
            return {ok: true, results: cached.records};
        const now = clock.now();
        if (this._youtubeSearching || now < this._youtubeNextAt) {
            const retryAt = Math.max(this._youtubeNextAt, now + 1000);
            return {ok: false, status: 503, code: 'youtube_wait', retryAt,
                error: `YouTube was searched moments ago; try again in ${Math.ceil((retryAt - now) / 1000)} s`};
        }
        this._youtubeSearching = true;
        // Every way a search can fail (the extractor's answer, a run that
        // could not start or be read, results that break the contract)
        // takes the same path: logged, paused, answered as youtube_failed.
        let failure = null;
        let results = null;
        try {
            this._youtubeSearch = searchYoutube(query);
            const answer = await this._youtubeSearch.promise;
            if (answer.ok)
                results = checkedSearchResults(answer.results);
            else
                failure = answer.error;
        } catch (error) {
            failure = error.message;
        } finally {
            this._youtubeSearching = false;
            this._youtubeSearch = null;
        }
        if (this._stopping)
            return STOPPING;
        if (failure !== null) {
            this._youtubeNextAt = clock.now() + YOUTUBE_PAUSE_MS;
            log(`YouTube search failed: ${failure}; no search for ${YOUTUBE_PAUSE_MS / 60_000} min`);
            return {ok: false, status: 502, code: 'youtube_failed', error: `YouTube search failed: ${failure}`};
        }
        this._youtubeNextAt = clock.now() + YOUTUBE_SEARCH_GAP_MS;
        store.saveSearch(key, {at: clock.now(), records: results});
        return {ok: true, results};
    }

    /**
     * What a stored song's lead sheet is made from (`GET /api/lead-sheet`):
     * its ready score, the synced lyric lines on screen for it, and the song.
     * Null when the song has no ready score.
     */
    leadSheetSource(videoId) {
        if (!isValidVideoId(videoId))
            return null;
        const score = this._score(videoId);
        if (!score || score.status !== 'ready')
            return null;
        const record = this._video(videoId);
        const effective = this._effective(record);
        const lines = effective?.timed ? this._linesFor(effective) : [];
        const identity = record.identity;
        return {
            score: drawnScore(score),
            lyricLines: sheetLyricLines(lines, Number(record.offsetSeconds) || 0),
            song: {
                title: identity?.title || identity?.videoTitle || null,
                artist: identity?.artist || null,
            },
        };
    }

    /** Every stored score's state, for the stored-song batch (`GET /api/stored-scores`). */
    storedScores() {
        return {
            extracting: this._scoring?.videoId ?? null,
            // Accepted, and starting once cancelled runs have exited.
            waiting: this._scoreAfterCancel?.videoId ?? null,
            songs: this._deps.store.listScoreIds().map(videoId => {
                const score = this._score(videoId);
                const failure = this._scoreFailures.get(videoId) ?? null;
                return {
                    videoId,
                    status: score?.status ?? 'missing',
                    at: score?.at ?? null,
                    retimable: retimable(score),
                    failure: failure ? {error: failure.error, at: failure.at, busy: failure.busy} : null,
                    yieldedAt: this._scoreYielded.get(videoId) ?? null,
                };
            }),
        };
    }

    // ----- re-timing a score's words to the lyrics now on screen

    _cancelRetime(reason) {
        const active = this._retiming;
        if (!active)
            return;
        this._retiming = null;
        this._deps.log(`score ${active.videoId}: re-timing words cancelled (${reason})`);
        if (!active.handle)
            return;
        // Tracked until its process has exited, like a cancelled extraction.
        this._retimeCancelling.add(active);
        const exited = () => {
            this._retimeCancelling.delete(active);
            this._startWaitingScore();
        };
        active.handle.promise.then(exited, exited);
        active.handle.cancel();
    }

    _retimeWords(videoId, {backfill = false} = {}) {
        if (this._stopping)
            return {ok: false, code: 'stopping', error: 'The service is stopping.'};
        if (!videoId)
            return {ok: false, code: 'no_active_video', error: 'No active video'};
        if (!isValidVideoId(videoId))
            return {ok: false, code: 'bad_video_id', error: 'Invalid video id'};
        if (!this._deps.retimeWords)
            return {ok: false, error: 'vocal sheet music extraction is not configured'};
        const score = this._score(videoId);
        if (!score || score.status !== 'ready')
            return {ok: false, error: 'No extracted score for this song yet'};
        if (this._scoring?.videoId === videoId)
            return {ok: false, error: 'The melody is being extracted; its words are timed with it.'};
        if (this._retiming)
            return this._retiming.videoId === videoId ? {ok: true} : {ok: false, error: "Another song's words are being re-timed."};
        if (!retimable(score))
            return {ok: false, error: 'This melody was extracted before words could be re-timed; extract it again.'};
        const lines = this._alignmentLines(this._video(videoId));
        const startedAt = this._deps.clock.now();
        if (this._retimeError?.videoId === videoId)
            this._retimeError = null;
        // Without synced lyrics the words are Whisper's, as an extraction gives them.
        if (!lines.length) {
            this._finishRetime(videoId, lines, {ok: true, words: score.heardWords}, 0);
            return {ok: true};
        }
        const job = {videoId, lines, handle: null};
        this._retiming = job;
        const finish = result => {
            if (this._retiming !== job)
                return;
            this._retiming = null;
            this._finishRetime(videoId, lines, result, this._deps.clock.now() - startedAt);
        };
        try {
            job.handle = this._deps.retimeWords({
                videoId,
                leadVocalPath: this._deps.store.leadVocalPath(videoId, score.leadVocalRun),
                lyricLines: lines,
                heardWords: score.heardWords,
                // How its Han characters are read (Japanese or Chinese).
                language: score.language,
                backfill,
                onStage: () => {},
            });
        } catch (error) {
            finish({ok: false, error: error.message});
            return {ok: true};
        }
        job.handle.promise.then(finish, error => finish({ok: false, error: error.message}));
        this._refresh();
        return {ok: true};
    }

    _finishRetime(videoId, lines, result, elapsedMs) {
        const {log, clock, store} = this._deps;
        if (result?.cancelled)
            return;
        const score = this._score(videoId);
        if (!score || score.status !== 'ready') {
            log(`score ${videoId}: re-timed words dropped, the score is no longer ready`);
            return;
        }
        if (!result?.ok || !Array.isArray(result.words)) {
            const error = String(result?.error || 'the word re-timer gave no words');
            this._retimeError = {videoId, error};
            log(`score ${videoId}: re-timing words failed (${error}), ${elapsedMs} ms`);
            this._refresh();
            return;
        }
        const updated = {...score, words: result.words, alignedLines: lines, wordsAt: clock.now()};
        this._scores.set(videoId, updated);
        store.saveScore?.(updated);
        const alignment = result.lyricAlignment;
        const alignNote = alignment
            ? `aligned in ${alignment.aligned} of ${alignment.lines} lyric lines${Object.entries(alignment.unaligned ?? {}).map(([why, n]) => `, ${n} not (${why})`).join('')}`
            : 'taken from the transcript (no synced lyrics)';
        log(`score ${videoId}: words re-timed, ${alignNote}, ${elapsedMs} ms`);
        this._refresh();
    }

    /**
     * Whether a ready score's words still belong to the lyrics an alignment
     * would use now. Null for a score extracted before this was recorded
     * (the stored-song re-extraction brings those up to date).
     */
    _wordTiming(videoId, score) {
        if (this._retiming?.videoId === videoId)
            return {state: 'retiming', reason: '', error: ''};
        if (!Array.isArray(score.alignedLines))
            return null;
        const reason = staleWordsReason(score.alignedLines, this._alignmentLines(this._video(videoId)));
        const error = this._retimeError?.videoId === videoId ? this._retimeError.error : '';
        return {state: reason ? 'stale' : 'current', reason: reason ?? '', error};
    }

    _scoreState(session) {
        const available = Boolean(this._deps.generateScore);
        const background = this._scoring && this._scoring.videoId !== session?.videoId
            ? {
                videoId: this._scoring.videoId,
                label: this._scoring.label,
                stage: this._scoring.stage,
                message: scoreStageMessage(this._scoring.stage),
            }
            : null;
        if (!session) {
            return {
                available,
                status: 'idle',
                stage: null,
                message: '',
                bpm: null,
                meter: null,
                key: null,
                noteCount: 0,
                ...(background ? {background} : {}),
            };
        }
        if (this._scoring?.videoId === session.videoId) {
            return {
                available,
                status: 'running',
                stage: this._scoring.stage,
                message: scoreStageMessage(this._scoring.stage),
                bpm: null,
                meter: null,
                key: null,
                noteCount: 0,
            };
        }
        if (this._scoreAfterCancel?.videoId === session.videoId) {
            return {
                available,
                status: 'running',
                stage: 'stopping',
                message: scoreStageMessage('stopping'),
                bpm: null,
                meter: null,
                key: null,
                noteCount: 0,
            };
        }
        if (this._pendingRefreshAll?.videoId === session.videoId) {
            return {
                available,
                status: 'running',
                stage: 'lyrics',
                message: 'Checking LRCLIB before re-analyzing vocal audio\u2026',
                bpm: null,
                meter: null,
                key: null,
                noteCount: 0,
            };
        }
        const existing = this._score(session.videoId);
        if (!existing) {
            return {
                available,
                status: 'idle',
                stage: null,
                message: '',
                bpm: null,
                meter: null,
                key: null,
                noteCount: 0,
                ...(background ? {background} : {}),
            };
        }
        return {
            available,
            status: existing.status,
            quality: existing.quality ?? 'standard',
            stage: null,
            message: existing.error ?? '',
            ...(existing.code ? {code: existing.code} : {}),
            bpm: existing.bpm ?? null,
            meter: existing.meter ?? null,
            key: existing.edits?.keyOverride ?? existing.key ?? null,
            noteCount: Array.isArray(existing.notes) ? existing.notes.length : 0,
            chordCount: Array.isArray(existing.chords) ? existing.chords.length : 0,
            voiceCount: countScoreVoices(existing),
            edited: Boolean(existing.edits && Object.keys(existing.edits).length),
            ...(existing.status === 'ready' ? {wordTiming: this._wordTiming(session.videoId, existing)} : {}),
            ...(existing.status === 'ready' && this._scoreFailures.has(session.videoId)
                ? {failure: `Re-extracting the melody failed (${this._scoreFailures.get(session.videoId).error}); the sheet before it is kept.`}
                : {}),
            ...(background ? {background} : {}),
        };
    }

    _buildScorePayload(session, lines, offsetSeconds, now) {
        if (!session) {
            return {
                stable: {
                    active: false,
                    videoId: null,
                    title: '',
                    status: 'idle',
                    quality: null,
                    stage: null,
                    message: '',
                    score: null,
                    lyricsLines: [],
                },
                clock: null,
            };
        }
        const st = this._scoreState(session);
        const existing = this._score(session.videoId);
        const readyScore = existing?.status === 'ready' ? drawnScore(existing) : null;
        const lyricsLines = Array.isArray(lines) ? sheetLyricLines(lines, offsetSeconds) : [];
        const mediaTime = this._mediaTime(session, now);
        const playing = this._advancing(session);
        const rate = Number(session.media?.playbackRate) || 1;
        return {
            stable: {
                active: true,
                videoId: session.videoId,
                title: session.identity ? describeIdentity(session.identity) : session.videoId,
                status: st.status,
                quality: st.quality ?? null,
                stage: st.stage,
                message: st.message,
                score: readyScore,
                wordTiming: st.wordTiming ?? null,
                lyricsLines,
            },
            clock: {mediaTime, rate, playing, sentAtMs: now},
        };
    }

    _waitFor(retryAtMs, job, reason) {
        this._queue.unshift(job);
        this._waitingUntil = retryAtMs;
        this._deps.log(`${reason}; resuming lookups at ${new Date(retryAtMs).toISOString()}`);
        if (this._timers.budget !== null)
            this._deps.timers.clear(this._timers.budget);
        this._timers.budget = this._deps.timers.set(() => {
            this._timers.budget = null;
            this._waitingUntil = 0;
            this._pump();
        }, Math.max(0, retryAtMs - this._deps.clock.now()));
    }

    // ----- outputs

    _lyricsStatus(session, record, effective) {
        if (!session.identity)
            return 'idle';
        if (!session.identity.musical && !record.userRequested)
            return 'not-music';
        if (this._running?.videoId === session.videoId)
            return 'searching';
        if (this._queue.some(job => job.videoId === session.videoId))
            return this._waitingUntil ? 'waiting' : 'searching';
        if (this._generating?.videoId === session.videoId)
            return 'generating';
        if (effective)
            return effective.timed ? 'timed' : 'plain';
        if (!record.lookup)
            return 'searching';
        return record.lookup.status === 'error' ? 'error' : 'none';
    }

    _partialCovers(partial, mediaTime) {
        if (!partial?.lines?.length)
            return false;
        if (partial.coveredRanges.length)
            return partial.coveredRanges.some(([start, end]) => mediaTime >= start - 4.0 && mediaTime <= end + 2.0);
        return mediaTime >= partial.lines[0].time - 4.0 && mediaTime <= partial.lines[partial.lines.length - 1].time + 8.0;
    }

    _generationState(session, record, now) {
        const available = Boolean(this._deps.generate);
        const background = this._generating && this._generating.videoId !== session?.videoId
            ? {
                videoId: this._generating.videoId,
                label: this._generating.label,
                mode: this._generating.hasPlain ? 'aligned' : 'transcribed',
                stage: this._generating.stage,
                message: generationStageMessage(this._generating.hasPlain, this._generating.stage),
            }
            : null;
        if (!session || !record) {
            return {
                available,
                status: 'idle',
                mode: null,
                stage: null,
                message: '',
                ...(background ? {background} : {}),
            };
        }
        if (this._generating?.videoId === session.videoId) {
            const effective = this._effective(record);
            const previewing = Boolean(
                (!effective?.timed || this._generating.fromScratch)
                && this._generating.partial
                && this._partialCovers(this._generating.partial, this._mediaTime(session, now)),
            );
            return {
                available,
                status: 'running',
                mode: this._generating.hasPlain ? 'aligned' : 'transcribed',
                stage: this._generating.stage,
                message: generationStageMessage(this._generating.hasPlain, this._generating.stage),
                force: Boolean(this._generating.force),
                ...(previewing ? {previewing: true} : {}),
            };
        }
        const gen = record.generated;
        if (!gen) {
            return {
                available,
                status: 'idle',
                mode: null,
                stage: null,
                message: '',
                ...(background ? {background} : {}),
            };
        }
        return {
            available,
            status: gen.status,
            mode: gen.mode ?? null,
            stage: null,
            message: gen.error ?? '',
            ...(background ? {background} : {}),
        };
    }

    _stateJson(now) {
        const session = this._activeSession();
        if (!session) {
            const genState = this._generationState(null, null, now);
            const scState = this._scoreState(null);
            return JSON.stringify({active: false, sounding: false, videoId: null, identityText: '', musical: false,
                lyrics: 'idle', chosen: null, userChose: false, offsetSeconds: 0, candidates: [],
                publishAvailable: Boolean(this._deps.publish), publishedAt: null,
                generation: genState,
                score: scState,
                ingest: summarizeIngest(),
                analysis: projectAnalysisState({scoreState: scState, generationState: genState}),
                pitch: this._pitch, key: null});
        }
        const record = this._video(session.videoId);
        const effective = this._effective(record);
        const rejected = new Set(record.rejectedIds);
        const cachedScore = this._score(session.videoId);
        const scoreKey = cachedScore?.status === 'ready'
            ? (cachedScore.edits?.keyOverride ?? cachedScore.key ?? null)
            : null;
        const effectiveKey = scoreKey && cachedScore?.edits?.keyOverride
            ? {root: scoreKey.root, type: scoreKey.type}
            : (this._songKey?.videoId === session.videoId
                ? {root: this._songKey.root, type: this._songKey.type}
                : (scoreKey ? {root: scoreKey.root, type: scoreKey.type} : null));
        const genState = this._generationState(session, record, now);
        const scState = this._scoreState(session);
        return JSON.stringify({
            active: true,
            sounding: this._sounding(session),
            videoId: session.videoId,
            identityText: session.identity ? describeIdentity(session.identity) : '',
            musical: this._isMusical(session),
            lyrics: this._lyricsStatus(session, record, effective),
            chosen: effective ? {id: effective.id, label: candidateLabel(effective), timed: effective.timed} : null,
            userChose: record.chosenId !== null && effective?.id === record.chosenId,
            offsetSeconds: record.offsetSeconds,
            publishAvailable: Boolean(this._deps.publish),
            publishedAt: record.publishedAt ?? null,
            candidates: record.candidates.map(candidate => ({
                id: candidate.id,
                label: candidateLabel(candidate),
                timed: candidate.timed,
                lineCount: candidate.timed ? this._linesFor(candidate).filter(line => line.text).length : 0,
                matches: candidate.matches,
                rejected: rejected.has(candidate.id),
                current: effective?.id === candidate.id,
                ...(candidate.generated ? {generated: candidate.generated} : {}),
                ...(candidate.custom ? {custom: true} : {}),
            })),
            generation: genState,
            score: scState,
            ingest: summarizeIngest({record, effective, scoreRecord: cachedScore}),
            analysis: projectAnalysisState({
                scoreState: scState,
                generationState: genState,
                scoreRecord: cachedScore,
                effectiveLyric: effective,
                effectiveKey,
            }),
            pitch: this._pitch,
            key: effectiveKey,
        });
    }

    _presenceJson() {
        const sounding = new Set();
        const open = new Set();
        for (const session of this._sessions.values()) {
            open.add(session.videoId);
            if (this._sounding(session))
                sounding.add(session.videoId);
        }
        return JSON.stringify({
            sounding: [...sounding].sort(),
            open: [...open].sort(),
        });
    }

    _lineContextAt(session, now) {
        if (!session || session.media.adShowing || session.media.ended)
            return {line: {text: '', key: 'none', nextChangeAt: Infinity}, lines: [], offsetSeconds: 0};
        const record = this._video(session.videoId);
        const effective = this._effective(record);
        const mediaTime = this._mediaTime(session, now);
        const scratchActive = this._generating?.videoId === session.videoId && this._generating.fromScratch;
        if (effective?.timed && !scratchActive) {
            const lines = this._linesFor(effective);
            return {line: displayAt({lines, offsetSeconds: record.offsetSeconds, mediaTime}), lines, offsetSeconds: record.offsetSeconds};
        }
        const partial = this._generating?.videoId === session.videoId ? this._generating.partial : null;
        if (partial && this._partialCovers(partial, mediaTime))
            return {line: displayAt({lines: partial.lines, offsetSeconds: record.offsetSeconds, mediaTime}), lines: partial.lines, offsetSeconds: record.offsetSeconds};
        return {line: {text: '', key: 'none', nextChangeAt: Infinity}, lines: [], offsetSeconds: 0};
    }

    _refresh() {
        // While stopping, nothing new starts and nothing more is sent.
        if (this._stopping)
            return;
        const {clock, timers, emit} = this._deps;
        const now = clock.now();
        this._pruneSessions(now);
        this._dropUnwantedJobs();
        const session = this._activeSession();
        this._syncGeneration(session, now);
        this._syncScore(session, now);

        const state = this._stateJson(now);
        if (state !== this._lastState) {
            this._lastState = state;
            emit.state(JSON.parse(state));
        }

        if (emit.presence) {
            const presence = this._presenceJson();
            if (presence !== this._lastPresence) {
                this._lastPresence = presence;
                emit.presence(JSON.parse(presence));
            }
        }

        const {line, lines, offsetSeconds} = this._lineContextAt(session, now);
        let ruby = null;
        if (this._furiganaEnabled && this._deps.furigana) {
            if (session) {
                const effective = this._effective(this._video(session.videoId));
                if (effective?.timed) {
                    const warmKey = `${session.videoId}:${effective.id}`;
                    if (warmKey !== this._furiganaWarmedKey) {
                        this._furiganaWarmedKey = warmKey;
                        const texts = this._linesFor(effective).map(entry => entry.text).filter(Boolean);
                        this._deps.furigana.warm(texts).then(added => {
                            if (added && this._furiganaEnabled)
                                this._refresh();
                        }).catch(() => {});
                    }
                }
            }
            if (line.text && KANJI_RE.test(line.text)) {
                ruby = this._deps.furigana.cached(line.text);
                if (!ruby) {
                    this._deps.furigana.annotate(line.text).then(segments => {
                        if (segments && this._furiganaEnabled)
                            this._refresh();
                    }).catch(() => {});
                }
            }
        }
        // A line is keyed by the session so a new video always transitions.
        const key = session ? `${session.videoId}:${line.key}` : 'none';
        const nextLine = {
            text: line.text,
            key,
            ...(ruby ? {ruby} : {}),
        };
        const nextLineJson = JSON.stringify(nextLine);
        if (nextLineJson !== this._lastLineJson) {
            this._lastLine = nextLine;
            this._lastLineJson = nextLineJson;
            emit.line({...this._lastLine});
        }

        // Separate floating lead-sheet payload (song score + aligned lyrics + playback clock).
        const builtScore = this._buildScorePayload(session, lines, offsetSeconds, now);
        const nextScoreStableJson = JSON.stringify(builtScore.stable);
        let scoreClockChanged = false;
        const nextClock = builtScore.clock;
        if (nextClock) {
            const prev = this._lastScoreClock;
            if (!prev || prev.playing !== nextClock.playing || prev.rate !== nextClock.rate) {
                scoreClockChanged = true;
            } else if (nextClock.playing) {
                const predicted = prev.mediaTime + ((now - prev.sentAtMs) / 1000) * prev.rate;
                if (Math.abs(predicted - nextClock.mediaTime) > 0.25)
                    scoreClockChanged = true;
            } else if (Math.abs(prev.mediaTime - nextClock.mediaTime) > 0.1) {
                scoreClockChanged = true;
            }
        } else if (this._lastScoreClock !== null) {
            scoreClockChanged = true;
        }
        if (nextScoreStableJson !== this._lastScoreStableJson || scoreClockChanged) {
            this._lastScore = {...builtScore.stable, clock: nextClock};
            this._lastScoreStableJson = nextScoreStableJson;
            this._lastScoreClock = nextClock;
            emit.score?.({...this._lastScore});
        }

        if (this._timers.line !== null) {
            timers.clear(this._timers.line);
            this._timers.line = null;
        }
        if (session && this._advancing(session) && Number.isFinite(line.nextChangeAt)) {
            const mediaNow = this._mediaTime(session, now);
            const delayMs = Math.max(0, Math.ceil((line.nextChangeAt - mediaNow) / session.media.playbackRate * 1000)) + 1;
            this._timers.line = timers.set(() => {
                this._timers.line = null;
                this._refresh();
            }, delayMs);
        }

        if (this._timers.activity !== null) {
            timers.clear(this._timers.activity);
            this._timers.activity = null;
        }
        const changeAt = this._nextPruneAt();
        if (Number.isFinite(changeAt)) {
            this._timers.activity = timers.set(() => {
                this._timers.activity = null;
                this._refresh();
            }, Math.max(0, changeAt - now) + 1);
        }
    }

    /** Wall time at which _pruneSessions next has a tab to drop, unless a report comes first. */
    _nextPruneAt() {
        let next = Infinity;
        for (const session of this._sessions.values()) {
            if (session.heartbeatMs !== null)
                next = Math.min(next, session.receivedAt + MISSED_HEARTBEATS * session.heartbeatMs);
            if (!this._sounding(session))
                next = Math.min(next, session.lastSoundingAt + SOUNDING_GRACE_MS);
        }
        return next;
    }
}
