import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
    RATE_LIMIT_DEFAULT_PAUSE_MS, RATE_LIMIT_LONGEST_PAUSE_MS, emptyBudgetState, loadedBudgetState, pauseBudget,
    retryAtFromHeader, takeBudget,
} from '../shared/budget.js';
import {GlitchFilter, PitchDetector, freqToMidi, noteName, voiceMidi} from '../shared/pitch-mpm.js';
import {
    DOCK_GAP, MIN_BOX_HEIGHT, MIN_BOX_WIDTH, PLACEMENT_PRESETS, backdropMetrics, balancedWrapWidth, borderSpec,
    boxFromGeometry, boxZoneAt, clampBox, clampGeometry, commitLyricGeometry, directEdgeResizedBox, dockedPanelBox,
    edgeResizedBox, expandedRenderBox, geometryFromBox, movedBox, normalizedLyricBox, normalizedSpaceScale,
    orderMonitors, snapBox, snappedDock, squeezedMoveBox, verticalAnchorFor,
} from '../shared/overlay-geometry.js';

test('budget refuses past any window and names when it reopens', () => {
    const windows = [{seconds: 60, limit: 2}, {seconds: 3600, limit: 3}];
    let state = emptyBudgetState();
    const t0 = 3600 * 1000 * 10;
    for (const at of [t0, t0 + 1000]) {
        const decision = takeBudget(state, windows, at);
        assert.equal(decision.allowed, true);
        state = decision.state;
    }
    const refused = takeBudget(state, windows, t0 + 2000);
    assert.deepEqual([refused.allowed, refused.retryAtMs], [false, t0 + 60000]);
    const nextMinute = takeBudget(refused.state, windows, t0 + 60000);
    assert.equal(nextMinute.allowed, true);
    const hourFull = takeBudget(nextMinute.state, windows, t0 + 61000);
    assert.deepEqual([hourFull.allowed, hourFull.retryAtMs], [false, t0 + 3600 * 1000]);
});

test('a provider pause closes the budget until it ends, and only a later pause extends it', () => {
    const windows = [{seconds: 60, limit: 5}];
    const t0 = 3600 * 1000 * 10;
    const paused = pauseBudget(emptyBudgetState(), t0 + 30_000);
    assert.deepEqual(pauseBudget(paused, t0 + 10_000), paused);
    const refused = takeBudget(paused, windows, t0 + 29_999);
    assert.deepEqual([refused.allowed, refused.retryAtMs], [false, t0 + 30_000]);
    const reopened = takeBudget(refused.state, windows, t0 + 30_000);
    assert.equal(reopened.allowed, true);
    assert.equal(reopened.state.pausedUntil, t0 + 30_000);
});

test('Retry-After is read as seconds or an HTTP date, with a minute when absent and a day at most', () => {
    const now = Date.parse('2026-11-10T21:00:00Z');
    assert.equal(retryAtFromHeader('120', now), now + 120_000);
    assert.equal(retryAtFromHeader(' 0 ', now), now);
    assert.equal(retryAtFromHeader('Tue, 10 Nov 2026 21:05:00 GMT', now), now + 300_000);
    assert.equal(retryAtFromHeader('Tue, 10 Nov 2026 20:00:00 GMT', now), now, 'a past date means now');
    assert.equal(retryAtFromHeader(null, now), now + RATE_LIMIT_DEFAULT_PAUSE_MS);
    assert.equal(retryAtFromHeader('soon', now), now + RATE_LIMIT_DEFAULT_PAUSE_MS);
    assert.equal(retryAtFromHeader('9999999', now), now + RATE_LIMIT_LONGEST_PAUSE_MS);
});

test('a stored budget from before pauses loads with none, and a malformed one is refused', () => {
    assert.deepEqual(loadedBudgetState(null), emptyBudgetState());
    assert.deepEqual(loadedBudgetState({counts: {60: {start: 1, count: 2}}}), {counts: {60: {start: 1, count: 2}}, pausedUntil: 0});
    assert.throws(() => loadedBudgetState({pausedUntil: 5}), /malformed/u);
    assert.throws(() => loadedBudgetState({counts: {}, pausedUntil: 'later'}), /malformed/u);
});

