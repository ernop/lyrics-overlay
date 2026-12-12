// Rules for settings values that the GSettings schema cannot express. The
// Linux service's store (GSettings) and the Windows service's (JSON) both
// refuse a write that breaks one, so the two accept exactly the same values.

import {isValidVideoId} from '../service/report-schema.js';
import {MIN_VOICE_RANGE} from './voice-range.js';

const HEX_COLOR = /^#[0-9a-f]{6}$/iu;
const MIN_PITCH_SPAN = 6;

const optionalHex = value => value === '' || HEX_COLOR.test(value) || 'empty or a color written #rrggbb';
const monitorIndex = value => (value >= -1 && value <= 32) || 'a monitor index (-1 for primary, or 0..32)';

/** One key's value: true, or what the value must be. */
export const VALUE_CHECKS = Object.freeze({
    'font-family': value => (value.length <= 200 && !/[\u0000-\u001f]/u.test(value)) || 'a font family name of at most 200 characters',
    'text-custom-color': optionalHex,
    'text-border-1-color': optionalHex,
    'text-border-2-color': optionalHex,
    'text-border-3-color': optionalHex,
    'text-border-4-color': optionalHex,
    'text-backdrop-color': value => HEX_COLOR.test(value) || 'a color written #rrggbb',
    'pitch-line-color': value => HEX_COLOR.test(value) || 'a color written #rrggbb',
    'pitch-microphone': value => /^[\w.:@+-]{0,200}$/u.test(value) || 'a microphone identifier, or empty for the default',
    'box-monitor': monitorIndex,
    'pitch-box-monitor': monitorIndex,
    'score-box-monitor': monitorIndex,
    'voice-range-notice-harmony': value => value === '' || isValidVideoId(value) || 'empty or a YouTube video id',
});

/**
 * Rules over several keys. A write or reset is checked against the rules
 * whose keys it touches, so a stored state that breaks a rule (an older
 * version's, or one written around the service) never blocks writes to
 * other keys; at start each store sets a broken rule's keys back to their
 * defaults, which keep every rule.
 */
export const CROSS_KEY_RULES = Object.freeze([
    {
        keys: ['pitch-range-bottom', 'pitch-range-top'],
        problem: values => (values['pitch-range-top'] - values['pitch-range-bottom'] < MIN_PITCH_SPAN
            ? `the top of the pitch range must be at least ${MIN_PITCH_SPAN} semitones above its bottom`
            : null),
    },
    {
        keys: ['voice-range-low', 'voice-range-high'],
        problem: values => (values['voice-range-high'] - values['voice-range-low'] < MIN_VOICE_RANGE
            ? `the highest note of your range must be at least ${MIN_VOICE_RANGE} semitones (a fifth) above the lowest`
            : null),
    },
]);

/**
 * The first rule touching `names` that `values` break, or null.
 * @param {Record<string, unknown>} values every key's value after the write or reset
 * @param {string[]} names the keys written or reset
 */
export function crossKeyProblem(values, names) {
    for (const rule of CROSS_KEY_RULES) {
        if (!rule.keys.some(key => names.includes(key)))
            continue;
        const problem = rule.problem(values);
        if (problem)
            return problem;
    }
    return null;
}

/** The rules `values` break, with why: a store repairs these at start. */
export function brokenRules(values) {
    return CROSS_KEY_RULES
        .map(rule => ({keys: rule.keys, problem: rule.problem(values)}))
        .filter(rule => rule.problem !== null);
}
