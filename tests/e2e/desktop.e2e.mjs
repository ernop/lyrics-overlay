// End-to-end: service + standalone XWayland desktop overlay in a hermetic
// headless GNOME Shell 50 with XWayland.
// Run with `npm run test:desktop`; screenshots land in build/e2e-artifacts.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';

import {MONITOR, sleep, startHarness} from './shell-harness.mjs';

const run = promisify(execFile);

const VIDEO = 'abcdefghijk';
const VIDEO2 = 'zyxwvutsrqp';
const LRC = [
    '[00:02.00] First line of the song',
    '[00:06.00] Second line arrives here',
    '[00:40.00] A much later line',
].join('\n');
const TOPIC = 'Provided to YouTube by Label\n\nStub Song · Stub Band\n\nStub Album\n\n℗ 2003 Label';
const TOPIC2 = 'Provided to YouTube by Label\n\nSecond Song · Second Band\n\nSecond Album\n\n℗ 2005 Label';
const ANSWERS = {
    'Stub Band|Stub Song': [
        {id: 77, trackName: 'Stub Song', artistName: 'Stub Band', albumName: 'Stub Album', duration: 180,
            instrumental: false, plainLyrics: 'First line of the song', syncedLyrics: LRC},
    ],
    'Second Band|Second Song': [
        {id: 88, trackName: 'Second Song', artistName: 'Second Band', albumName: 'Second Album', duration: 180,
            instrumental: false, plainLyrics: 'First line of the song', syncedLyrics: LRC},
    ],
};
const METADATA = {
    host: 'www.youtube.com', videoId: VIDEO, title: 'Stub Song', author: 'Stub Band - Topic', lengthSeconds: 180,
    category: 'Music', musicVideoType: '', description: TOPIC, musicCards: [], mediaSession: null, ytmByline: '',
};
const METADATA2 = {
    host: 'www.youtube.com', videoId: VIDEO2, title: 'Second Song', author: 'Second Band - Topic', lengthSeconds: 180,
    category: 'Music', musicVideoType: '', description: TOPIC2, musicCards: [], mediaSession: null, ytmByline: '',
};

function media(currentTime, overrides = {}) {
    return {
        videoId: VIDEO, currentTime, duration: 180, paused: false, ended: false, stalled: false,
        playbackRate: 1, muted: false, volume: 1, adShowing: false, ...overrides,
    };
}

const EVDEV = {KEY_Control_L: 29, KEY_Shift_L: 42, KEY_Escape: 1};

/** Pointer and keyboard input through Clutter virtual devices inside the shell. */
function inputScript(steps) {
    return `(async () => {
        const {default: Clutter} = await import('gi://Clutter');
        const seat = Clutter.get_default_backend().get_default_seat();
        globalThis.__lyricsPointer ??= seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        globalThis.__lyricsKeyboard ??= seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
        const pointer = globalThis.__lyricsPointer;
        const keyboard = globalThis.__lyricsKeyboard;
        const evdev = ${JSON.stringify(EVDEV)};
        const now = () => GLib.get_monotonic_time();
        const wait = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { resolve(); return GLib.SOURCE_REMOVE; }));
        if (!globalThis.__lyricsPointerReady) {
            pointer.notify_absolute_motion(now(), 400, 0);
            await wait(30);
            globalThis.__lyricsPointerReady = true;
        }
        for (const step of ${JSON.stringify(steps)}) {
            if (step.move) pointer.notify_absolute_motion(now(), step.move[0], step.move[1]);
            if (step.button) pointer.notify_button(now(), step.button, step.down ? Clutter.ButtonState.PRESSED : Clutter.ButtonState.RELEASED);
            if (step.key) keyboard.notify_key(now(), evdev[step.key], step.down ? Clutter.KeyState.PRESSED : Clutter.KeyState.RELEASED);
            if (step.scroll) pointer.notify_discrete_scroll(now(), Clutter.ScrollDirection[step.scroll], Clutter.ScrollSource.WHEEL);
            await wait(step.wait ?? 24);
        }
        return true;
    })()`;
}

function drag({from, by, modifier = null, button = 1, cancel = false}) {
    const steps = [{move: from, wait: 40}];
    if (modifier)
        steps.push({key: modifier, down: true, wait: 40});
    steps.push({button, down: true, wait: 50});
    for (let i = 1; i <= 8; i++)
        steps.push({move: [from[0] + by[0] * i / 8, from[1] + by[1] * i / 8], wait: 25});
    if (cancel) {
        steps.push({key: 'KEY_Escape', down: true, wait: 40});
        steps.push({key: 'KEY_Escape', down: false, wait: 40});
    }
    steps.push({button, down: false, wait: 80});
    if (modifier)
        steps.push({key: modifier, down: false, wait: 60});
    return inputScript(steps);
}

const near = (a, b, tol = 3) => Math.abs(a - b) <= tol;
const center = rect => [rect.x + rect.width / 2, rect.y + rect.height / 2];
const inkCenter = status => [
    status.lyricBox.x + status.inkBox.x + status.inkBox.width / 2,
    status.lyricBox.y + status.inkBox.y + status.inkBox.height / 2,
];

const installNotificationSpy = `(() => {
    // GNOME Shell exports /org/freedesktop/Notifications on its own connection
    // and relies on the separate org.gnome.Shell.Notifications D-Bus service to
    // proxy the well-known name; claiming the name here lets GNOME Shell's real
    // NotificationDaemon receive Notify() calls on the isolated test bus.
    imports.gi.Gio.bus_own_name(
        imports.gi.Gio.BusType.SESSION,
        'org.freedesktop.Notifications',
        imports.gi.Gio.BusNameOwnerFlags.NONE,
        null, null, null);
    return true;
})()`;

const notifications = `Main.messageTray.getSources().flatMap(s => s.notifications.map(n => ({title: n.title, body: n.body})))`;

const focusedTitle = 'global.display.focus_window?.get_title() ?? null';

test('standalone XWayland desktop overlay: lyrics, Ctrl+drag from Wayland focus, click-through, pitch panel, tray', {timeout: 120000}, async t => {
    const genDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-desktop-gen-'));
    t.after(() => fs.rmSync(genDir, {recursive: true, force: true}));
    const releaseFile = path.join(genDir, 'release');
    const stubGen = path.join(genDir, 'stub-gen.mjs');
    fs.writeFileSync(stubGen, `
import fs from 'node:fs';
process.stderr.write('stage:transcribe\\n');
const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(releaseFile)}))
        return;
    clearInterval(timer);
    process.stdout.write(JSON.stringify({
        ok: true, language: 'en', duration: 180,
        segments: [
            {start: 0.5, end: 3.0, text: 'Generated lyric arrives live', no_speech_prob: 0.02, words: [
                {start: 0.5, end: 1.0, word: 'Generated', probability: 0.95},
                {start: 1.1, end: 1.6, word: 'lyric', probability: 0.95},
                {start: 1.7, end: 2.3, word: 'arrives', probability: 0.95},
                {start: 2.4, end: 3.0, word: 'live', probability: 0.95},
            ]},
            {start: 40.0, end: 43.0, text: 'Later generated line', no_speech_prob: 0.02, words: [
                {start: 40.0, end: 41.0, word: 'Later', probability: 0.95},
                {start: 41.1, end: 42.0, word: 'generated', probability: 0.95},
                {start: 42.1, end: 43.0, word: 'line', probability: 0.95},
            ]},
        ],
    }) + '\\n');
}, 50);
`);

    const h = await startHarness({
        answers: ANSWERS,
        xwayland: true,
        enableRaiser: true,
        extraSettings: {
            lyricsGenerator: {
                command: [process.execPath, stubGen],
                model: 'large-v3',
                device: 'cpu',
                computeType: 'int8',
                maxDurationSeconds: 900,
                gpuGate: null,
            },
        },
    });
    t.after(() => h.close());

    await desktopScenario(h, releaseFile).catch(error => {
        error.message += `\n--- desktop log:\n${h.desktopLog.split('\n').slice(-40).join('\n')}`
            + `\n--- service log:\n${h.serviceLog.split('\n').slice(-30).join('\n')}`;
        throw error;
    });
});