function tone(freq, harmonics, sampleRate = 48000, length = 2048) {
    const buffer = new Float32Array(length);
    for (let i = 0; i < length; i++) {
        let value = 0;
        for (let h = 1; h <= harmonics; h++)
            value += Math.sin(2 * Math.PI * freq * h * i / sampleRate) / h;
        buffer[i] = 0.3 * value;
    }
    return buffer;
}

test('MPM finds sung fundamentals, including harmonic-rich ones', () => {
    const detector = new PitchDetector();
    for (const freq of [98, 220, 440]) {
        const midi = voiceMidi(detector, tone(freq, 1), 48000);
        assert.ok(Math.abs(midi - freqToMidi(freq)) < 0.1, `${freq} Hz read as ${midi}`);
        const rich = voiceMidi(detector, tone(freq, 6), 48000);
        assert.ok(Math.abs(rich - freqToMidi(freq)) < 0.1, `${freq} Hz with harmonics read as ${rich}`);
    }
    assert.equal(voiceMidi(detector, new Float32Array(2048), 48000), null);
    assert.equal(noteName(57), 'A3');
    assert.equal(noteName(60.4), 'C4');
});

test('glitch filter holds a large jump until it is confirmed', () => {
    const filter = new GlitchFilter();
    assert.equal(filter.push({time: 0, midi: 60}).length, 1);
    assert.equal(filter.push({time: 40, midi: 72}).length, 0);
    assert.equal(filter.push({time: 80, midi: 72.2}).length, 0);
    assert.equal(filter.push({time: 120, midi: 72.1}).length, 3);
    assert.equal(filter.push({time: 160, midi: 60}).length, 0);
    assert.equal(filter.push({time: 200, midi: 72}).length, 1);
});

const area = {x: 0, y: 0, width: 2560, height: 1080};

test('a docked pitch panel sits against its side of the lyric, as long as that side', () => {
    const lyric = {x: 1000, y: 500, width: 800, height: 120};
    assert.deepEqual(dockedPanelBox(lyric, 'below', 150, area), {x: 1000, y: 620 + DOCK_GAP, width: 800, height: 150});
    assert.deepEqual(dockedPanelBox(lyric, 'above', 150, area), {x: 1000, y: 500 - DOCK_GAP - 150, width: 800, height: 150});
    assert.deepEqual(dockedPanelBox(lyric, 'left', 300, area), {x: 1000 - DOCK_GAP - 300, y: 500, width: 300, height: 120});
    assert.deepEqual(dockedPanelBox(lyric, 'right', 300, area), {x: 1800 + DOCK_GAP, y: 500, width: 300, height: 120});
    // Short of room it thins to what is left, and at the minimum it overlaps the lyric rather than leave the screen.
    const low = {x: 1000, y: 900, width: 800, height: 120};
    assert.equal(dockedPanelBox(low, 'below', 300, area).height, 1080 - (1020 + DOCK_GAP));
    const bottom = {x: 1000, y: 1000, width: 800, height: 80};
    assert.deepEqual(dockedPanelBox(bottom, 'below', 300, area), {x: 1000, y: 1080 - MIN_BOX_HEIGHT, width: 800, height: MIN_BOX_HEIGHT});
    assert.equal(dockedPanelBox({x: 2400, y: 0, width: 160, height: 100}, 'right', 400, area).width, MIN_BOX_WIDTH);
    assert.throws(() => dockedPanelBox(lyric, 'under', 100, area), /unknown dock/u);
});

