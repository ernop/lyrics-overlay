// Compositor-aware frame-pacing gate for XWayland GTK3 windows.
//
// Under XWayland + Mutter, a window that calls queue_draw() on a wall-clock
// timer while Mutter is not compositing it (displays in PowerSaveMode, window
// iconified/withdrawn, on another workspace, or fully occluded behind another
// window) can accumulate unreleased XWayland buffers per frame until VRAM and
// RAM are exhausted. This gate keeps at most one painted frame in flight,
// stops ticking when the compositor reports completed frames with no display
// presentation (presentationTime === 0 && refreshInterval === 0), and
// suppresses redraws while displays are off or the window is hidden.

export const DEFAULT_UNPRESENTED_THRESHOLD = 2;

export class FramePaceGate {
    /**
     * @param {{supportsFrameTimings?: boolean, unpresentedThreshold?: number, windowHidden?: boolean}} [options]
     */
    constructor({
        supportsFrameTimings = true,
        unpresentedThreshold = DEFAULT_UNPRESENTED_THRESHOLD,
        windowHidden = false,
    } = {}) {
        this._supportsFrameTimings = Boolean(supportsFrameTimings);
        this._unpresentedThreshold = Math.max(1, Math.trunc(unpresentedThreshold));
        this._displaySuspended = false;
        this._windowHidden = Boolean(windowHidden);
        this._occluded = false;
        this._pendingFrame = null;
        this._unpresentedStreak = 0;
        this._dirtyWhilePaused = false;
        this._waitTicks = 0;
    }

    get displaySuspended() {
        return this._displaySuspended;
    }

    get windowHidden() {
        return this._windowHidden;
    }

    get occluded() {
        return this._occluded;
    }

    get pendingFrame() {
        return this._pendingFrame;
    }

    get dirtyWhilePaused() {
        return this._dirtyWhilePaused;
    }

    get waitTicks() {
        return this._waitTicks;
    }

    get canPaint() {
        return !this._displaySuspended && !this._windowHidden && !this._occluded;
    }

    setSupportsFrameTimings(supported) {
        this._supportsFrameTimings = Boolean(supported);
        if (!this._supportsFrameTimings) {
            this._occluded = false;
            this._unpresentedStreak = 0;
        }
    }

    /** @returns {{changed: boolean, shouldDraw: boolean}} */
    setDisplaySuspended(suspended) {
        const next = Boolean(suspended);
        if (next === this._displaySuspended)
            return {changed: false, shouldDraw: false};
        this._displaySuspended = next;
        this._pendingFrame = null;
        this._waitTicks = 0;
        if (!next) {
            this._occluded = false;
            this._unpresentedStreak = 0;
            const shouldDraw = this.canPaint && this._dirtyWhilePaused;
            if (shouldDraw)
                this._dirtyWhilePaused = false;
            return {changed: true, shouldDraw};
        }
        return {changed: true, shouldDraw: false};
    }

    /** @returns {{changed: boolean, shouldDraw: boolean}} */
    setWindowHidden(hidden) {
        const next = Boolean(hidden);
        if (next === this._windowHidden)
            return {changed: false, shouldDraw: false};
        this._windowHidden = next;
        this._pendingFrame = null;
        this._unpresentedStreak = 0;
        this._waitTicks = 0;
        if (!next) {
            this._occluded = false;
            const shouldDraw = this.canPaint && this._dirtyWhilePaused;
            if (shouldDraw)
                this._dirtyWhilePaused = false;
            return {changed: true, shouldDraw};
        }
        return {changed: true, shouldDraw: false};
    }

    /**
     * Clears occlusion after a user or window-state wake signal.
     * @returns {boolean} true if the window was previously paused as occluded
     */
    wakeFromOcclusion() {
        const wasOccluded = this._occluded;
        this._occluded = false;
        this._unpresentedStreak = 0;
        this._pendingFrame = null;
        this._waitTicks = 0;
        return wasOccluded;
    }

    /**
     * Gates an imperative redraw (new payload, setting change, zoom, etc.).
     * Returns false when painting is suppressed and records that a catch-up
     * paint is needed on wake.
     */
    requestDraw() {
        if (!this.canPaint) {
            this._dirtyWhilePaused = true;
            return false;
        }
        this._dirtyWhilePaused = false;
        return true;
    }

    /** Records the frame counter painted in GTK's frame-clock `after-paint`. */
    noteFramePainted(frameCounter) {
        if (!this.canPaint || typeof frameCounter !== 'number' || frameCounter < 0)
            return;
        this._pendingFrame = frameCounter;
        this._waitTicks = 0;
    }

    /**
     * Evaluates one playhead tick.
     *
     * @param {(pendingFrame: number) => ({complete: boolean, presentationTime: number, refreshInterval: number} | null)} readTiming
     * @returns {'draw' | 'wait' | 'stop'}
     */
    onTick(readTiming) {
        if (!this.canPaint) {
            this._dirtyWhilePaused = true;
            return 'stop';
        }
        if (this._pendingFrame !== null) {
            const timing = readTiming(this._pendingFrame);
            if (timing && !timing.complete) {
                this._waitTicks += 1;
                return 'wait';
            }
            this._pendingFrame = null;
            this._waitTicks = 0;
            if (timing && timing.complete && this._supportsFrameTimings) {
                const presented = timing.presentationTime > 0 || timing.refreshInterval > 0;
                if (presented) {
                    this._unpresentedStreak = 0;
                } else {
                    this._unpresentedStreak += 1;
                    if (this._unpresentedStreak >= this._unpresentedThreshold) {
                        this._occluded = true;
                        this._dirtyWhilePaused = true;
                        return 'stop';
                    }
                }
            }
        }
        this._dirtyWhilePaused = false;
        return 'draw';
    }
}
