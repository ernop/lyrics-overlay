import assert from 'node:assert/strict';
import test from 'node:test';

import {LyricsCore} from '../service/core.js';
import {SettingCoalescer, sanitizeEvent, summarizeEvents} from '../shared/telemetry-core.js';

function fakeCore(startMs = 1000) {
    let nowMs = startMs;
    const store = {
        loadBudget: () => null,
        saveBudget: () => {},
        loadVideo: () => null,
        saveVideo: () => {},
        loadSearch: () => null,
        saveSearch: () => {},
        loadScore: () => null,
        saveScore: () => {},
        leadVocalPath: (id, run) => `/state/vocals/${id}.${run}.flac`,
        pruneLeadVocals: () => 0,
    };
    const core = new LyricsCore({
        store,
        search: () => Promise.resolve([]),
        clock: {now: () => nowMs},
        timers: {set: () => 1, clear: () => {}},
        emit: {state: () => {}, line: () => {}, score: () => {}},
        log: () => {},
    });
    return {core, advance: ms => { nowMs += ms; }};
}

function makeReport({videoId, currentTime = 1, paused = false, sampledAt = 1000}) {
    return {
        sampledAt,
        heartbeatMs: 5000,
        media: {
            videoId,
            currentTime,
            duration: 180,
            paused,
            ended: false,
            stalled: false,
            playbackRate: 1,
            muted: false,
            volume: 1,
            adShowing: false,
        },
        metadata: {
            host: 'www.youtube.com',
            videoId,
            title: `Song ${videoId}`,
            author: 'Band - Topic',
            lengthSeconds: 180,
            category: 'Music',
            musicVideoType: '',
            musicCards: [],
            mediaSession: null,
            ytmByline: '',
            description: `Provided to YouTube by Label\n\nSong ${videoId} \u00b7 Band\n\nAlbum\n\n\u2117 2024 Label`,
        },
        next: null,
    };
}

test('sanitizeEvent strips lyric text, bounds payloads, and rejects invalid events', () => {
    assert.equal(sanitizeEvent(null), null);
    assert.equal(sanitizeEvent({source: 'bogus', action: 'ok'}), null);
    assert.equal(sanitizeEvent({source: 'desktop', action: '   '}), null);

    const long = 'x'.repeat(300);
    const cleaned = sanitizeEvent({
        source: 'desktop',
        action: 'lyric.drag_move',
        target: 'box',
        before: {text: 'secret words', box: {x: 10, y: 20}, note: long},
        after: {plainLyrics: 'never log', box: {x: 30, y: 40}},
        meta: {
            syncedLyrics: '[00:01] hidden',
            ruby: [['a', 'b']],
            deep: {a: {b: {c: {d: 1}}}},
            nanVal: Number.NaN,
        },
    }, 1_700_000_000_000);

    assert.equal(cleaned.source, 'desktop');
    assert.equal(cleaned.action, 'lyric.drag_move');
    assert.equal(cleaned.before.text, undefined);
    assert.equal(cleaned.after.plainLyrics, undefined);
    assert.equal(cleaned.meta.syncedLyrics, undefined);
    assert.equal(cleaned.meta.ruby, undefined);
    assert.equal(cleaned.before.note.length, 240);
    assert.equal(cleaned.meta.deep.a.b.c, '[depth-limit]');
    assert.equal(cleaned.meta.nanVal, null);
});

test('SettingCoalescer merges rapid edits to the same key and preserves initial before', () => {
    let nowMs = 10_000;
    let nextId = 1;
    const timersMap = new Map();
    const flushed = [];
    const coalescer = new SettingCoalescer({
        flushMs: 600,
        clock: {now: () => nowMs},
        timers: {
            set: (cb, ms) => {
                const id = nextId++;
                timersMap.set(id, {cb, ms});
                return id;
            },
            clear: id => timersMap.delete(id),
        },
        onFlush: ev => flushed.push(ev),
    });

    coalescer.push({source: 'settings', key: 'font-size', before: 48, after: 52});
    nowMs += 120;
    coalescer.push({source: 'settings', key: 'font-size', before: 52, after: 58});
    nowMs += 150;
    coalescer.push({source: 'settings', key: 'font-size', before: 58, after: 64});
    coalescer.push({source: 'settings', key: 'text-color', before: 'white', after: 'yellow'});

    assert.equal(flushed.length, 0);
    assert.equal(timersMap.size, 2);

    coalescer.flushKey('settings', 'font-size');
    assert.equal(flushed.length, 1);
    assert.deepEqual(flushed[0], {
        source: 'settings',
        action: 'setting.change',
        target: 'font-size',
        before: 48,
        after: 64,
        meta: {steps: 3, durationMs: 270},
    });

    coalescer.flushAll();
    assert.equal(flushed.length, 2);
    assert.deepEqual(flushed[1], {
        source: 'settings',
        action: 'setting.change',
        target: 'text-color',
        before: 'white',
        after: 'yellow',
    });
});

