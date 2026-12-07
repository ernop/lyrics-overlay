// Local-only action telemetry sanitization, slider coalescing, and summary
// analysis. Free of GI/network imports so both GJS and Node tests/CLIs run it.

export const TELEMETRY_SOURCES = Object.freeze(['service', 'desktop', 'settings']);
export const FORBIDDEN_TELEMETRY_KEYS = new Set([
    'text',
    'plainLyrics',
    'syncedLyrics',
    'bakedSyncedLyrics',
    'ruby',
    'lineText',
    'lyrics',
]);

const VALID_SOURCES = new Set(TELEMETRY_SOURCES);
const MAX_STRING = 240;
const MAX_ACTION = 80;
const MAX_TARGET = 120;
const MAX_ARRAY = 32;
const MAX_KEYS = 24;
const MAX_DEPTH = 4;
const THRASH_WINDOW_MS = 60_000;
const THRASH_MIN_CHANGES = 3;

export function sanitizeValue(value, depth = 0) {
    if (value === null || value === undefined)
        return value;
    if (typeof value === 'boolean')
        return value;
    if (typeof value === 'number')
        return Number.isFinite(value) ? value : null;
    if (typeof value === 'string')
        return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING - 1)}\u2026` : value;
    if (depth >= MAX_DEPTH)
        return '[depth-limit]';
    if (Array.isArray(value))
        return value.slice(0, MAX_ARRAY).map(item => sanitizeValue(item, depth + 1));
    if (typeof value === 'object') {
        const out = {};
        let count = 0;
        for (const [key, entry] of Object.entries(value)) {
            if (FORBIDDEN_TELEMETRY_KEYS.has(key) || entry === undefined)
                continue;
            if (count >= MAX_KEYS)
                break;
            out[key] = sanitizeValue(entry, depth + 1);
            count++;
        }
        return out;
    }
    return String(value).slice(0, MAX_STRING);
}

/**
 * Validates and normalizes one local action telemetry record, stripping any
 * lyric text fields and bounding payloads. Returns null for invalid input.
 */
export function sanitizeEvent(raw, nowMs = Date.now()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return null;
    if (!VALID_SOURCES.has(raw.source))
        return null;
    if (typeof raw.action !== 'string')
        return null;
    const action = raw.action.trim();
    if (!action || action.length > MAX_ACTION)
        return null;

    const ms = Number.isFinite(raw.ms) ? Math.round(raw.ms) : Math.round(nowMs);
    const out = {
        ts: new Date(ms).toISOString(),
        ms,
        source: raw.source,
        action,
    };
    if (typeof raw.target === 'string' && raw.target.trim())
        out.target = raw.target.trim().slice(0, MAX_TARGET);
    if (raw.before !== undefined)
        out.before = sanitizeValue(raw.before);
    if (raw.after !== undefined)
        out.after = sanitizeValue(raw.after);
    if (raw.meta !== undefined) {
        const meta = sanitizeValue(raw.meta);
        if (meta && typeof meta === 'object' && !Array.isArray(meta) && Object.keys(meta).length)
            out.meta = meta;
    }
    return out;
}

/**
 * Coalesces rapid consecutive changes to the same `(source, key)` (such as
 * slider drags or keyboard nudges) into a single event keeping initial
 * `before`, final `after`, step count, and active drag duration.
 */
export class SettingCoalescer {
    /**
     * @param {{flushMs?: number, timers: {set: Function, clear: Function},
     *          clock?: {now: () => number}, onFlush: (event: object) => void}} options
     */
    constructor({flushMs = 600, timers, clock = {now: () => Date.now()}, onFlush}) {
        this._flushMs = flushMs;
        this._timers = timers;
        this._clock = clock;
        this._onFlush = onFlush;
        this._pending = new Map();
    }

    push({source, key, before, after, nowMs = this._clock.now()}) {
        const mapKey = `${source}:${key}`;
        const existing = this._pending.get(mapKey);
        if (existing) {
            this._timers.clear(existing.timerId);
            existing.after = after;
            existing.steps += 1;
            existing.lastMs = nowMs;
            existing.timerId = this._timers.set(() => this._emit(mapKey), this._flushMs);
            return;
        }
        const entry = {
            source,
            key,
            before,
            after,
            steps: 1,
            startedMs: nowMs,
            lastMs: nowMs,
            timerId: this._timers.set(() => this._emit(mapKey), this._flushMs),
        };
        this._pending.set(mapKey, entry);
    }

    flushKey(source, key) {
        const mapKey = `${source}:${key}`;
        const existing = this._pending.get(mapKey);
        if (!existing)
            return;
        this._timers.clear(existing.timerId);
        this._emit(mapKey);
    }

    flushAll() {
        for (const [mapKey, existing] of [...this._pending.entries()]) {
            this._timers.clear(existing.timerId);
            this._emit(mapKey);
        }
    }

    _emit(mapKey) {
        const entry = this._pending.get(mapKey);
        if (!entry)
            return;
        this._pending.delete(mapKey);
        const durationMs = Math.max(0, Math.round(entry.lastMs - entry.startedMs));
        this._onFlush({
            source: entry.source,
            action: 'setting.change',
            target: entry.key,
            before: entry.before,
            after: entry.after,
            ...(entry.steps > 1 ? {meta: {steps: entry.steps, durationMs}} : {}),
        });
    }
}

/**
 * Summarizes recorded events into actionable diagnostics: most-adjusted
 * settings, rapid thrashing loops (>=3 edits to a setting within 60 s),
 * drag cancellations, errors, and page viewports.
 */
export function summarizeEvents(events) {
    const bySource = {};
    const byAction = {};
    const settingCounts = {};
    const settingTimes = new Map();
    const errors = [];
    const viewports = [];
    let dragCancels = 0;
    let firstTs = null;
    let lastTs = null;

    for (const ev of events) {
        if (!ev || typeof ev !== 'object')
            continue;
        if (!firstTs || ev.ts < firstTs)
            firstTs = ev.ts;
        if (!lastTs || ev.ts > lastTs)
            lastTs = ev.ts;
        bySource[ev.source] = (bySource[ev.source] ?? 0) + 1;
        byAction[ev.action] = (byAction[ev.action] ?? 0) + 1;

        if (ev.action === 'setting.change' && ev.target) {
            settingCounts[ev.target] = (settingCounts[ev.target] ?? 0) + 1;
            let list = settingTimes.get(ev.target);
            if (!list) {
                list = [];
                settingTimes.set(ev.target, list);
            }
            if (Number.isFinite(ev.ms))
                list.push(ev.ms);
        }
        if (ev.action.endsWith('.drag_cancel'))
            dragCancels++;
        if (ev.action === 'ui.page_open' && Array.isArray(ev.meta?.viewport))
            viewports.push(`${ev.meta.viewport[0]}x${ev.meta.viewport[1]}`);
        const hasError = ev.action === 'http.reject'
            || ev.action === 'ui.banner_error'
            || ev.action === 'settings.open_failed'
            || ev.meta?.ok === false;
        if (hasError)
            errors.push({ts: ev.ts, source: ev.source, action: ev.action, target: ev.target ?? null, error: ev.meta?.error ?? ev.meta?.reason ?? null});
    }

    const thrashing = [];
    for (const [key, times] of settingTimes.entries()) {
        times.sort((a, b) => a - b);
        let peak = 0;
        let left = 0;
        for (let right = 0; right < times.length; right++) {
            while (times[right] - times[left] > THRASH_WINDOW_MS)
                left++;
            peak = Math.max(peak, right - left + 1);
        }
        if (peak >= THRASH_MIN_CHANGES)
            thrashing.push({key, peakPerMinute: peak, total: times.length});
    }
    thrashing.sort((a, b) => b.peakPerMinute - a.peakPerMinute || b.total - a.total);

    const topSettings = Object.entries(settingCounts)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([key, count]) => ({key, count}));
    const topActions = Object.entries(byAction)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([action, count]) => ({action, count}));

    return {
        total: events.length,
        firstTs,
        lastTs,
        bySource,
        topActions,
        topSettings,
        thrashing,
        dragCancels,
        errorCount: errors.length,
        errors: errors.slice(-20),
        viewports: [...new Set(viewports)],
    };
}