async function desktopScenario(h, releaseFile) {
    await h.evalJs('Main.overview.hide(); true');
    await h.waitFor(async () => !(await h.evalJs('Main.overview.visible')), 'overview to close');
    await h.evalJs(installNotificationSpy);

    await h.startDesktop();
    const initial = await h.desktopStatus();
    assert.equal(initial.active, false);
    assert.equal(initial.lyricVisible, false);
    assert.equal(initial.trayButtonVisible, false, 'no tray button while nothing plays');
    await h.waitFor(async () => (await h.desktopStatus()).windowRaiserActive, 'GNOME Shell window raiser companion on D-Bus');

    // Start playback: native GNOME panel button appears at centerBox index 0,
    // lyric stays hidden until opted in.
    const playing = await h.play({tabId: 4, heartbeatMs: 5000, media: media(0.2), metadata: METADATA, next: null});
    assert.equal(playing.status, 204);
    const activeStatus = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.active && s.lyrics === 'timed' && s.trayMode === 'gnome-panel' && s.trayButtonVisible && s.trayButtonBox && s;
    }, 'active timed lyrics and native GNOME panel button');
    assert.equal(activeStatus.lyricVisible, false, 'overlay is opt-in');
    const inCenterZero = await h.evalJs(`(() => {
        const ind = Main.panel.statusArea['lyrics-overlay-indicator'];
        const actor = ind?.container ?? ind;
        return Boolean(actor) && Main.panel._centerBox.get_child_at_index(0) === actor;
    })()`);
    assert.equal(inCenterZero, true, 'native note icon sits at index 0 of centerBox (left of resources)');
    await h.screenshot('desktop-tray-button-off');

    // Inspect window properties in GNOME Shell: tray button sits in the panel strip.
    await h.evalJs(inputScript([{move: center(activeStatus.trayButtonBox), wait: 40},
        {button: 1, down: true, wait: 40}, {button: 1, down: false, wait: 80}]));
    await h.waitFor(async () => (await h.gsettings.get('overlay-enabled')) === 'true', 'left-click on tray button to toggle overlay on');

    // Wait for the first lyric line to render and map.
    const shown = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.lyricVisible && s.inkBox && s.inkBox.width > 50 && s;
    }, 'first lyric line to paint');
    assert.ok(Math.abs(shown.lyricBox.x + shown.lyricBox.width / 2 - MONITOR.width / 2) <= 2, JSON.stringify(shown.lyricBox));
    await sleep(300);
    await h.screenshot('desktop-first-line');

    // Verify Mutter window metadata: NOTIFICATION, skip_taskbar, absent from Alt+Tab.
    const winMeta = await h.evalJs(`(async () => {
        const {default: Meta} = await import('gi://Meta');
        const w = global.display.list_all_windows().find(x => x.get_title() === 'Lyrics overlay');
        if (!w) return null;
        const tabList = global.display.get_tab_list(Meta.TabList.NORMAL, null)
            .filter(x => !x.is_skip_taskbar())
            .map(x => x.get_title());
        return {
            windowType: w.get_window_type(),
            expectedNotification: Meta.WindowType.NOTIFICATION,
            skipTaskbar: w.is_skip_taskbar(),
            inAltTab: tabList.includes('Lyrics overlay'),
            rect: {x: w.get_frame_rect().x, y: w.get_frame_rect().y, w: w.get_frame_rect().width, h: w.get_frame_rect().height},
        };
    })()`);
    assert.ok(winMeta, 'Lyrics overlay window must exist in Mutter');
    assert.equal(winMeta.windowType, winMeta.expectedNotification);
    assert.equal(winMeta.skipTaskbar, true);
    assert.equal(winMeta.inAltTab, false);

    // Open native Wayland windows standing in for the playing browser window,
    // the settings window, and an unrelated app (mirrors Firefox + Cursor).
    const songWindow = 'Stub Song - YouTube — Mozilla Firefox';
    const settingsWindow = 'Lyrics overlay settings — Mozilla Firefox';
    await h.openWindow(songWindow);
    await h.openWindow(settingsWindow);
    await h.openWindow('Another window');
    const focusOther = async () => {
        await h.evalJs(`(() => {
            Main.activateWindow(global.display.list_all_windows().find(w => w.get_title() === 'Another window'));
            return true;
        })()`);
        await h.waitFor(async () => (await h.evalJs(focusedTitle)) === 'Another window', 'Another window to take focus');
    };

    // Wait for the second line (holds for 34 s so no line transition interferes).
    await sleep(4200);
    const line2 = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.lyricVisible && s.inkBox && s.inkBox.width > 80 && s;
    }, 'second lyric line');

    // 1. Per-pixel click-through: clicking transparent wrap-box padding outside inkBox
    //    must NOT fire FocusSong.
    await focusOther();
    let accidentalFocus = false;
    const clickThroughGuard = h.answerNextCommand(() => { accidentalFocus = true; return {ok: true, windowTitle: songWindow}; });
    const emptySpot = [line2.lyricBox.x + 8, line2.lyricBox.y + Math.round(line2.lyricBox.height / 2)];
    assert.ok(emptySpot[0] < line2.lyricBox.x + line2.inkBox.x - 8,
        `empty spot ${emptySpot} must lie inside wrap box outside inkBox ${JSON.stringify(line2.inkBox)}`);
    await h.evalJs(inputScript([{move: emptySpot, wait: 30}, {button: 1, down: true, wait: 40}, {button: 1, down: false, wait: 60}]));
    await sleep(150);
    assert.equal(accidentalFocus, false, 'clicking transparent wrap-box space outside inkBox must pass through');

    // 2. Plain left-press on ink fires FocusSong immediately (before release!)
    //    and raises the exact matching Wayland browser window past focus-stealing prevention.
    await h.evalJs(inputScript([{move: inkCenter(line2), wait: 40}, {button: 1, down: true, wait: 80}]));
    const focusCmd = await clickThroughGuard;
    assert.deepEqual([focusCmd.op, focusCmd.tabId], ['focusTab', 4]);
    await h.evalJs(inputScript([{button: 1, down: false, wait: 60}]));
    await h.waitFor(async () => (await h.evalJs(focusedTitle)) === songWindow,
        'clicking the active lyric to actually focus the matching browser window');
    const songDemandsAttention = await h.evalJs(`global.display.list_all_windows().find(w => w.get_title() === ${JSON.stringify(songWindow)})?.demands_attention ?? true`);
    assert.equal(songDemandsAttention, false, 'browser window must be raised directly, not stuck demanding attention');

    // 2b. Delayed retitle: browser window retitles 150 ms after FocusSong answers;
    //     the raiser waits up to 1 s and still activates it.
    const delayedTitle = 'Delayed Song - YouTube — Mozilla Firefox';
    const retitleTrigger = path.join(h.env.XDG_RUNTIME_DIR, 'retitle-now');
    const retitlingProgram = path.join(h.env.XDG_RUNTIME_DIR, 'retitling-window.js');
    fs.writeFileSync(retitlingProgram, `
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import System from 'system';
Gtk.init();
const loop = new GLib.MainLoop(null, false);
const win = new Gtk.Window({title: System.programArgs[0], default_width: 480, default_height: 320});
win.connect('close-request', () => { loop.quit(); return false; });
GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
    if (!GLib.file_test(${JSON.stringify(retitleTrigger)}, GLib.FileTest.EXISTS))
        return GLib.SOURCE_CONTINUE;
    win.set_title(${JSON.stringify(delayedTitle)});
    return GLib.SOURCE_REMOVE;
});
win.present();
loop.run();
`);
    await h.openWindow('Old Tab — Mozilla Firefox', retitlingProgram);
    await focusOther();
    const delayedAnswer = h.answerNextCommand(() => ({ok: true, windowTitle: delayedTitle}));
    await h.evalJs(inputScript([{move: inkCenter(line2), wait: 40}, {button: 1, down: true, wait: 40}, {button: 1, down: false, wait: 60}]));
    await delayedAnswer;
    await sleep(150);
    fs.writeFileSync(retitleTrigger, 'go');
    await h.waitFor(async () => (await h.evalJs(focusedTitle)) === delayedTitle,
        'window raiser to wait for delayed browser retitle and focus the window');

    // 2c. Duplicate titles: two windows share the title -> raiser picks the most
    //     recently active matching window instead of refusing silently (e.g. two
    //     Firefox windows both showing "Lyrics overlay settings").
    const dupTitle = 'Duplicate Window — Mozilla Firefox';
    await h.openWindow(dupTitle);
    await h.openWindow(dupTitle);
    const dupSeqs = await h.evalJs(`global.display.list_all_windows()
        .filter(w => w.get_title() === ${JSON.stringify(dupTitle)})
        .map(w => w.get_stable_sequence())`);
    assert.equal(dupSeqs.length, 2);
    const preferredSeq = dupSeqs[0];
    await h.evalJs(`(() => {
        const w = global.display.list_all_windows().find(x => x.get_stable_sequence() === ${preferredSeq});
        Main.activateWindow(w);
        return true;
    })()`);
    await h.waitFor(async () => (await h.evalJs('global.display.focus_window?.get_stable_sequence() ?? null')) === preferredSeq,
        'first duplicate window to become most recently used');
    await focusOther();
    const dupAnswer = h.answerNextCommand(() => ({ok: true, windowTitle: dupTitle}));
    await h.evalJs(inputScript([{move: inkCenter(line2), wait: 40}, {button: 1, down: true, wait: 40}, {button: 1, down: false, wait: 60}]));
    await dupAnswer;
    await h.waitFor(async () => (await h.evalJs('global.display.focus_window?.get_stable_sequence() ?? null')) === preferredSeq,
        'window raiser to activate the most recently used window among duplicate titles');

    // 2d. Omitted windowTitle (Firefox withholding window.title without tabs permission):
    //     service accepts /api/command-result (no 400 / 3 s timeout).
    await focusOther();
    const untitledAnswer = h.answerNextCommand(() => ({ok: true}));
    await h.evalJs(inputScript([{move: inkCenter(line2), wait: 40}, {button: 1, down: true, wait: 40}, {button: 1, down: false, wait: 60}]));
    await untitledAnswer;
    assert.doesNotMatch(h.serviceLog, /refused \/api\/command-result/u, h.serviceLog);

    // 2e. Duplicate disable/enable unwind on lyrics-overlay-raiser@ernop keeps raising working.
    await h.evalJs(`(() => {
        const ext = Main.extensionManager.lookup('lyrics-overlay-raiser@ernop');
        ext.stateObj.disable();
        ext.stateObj.disable();
        ext.stateObj.enable();
        ext.stateObj.enable();
        return true;
    })()`);
    await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.windowRaiserActive && s.trayMode === 'gnome-panel' && s.trayButtonVisible;
    }, 'raiser and native panel button re-acquired after duplicate enable');
    await focusOther();
    const afterUnwind = h.answerNextCommand(() => ({ok: true, windowTitle: songWindow}));
    await h.evalJs(inputScript([{move: inkCenter(line2), wait: 40}, {button: 1, down: true, wait: 40}, {button: 1, down: false, wait: 60}]));
    await afterUnwind;
    await h.waitFor(async () => (await h.evalJs(focusedTitle)) === songWindow,
        'clicking lyric after raiser duplicate enable/disable still raises browser window');

    // 3. Plain drag (without Ctrl) must NOT move the lyric.
    await focusOther();
    const swallowClick = h.answerNextCommand(() => ({ok: true, windowTitle: songWindow}));
    await h.evalJs(drag({from: inkCenter(line2), by: [140, -90]}));
    await swallowClick;
    const afterPlainDrag = await h.desktopStatus();
    assert.deepEqual(afterPlainDrag.savedBox, line2.savedBox, 'plain drag must never move the lyric');

    // 4. Ctrl+press without movement from Wayland focus: must NOT fire FocusSong and must NOT move.
    await focusOther();
    let ctrlTapFired = false;
    const ctrlTapGuard = h.answerNextCommand(() => { ctrlTapFired = true; return {ok: true, windowTitle: settingsWindow}; });
    await h.evalJs(drag({from: inkCenter(line2), by: [0, 0], modifier: 'KEY_Control_L'}));
    await sleep(150);
    assert.equal(ctrlTapFired, false, 'Ctrl+press without movement must do nothing');

    // 5. Ctrl+drag from native Wayland focus: MUST move the lyric and persist to GSettings!
    await focusOther();
    await h.evalJs(drag({from: inkCenter(line2), by: [140, -90], modifier: 'KEY_Control_L'}));
    const moved = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return Math.abs(s.savedBox.x - (line2.savedBox.x + 140)) <= 4
            && Math.abs(s.savedBox.y - (line2.savedBox.y - 90)) <= 4 && s;
    }, 'Ctrl+drag from Wayland focus to move the lyric');
    assert.ok(near(moved.savedBox.x, line2.savedBox.x + 140), JSON.stringify([line2.savedBox, moved.savedBox]));
    assert.ok(near(moved.savedBox.y, line2.savedBox.y - 90), JSON.stringify([line2.savedBox, moved.savedBox]));
    const storedBox = await h.gsettings.get('box');
    assert.match(storedBox, /'cx': 0\.5[789]/u, storedBox);
    await h.screenshot('desktop-after-ctrl-drag');

    // 6. Ctrl+drag + Escape cancels without changing position.
    await focusOther();
    await h.evalJs(drag({from: inkCenter(moved), by: [-160, -80], modifier: 'KEY_Control_L', cancel: true}));
    await sleep(120);
    const afterEsc = await h.desktopStatus();
    assert.ok(near(afterEsc.savedBox.x, moved.savedBox.x) && near(afterEsc.savedBox.y, moved.savedBox.y),
        `Escape must cancel Ctrl+drag: ${JSON.stringify([moved.savedBox, afterEsc.savedBox])}`);

    // 6b. Live lyric transitions AND an empty gap mid-drag must freeze the drag frame
    //     (never popping size, never hiding, never canceling the drag), and a stale oversized
    //     box.height must never block moving flush against the bottom of the work area.
    await h.gsettings.set('box', "{'cx': 0.5, 'cy': 0.55, 'width': 0.6, 'height': 0.35}");
    const preBottom = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.lyricVisible && s.lyricBox && s.lyricBox.height < 160 && s;
    }, 'stale oversized box.height to normalize to tight lyric height');
    assert.ok(preBottom.savedBox.height < 160, `stale height must not persist in savedBox: ${JSON.stringify(preBottom.savedBox)}`);
    const workAreaBottom = await h.evalJs('Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex).y + Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex).height');

    // Start Ctrl+drag, hold it while stepping playback into an empty gap (t=50s past last line + 8s hold),
    // drag all the way to the bottom edge, verify frame size stays frozen, then release.
    await focusOther();
    const startDragFrom = inkCenter(preBottom);
    await h.evalJs(inputScript([
        {move: startDragFrom, wait: 30},
        {key: 'KEY_Control_L', down: true, wait: 40},
        {button: 1, down: true, wait: 40},
        {move: [startDragFrom[0], startDragFrom[1] + 60], wait: 40},
    ]));
    const midDrag1 = await h.desktopStatus();
    assert.equal(midDrag1.lyricBox.width, preBottom.lyricBox.width, 'drag frame width stays constant during move');
    assert.equal(midDrag1.lyricBox.height, preBottom.lyricBox.height, 'drag frame height stays constant during move');
    // Push an empty-line state (past last lyric's 8 s hold) while Ctrl+drag is active.
    await h.report({tabId: 4, sampledAt: Date.now(), heartbeatMs: 5000, media: media(60), metadata: METADATA, next: null});
    await sleep(180);
    await h.evalJs(inputScript([
        {move: [startDragFrom[0], workAreaBottom - 10], wait: 50},
    ]));
    const midDragDuringGap = await h.desktopStatus();
    assert.equal(midDragDuringGap.lyricVisible, true, 'empty gap during Ctrl+drag must never hide or cancel drag');
    assert.equal(midDragDuringGap.lyricBox.width, preBottom.lyricBox.width, 'gap mid-drag must not pop frame width');
    assert.equal(midDragDuringGap.lyricBox.height, preBottom.lyricBox.height, 'gap mid-drag must not pop frame height');
    assert.ok(near(midDragDuringGap.lyricBox.y + midDragDuringGap.lyricBox.height, workAreaBottom, 3),
        `lyric must reach flush bottom (${workAreaBottom}), got ${JSON.stringify(midDragDuringGap.lyricBox)}`);
    // Restore active line before release so lyric stays visible for subsequent assertions.
    await h.report({tabId: 4, sampledAt: Date.now(), heartbeatMs: 5000, media: media(8), metadata: METADATA, next: null});
    await sleep(120);
    await h.evalJs(inputScript([
        {button: 1, down: false, wait: 80},
        {key: 'KEY_Control_L', down: false, wait: 60},
    ]));
    const atBottom = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.lyricVisible && near(s.lyricBox.y + s.lyricBox.height, workAreaBottom, 3) && s;
    }, 'flush-bottom drop to commit and stay flush after release');
    // Line 2 ("Second line arrives here") has no descenders, so bottom gap is just descender room (~12 px) + 2 px AA margin.
    assert.ok(atBottom.lyricBox.height - (atBottom.inkBox.y + atBottom.inkBox.height) <= 16,
        `bottom transparent gap must be trimmed tight, got ${JSON.stringify([atBottom.lyricBox, atBottom.inkBox])}`);

    // 6c. Ctrl+drag on the right edge of the painted lyric tracks the pointer directly and persists.
    const rightInkEdge = [
        atBottom.lyricBox.x + atBottom.inkBox.x + atBottom.inkBox.width - 4,
        atBottom.lyricBox.y + atBottom.inkBox.y + atBottom.inkBox.height / 2,
    ];
    await focusOther();
    await h.evalJs(drag({from: rightInkEdge, by: [-160, 0], modifier: 'KEY_Control_L'}));
    const expectedResizedW = (rightInkEdge[0] - 160 + 20) - atBottom.lyricBox.x;
    const resized = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return near(s.lyricBox.width, expectedResizedW, 8) && s;
    }, 'Ctrl+drag right edge to shrink wrap width directly to pointer');
    assert.ok(near(resized.lyricBox.x, atBottom.lyricBox.x, 4), 'right-edge resize keeps left edge anchored');
    assert.ok(near(resized.lyricBox.y + resized.lyricBox.height, workAreaBottom, 3), 'edge resize keeps bottom flush');

    // 6d. Ctrl+drag move on a wide left-aligned box collapses unused right space against the monitor edge
    //     and wraps taller instead of blocking against the invisible box wall.
    const workArea = await h.evalJs('(() => { const r = Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.primaryIndex); return {x: r.x, y: r.y, width: r.width, height: r.height}; })()');
    const workAreaRight = workArea.x + workArea.width;
    await h.gsettings.set('text-align', "'left'");
    await h.gsettings.set('box', "{'cx': 0.5, 'cy': 0.85, 'width': 0.75, 'height': 0.14}");
    const wideLeft = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.lyricVisible
            && near(s.lyricBox.width, Math.round(0.75 * workArea.width), 4)
            && s.inkBox && s.inkBox.x < 40
            && s;
    }, 'wide left-aligned box for push-to-shrink test');
    const dragFrom = inkCenter(wideLeft);
    const pushDx = Math.min((workAreaRight - 440) - wideLeft.lyricBox.x, workAreaRight - 40 - dragFrom[0]);
    await focusOther();
    await h.evalJs(drag({from: dragFrom, by: [pushDx, 0], modifier: 'KEY_Control_L'}));
    const squeezed = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.lyricBox.width < 600 && near(s.lyricBox.x + s.lyricBox.width, workAreaRight, 4) && s;
    }, 'Ctrl+drag push right to squeeze wide left-aligned box against monitor edge');
    assert.ok(squeezed.lyricBox.x > workAreaRight - wideLeft.lyricBox.width + 400,
        `box must cross past old clamp wall: ${JSON.stringify([wideLeft.lyricBox, squeezed.lyricBox])}`);
    assert.ok(squeezed.lyricBox.height > wideLeft.lyricBox.height + 20,
        `squeezed lyric must wrap taller: ${JSON.stringify([wideLeft.lyricBox, squeezed.lyricBox])}`);

    // Restore centered alignment and moved position for subsequent pitch-panel and restart checks.
    await h.gsettings.set('text-align', "'center'");
    await h.gsettings.set('box', storedBox);
    const restoredMoved = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return near(s.savedBox.x, moved.savedBox.x, 4)
            && near(s.savedBox.y, moved.savedBox.y, 4)
            && near(s.savedBox.width, moved.savedBox.width, 4)
            && s.inkBox && s.inkBox.x > 60
            && s;
    }, 'restored position after flush-bottom, edge-resize, and squeeze-move tests');
    assert.ok(restoredMoved);

    // 7. Right-click on the lyric fires openSettings (consumes the armed ctrlTapGuard)
    //    and raises the settings browser window.
    await focusOther();
    await h.evalJs(inputScript([{move: inkCenter(afterEsc), wait: 40}, {button: 3, down: true, wait: 40}, {button: 3, down: false, wait: 80}]));
    const settingsCmd = await ctrlTapGuard;
    assert.equal(settingsCmd.op, 'openSettings');
    await h.waitFor(async () => (await h.evalJs(focusedTitle)) === settingsWindow,
        'right-clicking the lyric to raise the settings browser window');

    // 8a. Right-click on the tray button focuses the active song tab and cycles
    //     between multiple playing tabs cleanly.
    const secondSongWindow = 'Second Song - YouTube — Mozilla Firefox';
    await h.openWindow(secondSongWindow);
    const playing2 = await h.play({
        tabId: 5,
        heartbeatMs: 5000,
        media: media(0.2, {videoId: VIDEO2}),
        metadata: METADATA2,
        next: null,
    });
    assert.equal(playing2.status, 204);
    const trayStatus = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.trayButtonVisible && s.trayButtonBox && s.lyrics === 'timed' && s;
    }, 'native tray button box before multi-tab cycling');

    const seenTabs = [];
    for (const expectedWin of [secondSongWindow, songWindow, secondSongWindow]) {
        await focusOther();
        const cmdPromise = h.answerNextCommand(cmd => {
            assert.equal(cmd.op, 'focusTab');
            seenTabs.push(cmd.tabId);
            return {ok: true, windowTitle: cmd.tabId === 5 ? secondSongWindow : songWindow};
        });
        await h.evalJs(inputScript([{move: center(trayStatus.trayButtonBox), wait: 40}, {button: 3, down: true, wait: 40}, {button: 3, down: false, wait: 80}]));
        await cmdPromise;
        await h.waitFor(async () => (await h.evalJs(focusedTitle)) === expectedWin,
            `tray right-click to raise ${expectedWin}`);
    }
    assert.deepEqual(seenTabs, [5, 4, 5]);
    playing2.stop();
    await h.report({
        tabId: 5, sampledAt: Date.now(), heartbeatMs: 5000,
        media: media(0.2, {videoId: VIDEO2, ended: true}), metadata: METADATA2, next: null,
    });

    // 8b. Middle-click on tray button with no browser listening triggers desktop notification.
    await h.evalJs(inputScript([{move: center(trayStatus.trayButtonBox), wait: 40}, {button: 2, down: true, wait: 40}, {button: 2, down: false, wait: 80}]));
    const notice = await h.waitFor(async () => (await h.evalJs(notifications))
        .find(n => n.title === 'Lyrics overlay settings did not open'), 'settings failure notification');
    assert.equal(notice.body, 'The browser extension is not listening. The page is http://localhost:8792/settings');

    // 9. Pitch panel: enable -> docks below lyric -> Ctrl+drag outer edge resizes ->
    //    Ctrl+drag body away detaches -> Ctrl+drag separate edge resizes -> Ctrl+drag back re-docks.
    await h.gsettings.set('pitch-enabled', 'true');
    const pitchBelow = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.pitchVisible && s.pitchBox && s;
    }, 'pitch panel docked below');
    assert.ok(near(pitchBelow.pitchBox.x, pitchBelow.savedBox.x)
        && near(pitchBelow.pitchBox.width, pitchBelow.savedBox.width)
        && near(pitchBelow.pitchBox.y, pitchBelow.lyricBox.y + pitchBelow.lyricBox.height + 4),
    JSON.stringify([pitchBelow.pitchBox, pitchBelow.lyricBox, pitchBelow.savedBox]));
    await h.screenshot('desktop-pitch-docked');

    // Dock above so we have plenty of room to drag upward/resize.
    await h.gsettings.set('pitch-dock', "'above'");
    const pitchAbove = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return near(s.pitchBox.y + s.pitchBox.height + 4, s.lyricBox.y) && s;
    }, 'pitch panel docked above');

    // Plain drag on pitch panel does nothing.
    await focusOther();
    await h.evalJs(drag({from: center(pitchAbove.pitchBox), by: [0, -140]}));
    assert.deepEqual((await h.desktopStatus()).pitchBox, pitchAbove.pitchBox, 'plain drag must not move pitch panel');

    // Ctrl+drag outer (top) edge of docked-above pitch panel grows height.
    const oldThickness = Number(await h.gsettings.get('pitch-docked-height'));
    await focusOther();
    await h.evalJs(drag({from: [pitchAbove.pitchBox.x + pitchAbove.pitchBox.width / 2, pitchAbove.pitchBox.y + 3], by: [0, -40], modifier: 'KEY_Control_L'}));
    await h.waitFor(async () => Number(await h.gsettings.get('pitch-docked-height')) > oldThickness, 'pitch panel edge resize to persist');

    // Ctrl+drag body upward detaches pitch panel to separate.
    const thicker = await h.desktopStatus();
    await focusOther();
    await h.evalJs(drag({from: center(thicker.pitchBox), by: [0, -160], modifier: 'KEY_Control_L'}));
    await h.waitFor(async () => (await h.gsettings.get('pitch-dock')) === "'separate'", 'pitch panel to detach');
    const separate = await h.desktopStatus();
    assert.ok(separate.pitchBox.y < thicker.pitchBox.y - 100, JSON.stringify([thicker.pitchBox, separate.pitchBox]));

    await h.gsettings.set('pitch-enabled', 'false');
    await h.waitFor(async () => !(await h.desktopStatus()).pitchVisible, 'pitch panel to hide when disabled');

    // 9b. Piano Lead Sheet + Options panel: mapping/re-mapping while another
    //     maximized window holds focus must never steal focus, never leave
    //     demands_attention set, and never post a "... is ready" notification,
    //     while remaining focusable on explicit click and present in Alt+Tab.
    const scoreWindows = `(async () => {
        const {default: Meta} = await import('gi://Meta');
        const tabList = global.display.get_tab_list(Meta.TabList.NORMAL, null)
            .filter(x => !x.is_skip_taskbar())
            .map(x => x.get_title());
        return global.display.list_all_windows()
            .filter(w => (w.get_title() ?? '').startsWith('Piano Lead Sheet') || w.get_title() === 'Lead Sheet Options')
            .map(w => ({
                title: w.get_title(),
                demands_attention: w.demands_attention,
                skip_taskbar: w.is_skip_taskbar(),
                above: w.is_above(),
                inAltTab: tabList.includes(w.get_title()),
            }));
    })()`;
    const readyNotifications = `Main.messageTray.getSources()
        .flatMap(s => s.notifications.map(n => ({title: n.title, body: n.body})))
        .filter(n => /is ready|Piano Lead Sheet|Lead Sheet Options/u.test(n.body ?? ''))`;
    await h.evalJs(`(() => {
        const w = global.display.list_all_windows().find(x => x.get_title() === 'Another window');
        w.maximize(3);
        Main.activateWindow(w);
        return true;
    })()`);
    await h.evalJs(inputScript([{move: [120, 120], wait: 30}, {button: 1, down: true, wait: 30}, {button: 1, down: false, wait: 60}]));
    await h.gsettings.set('score-enabled', 'true');
    const scoreFirst = await h.waitFor(async () => {
        const list = await h.evalJs(scoreWindows);
        const w = list.find(x => x.title.startsWith('Piano Lead Sheet'));
        return w && !w.skip_taskbar && !w.demands_attention && w;
    }, 'Piano Lead Sheet to map quietly without demanding attention');
    assert.equal(scoreFirst.inAltTab, true);
    assert.equal(await h.evalJs(focusedTitle), 'Another window', 'mapping Lead Sheet must not steal focus');
    assert.deepEqual(await h.evalJs(readyNotifications), [], 'mapping Lead Sheet must not post an "is ready" notification');

    // Re-mapping after explicit click (stale X11 user_time) with always-on-top
    // enabled also stays quiet and preserves always-on-top + click-to-focus:
    // plain left-click on the main body must focus and keep the Lead Sheet visible.
    await h.gsettings.set('score-always-on-top', 'true');
    const scoreStatus = await h.desktopStatus();
    const scoreMid = center(scoreStatus.scoreBox);
    await h.evalJs(inputScript([{move: scoreMid, wait: 30}, {button: 1, down: true, wait: 40}, {button: 1, down: false, wait: 60}]));
    await h.waitFor(async () => ((await h.evalJs(focusedTitle)) ?? '').startsWith('Piano Lead Sheet'),
        'explicit click on Piano Lead Sheet to focus it');
    assert.equal((await h.desktopStatus()).scoreVisible, true, 'clicking main body must keep Lead Sheet visible');
    await focusOther();
    await h.evalJs(inputScript([{move: [120, 120], wait: 30}, {button: 1, down: true, wait: 30}, {button: 1, down: false, wait: 60}]));
    await h.gsettings.set('score-enabled', 'false');
    await h.waitFor(async () => !(await h.desktopStatus()).scoreVisible, 'Piano Lead Sheet to hide');
    await h.gsettings.set('score-enabled', 'true');
    const scoreRemapped = await h.waitFor(async () => {
        const list = await h.evalJs(scoreWindows);
        const w = list.find(x => x.title.startsWith('Piano Lead Sheet'));
        return w && !w.skip_taskbar && !w.demands_attention && w;
    }, 'Piano Lead Sheet to re-map quietly after prior focus');
    assert.equal(scoreRemapped.above, true, 'always-on-top must persist across hide/show');
    assert.equal(await h.evalJs(focusedTitle), 'Another window', 're-mapping Lead Sheet must not steal focus');
    assert.deepEqual(await h.evalJs(readyNotifications), [], 're-mapping Lead Sheet must not post an "is ready" notification');

    // Right-clicking Lead Sheet opens Options panel quietly without demanding attention.
    await h.evalJs(inputScript([{move: scoreMid, wait: 30}, {button: 3, down: true, wait: 40}, {button: 3, down: false, wait: 60}]));
    await h.waitFor(async () => {
        const list = await h.evalJs(scoreWindows);
        const cfg = list.find(x => x.title === 'Lead Sheet Options');
        return cfg && !cfg.demands_attention && cfg;
    }, 'Lead Sheet Options panel to map quietly');
    assert.deepEqual(await h.evalJs(readyNotifications), [], 'opening Lead Sheet Options must not post an "is ready" notification');

    await h.gsettings.set('score-enabled', 'false');
    await h.gsettings.set('score-always-on-top', 'false');
    await h.waitFor(async () => !(await h.desktopStatus()).scoreVisible, 'Piano Lead Sheet to hide cleanly');
    await h.evalJs(`(() => {
        const w = global.display.list_all_windows().find(x => x.get_title() === 'Another window');
        w?.unmaximize(3);
        return true;
    })()`);

    // 10. Generating status pill -> smoothly replaced by generated lyric.
    playing.stop();
    const genVideo = 'genoverlay1';
    const genMeta = {
        host: 'www.youtube.com', videoId: genVideo, title: 'Unsynced Track', author: 'Indie Band - Topic',
        lengthSeconds: 180, category: 'Music', musicVideoType: '',
        description: 'Provided to YouTube by Label\n\nUnsynced Track · Indie Band\n\nIndie Album\n\n℗ 2026 Label',
        musicCards: [], mediaSession: null, ytmByline: '',
    };
    const genPlaying = await h.play({tabId: 4, heartbeatMs: 5000, media: media(0.5, {videoId: genVideo}), metadata: genMeta, next: null});
    await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.lyricVisible && s.statusVisible && s;
    }, 'quiet generating status pill');
    await sleep(250);
    await h.screenshot('desktop-generating-pill');
    fs.writeFileSync(releaseFile, 'go');
    await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.lyricVisible && !s.statusVisible && s.inkBox && s.inkBox.width > 50 && s;
    }, 'generated timed lyric to replace status pill');

    // 11. Stopping service hides tray button & lyric; restarting service brings them back.
    genPlaying.stop();
    await h.stopService();
    await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return !s.trayButtonVisible && !s.lyricVisible;
    }, 'overlay and tray button to hide without service');
    await h.restartService();
    await h.report({tabId: 4, sampledAt: Date.now(), heartbeatMs: 5000, media: media(8), metadata: METADATA, next: null});
    await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.trayButtonVisible && s.lyricVisible;
    }, 'overlay and tray button to return after service restart');

    // 12. Restarting desktop process cleanly reconnects and restores persisted box.
    await h.stopDesktop();
    await h.startDesktop();
    const afterRestart = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.trayButtonVisible && s.lyricVisible && s;
    }, 'desktop to reconnect cleanly after restart');
    assert.ok(near(afterRestart.savedBox.x, moved.savedBox.x) && near(afterRestart.savedBox.y, moved.savedBox.y),
        JSON.stringify([moved.savedBox, afterRestart.savedBox]));

    // 13. Confirm local action telemetry recorded tray and drag events under stateDir/events/.
    const eventsDir = path.join(h.tmp, 'state', 'lyrics', 'events');
    const telemetryEvents = await h.waitFor(async () => {
        if (!fs.existsSync(eventsDir))
            return null;
        const files = fs.readdirSync(eventsDir).filter(f => f.endsWith('.jsonl'));
        if (!files.length)
            return null;
        const list = files.flatMap(f => fs.readFileSync(path.join(eventsDir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)));
        const actions = new Set(list.map(e => e.action));
        return actions.has('tray.toggle') && actions.has('tray.cycle_tab')
            && actions.has('lyric.drag_move') && actions.has('lyric.drag_cancel') ? list : null;
    }, 'local action telemetry JSONL events');
    assert.ok(telemetryEvents.every(e => !JSON.stringify(e).includes('First line of the song')));

    assert.doesNotMatch(h.desktopLog, /JS ERROR|TypeError|ReferenceError|SyntaxError/u, h.desktopLog);
}

