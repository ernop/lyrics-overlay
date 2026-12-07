// Append-only local JSONL telemetry store under `<stateDir>/events/YYYY-MM.jsonl`.
// Mode 0700 directory, 0600 files; never throws on I/O failures into callers.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

import {SettingCoalescer, sanitizeEvent} from '../shared/telemetry-core.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function monthKey(ms) {
    const d = new Date(ms);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    return `${y}-${m}`;
}

export class TelemetryLog {
    /**
     * @param {{stateDir: string, timers: {set: Function, clear: Function},
     *          clock?: {now: () => number}, log?: (message: string) => void}} options
     */
    constructor({stateDir, timers, clock = {now: () => Date.now()}, log = () => {}}) {
        this._eventsDir = GLib.build_filenamev([stateDir, 'events']);
        this._clock = clock;
        this._log = log;
        this._writeErrorLogged = false;
        if (GLib.mkdir_with_parents(this._eventsDir, 0o700) !== 0)
            throw new Error(`cannot create telemetry directory ${this._eventsDir}`);
        this._coalescer = new SettingCoalescer({
            flushMs: 600,
            timers,
            clock,
            onFlush: event => this.record(event),
        });
    }

    /** Validates and appends one local action event as a JSON line. */
    record(rawEvent) {
        const clean = sanitizeEvent(rawEvent, this._clock.now());
        if (!clean)
            return null;
        this._appendLine(clean);
        return clean;
    }

    recordBatch(rawEvents, defaultSource = null) {
        if (!Array.isArray(rawEvents))
            return 0;
        let written = 0;
        for (const entry of rawEvents) {
            const payload = defaultSource && entry && typeof entry === 'object'
                ? {...entry, source: defaultSource}
                : entry;
            if (this.record(payload))
                written++;
        }
        return written;
    }

    recordSettingChange({source, key, before, after}) {
        if (JSON.stringify(before) === JSON.stringify(after))
            return;
        this._coalescer.push({source, key, before, after, nowMs: this._clock.now()});
    }

    flushSettingKey(source, key) {
        this._coalescer.flushKey(source, key);
    }

    flush() {
        this._coalescer.flushAll();
    }

    /** Returns up to `limit` most recent events across monthly files, oldest first. */
    readRecent(limit = 200) {
        const cap = Math.max(1, Math.min(1000, Math.round(limit)));
        const dir = Gio.File.new_for_path(this._eventsDir);
        const names = [];
        const children = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        for (let info = children.next_file(null); info; info = children.next_file(null)) {
            const name = info.get_name();
            if (/^\d{4}-\d{2}\.jsonl$/u.test(name))
                names.push(name);
        }
        children.close(null);
        names.sort().reverse();

        const collected = [];
        for (const name of names) {
            if (collected.length >= cap)
                break;
            const path = GLib.build_filenamev([this._eventsDir, name]);
            const [, bytes] = GLib.file_get_contents(path);
            const lines = decoder.decode(bytes).split('\n').filter(Boolean);
            for (let i = lines.length - 1; i >= 0 && collected.length < cap; i--) {
                try {
                    collected.push(JSON.parse(lines[i]));
                } catch {
                    // Skip truncated/corrupt line without breaking the rest of the log.
                }
            }
        }
        return collected.reverse();
    }

    _appendLine(event) {
        const path = GLib.build_filenamev([this._eventsDir, `${monthKey(event.ms)}.jsonl`]);
        try {
            const file = Gio.File.new_for_path(path);
            const stream = file.append_to(Gio.FileCreateFlags.PRIVATE, null);
            const bytes = encoder.encode(`${JSON.stringify(event)}\n`);
            stream.write_all(bytes, null);
            stream.close(null);
            // Ensure restrictive permissions even if the file already existed.
            GLib.chmod(path, 0o600);
        } catch (error) {
            if (!this._writeErrorLogged) {
                this._writeErrorLogged = true;
                this._log(`telemetry write failed (${path}): ${error.message}`);
            }
        }
    }
}
