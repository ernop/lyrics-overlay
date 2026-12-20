import assert from 'node:assert/strict';
import test from 'node:test';

import {FramePaceGate} from '../shared/frame-pace.js';

const presented = (t = 1_000_000) => ({complete: true, presentationTime: t, refreshInterval: 16667});
const unpresented = () => ({complete: true, presentationTime: 0, refreshInterval: 0});
const pending = () => ({complete: false, presentationTime: 0, refreshInterval: 0});

test('FramePaceGate: draws continuously while frames complete with real presentation timings', () => {
    const gate = new FramePaceGate({supportsFrameTimings: true});
    for (let f = 1; f <= 5; f++) {
        assert.equal(gate.onTick(() => presented(f * 33_000)), 'draw');
        gate.noteFramePainted(f);
    }
    assert.equal(gate.occluded, false);
    assert.equal(gate.canPaint, true);
});

test('FramePaceGate: waits without queuing new frames while prior frame is still incomplete', () => {
    const gate = new FramePaceGate({supportsFrameTimings: true});
    assert.equal(gate.onTick(() => null), 'draw');
    gate.noteFramePainted(10);

    // Simulates another workspace or stalled compositor: frame 10 never completes yet.
    for (let i = 1; i <= 6; i++) {
        assert.equal(gate.onTick(c => {
            assert.equal(c, 10);
            return pending();
        }), 'wait');
        assert.equal(gate.waitTicks, i);
        assert.equal(gate.occluded, false);
    }

    // Once compositor presents frame 10 again, drawing immediately resumes.
    assert.equal(gate.onTick(() => presented(5_000_000)), 'draw');
    assert.equal(gate.waitTicks, 0);
});

test('FramePaceGate: stops ticking after consecutive unpresented frames (occluded window) and wakes cleanly', () => {
    const gate = new FramePaceGate({supportsFrameTimings: true, unpresentedThreshold: 2});
    assert.equal(gate.onTick(() => null), 'draw');
    gate.noteFramePainted(1);

    // First unpresented frame allows one confirmation frame.
    assert.equal(gate.onTick(() => unpresented()), 'draw');
    assert.equal(gate.occluded, false);
    gate.noteFramePainted(2);

    // Second consecutive unpresented frame marks window occluded and halts ticking.
    assert.equal(gate.onTick(() => unpresented()), 'stop');
    assert.equal(gate.occluded, true);
    assert.equal(gate.canPaint, false);
    assert.equal(gate.requestDraw(), false);
    assert.equal(gate.dirtyWhilePaused, true);

    // User focus/hover/click wakes cleanly and resumes painting.
    assert.equal(gate.wakeFromOcclusion(), true);
    assert.equal(gate.occluded, false);
    assert.equal(gate.canPaint, true);
    assert.equal(gate.requestDraw(), true);
    assert.equal(gate.onTick(() => null), 'draw');
});

test('FramePaceGate: single unpresented glitch resets streak once a real presentation arrives', () => {
    const gate = new FramePaceGate({supportsFrameTimings: true, unpresentedThreshold: 2});
    gate.noteFramePainted(1);
    assert.equal(gate.onTick(() => unpresented()), 'draw');
    gate.noteFramePainted(2);
    assert.equal(gate.onTick(() => presented()), 'draw');
    gate.noteFramePainted(3);
    assert.equal(gate.onTick(() => unpresented()), 'draw');
    assert.equal(gate.occluded, false);
});

test('FramePaceGate: suppresses redraws while display is suspended (PowerSaveMode != 0) and requests catch-up on wake', () => {
    const gate = new FramePaceGate({supportsFrameTimings: true});
    assert.equal(gate.setDisplaySuspended(true).changed, true);
    assert.equal(gate.canPaint, false);
    assert.equal(gate.requestDraw(), false);
    assert.equal(gate.onTick(() => presented()), 'stop');
    assert.equal(gate.dirtyWhilePaused, true);

    const wake = gate.setDisplaySuspended(false);
    assert.deepEqual(wake, {changed: true, shouldDraw: true});
    assert.equal(gate.canPaint, true);
    assert.equal(gate.dirtyWhilePaused, false);
    assert.equal(gate.onTick(() => null), 'draw');
});

test('FramePaceGate: suppresses redraws while iconified/withdrawn and clears occlusion on restore', () => {
    const gate = new FramePaceGate({supportsFrameTimings: true, unpresentedThreshold: 1});
    gate.noteFramePainted(1);
    assert.equal(gate.onTick(() => unpresented()), 'stop');
    assert.equal(gate.occluded, true);

    assert.equal(gate.setWindowHidden(true).changed, true);
    assert.equal(gate.requestDraw(), false);

    const restore = gate.setWindowHidden(false);
    assert.deepEqual(restore, {changed: true, shouldDraw: true});
    assert.equal(gate.occluded, false);
    assert.equal(gate.canPaint, true);
});

test('FramePaceGate: compositors without _NET_WM_FRAME_TIMINGS never false-pause on zero presentationTime', () => {
    const gate = new FramePaceGate({supportsFrameTimings: false, unpresentedThreshold: 1});
    for (let f = 1; f <= 4; f++) {
        assert.equal(gate.onTick(() => unpresented()), 'draw');
        gate.noteFramePainted(f);
    }
    assert.equal(gate.occluded, false);
    // Still waits when a frame is incomplete.
    assert.equal(gate.onTick(() => pending()), 'wait');
});