test('a dragged panel snaps to the lyric side it is dropped against', () => {
    const lyric = {x: 1000, y: 500, width: 800, height: 120};
    const near = 24;
    assert.equal(snappedDock({x: 1100, y: 630, width: 500, height: 150}, lyric, near), 'below');
    assert.equal(snappedDock({x: 1100, y: 340, width: 500, height: 150}, lyric, near), 'above');
    assert.equal(snappedDock({x: 1810, y: 480, width: 300, height: 150}, lyric, near), 'right');
    assert.equal(snappedDock({x: 690, y: 520, width: 300, height: 150}, lyric, near), 'left');
    assert.equal(snappedDock({x: 1100, y: 700, width: 500, height: 150}, lyric, near), null, 'too far below');
    assert.equal(snappedDock({x: 100, y: 630, width: 500, height: 150}, lyric, near), null, 'below, but beside the lyric');
});

test('edge drags resize from that edge, keeping the opposite one and the minimum size', () => {
    const start = {x: 400, y: 300, width: 600, height: 200};
    assert.deepEqual(edgeResizedBox(start, {right: true}, 50, 999, area), {x: 400, y: 300, width: 650, height: 200});
    assert.deepEqual(edgeResizedBox(start, {left: true, top: true}, -100, -50, area), {x: 300, y: 250, width: 700, height: 250});
    assert.deepEqual(edgeResizedBox(start, {left: true}, 1000, 0, area), {x: 1000 - MIN_BOX_WIDTH, y: 300, width: MIN_BOX_WIDTH, height: 200});
    assert.deepEqual(edgeResizedBox(start, {bottom: true}, 0, 5000, area), {x: 400, y: 300, width: 600, height: 1080 - 300});
    assert.deepEqual(edgeResizedBox(start, {top: true}, 0, -1000, area), {x: 400, y: 0, width: 600, height: 500});
});

test('the default lyric box leaves a panel docked below it its whole default height', () => {
    const schema = fs.readFileSync(new URL(
        '../gnome-extension/lyrics-overlay@ernop/schemas/org.gnome.shell.extensions.lyrics-overlay.gschema.xml', import.meta.url), 'utf8');
    const defaultOf = name => schema.match(new RegExp(`<key name="${name}"[^>]*>[\\s\\S]*?<default>([^<]*)</default>`, 'u'))[1];
    assert.equal(defaultOf('pitch-dock'), "'below'");
    const box = JSON.parse(defaultOf('box').replaceAll("'", '"'));
    const share = Number(defaultOf('pitch-docked-height'));
    for (const screen of [{x: 0, y: 32, width: 1920, height: 1048}, {x: 0, y: 32, width: 1600, height: 868},
        {x: 0, y: 0, width: 3840, height: 2112}]) {
        const panel = dockedPanelBox(boxFromGeometry(box, screen), 'below', share * screen.height, screen);
        assert.equal(panel.height, share * screen.height, JSON.stringify(screen));
    }
});

test('geometry round-trips through monitor fractions', () => {
    const box = boxFromGeometry({cx: 0.5, cy: 0.86, width: 0.6, height: 0.14}, area);
    assert.deepEqual(geometryFromBox(box, area), {cx: 0.5, cy: 0.86, width: 0.6, height: 0.14});
});

test('moves and resizes stay inside the work area', () => {
    const start = {x: 100, y: 100, width: 400, height: 100};
    assert.deepEqual(movedBox(start, -500, 2000, area), {x: 0, y: 980, width: 400, height: 100});
    assert.deepEqual(clampBox({x: 0, y: 0, width: 10, height: 10}, area), {x: 0, y: 0, width: 160, height: 48});
});