test('multi-monitor: Piano Lead Sheet, separate pitch panel, and lyric overlay stay on the monitor they are moved to', {timeout: 120000}, async t => {
    const monitors = [{width: 1600, height: 900}, {width: 1280, height: 720}];
    const h = await startHarness({
        answers: ANSWERS,
        xwayland: true,
        enableRaiser: false,
        monitors,
    });
    t.after(() => h.close());

    await multiMonitorScenario(h, monitors).catch(error => {
        error.message += `\n--- desktop log:\n${h.desktopLog.split('\n').slice(-40).join('\n')}`
            + `\n--- service log:\n${h.serviceLog.split('\n').slice(-30).join('\n')}`;
        throw error;
    });
});

async function multiMonitorScenario(h, monitors) {
    const mon0Right = monitors[0].width;
    await h.evalJs('Main.overview.hide(); true');
    await h.waitFor(async () => !(await h.evalJs('Main.overview.visible')), 'overview to close');

    await h.gsettings.set('overlay-enabled', 'true');
    await h.gsettings.set('score-enabled', 'true');
    await h.gsettings.set('score-box-monitor', '1');
    await h.gsettings.set('score-box', "{'cx': 0.5, 'cy': 0.5, 'width': 0.5, 'height': 0.5}");

    await h.startDesktop();
    const playing = await h.play({tabId: 4, heartbeatMs: 5000, media: media(8), metadata: METADATA, next: null});
    assert.equal(playing.status, 204);

    const scoreMutter = () => h.evalJs(`global.display.list_all_windows()
        .filter(w => (w.get_title() ?? '').startsWith('Piano Lead Sheet'))
        .map(w => ({x: w.get_frame_rect().x, y: w.get_frame_rect().y, width: w.get_frame_rect().width, height: w.get_frame_rect().height, mon: w.get_monitor(), skip_taskbar: w.is_skip_taskbar()}))[0] ?? null`);

    // 1. Piano Lead Sheet opens on Monitor 1, finishes quiet mapping, then moves to Monitor 0 and stays there past the save debounce.
    const initialScore = await h.waitFor(async () => {
        const w = await scoreMutter();
        return w && !w.skip_taskbar && w.mon === 1 && w;
    }, 'Piano Lead Sheet to map quietly on Monitor 1');
    assert.ok(initialScore.x >= mon0Right, JSON.stringify(initialScore));

    await h.evalJs(`(() => {
        const w = global.display.list_all_windows().find(x => (x.get_title() ?? '').startsWith('Piano Lead Sheet'));
        w.move_frame(true, 300, 200);
        return true;
    })()`);
    await sleep(600);
    const scoreOn0 = await scoreMutter();
    assert.equal(scoreOn0?.mon, 0, `Piano Lead Sheet popped back from Monitor 0: ${JSON.stringify(scoreOn0)}`);
    assert.ok(near(scoreOn0.x, 300, 12), `Piano Lead Sheet drifted after move: ${JSON.stringify(scoreOn0)}`);
    assert.equal((await h.gsettings.get('score-box-monitor')).trim(), '-1');

    // Move Piano Lead Sheet back to Monitor 1 and confirm it stays on Monitor 1 too.
    await h.evalJs(`(() => {
        const w = global.display.list_all_windows().find(x => (x.get_title() ?? '').startsWith('Piano Lead Sheet'));
        w.move_frame(true, ${mon0Right + 200}, 140);
        return true;
    })()`);
    await sleep(600);
    const scoreBackOn1 = await scoreMutter();
    assert.equal(scoreBackOn1?.mon, 1, `Piano Lead Sheet popped back from Monitor 1: ${JSON.stringify(scoreBackOn1)}`);
    assert.ok(scoreBackOn1.x >= mon0Right, JSON.stringify(scoreBackOn1));
    assert.equal((await h.gsettings.get('score-box-monitor')).trim(), '1');

    await h.gsettings.set('score-enabled', 'false');
    await h.waitFor(async () => !(await h.desktopStatus()).scoreVisible, 'Piano Lead Sheet to hide');

    // 2. Separate pitch panel dragged from Monitor 1 onto Monitor 0 stays on Monitor 0.
    await h.gsettings.set('pitch-dock', "'separate'");
    await h.gsettings.set('pitch-box-monitor', '1');
    await h.gsettings.set('pitch-box', "{'cx': 0.5, 'cy': 0.5, 'width': 0.35, 'height': 0.2}");
    await h.gsettings.set('pitch-enabled', 'true');
    const pitchOn1 = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.pitchVisible && s.pitchBox && s.pitchBox.x >= mon0Right && s;
    }, 'separate pitch panel on Monitor 1');
    const pitchFrom = center(pitchOn1.pitchBox);
    await h.evalJs(drag({from: pitchFrom, by: [500 - pitchFrom[0], 300 - pitchFrom[1]], modifier: 'KEY_Control_L'}));
    const pitchOn0 = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.pitchVisible && s.pitchBox && s.pitchBox.x < mon0Right && s;
    }, 'Ctrl+drag pitch panel from Monitor 1 onto Monitor 0');
    await sleep(200);
    assert.ok((await h.desktopStatus()).pitchBox.x < mon0Right, JSON.stringify(pitchOn0.pitchBox));
    assert.equal((await h.gsettings.get('pitch-box-monitor')).trim(), '-1');
    await h.gsettings.set('pitch-enabled', 'false');
    await h.waitFor(async () => !(await h.desktopStatus()).pitchVisible, 'pitch panel to hide');

    // 3. Lyric overlay Ctrl+dragged from Monitor 0 onto Monitor 1 stays on Monitor 1.
    const lyricOn0 = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.lyricVisible && s.inkBox && s.lyricBox.x < mon0Right && s;
    }, 'lyric overlay on Monitor 0');
    const lyricFrom = inkCenter(lyricOn0);
    await h.evalJs(drag({from: lyricFrom, by: [mon0Right + 400 - lyricFrom[0], 450 - lyricFrom[1]], modifier: 'KEY_Control_L'}));
    const lyricOn1 = await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.lyricVisible && s.lyricBox && s.lyricBox.x >= mon0Right && s;
    }, 'Ctrl+drag lyric overlay from Monitor 0 onto Monitor 1');
    await sleep(200);
    assert.ok((await h.desktopStatus()).lyricBox.x >= mon0Right, JSON.stringify(lyricOn1.lyricBox));
    assert.equal((await h.gsettings.get('box-monitor')).trim(), '1');

    playing.stop();
    assert.doesNotMatch(h.desktopLog, /JS ERROR|TypeError|ReferenceError|SyntaxError/u, h.desktopLog);
}

