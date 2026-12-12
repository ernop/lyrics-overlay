#!/usr/bin/env node
// Does HookTheory's reference fit the recording, and what did the extractor
// write where it surely does? (docs/benchmark.md, "Melody: where the notes
// go".) For each scored recording with sung sections: how often the
// singer's pitch class (pYIN on the kept lead stem, eval/sung-pitch.py)
// agrees with the reference melody at the reference's own timing and at the
// best shift within a second, and how far the extractor's beats sit from
// the reference's. Then, over the notes where the singer and the reference
// agree, what the extractor's note sounding there is.
//
// Needs each case's <name>-lead.wav: extract with --keep-stems=lead. The
// pitch tracks are cached in each case folder (sung-pitch.json).
// usage: node eval/hooktheory-alignment.mjs <corpus-dir>
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DURATION_TOLERANCE_SECONDS, MISALIGNED_SECTIONS, SUNG_SECTION_SHARE, beatClock, bestMatching, byTime, coveredShare, levelWeight, nearness, sectionView} from './hooktheory.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Pitch is tracked this far beyond each section, so it can be shifted by up to SHIFT_RANGE. */
const TRACK_PAD_SECONDS = 1.1;
const SHIFT_RANGE_SECONDS = 1.0;
const SHIFT_STEP_SECONDS = 0.02;
/** An extractor note starting this close to a reference note's onset is that note's own. */
const ONSET_SECONDS = 0.1;
/** eval/sung-pitch.py's hop: 160 samples at 16 kHz. */
export const TRACK_HOP_SECONDS = 0.01;

/** -6..5: pitch-class difference. */
const pitchClassStep = semitones => ((((semitones % 12) + 18) % 12) - 6);

/**
 * The median sung pitch (tuning removed) over a reference note's middle,
 * from a quarter in to 15 % before its end, where a sung note has settled;
 * null when under half of that is voiced. Frames the track lacks (a window
 * past its end) count as unvoiced, so a note is never judged on a sliver.
 */
export function sungPitch(track, note, tuningSemitones, shift = 0) {
    const length = note.end - note.start;
    const first = Math.ceil((note.start + shift + 0.25 * length - track.start) / track.hop);
    const frames = Math.max(1, Math.ceil((note.end + shift - 0.15 * length - track.start) / track.hop) - first);
    const voiced = [];
    for (let k = Math.max(0, first); k < Math.min(track.midi.length, first + frames); k++) {
        if (track.midi[k] !== null)
            voiced.push(track.midi[k] - tuningSemitones);
    }
    if (voiced.length < 0.5 * frames)
        return null;
    voiced.sort((a, b) => a - b);
    return voiced[Math.floor(voiced.length / 2)];
}

/**
 * How many reference notes, moved by `shift`, the singer sings at their
 * pitch class: `share` of the voiced ones, and `coverage`, the share of
 * notes voiced at all, to read it by.
 */
export function sungAgreement(sections, tracks, tuningSemitones, shift = 0) {
    let agree = 0;
    let voiced = 0;
    let notes = 0;
    sections.forEach((ref, i) => {
        for (const note of ref.melody) {
            notes++;
            const sung = sungPitch(tracks[i], note, tuningSemitones, shift);
            if (sung === null)
                continue;
            voiced++;
            if (pitchClassStep(Math.round(sung) - note.midi) === 0)
                agree++;
        }
    });
    return {agree, voiced, notes, share: voiced ? agree / voiced : null, coverage: notes ? voiced / notes : null};
}

/**
 * The shift of the reference, within a second, at which the singer sings
 * the most of its notes as written. Counted over all its notes, not the
 * voiced ones, so a shift cannot score by leaving hard notes unvoiced. The
 * middle of the widest run of best shifts, as a note's middle can move a
 * little inside the sung note without change.
 */
