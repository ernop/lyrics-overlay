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
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DURATION_TOLERANCE_SECONDS, SUNG_SECTION_SHARE, beatClock, coveredShare, sectionView} from './hooktheory.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Pitch is tracked this far beyond each section, so it can be shifted by up to SHIFT_RANGE. */
const TRACK_PAD_SECONDS = 1.1;
const SHIFT_RANGE_SECONDS = 1.0;
const SHIFT_STEP_SECONDS = 0.02;
/** An extractor note starting this close to a reference note's onset is that note's own. */
const ONSET_SECONDS = 0.1;

/** -6..5: pitch-class difference. */
const pitchClassStep = semitones => ((((semitones % 12) + 18) % 12) - 6);

/**
 * The median sung pitch (tuning removed) over a reference note's middle,
 * from a quarter in to 15 % before its end, where a sung note has settled;
 * null when under half of that is voiced.
 */
export function sungPitch(track, note, tuningSemitones, shift = 0) {
    const length = note.end - note.start;
    const from = note.start + shift + 0.25 * length;
    const to = note.end + shift - 0.15 * length;
    const voiced = [];
    let frames = 0;
    for (let k = Math.max(0, Math.ceil((from - track.start) / track.hop)); k < track.midi.length && track.start + k * track.hop < to; k++) {
        frames++;
        if (track.midi[k] !== null)
            voiced.push(track.midi[k] - tuningSemitones);
    }
    if (!frames || voiced.length < 0.5 * frames)
        return null;
    voiced.sort((a, b) => a - b);
    return voiced[Math.floor(voiced.length / 2)];
}

/** Share of voiced reference notes whose sung pitch class is the reference's, with the reference moved by `shift`. */
export function sungAgreement(sections, tracks, tuningSemitones, shift = 0) {
    let agree = 0;
    let voiced = 0;
    sections.forEach((ref, i) => {
        for (const note of ref.melody) {
            const sung = sungPitch(tracks[i], note, tuningSemitones, shift);
            if (sung === null)
                continue;
            voiced++;
            if (pitchClassStep(Math.round(sung) - note.midi) === 0)
                agree++;
        }
    });
    return {agree, voiced, share: voiced ? agree / voiced : null};
}

/**
 * The shift of the reference, within a second, at which the singer agrees
 * with it most: the middle of the widest run of shifts that agree most, as
 * a note's middle can move a little inside the sung note without change.
 */
export function bestShift(sections, tracks, tuningSemitones) {
    const steps = Math.round(SHIFT_RANGE_SECONDS / SHIFT_STEP_SECONDS);
    const shares = [];
    for (let k = -steps; k <= steps; k++)
        shares.push(sungAgreement(sections, tracks, tuningSemitones, k * SHIFT_STEP_SECONDS).share ?? -1);
    const top = Math.max(...shares);
    let run = {from: 0, length: 0};
    for (let k = 0; k < shares.length;) {
        let end = k;
        while (end < shares.length && shares[end] === top)
            end++;
        if (end - k > run.length)
            run = {from: k, length: end - k};
        k = Math.max(end, k + 1);
    }
    const middle = run.from + Math.floor((run.length - 1) / 2) - steps;
    return {shift: Math.round(middle * SHIFT_STEP_SECONDS * 1000) / 1000, share: top};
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
 * Over the reference notes the singer sings as written (same pitch class):
 * the extractor's note sounding at the note's middle is right, has another
 * pitch though it starts at the note, ran on into the note from earlier,
 * starts late, or there is none.
 */
export function extractorOnAgreedNotes(sections, tracks, tuningSemitones, notes) {
    const counts = {agreed: 0, right: 0, otherPitch: 0, ranOn: 0, late: 0, none: 0};
    sections.forEach((ref, i) => {
        for (const note of ref.melody) {
            const sung = sungPitch(tracks[i], note, tuningSemitones);
            if (sung === null || pitchClassStep(Math.round(sung) - note.midi) !== 0)
                continue;
            counts.agreed++;
            const middle = (note.start + note.end) / 2;
            const written = notes.find(n => n.start <= middle && n.end > middle);
            if (!written)
                counts.none++;
            else if (pitchClassStep(written.midi - note.midi) === 0)
                counts.right++;
            else if (Math.abs(written.start - note.start) <= ONSET_SECONDS)
                counts.otherPitch++;
            else
                counts[written.start < note.start ? 'ranOn' : 'late']++;
        }
    });
    return counts;
}

function trackPitch(caseDir, stem, spans) {
    const cacheFile = path.join(caseDir, 'sung-pitch.json');
    const key = {stemBytes: fs.statSync(stem).size, spans};
    if (fs.existsSync(cacheFile)) {
        const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (JSON.stringify(cached.key) === JSON.stringify(key))
            return cached.tracks;
    }
    const tracks = JSON.parse(execFileSync(path.join(repo, '.venv-score/bin/python'),
        ['-I', path.join(repo, 'eval/sung-pitch.py'), stem, JSON.stringify(spans)], {encoding: 'utf8', maxBuffer: 1 << 27}));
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
        Math.round((ref.end + TRACK_PAD_SECONDS) * 1000) / 1000]);
    const tracks = trackPitch(caseDir, path.join(caseDir, stemName), spans);
    const tuning = (analysis.tuningCents ?? 0) / 100;
    const notes = analysis.notes.filter(n => (n.voice ?? 1) === 1).map(n => ({start: n.start, end: n.end, midi: Math.round(n.pitch)}));
    return {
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
    const pooled = {agree: 0, voiced: 0, written: {}};
    const signed = seconds => `${seconds >= 0 ? '+' : ''}${seconds.toFixed(2)} s`;
    for (const name of fs.readdirSync(dir).filter(n => fs.existsSync(path.join(dir, n, 'sections.json'))).sort()) {
        const row = checkCase(path.join(dir, name));
        if (!row)
            continue;
        pooled.agree += row.atOwnTiming.agree;
        pooled.voiced += row.atOwnTiming.voiced;
        for (const [kind, count] of Object.entries(row.written))
            pooled.written[kind] = (pooled.written[kind] ?? 0) + count;
        console.log(`${name}: ${row.sections} sung section${row.sections === 1 ? '' : 's'}; singer agrees ${Math.round(100 * row.atOwnTiming.share)} % at the reference's timing,`
            + ` ${Math.round(100 * row.best.share)} % at ${signed(row.best.shift)};`
            + ` extractor's beats ${signed(row.beats.median)} from the reference's ${row.beats.beatSeconds.toFixed(2)} s beats`);
    }
    const w = pooled.written;
    const of = n => `${n} (${Math.round(100 * n / w.agreed)} %)`;
    console.log(`singer agrees with the reference on ${pooled.agree} of ${pooled.voiced} voiced notes (${Math.round(100 * pooled.agree / pooled.voiced)} %)`);
    console.log(`on those, the extractor's note: right ${of(w.right)}, another pitch from the note's onset ${of(w.otherPitch)},`
        + ` ran on from earlier ${of(w.ranOn)}, late ${of(w.late)}, none ${of(w.none)}`);
}