test('XWayland redraws pause when Lead Sheet is occluded, minimized, or displays enter PowerSaveMode', {timeout: 90000}, async t => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-pace-state-'));
    t.after(() => fs.rmSync(stateDir, {recursive: true, force: true}));
    fs.mkdirSync(path.join(stateDir, 'scores'), {recursive: true});
    const spb = 0.5;
    const beats = 32;
    fs.writeFileSync(path.join(stateDir, 'scores', `${VIDEO}.json`), JSON.stringify({
        status: 'ready',
        version: 2,
        videoId: VIDEO,
        duration: 180,
        bpm: 120,
        meter: [4, 4],
        key: {root: 0, type: 'major'},
        beats: Array.from({length: beats}, (_, i) => i * spb),
        downbeats: Array.from({length: 8}, (_, i) => i * 4 * spb),
        notes: [
            {id: 1, start: 0, end: 0.9, pitch: 64},
            {id: 2, start: 1.0, end: 1.9, pitch: 67},
            {id: 3, start: 2.0, end: 3.9, pitch: 69},
            {id: 4, start: 4.0, end: 5.9, pitch: 67},
            {id: 5, start: 6.0, end: 7.9, pitch: 64},
        ],
        chords: [],
        words: [],
    }));

    const h = await startHarness({
        answers: ANSWERS,
        extraSettings: {stateDir},
        xwayland: true,
        enableRaiser: false,
    });
    t.after(() => h.close());

    await paceScenario(h).catch(error => {
        error.message += `\n--- desktop log:\n${h.desktopLog.split('\n').slice(-40).join('\n')}`
            + `\n--- service log:\n${h.serviceLog.split('\n').slice(-30).join('\n')}`;
        throw error;
    });
});