test('summarizeEvents flags rapid setting thrashing, cancels, viewports, and errors', () => {
    const events = [
        {ts: '2026-12-07T00:00:00.000Z', ms: 1000, source: 'settings', action: 'ui.page_open', meta: {viewport: [2560, 1440]}},
        {ts: '2026-12-07T00:00:05.000Z', ms: 5000, source: 'settings', action: 'setting.change', target: 'font-size'},
        {ts: '2026-12-07T00:00:15.000Z', ms: 15000, source: 'settings', action: 'setting.change', target: 'font-size'},
        {ts: '2026-12-07T00:00:25.000Z', ms: 25000, source: 'settings', action: 'setting.change', target: 'font-size'},
        {ts: '2026-12-07T00:00:30.000Z', ms: 30000, source: 'desktop', action: 'lyric.drag_cancel'},
        {ts: '2026-12-07T00:00:35.000Z', ms: 35000, source: 'desktop', action: 'tray.cycle_tab', meta: {ok: false, error: 'no song'}},
    ];
    const s = summarizeEvents(events);
    assert.equal(s.total, 6);
    assert.deepEqual(s.bySource, {settings: 4, desktop: 2});
    assert.equal(s.dragCancels, 1);
    assert.equal(s.errorCount, 1);
    assert.deepEqual(s.viewports, ['2560x1440']);
    assert.deepEqual(s.thrashing, [{key: 'font-size', peakPerMinute: 3, total: 3}]);
});

test('LyricsCore nextCycleTab focuses active tab first, cycles multiple sounding tabs, and respects noteFocusedTab', () => {
    const {core, advance} = fakeCore(10_000);
    assert.equal(core.nextCycleTab(), null);

    core.report(10, makeReport({videoId: 'vidA', sampledAt: 10_000}));
    assert.deepEqual(core.nextCycleTab(), {tabId: 10, tabCount: 1, tabIndex: 0});
    assert.deepEqual(core.nextCycleTab(), {tabId: 10, tabCount: 1, tabIndex: 0});

    advance(1000);
    core.report(20, makeReport({videoId: 'vidB', sampledAt: 11_000}));
    // Tab 20 started sounding later, so ranked list is [20, 10]. Last focused was 10 -> next wraps to 20.
    assert.deepEqual(core.cycleTabIds(), [20, 10]);
    assert.deepEqual(core.nextCycleTab(), {tabId: 20, tabCount: 2, tabIndex: 0});
    assert.deepEqual(core.nextCycleTab(), {tabId: 10, tabCount: 2, tabIndex: 1});
    assert.deepEqual(core.nextCycleTab(), {tabId: 20, tabCount: 2, tabIndex: 0});

    // Simulate clicking the lyric overlay while tab 20 is active -> next tray right-click advances to 10.
    core.noteFocusedTab(20);
    assert.deepEqual(core.nextCycleTab(), {tabId: 10, tabCount: 2, tabIndex: 1});

    // If tab 10 pauses, only sounding tab 20 cycles; if 20 pauses too, paused tabs in grace still cycle.
    advance(500);
    core.report(10, makeReport({videoId: 'vidA', paused: true, sampledAt: 11_500}));
    assert.deepEqual(core.cycleTabIds(), [20]);
    assert.deepEqual(core.nextCycleTab(), {tabId: 20, tabCount: 1, tabIndex: 0});

    advance(500);
    core.report(20, makeReport({videoId: 'vidB', paused: true, sampledAt: 12_000}));
    assert.deepEqual(core.cycleTabIds(), [20, 10]);
});