export function bestShift(sections, tracks, tuningSemitones) {
    const steps = Math.round(SHIFT_RANGE_SECONDS / SHIFT_STEP_SECONDS);
    const results = [];
    for (let k = -steps; k <= steps; k++)
        results.push(sungAgreement(sections, tracks, tuningSemitones, k * SHIFT_STEP_SECONDS));
    const top = Math.max(...results.map(result => result.agree));
    let run = {from: 0, length: 0};
    for (let k = 0; k < results.length;) {
        let end = k;
        while (end < results.length && results[end].agree === top)
            end++;
        if (end - k > run.length)
            run = {from: k, length: end - k};
        k = Math.max(end, k + 1);
    }
    const middle = run.from + Math.floor((run.length - 1) / 2);
    const {share, coverage} = results[middle];
    return {shift: Math.round((middle - steps) * SHIFT_STEP_SECONDS * 1000) / 1000, share, coverage};
}

/**
 * The median of the extractor's nearest beat minus each reference beat,
 * and the reference's beat length: a reference running late by a fraction
 * of a beat shows as a steady offset.
 */
export function beatOffset(rawSections, beats) {
    const offsets = [];
    let beatSeconds = 0;
    for (const section of rawSections) {
        const clock = beatClock(section.alignment);
        const count = section.annotations.num_beats;
        beatSeconds = (clock(count) - clock(0)) / count;
        for (let beat = 0; beat < count; beat++) {
            const at = clock(beat);
            let nearest = Infinity;
            for (const b of beats) {
                if (Math.abs(b - at) < Math.abs(nearest))
                    nearest = b - at;
            }
            offsets.push(nearest);
        }
    }
    offsets.sort((a, b) => a - b);
    return {median: offsets[Math.floor(offsets.length / 2)], beatSeconds};
}

/**
 * Over the reference notes the singer sings as written (same pitch class),
 * what the extractor wrote, onset first. Each extracted note serves one
 * reference onset (within 100 ms), in the one-to-one matching with the
 * most notes of the pitch class (right), then the most onsets (the rest
 * otherPitch), then the nearer onset; notes are put in time order first,
 * so the counts do not depend on how they were listed. A reference note left without one is covered by a note
 * started before its onset, with the pitch class (merged: two sung notes
 * written as one) or another (ranOn); else a note no onset took starts
 * later inside it (late); else nothing (none).
 */
export function extractorOnAgreedNotes(sections, tracks, tuningSemitones, notes) {
    const counts = {agreed: 0, right: 0, otherPitch: 0, merged: 0, ranOn: 0, late: 0, none: 0};
    const samePitch = (note, n) => pitchClassStep(n.midi - note.midi) === 0;
    const atOnset = (note, n) => Math.abs(n.start - note.start) <= ONSET_SECONDS;
    sections.forEach((ref, i) => {
        const agreed = ref.melody.filter(note => {
            const sung = sungPitch(tracks[i], note, tuningSemitones);
            return sung !== null && pitchClassStep(Math.round(sung) - note.midi) === 0;
        }).sort(byTime);
        counts.agreed += agreed.length;
        // Positions in `notes`, so a note listed twice is two notes.
        const nearAt = notes.map((n, k) => k).filter(k => agreed.some(note => atOnset(note, notes[k])))
            .sort((a, b) => byTime(notes[a], notes[b]) || a - b);
        const near = nearAt.map(k => notes[k]);
        const level = levelWeight(near.length, [1, 1, Math.round(ONSET_SECONDS * 1000)]);
        const owner = bestMatching(agreed, near,
            (note, n) => (atOnset(note, n) ? level(samePitch(note, n), true, nearness(note, n, ONSET_SECONDS)) : 0));
        const taken = new Set(nearAt.filter((k, e) => owner[e] >= 0));
        const matched = new Set(owner.filter(r => r >= 0));
        owner.forEach((r, e) => {
            if (r >= 0)
                counts[samePitch(agreed[r], near[e]) ? 'right' : 'otherPitch']++;
        });
        agreed.forEach((note, r) => {
            if (matched.has(r))
                return;
            const sounding = notes.filter(n => n.start < note.start && n.end > note.start + ONSET_SECONDS / 2);
            if (sounding.length)
                counts[sounding.some(n => samePitch(note, n)) ? 'merged' : 'ranOn']++;
            else if (notes.some((n, k) => !taken.has(k) && n.start >= note.start && n.start < note.end))
                counts.late++;
            else
                counts.none++;
        });
    });
    return counts;
}

