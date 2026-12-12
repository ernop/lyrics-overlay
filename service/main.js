// Lyrics overlay service: `gjs -m service/main.js [--settings <path>]`.
// Run by the lyrics-overlay.service systemd user unit.

import GLib from 'gi://GLib';
import GLibUnix from 'gi://GLibUnix';
import Gio from 'gi://Gio';
import System from 'system';

import {AddonVersion} from './addon-version.js';
import {ArchiveSync} from './archive-sync.js';
import {BrowserCommands} from './browser-commands.js';
import {LyricsCore} from './core.js';
import {exportService} from './dbus.js';
import {FuriganaWorker} from './furigana.js';
import {loadStaticFiles, startHttp} from './http.js';
import {createLrclibPublisher, createLrclibSearch} from './lrclib.js';
import {createLyricGenerator, validateGeneratorConfig} from './lyric-generator.js';
import {PitchCapture} from './pitch-capture.js';
import {createScoreGenerator, createWordRetimer, createYoutubeSearch, validateScoreGeneratorConfig} from './score-generator.js';
import {SettingsStore} from './settings-store.js';
import {SongKey} from './song-key.js';
import {JsonStore} from './store.js';
import {TelemetryLog} from './telemetry.js';
import {createYtarchiveClient} from './ytarchive.js';

const serviceDir = GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]);
const projectDir = GLib.path_get_dirname(serviceDir);

function log(message) {
    printerr(`lyrics-overlay: ${message}`);
}

function readSettings(path) {
    const [, contents] = GLib.file_get_contents(path);
    const settings = JSON.parse(new TextDecoder().decode(contents));
    for (const [name, type] of [['port', 'number'], ['hostname', 'string'], ['lrclibBaseUrl', 'string'],
        ['stateDir', 'string']]) {
        if (typeof settings[name] !== type)
            throw new Error(`${path}: "${name}" must be a ${type}`);
    }
    if (settings.ytarchiveUrl !== null && typeof settings.ytarchiveUrl !== 'string')
        throw new Error(`${path}: "ytarchiveUrl" must be an address or null`);
    settings.lyricsGenerator = validateGeneratorConfig(settings.lyricsGenerator, path);
    settings.scoreGenerator = validateScoreGeneratorConfig(settings.scoreGenerator, path);
    return settings;
}

function settingsPath() {
    const index = System.programArgs.indexOf('--settings');
    if (index >= 0 && System.programArgs[index + 1])
        return System.programArgs[index + 1];
    return GLib.build_filenamev([projectDir, 'settings.json']);
}

const settings = readSettings(settingsPath());
const loop = new GLib.MainLoop(null, false);
const store = new JsonStore(settings.stateDir);
log(`pruned ${store.pruneSearches(Date.now())} expired searches`);
const runtimeDir = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'lyrics-overlay']);
GLib.mkdir_with_parents(runtimeDir, 0o700);
const look = new SettingsStore({
    schemaSourceDir: GLib.build_filenamev([projectDir, 'shared', 'schemas']),
    compiledDir: GLib.build_filenamev([runtimeDir, 'schemas']),
});
for (const repair of look.startupRepairs)
    log(`settings: set ${repair.keys.join(', ')} back to the default at start: ${repair.reason}`);

const timers = {
    set: (callback, delayMs) => GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(delayMs), () => {
        callback();
        return GLib.SOURCE_REMOVE;
    }),
    clear: id => GLib.source_remove(id),
    now: () => GLib.get_monotonic_time() / 1000,
};
const telemetry = new TelemetryLog({stateDir: store.root, timers, log});

