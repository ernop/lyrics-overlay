// The singer's comfortable range (docs/product.md, "Singability limits and
// the singer's range"): set on the settings page, it keeps the harmony part
// inside it and the sheet counts the melody's notes outside it. Shared by
// the engraver, the settings stores' rules and the settings page.

/** The range spans at least a fifth: the harmony part needs that much room. */
export const MIN_VOICE_RANGE = 7;

/**
 * The range from the settings (the page's values object, or one built from
 * GSettings), or null when none is set.
 * @param {Record<string, unknown>} values
 * @returns {{low: number, high: number}|null}
 */
export function voiceRangeOf(values) {
    return values['voice-range-set'] ? {low: values['voice-range-low'], high: values['voice-range-high']} : null;
}

/**
 * The one-time notices a song's sheet shows of what the range changed: a
 * kind shows on the first song it applies to, for as long as that song's
 * sheet is shown, and never on another. Each notice's `key` is the setting
 * that keeps that song; `record` says it must be written now (first time).
 * @param {{rangeNotices: {kind: string, text: string}[]}} sheet
 * @param {string} videoId
 * @param {(key: string) => string} shownFor the song a notice setting holds, '' for none
 */
export function rangeNoticesToShow(sheet, videoId, shownFor) {
    const shown = [];
    for (const notice of sheet.rangeNotices) {
        const key = `voice-range-notice-${notice.kind}`;
        const song = shownFor(key);
        if (song === '' || song === videoId)
            shown.push({...notice, key, record: song === ''});
    }
    return shown;
}

/**
 * "3 notes above your range" for a sheet's header, from the engraver's
 * `voiceRange` report; none without a range.
 * @param {{below: number, above: number}|null} report
 */
export function outsideRangeParts(report) {
    if (!report)
        return [];
    const count = n => `${n} note${n === 1 ? '' : 's'}`;
    const parts = [];
    if (report.below)
        parts.push(`${count(report.below)} below your range`);
    if (report.above)
        parts.push(`${count(report.above)} above your range`);
    return parts;
}