/** Totals over the recordings checked, leaving out a recording the scorer leaves out (MISALIGNED_SECTIONS). */
export function poolAlignment(rows) {
    const pooled = {agree: 0, voiced: 0, notes: 0, written: {}};
    for (const row of rows.filter(row => !row.misaligned)) {
        pooled.agree += row.atOwnTiming.agree;
        pooled.voiced += row.atOwnTiming.voiced;
        pooled.notes += row.atOwnTiming.notes;
        for (const [kind, count] of Object.entries(row.written))
            pooled.written[kind] = (pooled.written[kind] ?? 0) + count;
    }
    return pooled;
}

const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const TRACKER = path.join(repo, 'eval/sung-pitch.py');

/** What a cached pitch track was made from: the stem's and the tracker's contents, and the spans. */
export function pitchCacheKey(stem, spans) {
    return {stem: sha256(stem), tracker: sha256(TRACKER), spans};
}

/**
 * Throws unless there is one whole track per span, as eval/sung-pitch.py
 * writes them: pYIN's centred frames, one more than the span holds hops,
 * give or take one where the decoder seeks to the nearest sample.
 */
export function checkTracks(where, tracks, spans) {
    if (!Array.isArray(spans))
        throw new Error(`${where}: the spans are not a list`);
    if (!Array.isArray(tracks) || tracks.length !== spans.length)
        throw new Error(`${where}: ${Array.isArray(tracks) ? tracks.length : 'no'} pitch tracks for ${spans.length} spans`);
    // Index loops, not forEach or every, so a missing entry is seen.
    for (let i = 0; i < spans.length; i++) {
        const span = spans[i];
        if (!(Array.isArray(span) && span.length === 2 && Number.isFinite(span[0]) && span[0] >= 0
            && Number.isFinite(span[1]) && span[1] > span[0]))
            throw new Error(`${where}: span ${i} ${JSON.stringify(span)} is not a stretch of the recording`);
        const [from, to] = span;
        const track = tracks[i];
        const midi = track?.midi;
        let pitches = Array.isArray(midi) && midi.length > 0;
        for (let k = 0; pitches && k < midi.length; k++)
            pitches = midi[k] === null || Number.isFinite(midi[k]);
        if (!(track?.start === from && track.hop === TRACK_HOP_SECONDS && pitches))
            throw new Error(`${where}: pitch track ${i} is not a track of span ${JSON.stringify(span)}`);
        const frames = 1 + Math.floor((to - from) / track.hop + 1e-6);
        if (Math.abs(track.midi.length - frames) > 1)
            throw new Error(`${where}: pitch track ${i} has ${track.midi.length} frames for a span of ${frames}; is the stem shorter than the recording?`);
    }
}

/** pYIN tracks of the stem over the spans, cached by pitchCacheKey; cached or new, checked alike. */
export function trackPitch(caseDir, stem, spans) {
    const cacheFile = path.join(caseDir, 'sung-pitch.json');
    const key = pitchCacheKey(stem, spans);
    if (fs.existsSync(cacheFile)) {
        const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (JSON.stringify(cached.key) === JSON.stringify(key)) {
            checkTracks(`${cacheFile} (delete it to track again)`, cached.tracks, spans);
            return cached.tracks;
        }
    }
    const tracks = JSON.parse(execFileSync(path.join(repo, '.venv-score/bin/python'),
        ['-I', TRACKER, stem, JSON.stringify(spans)], {encoding: 'utf8', maxBuffer: 1 << 27}));
    checkTracks(caseDir, tracks, spans);
    fs.writeFileSync(cacheFile, `${JSON.stringify({key, tracks})}\n`);
    return tracks;
}

