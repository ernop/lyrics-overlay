// Canonical lead-sheet document, format "lead-sheet" version 1.
// The contract is described in docs/lead-sheet-schema.md. This file has no
// imports so the same bytes run in GJS, Node and browsers; voice-wei keeps a
// byte-identical copy (scripts/copy-lead-sheet-into.sh). Change it here only.

export const LEAD_SHEET_FORMAT = 'lead-sheet';
export const LEAD_SHEET_VERSION = 1;

/** Fixed resolution: 24 divides into 16ths (6), 32nds (3) and eighth triplets (8). */
export const TICKS_PER_QUARTER = 24;

/** Levels are cumulative: each adds one layer to the one before. */
export const LEVELS = Object.freeze(['L1', 'L2', 'L3']);

export const KEY_TYPES = Object.freeze(['major', 'minor']);

export const SOURCE_KINDS = Object.freeze(['youtube', 'audio-file', 'song-artist']);

/**
 * Chord quality ids, with intervals above the root, the display suffix,
 * and the plain form an L1 sheet writes (`reduceToLevel`): the chord's
 * three-note core, without its sixth or seventh.
 */
export const CHORD_QUALITIES = Object.freeze({
    'major': Object.freeze({intervals: Object.freeze([0, 4, 7]), suffix: '', plain: 'major'}),
    'minor': Object.freeze({intervals: Object.freeze([0, 3, 7]), suffix: 'm', plain: 'minor'}),
    'diminished': Object.freeze({intervals: Object.freeze([0, 3, 6]), suffix: 'dim', plain: 'diminished'}),
    'augmented': Object.freeze({intervals: Object.freeze([0, 4, 8]), suffix: 'aug', plain: 'augmented'}),
    'sus2': Object.freeze({intervals: Object.freeze([0, 2, 7]), suffix: 'sus2', plain: 'sus2'}),
    'sus4': Object.freeze({intervals: Object.freeze([0, 5, 7]), suffix: 'sus4', plain: 'sus4'}),
    'power': Object.freeze({intervals: Object.freeze([0, 7]), suffix: '5', plain: 'power'}),
    'major6': Object.freeze({intervals: Object.freeze([0, 4, 7, 9]), suffix: '6', plain: 'major'}),
    'minor6': Object.freeze({intervals: Object.freeze([0, 3, 7, 9]), suffix: 'm6', plain: 'minor'}),
    'dominant7': Object.freeze({intervals: Object.freeze([0, 4, 7, 10]), suffix: '7', plain: 'major'}),
    'major7': Object.freeze({intervals: Object.freeze([0, 4, 7, 11]), suffix: 'maj7', plain: 'major'}),
    'minor7': Object.freeze({intervals: Object.freeze([0, 3, 7, 10]), suffix: 'm7', plain: 'minor'}),
    'half-diminished7': Object.freeze({intervals: Object.freeze([0, 3, 6, 10]), suffix: 'm7b5', plain: 'diminished'}),
    'diminished7': Object.freeze({intervals: Object.freeze([0, 3, 6, 9]), suffix: 'dim7', plain: 'diminished'}),
    'no-chord': Object.freeze({intervals: Object.freeze([]), suffix: 'N.C.', plain: 'no-chord'}),
});

const METER_DENOMINATORS = Object.freeze([2, 4, 8, 16]);
const MIDI_RANGE = Object.freeze({min: 21, max: 108});
/** One hand reaches an octave on a simple accompaniment; more is not "simple". */
const MAX_HAND_SPAN = 12;
const MAX_HAND_NOTES = 4;
const MAX_TEXT = 200;
const MAX_SYLLABLE = 64;
const SECONDS_TOLERANCE = 0.001;
const VIDEO_ID = /^[A-Za-z0-9_-]{6,20}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

const TOP_FIELDS = Object.freeze([
    'format', 'version', 'level', 'song', 'source', 'provenance', 'pickupTicks',
    'bars', 'meters', 'keys', 'tempos', 'sections', 'chords', 'lyrics', 'melody', 'accompaniment',
]);

export class LeadSheetError extends Error {
    /** @param {string} path @param {string} problem */
    constructor(path, problem) {
        super(`${path} ${problem}`);
        this.name = 'LeadSheetError';
        this.path = path;
    }
}