test('verticalAnchorFor and expandedRenderBox grow away from the screen edge or docked pitch panel', () => {
    assert.equal(verticalAnchorFor(0.8, 'below', true), 'bottom');
    assert.equal(verticalAnchorFor(0.5, 'below', true), 'bottom');
    assert.equal(verticalAnchorFor(0.5, 'above', true), 'top');
    assert.equal(verticalAnchorFor(0.2, 'separate', false), 'top');
    assert.equal(verticalAnchorFor(0.5, 'separate', false), 'center');
    assert.equal(verticalAnchorFor(0.85, 'separate', false), 'bottom');

    const base = {x: 500, y: 860, width: 800, height: 120};
    assert.deepEqual(expandedRenderBox(base, 90, 'bottom', area), base);
    assert.deepEqual(expandedRenderBox(base, 220, 'bottom', area), {x: 500, y: 760, width: 800, height: 220});
    assert.deepEqual(expandedRenderBox({x: 500, y: 100, width: 800, height: 120}, 220, 'top', area),
        {x: 500, y: 100, width: 800, height: 220});
    assert.deepEqual(expandedRenderBox({x: 500, y: 440, width: 800, height: 120}, 220, 'center', area),
        {x: 500, y: 390, width: 800, height: 220});
});

test('balancedWrapWidth evens out wrapped lines without adding extra lines', () => {
    const words = 'one two three four five six seven'.split(' ');
    const lineCountAt = width => {
        let lines = 1;
        let used = 0;
        for (const word of words) {
            const needed = (used ? 1 : 0) + word.length;
            if (used + needed > width && used) {
                lines++;
                used = word.length;
            } else {
                used += needed;
            }
        }
        return lines;
    };
    assert.equal(lineCountAt(30), 2);
    const balanced = balancedWrapWidth(30, lineCountAt);
    assert.equal(lineCountAt(balanced), 2);
    assert.ok(balanced < 20);
});

test('boxZoneAt detects all 8 edge/corner resize zones and interior move', () => {
    const box = {x: 100, y: 200, width: 400, height: 120};
    assert.equal(boxZoneAt({x: 300, y: 260}, box, 16), 'move');
    assert.deepEqual(boxZoneAt({x: 104, y: 204}, box, 16), {edges: {left: true, top: true}});
    assert.deepEqual(boxZoneAt({x: 496, y: 316}, box, 16), {edges: {right: true, bottom: true}});
    assert.deepEqual(boxZoneAt({x: 300, y: 205}, box, 16), {edges: {top: true}});
    assert.deepEqual(boxZoneAt({x: 495, y: 260}, box, 16), {edges: {right: true}});
});

test('snapBox snaps box center and edges within threshold and reports guides', () => {
    const centered = snapBox({x: 1085, y: 495, width: 400, height: 100}, area, 12);
    assert.equal(centered.box.x, (area.width - 400) / 2);
    assert.equal(centered.box.y, (area.height - 100) / 2);
    assert.deepEqual(centered.guides, {x: [area.width / 2], y: [area.height / 2]});

    const edge = snapBox({x: 6, y: 974, width: 400, height: 100}, area, 12);
    assert.equal(edge.box.x, 0);
    assert.equal(edge.box.y, 980);
    assert.deepEqual(edge.guides, {x: [0], y: [area.height]});
});