async function paceScenario(h) {
    const setPowerSave = mode => run('gdbus', [
        'call', '--session',
        '--dest', 'org.gnome.Mutter.DisplayConfig',
        '--object-path', '/org/gnome/Mutter/DisplayConfig',
        '--method', 'org.freedesktop.DBus.Properties.Set',
        'org.gnome.Mutter.DisplayConfig', 'PowerSaveMode', `<int32 ${mode}>`,
    ], {env: h.env});

    await h.evalJs('Main.overview.hide(); true');
    await h.waitFor(async () => !(await h.evalJs('Main.overview.visible')), 'overview to close');

    await h.gsettings.set('overlay-enabled', 'true');
    await h.gsettings.set('score-enabled', 'true');
    await h.gsettings.set('score-always-on-top', 'false');
    await h.gsettings.set('pitch-enabled', 'true');

    await h.startDesktop();
    const playing = await h.play({tabId: 5, heartbeatMs: 5000, media: media(2), metadata: METADATA, next: null});
    assert.equal(playing.status, 204);

    // 1. Visible Lead Sheet animates smoothly while playing.
    await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.scoreVisible && s.scoreTickActive && !s.scoreOccluded && !s.displaySuspended;
    }, 'Lead Sheet playhead tick to start');
    const drawsVisibleBefore = (await h.desktopStatus()).scoreDrawCount;
    await sleep(300);
    const drawsVisibleAfter = (await h.desktopStatus()).scoreDrawCount;
    assert.ok(drawsVisibleAfter > drawsVisibleBefore + 2,
        `expected visible Lead Sheet to draw continuously (${drawsVisibleBefore} -> ${drawsVisibleAfter})`);

    // 2. Full occlusion by a maximized window pauses the tick and stops drawing.
    await h.openWindow('Full Cover');
    await h.evalJs(`(() => {
        const w = global.display.list_all_windows().find(x => x.get_title() === 'Full Cover');
        w.maximize(imports.gi.Meta.MaximizeFlags.BOTH);
        w.activate(global.get_current_time());
        return true;
    })()`);
    await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.scoreOccluded && !s.scoreTickActive;
    }, 'Lead Sheet to pause when occluded behind a maximized window');
    const drawsOccludedBefore = (await h.desktopStatus()).scoreDrawCount;
    await sleep(400);
    const drawsOccludedAfter = (await h.desktopStatus()).scoreDrawCount;
    assert.equal(drawsOccludedAfter, drawsOccludedBefore,
        `occluded Lead Sheet kept drawing (${drawsOccludedBefore} -> ${drawsOccludedAfter})`);

    // 3. Closing the covering window and focusing Lead Sheet resumes drawing immediately.
    await h.evalJs(`(() => {
        const cover = global.display.list_all_windows().find(x => x.get_title() === 'Full Cover');
        cover?.delete(global.get_current_time());
        const score = global.display.list_all_windows().find(x => (x.get_title() ?? '').startsWith('Piano Lead Sheet'));
        score?.activate(global.get_current_time());
        return true;
    })()`);
    await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return !s.scoreOccluded && s.scoreTickActive;
    }, 'Lead Sheet to resume when focused again');
    const drawsResumedBefore = (await h.desktopStatus()).scoreDrawCount;
    await sleep(300);
    const drawsResumedAfter = (await h.desktopStatus()).scoreDrawCount;
    assert.ok(drawsResumedAfter > drawsResumedBefore + 2,
        `expected resumed Lead Sheet to draw again (${drawsResumedBefore} -> ${drawsResumedAfter})`);

    // 4. Minimizing Lead Sheet pauses drawing until unminimized.
    await h.evalJs(`(() => {
        const score = global.display.list_all_windows().find(x => (x.get_title() ?? '').startsWith('Piano Lead Sheet'));
        score?.minimize();
        return true;
    })()`);
    await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.scoreWindowHidden && !s.scoreTickActive;
    }, 'minimized Lead Sheet to pause');
    const drawsMinBefore = (await h.desktopStatus()).scoreDrawCount;
    await sleep(350);
    assert.equal((await h.desktopStatus()).scoreDrawCount, drawsMinBefore, 'minimized Lead Sheet kept drawing');

    await h.evalJs(`(() => {
        const score = global.display.list_all_windows().find(x => (x.get_title() ?? '').startsWith('Piano Lead Sheet'));
        score?.unminimize();
        score?.activate(global.get_current_time());
        return true;
    })()`);
    await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return !s.scoreWindowHidden && s.scoreTickActive;
    }, 'unminimized Lead Sheet to resume');

    // 5. PowerSaveMode = 3 suspends Lead Sheet and Pitch redraws; PowerSaveMode = 0 resumes both.
    await setPowerSave(3);
    await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return s.displaySuspended && !s.scoreTickActive;
    }, 'PowerSaveMode = 3 to suspend desktop redraws');
    const statusAtOff = await h.desktopStatus();
    await h.pushPitchFrames([
        {at: 1000, voiced: true, samples: [{t: 1000, midi: 64}]},
        {at: 1050, voiced: true, samples: [{t: 1050, midi: 66}]},
    ]);
    await sleep(350);
    const statusStillOff = await h.desktopStatus();
    assert.equal(statusStillOff.scoreDrawCount, statusAtOff.scoreDrawCount, 'Lead Sheet drew during PowerSaveMode=3');
    assert.equal(statusStillOff.pitchDrawCount, statusAtOff.pitchDrawCount, 'Pitch panel drew during PowerSaveMode=3');

    await setPowerSave(0);
    await h.waitFor(async () => {
        const s = await h.desktopStatus();
        return !s.displaySuspended && s.scoreTickActive && s.pitchDrawCount > statusStillOff.pitchDrawCount;
    }, 'PowerSaveMode = 0 to resume Lead Sheet and flush deferred Pitch draw');

    playing.stop();
    assert.doesNotMatch(h.desktopLog, /JS ERROR|TypeError|ReferenceError|SyntaxError/u, h.desktopLog);
}