/** @param {unknown} error */
export function isLeadSheetError(error) {
    return error instanceof LeadSheetError;
}

function fail(path, problem) {
    throw new LeadSheetError(path, problem);
}

function object(value, path, fields) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        fail(path, 'must be an object');
    for (const name of Object.keys(value)) {
        if (!fields.includes(name))
            fail(`${path}.${name}`, 'is not a field of this object');
    }
    for (const name of fields) {
        if (!(name in value))
            fail(`${path}.${name}`, 'is missing');
    }
    return value;
}

function list(value, path) {
    if (!Array.isArray(value))
        fail(path, 'must be a list');
    return value;
}

function integer(value, path, min, max) {
    if (!Number.isInteger(value) || value < min || value > max)
        fail(path, `must be an integer from ${min} to ${max}`);
    return value;
}

function finite(value, path, min) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min)
        fail(path, `must be a number of at least ${min}`);
    return value;
}

function oneOf(value, path, allowed) {
    if (!allowed.includes(value))
        fail(path, `must be one of ${allowed.join(', ')}`);
    return value;
}

function text(value, path, maxLength) {
    if (typeof value !== 'string' || !value.trim() || value.length > maxLength || /[\n\r]/u.test(value))
        fail(path, `must be one line of 1 to ${maxLength} characters`);
    return value;
}

function textOrNull(value, path, maxLength) {
    return value === null ? null : text(value, path, maxLength);
}

function flag(value, path) {
    if (typeof value !== 'boolean')
        fail(path, 'must be true or false');
    return value;
}

/**
 * Ticks in one full bar of a meter.
 * @param {{numerator: number, denominator: number}} meter
 */
export function ticksPerBar(meter) {
    return meter.numerator * TICKS_PER_QUARTER * 4 / meter.denominator;
}

/** Display name of a chord, spelled by the caller's pitch-class names. */
export function chordSymbol(chord, pitchClassName) {
    if (chord.quality === 'no-chord')
        return CHORD_QUALITIES['no-chord'].suffix;
    const base = `${pitchClassName(chord.root)}${CHORD_QUALITIES[chord.quality].suffix}`;
    return chord.bass === null ? base : `${base}/${pitchClassName(chord.bass)}`;
}

const LETTER_PC = Object.freeze({C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11});

// Chord-symbol suffixes people type, mapped to the nearest quality. Ninths
// and added tones fold into their seventh or triad: a simple lead sheet
// names the chord family. Longest suffixes are tried first.
const SUFFIX_QUALITY = Object.freeze([
    ['m7b5', 'half-diminished7'], ['m7-5', 'half-diminished7'], ['ø7', 'half-diminished7'], ['ø', 'half-diminished7'],
    ['maj9', 'major7'], ['maj7', 'major7'], ['ma7', 'major7'], ['M7', 'major7'], ['Δ7', 'major7'], ['Δ', 'major7'],
    ['dim7', 'diminished7'], ['o7', 'diminished7'], ['°7', 'diminished7'],
    ['min7', 'minor7'], ['m9', 'minor7'], ['m7', 'minor7'], ['-7', 'minor7'],
    ['min6', 'minor6'], ['m6', 'minor6'], ['madd9', 'minor'], ['min', 'minor'], ['m', 'minor'], ['-', 'minor'],
    ['sus2', 'sus2'], ['sus4', 'sus4'], ['sus', 'sus4'],
    ['dim', 'diminished'], ['o', 'diminished'], ['°', 'diminished'], ['aug', 'augmented'], ['+', 'augmented'],
    ['add9', 'major'], ['add2', 'major'], ['13', 'dominant7'], ['11', 'dominant7'], ['9', 'dominant7'], ['7', 'dominant7'],
    ['6', 'major6'], ['5', 'power'], ['', 'major'],
]);

function parsePitchClass(letter, accidental) {
    const base = LETTER_PC[letter.toUpperCase()];
    if (accidental === '#' || accidental === '♯')
        return (base + 1) % 12;
    if (accidental === 'b' || accidental === '♭')
        return (base + 11) % 12;
    return base;
}

/**
 * Reads a typed chord symbol ("F#m7", "Bb/D", "N.C.") into {root, quality, bass}.
 * Returns null when the text is not a chord this format can hold.
 * @param {string} text
 */