let bus = null;
let archive = null;
let songKey = null;
// The song's key is heard while the microphone runs for a sounding song
// and the panel stands out a detected scale.
const syncSongKey = state => {
    const listening = state.pitch.capturing && state.active && state.sounding && look.get('pitch-scale') === 'detect';
    songKey?.listen(listening ? state.videoId : null);
};
const generator = createLyricGenerator({
    config: settings.lyricsGenerator,
    projectDir,
    runtimeDir,
    ytarchiveUrl: settings.ytarchiveUrl,
    log,
});
const scoreGenerator = createScoreGenerator({
    config: settings.scoreGenerator,
    projectDir,
    runtimeDir,
    ytarchiveUrl: settings.ytarchiveUrl,
    log,
});
const wordRetimer = createWordRetimer({config: settings.scoreGenerator, projectDir, runtimeDir, log});
const searchYoutube = createYoutubeSearch({config: settings.scoreGenerator, projectDir, log});
const furigana = new FuriganaWorker({projectDir, log});
const core = new LyricsCore({
    store,
    search: createLrclibSearch(settings.lrclibBaseUrl),
    publish: createLrclibPublisher(settings.lrclibBaseUrl, {projectDir}),
    generate: generator ?? undefined,
    maxGenerateDurationSeconds: settings.lyricsGenerator?.maxDurationSeconds,
    generateScore: scoreGenerator ?? undefined,
    retimeWords: wordRetimer ?? undefined,
    searchYoutube: searchYoutube ?? undefined,
    maxScoreDurationSeconds: settings.scoreGenerator?.maxDurationSeconds,
    scoreEnabled: look.get('score-enabled'),
    furigana,
    furiganaEnabled: look.get('text-furigana'),
    clock: {now: () => Date.now()},
    timers,
    emit: {
        state: state => {
            bus?.emitState(state);
            archive?.observe(state);
            syncSongKey(state);
        },
        presence: presence => archive?.observePresence(presence),
        videoUpdated: videoId => archive?.observeVideoLyrics(videoId),
        line: line => bus?.emitLine(line),
        score: score => bus?.emitScore(score),
    },
    log,
});
if (settings.ytarchiveUrl !== null) {
    archive = new ArchiveSync({
        store,
        client: createYtarchiveClient(settings.ytarchiveUrl),
        lyricsFor: videoId => core.lyricsFor(videoId),
        timers,
        log,
    });
    archive.start();
}

const pitch = new PitchCapture({
    settings: look,
    runtimeDir,
    onFrames: frames => bus?.emitPitch(frames),
    onStatus: status => core.setPitchStatus(status),
    log,
});
songKey = new SongKey({store, onKey: key => core.setSongKey(key), log});
look.onChanged(name => {
    if (name === 'pitch-scale')
        syncSongKey(core.state());
    else if (name === 'text-furigana')
        core.setFuriganaEnabled(look.get('text-furigana'));
    else if (name === 'score-enabled')
        core.setScoreEnabled(look.get('score-enabled'));
});

const browser = new BrowserCommands({timers, log});
const [, addonManifest] = GLib.file_get_contents(GLib.build_filenamev([projectDir, 'firefox', 'manifest.json']));
const addon = new AddonVersion({current: JSON.parse(new TextDecoder().decode(addonManifest)).version});

let exitCode = 0;
bus = exportService({
    core,
    pitch,
    browser,
    telemetry,
    // The bus name makes this the only instance: only then may it delete
    // files another instance's run could still be writing.
    onNameAcquired: () => core.reconcileLeadVocals(),
    onNameLost: busClosed => {
        if (busClosed) {
            log('the session bus closed (logout); stopping');
        } else {
            log('could not own the D-Bus name (another instance running?)');
            exitCode = 1;
        }
        loop.quit();
    },
    log,
});
const http = startHttp({port: settings.port, hostname: settings.hostname, files: loadStaticFiles(projectDir),
    core, browser, addon, settings: look, pitch, furigana, telemetry, log});

for (const signal of [2, 15]) {
    GLibUnix.signal_add(GLib.PRIORITY_DEFAULT, signal, () => {
        loop.quit();
        return GLib.SOURCE_REMOVE;
    });
}

loop.run();
telemetry.flush();
http.disconnect();
archive?.shutdown();
// The extractor and re-timer exit, and clean up their files, first.
const coreStopped = new GLib.MainLoop(null, false);
core.shutdown().then(() => coreStopped.quit());
coreStopped.run();
furigana.shutdown();
songKey.shutdown();
pitch.shutdown();
bus.close();
// After a logout the bus is gone, and with it anything left to send.
if (!Gio.DBus.session.is_closed())
    Gio.DBus.session.flush_sync(null);
System.exit(exitCode);