test('clampGeometry keeps boxes inside [0, 1] and presets are valid', () => {
    assert.deepEqual(clampGeometry({cx: 0.01, cy: 0.99, width: 0.4, height: 0.2}), {cx: 0.2, cy: 0.9, width: 0.4, height: 0.2});
    assert.deepEqual(clampGeometry({cx: 0.5, cy: 0.5, width: 0.01, height: 0.001}), {cx: 0.5, cy: 0.5, width: 0.05, height: 0.02});
    for (const preset of PLACEMENT_PRESETS)
        assert.deepEqual(clampGeometry(preset.box), preset.box, preset.id);
    assert.equal(borderSpec('none', 64).inner, 0);
    assert.equal(borderSpec('none', 64).outer, 0);
    assert.equal(borderSpec('single', 64).outer, 0);
    assert.ok(borderSpec('single', 64).inner > 4);
    const dbl = borderSpec('double', 64);
    assert.ok(dbl.inner > dbl.outer && dbl.outer > 4 && dbl.bridge && dbl.auraSpread === 0 && dbl.targetSpaceEm < 0.25);
    const dblCloud = borderSpec('double', 64, {cloud: true});
    assert.ok(dblCloud.auraSpread > 10 && dblCloud.auraAlpha > 0.5);
    const triple = borderSpec('triple', 64);
    assert.equal(triple.rings.length, 3);
    assert.ok(triple.totalReach > dbl.totalReach && triple.bridge);
    const quad = borderSpec('quad', 64, {ringWidths: [0.1, 0.09, 0.08, 0.07]});
    assert.equal(quad.rings.length, 4);
    assert.ok(Math.abs(quad.rings[2].em - 0.08) < 0.0001);
    const glow = borderSpec('glow', 64, {cloud: true});
    assert.ok(glow.inner > 4 && glow.outer > 4 && glow.bridge && glow.featheredOuter && glow.auraSpread > 10);
    assert.ok(Math.abs(normalizedSpaceScale(0.50, 0.22) - 0.44) < 0.001);
    assert.equal(normalizedSpaceScale(0.18, 0.22), 1);
    assert.equal(normalizedSpaceScale(0, 0.22), 1);
    const bp = backdropMetrics(64);
    assert.ok(bp.padX > bp.padY && bp.radius > 0);
});

test('orderMonitors sorts canonically left-to-right then top-to-bottom regardless of API enumeration order', () => {
    const mutterOrder = [
        {x: 3840, y: 0, width: 1920, height: 1080, primary: false, name: 'right'},
        {x: 0, y: 0, width: 3840, height: 2160, primary: true, name: 'left'},
    ];
    const gdkOrder = [mutterOrder[1], mutterOrder[0]];
    assert.deepEqual(orderMonitors(mutterOrder).map(m => m.name), ['left', 'right']);
    assert.deepEqual(orderMonitors(gdkOrder).map(m => m.name), ['left', 'right']);

    const stacked = [
        {x: 0, y: 1080, width: 1920, height: 1080, primary: false, name: 'bottom'},
        {x: 0, y: 0, width: 1920, height: 1080, primary: true, name: 'top'},
    ];
    assert.deepEqual(orderMonitors(stacked).map(m => m.name), ['top', 'bottom']);
});