export function parseChordSymbol(text) {
    const raw = String(text ?? '').trim();
    if (/^(n\.?c\.?|n)$/iu.test(raw))
        return {root: null, quality: 'no-chord', bass: null};
    const match = /^([A-Ga-g])([#b♯♭]?)([^/]*)(?:\/([A-Ga-g])([#b♯♭]?))?$/u.exec(raw);
    if (!match)
        return null;
    const suffix = match[3].trim().replace(/[()]/gu, '');
    const entry = SUFFIX_QUALITY.find(([form]) => form === suffix);
    if (!entry)
        return null;
    return {
        root: parsePitchClass(match[1], match[2]),
        quality: entry[1],
        bass: match[4] ? parsePitchClass(match[4], match[5]) : null,
    };
}

function validateSong(song, path) {
    object(song, path, ['title', 'artist']);
    textOrNull(song.title, `${path}.title`, MAX_TEXT);
    textOrNull(song.artist, `${path}.artist`, MAX_TEXT);
}

function validateSource(source, path) {
    if (!source || typeof source !== 'object')
        fail(path, 'must be an object');
    oneOf(source.kind, `${path}.kind`, SOURCE_KINDS);
    if (source.kind === 'youtube') {
        object(source, path, ['kind', 'videoId']);
        if (typeof source.videoId !== 'string' || !VIDEO_ID.test(source.videoId))
            fail(`${path}.videoId`, 'is not a YouTube video id');
    } else if (source.kind === 'audio-file') {
        object(source, path, ['kind', 'sha256']);
        if (typeof source.sha256 !== 'string' || !SHA256.test(source.sha256))
            fail(`${path}.sha256`, 'must be 64 lowercase hex characters');
    } else {
        object(source, path, ['kind']);
    }
}

function validateProvenance(provenance, path) {
    object(provenance, path, ['generator', 'generatedAt']);
    text(provenance.generator, `${path}.generator`, MAX_TEXT);
    if (typeof provenance.generatedAt !== 'string' || !ISO_TIME.test(provenance.generatedAt)
        || Number.isNaN(Date.parse(provenance.generatedAt)))
        fail(`${path}.generatedAt`, 'must be a UTC ISO-8601 time');
}

function validateBars(sheet) {
    const bars = list(sheet.bars, 'bars');
    if (!bars.length)
        fail('bars', 'must hold at least one bar');
    const firstNumber = sheet.pickupTicks > 0 ? 0 : 1;
    const audioTimed = sheet.source.kind !== 'song-artist';
    bars.forEach((bar, idx) => {
        const path = `bars[${idx}]`;
        object(bar, path, ['number', 'startSeconds', 'endSeconds']);
        if (bar.number !== firstNumber + idx)
            fail(`${path}.number`, `must be ${firstNumber + idx} (bars are numbered without gaps)`);
        if (!audioTimed) {
            if (bar.startSeconds !== null || bar.endSeconds !== null)
                fail(path, 'must have null times: a song-artist sheet has no recording');
            return;
        }
        finite(bar.startSeconds, `${path}.startSeconds`, 0);
        finite(bar.endSeconds, `${path}.endSeconds`, 0);
        if (bar.endSeconds <= bar.startSeconds)
            fail(`${path}.endSeconds`, 'must be after startSeconds');
        const prev = bars[idx - 1];
        if (prev && bar.startSeconds < prev.endSeconds - SECONDS_TOLERANCE)
            fail(`${path}.startSeconds`, 'overlaps the previous bar');
    });
    return {first: bars[0].number, last: bars[bars.length - 1].number};
}

/** Change lists (meters, keys, tempos, sections) start at the first bar and only move forward. */
function validateChanges(items, path, barRange, {requireFirst, atTick, validateItem}) {
    list(items, path);
    if (requireFirst && (!items.length || items[0].bar !== barRange.first))
        fail(`${path}[0].bar`, `must be ${barRange.first}: the first bar needs a value`);
    let prev = null;
    items.forEach((item, idx) => {
        const itemPath = `${path}[${idx}]`;
        validateItem(item, itemPath);
        integer(item.bar, `${itemPath}.bar`, barRange.first, barRange.last);
        const pos = atTick ? [item.bar, item.tick] : [item.bar, 0];
        if (prev && (pos[0] < prev[0] || (pos[0] === prev[0] && pos[1] <= prev[1])))
            fail(itemPath, 'must come after the previous entry');
        prev = pos;
    });
}

function meterAtBar(meters, bar) {
    let current = meters[0];
    for (const meter of meters) {
        if (meter.bar <= bar)
            current = meter;
    }
    return current;
}

function barLengthTicks(sheet, bar) {
    if (bar === 0)
        return sheet.pickupTicks;
    return ticksPerBar(meterAtBar(sheet.meters, bar));
}

/**
 * Every bar with its absolute start tick (from the first bar's start) and
 * length in ticks, plus its recording times. Needs valid meters and bars.
 * @param {any} sheet
 * @returns {{number: number, startTick: number, ticks: number, startSeconds: number|null, endSeconds: number|null}[]}
 */
export function barTimeline(sheet) {
    let cursor = 0;
    return sheet.bars.map(bar => {
        const ticks = barLengthTicks(sheet, bar.number);
        const entry = {number: bar.number, startTick: cursor, ticks, startSeconds: bar.startSeconds, endSeconds: bar.endSeconds};
        cursor += ticks;
        return entry;
    });
}

/**
 * Recording time of an absolute tick, linear inside its bar. The end of the
 * last bar is allowed; anything outside the bars throws.
 * @param {ReturnType<typeof barTimeline>} timeline from an audio-timed sheet
 * @param {number} absTick
 */
export function secondsAtTick(timeline, absTick) {
    const last = timeline[timeline.length - 1];
    if (absTick === last.startTick + last.ticks)
        return last.endSeconds;
    const bar = timeline.find(b => absTick >= b.startTick && absTick < b.startTick + b.ticks);
    if (!bar)
        throw new LeadSheetError('tick', `${absTick} is outside the bars`);
    if (bar.startSeconds === null)
        throw new LeadSheetError(`bars[${bar.number}]`, 'has no recording times');
    return bar.startSeconds + (bar.endSeconds - bar.startSeconds) * (absTick - bar.startTick) / bar.ticks;
}

function makeTickIndex(sheet) {
    const timeline = barTimeline(sheet);
    const starts = new Map(timeline.map(bar => [bar.number, bar.startTick]));
    const last = timeline[timeline.length - 1];
    return {startOf: number => starts.get(number), endTick: last.startTick + last.ticks};
}

function validatePosition(item, path, sheet, barRange) {
    integer(item.bar, `${path}.bar`, barRange.first, barRange.last);
    integer(item.tick, `${path}.tick`, 0, barLengthTicks(sheet, item.bar) - 1);
}

function validateTimedEvents(items, path, sheet, barRange, tickIndex, {strictOrder, validateItem}) {
    list(items, path);
    let prevStart = -1;
    items.forEach((item, idx) => {
        const itemPath = `${path}[${idx}]`;
        validateItem(item, itemPath);
        validatePosition(item, itemPath, sheet, barRange);
        const start = tickIndex.startOf(item.bar) + item.tick;
        if (start < prevStart || (strictOrder && start === prevStart))
            fail(itemPath, strictOrder
                ? 'is out of order: entries are sorted by bar and tick, one per position'
                : 'is out of order: entries are sorted by bar and tick');
        prevStart = start;
        if ('durationTicks' in item) {
            integer(item.durationTicks, `${itemPath}.durationTicks`, 1, Number.MAX_SAFE_INTEGER);
            if (start + item.durationTicks > tickIndex.endTick)
                fail(`${itemPath}.durationTicks`, 'runs past the last bar');
        }
    });
}

function validateMidi(value, path) {
    return integer(value, path, MIDI_RANGE.min, MIDI_RANGE.max);
}

/**
 * Checks a lead-sheet document against format version 1 and returns it unchanged.
 * Throws LeadSheetError naming the first offending field.
 * @param {unknown} raw
 */
export function validateLeadSheet(raw) {
    const sheet = /** @type {any} */ (object(raw, 'sheet', TOP_FIELDS));
    if (sheet.format !== LEAD_SHEET_FORMAT)
        fail('format', `must be "${LEAD_SHEET_FORMAT}"`);
    if (sheet.version !== LEAD_SHEET_VERSION)
        fail('version', `must be ${LEAD_SHEET_VERSION}; this reader knows only that version`);
    oneOf(sheet.level, 'level', LEVELS);
    validateSong(sheet.song, 'song');
    validateSource(sheet.source, 'source');
    validateProvenance(sheet.provenance, 'provenance');
    integer(sheet.pickupTicks, 'pickupTicks', 0, Number.MAX_SAFE_INTEGER);

    // Meters come before bars so bar lengths are known; their bar range is checked after.
    const meters = list(sheet.meters, 'meters');
    meters.forEach((meter, idx) => {
        const path = `meters[${idx}]`;
        object(meter, path, ['bar', 'numerator', 'denominator']);
        integer(meter.numerator, `${path}.numerator`, 1, 32);
        oneOf(meter.denominator, `${path}.denominator`, METER_DENOMINATORS);
    });
    const barRange = validateBars(sheet);
    if (sheet.pickupTicks > 0 && meters.length && sheet.pickupTicks >= ticksPerBar(meters[0]))
        fail('pickupTicks', 'must be shorter than one full bar');
    validateChanges(meters, 'meters', {first: Math.max(1, barRange.first), last: barRange.last}, {
        requireFirst: true, atTick: false, validateItem: () => {},
    });
    validateChanges(sheet.keys, 'keys', barRange, {
        requireFirst: true,
        atTick: false,
        validateItem: (key, path) => {
            object(key, path, ['bar', 'root', 'type']);
            integer(key.root, `${path}.root`, 0, 11);
            oneOf(key.type, `${path}.type`, KEY_TYPES);
        },
    });
    validateChanges(sheet.tempos, 'tempos', barRange, {
        requireFirst: true,
        atTick: false,
        validateItem: (tempo, path) => {
            object(tempo, path, ['bar', 'quarterNotesPerMinute']);
            finite(tempo.quarterNotesPerMinute, `${path}.quarterNotesPerMinute`, 20);
            // The fastest a produced sheet gets: 154 beats a minute (the
            // extractor's top) on dotted quarters, doubled by the 2x edit, is 462.
            if (tempo.quarterNotesPerMinute > 480)
                fail(`${path}.quarterNotesPerMinute`, 'must be at most 480');
        },
    });
    validateChanges(sheet.sections, 'sections', barRange, {
        requireFirst: false,
        atTick: false,
        validateItem: (section, path) => {
            object(section, path, ['bar', 'label']);
            text(section.label, `${path}.label`, MAX_SYLLABLE);
        },
    });

    const tickIndex = makeTickIndex(sheet);
    validateTimedEvents(sheet.chords, 'chords', sheet, barRange, tickIndex, {strictOrder: true, validateItem: (chord, path) => {
        object(chord, path, ['bar', 'tick', 'root', 'quality', 'bass']);
        oneOf(chord.quality, `${path}.quality`, Object.keys(CHORD_QUALITIES));
        if (chord.quality === 'no-chord') {
            if (chord.root !== null || chord.bass !== null)
                fail(path, 'must have null root and bass when quality is no-chord');
            return;
        }
        integer(chord.root, `${path}.root`, 0, 11);
        if (chord.bass !== null)
            integer(chord.bass, `${path}.bass`, 0, 11);
    }});
    validateTimedEvents(sheet.lyrics, 'lyrics', sheet, barRange, tickIndex, {strictOrder: true, validateItem: (syllable, path) => {
        object(syllable, path, ['bar', 'tick', 'text', 'hyphenToNext', 'lineEnd']);
        text(syllable.text, `${path}.text`, MAX_SYLLABLE);
        flag(syllable.hyphenToNext, `${path}.hyphenToNext`);
        flag(syllable.lineEnd, `${path}.lineEnd`);
    }});

    const ids = new Set();
    const uniqueId = (value, path) => {
        text(value, path, MAX_SYLLABLE);
        if (ids.has(value))
            fail(path, `repeats id "${value}"`);
        ids.add(value);
    };
    validateTimedEvents(sheet.melody, 'melody', sheet, barRange, tickIndex, {strictOrder: true, validateItem: (note, path) => {
        object(note, path, ['id', 'bar', 'tick', 'durationTicks', 'midi']);
        uniqueId(note.id, `${path}.id`);
        validateMidi(note.midi, `${path}.midi`);
    }});
    let melodyEnd = -1;
    sheet.melody.forEach((note, idx) => {
        const start = tickIndex.startOf(note.bar) + note.tick;
        if (start < melodyEnd)
            fail(`melody[${idx}]`, 'overlaps the previous note: the melody is one voice');
        melodyEnd = start + note.durationTicks;
    });
    validateTimedEvents(sheet.accompaniment, 'accompaniment', sheet, barRange, tickIndex, {strictOrder: false, validateItem: (event, path) => {
        object(event, path, ['id', 'bar', 'tick', 'durationTicks', 'hand', 'midis']);
        uniqueId(event.id, `${path}.id`);
        oneOf(event.hand, `${path}.hand`, ['left', 'right']);
        const midis = list(event.midis, `${path}.midis`);
        if (!midis.length || midis.length > MAX_HAND_NOTES)
            fail(`${path}.midis`, `must hold 1 to ${MAX_HAND_NOTES} notes`);
        midis.forEach((midi, i) => {
            validateMidi(midi, `${path}.midis[${i}]`);
            if (i > 0 && midi <= midis[i - 1])
                fail(`${path}.midis`, 'must rise strictly from low to high');
        });
        if (midis[midis.length - 1] - midis[0] > MAX_HAND_SPAN)
            fail(`${path}.midis`, `spans more than ${MAX_HAND_SPAN} semitones for one hand`);
    }});

    validateLevelLayers(sheet, tickIndex);
    return sheet;
}

function validateLevelLayers(sheet, tickIndex) {
    const rank = LEVELS.indexOf(sheet.level);
    if (rank < 1 && sheet.melody.length)
        fail('melody', `must be empty on an ${sheet.level} sheet`);
    if (rank >= 1 && !sheet.melody.length)
        fail('melody', `must hold notes on an ${sheet.level} sheet`);
    if (rank < 2 && sheet.accompaniment.length)
        fail('accompaniment', `must be empty on an ${sheet.level} sheet`);
    if (rank >= 2 && !sheet.accompaniment.length)
        fail('accompaniment', `must hold notes on an ${sheet.level} sheet`);
    if (rank < 1)
        return;
    // With a melody, every syllable is sung on a note: it starts where a melody note starts.
    const onsets = new Set(sheet.melody.map(note => tickIndex.startOf(note.bar) + note.tick));
    sheet.lyrics.forEach((syllable, idx) => {
        if (!onsets.has(tickIndex.startOf(syllable.bar) + syllable.tick))
            fail(`lyrics[${idx}]`, 'does not start on a melody note');
    });
}

/**
 * Chords as an L1 sheet writes them (owner, 2026-12-11): each its plain
 * form without a slash bass (C7 -> C, Am7 -> Am, Gmaj7 -> G, D/F# -> D);
 * a chord that becomes the one before it is dropped, since it changes
 * nothing, except at a section's first beat, where a lead sheet states
 * the chord again.
 * @param {any[]} chords
 * @param {any[]} sections
 */
function plainChords(chords, sections) {
    const sectionStarts = new Set(sections.map(section => section.bar));
    const plain = [];
    for (const chord of chords) {
        const quality = CHORD_QUALITIES[chord.quality].plain;
        const last = plain.at(-1);
        const startsSection = chord.tick === 0 && sectionStarts.has(chord.bar);
        if (last && last.root === chord.root && last.quality === quality && !startsSection)
            continue;
        plain.push({bar: chord.bar, tick: chord.tick, root: chord.root, quality, bass: null});
    }
    return plain;
}

/**
 * The same sheet at a lower level: drops the layers above it, and at L1
 * writes its chords plain (`plainChords`). Asking for a higher level than
 * the sheet holds throws.
 * @param {any} sheet a validated lead sheet
 * @param {'L1'|'L2'|'L3'} level
 */
export function reduceToLevel(sheet, level) {
    const target = LEVELS.indexOf(level);
    if (target < 0)
        throw new LeadSheetError('level', `must be one of ${LEVELS.join(', ')}`);
    if (target > LEVELS.indexOf(sheet.level))
        throw new LeadSheetError('level', `${level} is above this sheet's ${sheet.level}`);
    return {
        ...sheet,
        level,
        chords: target === 0 ? plainChords(sheet.chords, sheet.sections) : sheet.chords,
        melody: target >= 1 ? sheet.melody : [],
        accompaniment: target >= 2 ? sheet.accompaniment : [],
    };
}