function checkCase(caseDir) {
    const analysisFile = path.join(caseDir, 'analysis.json');
    if (!fs.existsSync(analysisFile))
        return null;
    const analysis = JSON.parse(fs.readFileSync(analysisFile, 'utf8'));
    const sectionsFile = JSON.parse(fs.readFileSync(path.join(caseDir, 'sections.json'), 'utf8'));
    if (!(Math.abs(analysis.duration - sectionsFile.duration) <= DURATION_TOLERANCE_SECONDS))
        return null;
    const stemName = fs.readdirSync(caseDir).find(name => name.endsWith('-lead.wav'));
    if (!stemName)
        throw new Error(`${caseDir}: no kept lead stem (extract with --keep-stems=lead)`);
    const singing = analysis.singing.map(([start, end]) => ({start, end}));
    const sections = sectionsFile.sections.map(sectionView)
        .filter(ref => coveredShare(singing, ref.start, ref.end) >= SUNG_SECTION_SHARE);
    if (!sections.length)
        return null;
    const spans = sections.map(ref => [Math.max(0, Math.round((ref.start - TRACK_PAD_SECONDS) * 1000) / 1000),
        Math.round(Math.min(analysis.duration, ref.end + TRACK_PAD_SECONDS) * 1000) / 1000]);
    const tracks = trackPitch(caseDir, path.join(caseDir, stemName), spans);
    const tuning = (analysis.tuningCents ?? 0) / 100;
    const notes = analysis.notes.filter(n => (n.voice ?? 1) === 1).map(n => ({start: n.start, end: n.end, midi: Math.round(n.pitch)}));
    return {
        // Shown, but kept out of the totals, as the scorer leaves it out.
        misaligned: sectionsFile.sections.some(section => MISALIGNED_SECTIONS[section.id]),
        sections: sections.length,
        atOwnTiming: sungAgreement(sections, tracks, tuning),
        best: bestShift(sections, tracks, tuning),
        beats: beatOffset(sectionsFile.sections, analysis.beats),
        written: extractorOnAgreedNotes(sections, tracks, tuning, notes),
    };
}

if (import.meta.url === `file://${process.argv[1]}`) {
    const [dir] = process.argv.slice(2);
    if (!dir) {
        console.error('usage: node eval/hooktheory-alignment.mjs <corpus-dir>');
        process.exit(2);
    }
    const rows = [];
    const signed = seconds => `${seconds >= 0 ? '+' : ''}${seconds.toFixed(2)} s`;
    for (const name of fs.readdirSync(dir).filter(n => fs.existsSync(path.join(dir, n, 'sections.json'))).sort()) {
        const row = checkCase(path.join(dir, name));
        if (!row)
            continue;
        const pct = share => `${Math.round(100 * share)} %`;
        console.log(`${name}: ${row.sections} sung section${row.sections === 1 ? '' : 's'}; singer agrees ${pct(row.atOwnTiming.share)}`
            + ` (${pct(row.atOwnTiming.coverage)} voiced) at the reference's timing, ${pct(row.best.share)} (${pct(row.best.coverage)} voiced)`
            + ` at ${signed(row.best.shift)}; extractor's beats ${signed(row.beats.median)} from the reference's ${row.beats.beatSeconds.toFixed(2)} s beats`
            + (row.misaligned ? '; left out of the totals (MISALIGNED_SECTIONS)' : ''));
        rows.push(row);
    }
    const pooled = poolAlignment(rows);
    const w = pooled.written;
    const of = n => `${n} (${Math.round(100 * n / w.agreed)} %)`;
    console.log(`singer agrees with the reference on ${pooled.agree} of ${pooled.voiced} voiced notes`
        + ` (${Math.round(100 * pooled.agree / pooled.voiced)} %; ${pooled.voiced} of ${pooled.notes} notes voiced)`);
    console.log(`on those, the extractor: a note at the onset with the pitch ${of(w.right)}, with another pitch ${of(w.otherPitch)};`
        + ` no note at the onset, an earlier one sounding with the pitch (merged) ${of(w.merged)}, with another ${of(w.ranOn)};`
        + ` a later start ${of(w.late)}; nothing ${of(w.none)}`);
}