test('normalizedLyricBox strips stale container height and commitLyricGeometry round-trips flush edges cleanly', () => {
    const rightMon = {x: 1920, y: 0, width: 1600, height: 868};
    // Stale huge height (0.30 = 260 px) collapses to tight 88 px while keeping the anchored bottom edge.
    const staleGeom = {cx: 0.5, cy: 0.70, width: 0.6, height: 0.30};
    const norm = normalizedLyricBox(staleGeom, rightMon, 88, 'bottom');
    assert.equal(norm.height, 88);
    assert.ok(Math.abs((norm.y + norm.height) - (0.85 * rightMon.height)) <= 1);

    // Dropping a 2-line lyric (170 px) flush against the bottom commits geometry that stays flush
    // across both 2-line and 1-line lyrics AND across font-size changes (including tiny fonts below MIN_GEOMETRY_HEIGHT).
    const droppedBottom = {x: 2100, y: rightMon.height - 170, width: 900, height: 170};
    const committedBottom = commitLyricGeometry(droppedBottom, rightMon, 88, 'separate', false);
    assert.ok(committedBottom.height >= 0.02);
    const reloaded1 = normalizedLyricBox(committedBottom, rightMon, 88, verticalAnchorFor(committedBottom.cy, 'separate', false));
    assert.equal(Math.round(reloaded1.y + reloaded1.height), rightMon.height, '1-line lyric stays flush at bottom');
    const reloaded2 = expandedRenderBox(reloaded1, 170, verticalAnchorFor(committedBottom.cy, 'separate', false), rightMon);
    assert.deepEqual({x: Math.round(reloaded2.x), y: Math.round(reloaded2.y), width: Math.round(reloaded2.width), height: Math.round(reloaded2.height)},
        {x: 2100, y: rightMon.height - 170, width: 900, height: 170});
    const reloadedBigFont = normalizedLyricBox(committedBottom, rightMon, 210, verticalAnchorFor(committedBottom.cy, 'separate', false));
    assert.equal(Math.round(reloadedBigFont.y + reloadedBigFont.height), rightMon.height, 'larger font stays flush at bottom');
    const reloadedTinyFont = normalizedLyricBox(committedBottom, rightMon, 24, verticalAnchorFor(committedBottom.cy, 'separate', false));
    assert.equal(Math.round(reloadedTinyFont.y + reloadedTinyFont.height), rightMon.height, 'tiny font stays flush at bottom');

    // Dropping flush at the top keeps y === area.y across size changes.
    const droppedTop = {x: 2100, y: 0, width: 900, height: 160};
    const committedTop = commitLyricGeometry(droppedTop, rightMon, 88, 'separate', false);
    const reloadedTop = normalizedLyricBox(committedTop, rightMon, 88, verticalAnchorFor(committedTop.cy, 'separate', false));
    assert.equal(Math.round(reloadedTop.y), 0);

    // Dropping a small-height lyric (26 px < MIN_GEOMETRY_HEIGHT * 2112) stays valid and flush.
    const bigMon = {x: 0, y: 0, width: 3840, height: 2112};
    const committedTiny = commitLyricGeometry({x: 200, y: bigMon.height - 26, width: 800, height: 26}, bigMon, 26, 'separate', false);
    assert.ok(committedTiny.height >= 0.02);
    const reloadedTiny = normalizedLyricBox(committedTiny, bigMon, 26, verticalAnchorFor(committedTiny.cy, 'separate', false));
    assert.equal(Math.round(reloadedTiny.y + reloadedTiny.height), bigMon.height);

    // snapBox does not inflate small-height lyrics to MIN_BOX_HEIGHT when snapping flush to the bottom.
    const snappedSmall = snapBox({x: 200, y: rightMon.height - 38, width: 500, height: 32}, rightMon, 12);
    assert.equal(snappedSmall.box.height, 32);
    assert.equal(snappedSmall.box.y + snappedSmall.box.height, rightMon.height);
});

