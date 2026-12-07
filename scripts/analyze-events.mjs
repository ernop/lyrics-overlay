#!/usr/bin/env node
// Summarizes local lyrics-overlay action telemetry JSONL logs:
//   node scripts/analyze-events.mjs [--dir <stateDir>] [--days <n>] [--json]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {summarizeEvents} from '../shared/telemetry-core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function expandHome(p) {
    return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

function defaultStateDir() {
    const settingsFile = path.join(ROOT, 'settings.json');
    if (fs.existsSync(settingsFile)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
            if (typeof parsed.stateDir === 'string' && parsed.stateDir)
                return expandHome(parsed.stateDir);
        } catch {
            // Fall through to default XDG state dir.
        }
    }
    return path.join(os.homedir(), '.local', 'state', 'lyrics-overlay');
}

function parseArgs(argv) {
    let dir = null;
    let days = null;
    let asJson = false;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--json') {
            asJson = true;
        } else if (arg === '--dir' && argv[i + 1]) {
            dir = expandHome(argv[++i]);
        } else if (arg === '--days' && argv[i + 1]) {
            days = Number(argv[++i]);
        } else {
            throw new Error(`unknown or incomplete option: ${arg}`);
        }
    }
    return {dir: dir ?? defaultStateDir(), days, asJson};
}

function readEvents(eventsDir, sinceMs = null) {
    if (!fs.existsSync(eventsDir))
        return [];
    const files = fs.readdirSync(eventsDir).filter(f => /^\d{4}-\d{2}\.jsonl$/u.test(f)).sort();
    const events = [];
    for (const file of files) {
        const lines = fs.readFileSync(path.join(eventsDir, file), 'utf8').split('\n').filter(Boolean);
        for (const line of lines) {
            try {
                const ev = JSON.parse(line);
                if (sinceMs !== null && (!Number.isFinite(ev.ms) || ev.ms < sinceMs))
                    continue;
                events.push(ev);
            } catch {
                // Skip malformed line.
            }
        }
    }
    return events;
}

const {dir, days, asJson} = parseArgs(process.argv.slice(2));
const sinceMs = Number.isFinite(days) && days > 0 ? Date.now() - days * 86_400_000 : null;
const eventsDir = path.join(dir, 'events');
const events = readEvents(eventsDir, sinceMs);
const summary = summarizeEvents(events);

if (asJson) {
    process.stdout.write(`${JSON.stringify({eventsDir, ...summary}, null, 2)}\n`);
} else {
    console.log(`Events dir: ${eventsDir}`);
    console.log(`Total events: ${summary.total}${summary.firstTs ? ` (${summary.firstTs} .. ${summary.lastTs})` : ''}`);
    if (Object.keys(summary.bySource).length)
        console.log(`By source: ${Object.entries(summary.bySource).map(([k, v]) => `${k}=${v}`).join(', ')}`);
    if (summary.topActions.length) {
        console.log('Top actions:');
        for (const {action, count} of summary.topActions.slice(0, 12))
            console.log(`  ${String(count).padStart(5)}  ${action}`);
    }
    if (summary.topSettings.length) {
        console.log('Most changed settings:');
        for (const {key, count} of summary.topSettings.slice(0, 10))
            console.log(`  ${String(count).padStart(5)}  ${key}`);
    }
    if (summary.thrashing.length) {
        console.log('Setting thrashing (>=3 changes / 60s):');
        for (const t of summary.thrashing)
            console.log(`  ${t.key}: peak ${t.peakPerMinute}/min (${t.total} total)`);
    }
    if (summary.dragCancels)
        console.log(`Cancelled drags: ${summary.dragCancels}`);
    if (summary.viewports.length)
        console.log(`Viewports: ${summary.viewports.join(', ')}`);
    if (summary.errorCount) {
        console.log(`Errors (${summary.errorCount}):`);
        for (const err of summary.errors)
            console.log(`  ${err.ts} [${err.source}] ${err.action}${err.target ? ` (${err.target})` : ''}: ${err.error ?? 'failed'}`);
    }
}
