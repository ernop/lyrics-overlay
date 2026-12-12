// Windows Node.js lyrics-overlay service:
//   node windows/service/main.js [--settings <path>]

import fs from 'node:fs';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {fileURLToPath} from 'node:url';

import {AddonVersion} from '../../service/addon-version.js';
import {BrowserCommands} from '../../service/browser-commands.js';
import {LyricsCore} from '../../service/core.js';
import {loadStaticFiles, startHttp} from './http.js';
import {createLrclibPublisher, createLrclibSearch} from './lrclib.js';
import {WindowsSettingsStore} from './settings-store.js';
import {JsonStore} from './store.js';

const serviceDir = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(serviceDir, '..', '..');

function log(message) {
    process.stderr.write(`lyrics-overlay: ${message}\n`);
}

function readSettings(filePath) {
    const settings = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    for (const [name, type] of [['port', 'number'], ['hostname', 'string'], ['lrclibBaseUrl', 'string'], ['stateDir', 'string']]) {
        if (typeof settings[name] !== type)
            throw new Error(`${filePath}: "${name}" must be a ${type}`);
    }
    if (settings.ytarchiveUrl !== null && typeof settings.ytarchiveUrl !== 'string')
        throw new Error(`${filePath}: "ytarchiveUrl" must be an address or null`);
    return settings;
}

function settingsPath() {
    const idx = process.argv.indexOf('--settings');
    if (idx >= 0 && process.argv[idx + 1])
        return process.argv[idx + 1];
    return path.join(projectDir, 'settings.json');
}

const settings = readSettings(settingsPath());
const store = new JsonStore(settings.stateDir);
log(`pruned ${store.pruneSearches(Date.now())} expired searches`);

const look = new WindowsSettingsStore({
    schemaXmlPath: path.join(projectDir, 'shared', 'schemas', 'org.gnome.shell.extensions.lyrics-overlay.gschema.xml'),
    storagePath: path.join(store.root, 'ui-settings.json'),
});
for (const repair of look.startupRepairs)
    log(`settings: set ${repair.keys.join(', ')} back to the default at start: ${repair.reason}`);

const timers = {
    set: (callback, delayMs) => setTimeout(callback, Math.max(0, Math.round(delayMs))),
    clear: id => clearTimeout(id),
    now: () => performance.now(),
};

let httpServer = null;

const core = new LyricsCore({
    store,
    search: createLrclibSearch(settings.lrclibBaseUrl),
    publish: createLrclibPublisher(settings.lrclibBaseUrl),
    scoreEnabled: false,
    furiganaEnabled: false,
    clock: {now: () => Date.now()},
    timers,
    emit: {
        state: state => httpServer?.emitState(state),
        line: line => httpServer?.emitLine(line),
    },
    log,
});

look.onChanged(() => {
    httpServer?.emitSettings(look.values());
});

const browser = new BrowserCommands({timers, log});
const addonManifest = JSON.parse(fs.readFileSync(path.join(projectDir, 'firefox', 'manifest.json'), 'utf8'));
const addon = new AddonVersion({current: addonManifest.version});

httpServer = startHttp({
    port: settings.port,
    hostname: settings.hostname,
    files: loadStaticFiles(projectDir),
    core,
    browser,
    addon,
    settings: look,
    log,
});

let shuttingDown = false;
async function shutdown() {
    if (shuttingDown)
        return;
    shuttingDown = true;
    core.shutdown();
    await httpServer.close();
    process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