test('squeezedMoveBox collapses unused space against monitor edges by alignment and restores when pulled back', () => {
    // Left-aligned box pushed past the right edge shrinks width while keeping x moving 1:1 down to MIN_BOX_WIDTH.
    const wideLeft = {x: 1700, y: 800, width: 1400, height: 120};
    const sqRight = squeezedMoveBox(wideLeft, area, 'left');
    assert.equal(sqRight.squeezed, true);
    assert.deepEqual(sqRight.pinnedEdges, {left: false, right: true});
    assert.deepEqual(sqRight.box, {x: 1700, y: 800, width: 2560 - 1700, height: 120});

    // Pushing far past right edge stops shrinking at MIN_BOX_WIDTH.
    const sqRightMin = squeezedMoveBox({x: 2500, y: 800, width: 1400, height: 120}, area, 'left');
    assert.equal(sqRightMin.squeezed, true);
    assert.deepEqual(sqRightMin.box, {x: 2560 - MIN_BOX_WIDTH, y: 800, width: MIN_BOX_WIDTH, height: 120});

    // Pushing left-aligned box past the left edge clamps at area.x without shrinking.
    const clampLeft = squeezedMoveBox({x: -120, y: 800, width: 1400, height: 120}, area, 'left');
    assert.equal(clampLeft.squeezed, false);
    assert.deepEqual(clampLeft.pinnedEdges, {left: false, right: false});
    assert.deepEqual(clampLeft.box, {x: 0, y: 800, width: 1400, height: 120});

    // Pulling back inside restores full width cleanly.
    const restored = squeezedMoveBox({x: 400, y: 800, width: 1400, height: 120}, area, 'left');
    assert.equal(restored.squeezed, false);
    assert.deepEqual(restored.box, {x: 400, y: 800, width: 1400, height: 120});

    // Right-aligned box mirrors: pushing past left edge shrinks from left, pushing past right clamps without shrinking.
    const sqLeft = squeezedMoveBox({x: -600, y: 800, width: 1400, height: 120}, area, 'right');
    assert.equal(sqLeft.squeezed, true);
    assert.deepEqual(sqLeft.pinnedEdges, {left: true, right: false});
    assert.deepEqual(sqLeft.box, {x: 0, y: 800, width: 800, height: 120});

    const clampRight = squeezedMoveBox({x: 1400, y: 800, width: 1400, height: 120}, area, 'right');
    assert.equal(clampRight.squeezed, false);
    assert.deepEqual(clampRight.box, {x: 2560 - 1400, y: 800, width: 1400, height: 120});

    // Center-aligned box shrinks symmetrically around center when pushed past either edge.
    const sqCenterR = squeezedMoveBox({x: 1600, y: 800, width: 1400, height: 120}, area, 'center');
    // center = 2300, room to right edge = 260 -> width = 520, x = 2040.
    assert.equal(sqCenterR.squeezed, true);
    assert.deepEqual(sqCenterR.pinnedEdges, {left: false, right: true});
    assert.deepEqual(sqCenterR.box, {x: 2040, y: 800, width: 520, height: 120});

    const sqCenterL = squeezedMoveBox({x: -1100, y: 800, width: 1400, height: 120}, area, 'center');
    // center = -400 -> clamped to 0 + 80 = 80 -> width = 160, x = 0.
    assert.equal(sqCenterL.squeezed, true);
    assert.deepEqual(sqCenterL.pinnedEdges, {left: true, right: false});
    assert.deepEqual(sqCenterL.box, {x: 0, y: 800, width: MIN_BOX_WIDTH, height: 120});

    assert.throws(() => squeezedMoveBox(wideLeft, area, 'justify'), /unknown text alignment/u);
});

test('snapBox respects snapX/snapY axis disables', () => {
    const snapped = snapBox({x: 6, y: 974, width: 400, height: 100}, area, 12, {snapX: false});
    assert.equal(snapped.box.x, 6);
    assert.equal(snapped.box.y, 980);
    assert.deepEqual(snapped.guides, {x: [], y: [area.height]});
});

test('directEdgeResizedBox tracks grabs near box edge 1:1 and snaps distant inner ink grabs cleanly', () => {
    const start = {x: 200, y: 800, width: 1600, height: 120}; // right = 1800
    // Grab near the actual right edge (offset 8 <= 20): moves 1:1 with zero jump.
    const nearEdge = directEdgeResizedBox(start, {right: true}, 1792, 1692, 20, area);
    assert.deepEqual(nearEdge, {x: 200, y: 800, width: 1500, height: 120});

    // Grabbing a short line's right ink edge at x=700 inside an 1800-px box snaps right border to pointerX + 20.
    const innerRight = directEdgeResizedBox(start, {right: true}, 700, 620, 20, area);
    assert.deepEqual(innerRight, {x: 200, y: 800, width: 440, height: 120});

    // Same for left edge on a right-aligned wide box: grabbing ink at x=1200 snaps left border to pointerX - 20.
    const innerLeft = directEdgeResizedBox(start, {left: true}, 1200, 1300, 20, area);
    assert.deepEqual(innerLeft, {x: 1280, y: 800, width: 520, height: 120});

    // Respects MIN_BOX_WIDTH and monitor area bounds.
    const minRight = directEdgeResizedBox(start, {right: true}, 700, 210, 20, area);
    assert.deepEqual(minRight, {x: 200, y: 800, width: MIN_BOX_WIDTH, height: 120});
    const maxLeft = directEdgeResizedBox(start, {left: true}, 205, -200, 20, area);
    assert.deepEqual(maxLeft, {x: 0, y: 800, width: 1800, height: 120});
});
