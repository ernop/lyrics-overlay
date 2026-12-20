// Guards the browser-served settings page and GJS modules against undefined
// references, missing static files or exports, unknown GSettings keys, and
// command ops outside the shared allowlist.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

import {Linter} from 'eslint';

import {PAGE_COMMAND_OPS} from '../service/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SETTINGS_DIR = path.join(ROOT, 'service', 'settings-page');
const SCHEMA_XML = path.join(ROOT, 'shared', 'schemas',
    'org.gnome.shell.extensions.lyrics-overlay.gschema.xml');

const BROWSER_GLOBALS = {
    AudioContext: 'readonly',
    Blob: 'readonly',
    CSS: 'readonly',
    CustomEvent: 'readonly',
    DOMRect: 'readonly',
    Event: 'readonly',
    File: 'readonly',
    HTMLElement: 'readonly',
    IntersectionObserver: 'readonly',
    MutationObserver: 'readonly',
    ResizeObserver: 'readonly',
    SVGElement: 'readonly',
    TextDecoder: 'readonly',
    TextEncoder: 'readonly',
    URL: 'readonly',
    URLSearchParams: 'readonly',
    alert: 'readonly',
    cancelAnimationFrame: 'readonly',
    clearInterval: 'readonly',
    clearTimeout: 'readonly',
    confirm: 'readonly',
    console: 'readonly',
    devicePixelRatio: 'readonly',
    document: 'readonly',
    fetch: 'readonly',
    getComputedStyle: 'readonly',
    history: 'readonly',
    localStorage: 'readonly',
    location: 'readonly',
    navigator: 'readonly',
    performance: 'readonly',
    queueMicrotask: 'readonly',
    requestAnimationFrame: 'readonly',
    sessionStorage: 'readonly',
    setInterval: 'readonly',
    setTimeout: 'readonly',
    structuredClone: 'readonly',
    webkitAudioContext: 'readonly',
    window: 'readonly',
};

const GJS_GLOBALS = {
    ARGV: 'readonly',
    ByteArray: 'readonly',
    TextDecoder: 'readonly',
    TextEncoder: 'readonly',
    clearInterval: 'readonly',
    clearTimeout: 'readonly',
    console: 'readonly',
    imports: 'readonly',
    log: 'readonly',
    logError: 'readonly',
    print: 'readonly',
    printerr: 'readonly',
    setInterval: 'readonly',
    setTimeout: 'readonly',
};

const STATIC_RULES = {
    'no-class-assign': 'error',
    'no-const-assign': 'error',
    'no-dupe-keys': 'error',
    'no-func-assign': 'error',
    'no-redeclare': 'error',
    'no-undef': 'error',
};

function lintDir(relDir, globals) {
    const linter = new Linter();
    const absDir = path.join(ROOT, relDir);
    const errors = [];
    for (const name of fs.readdirSync(absDir).sort()) {
        if (!name.endsWith('.js'))
            continue;
        const relPath = path.join(relDir, name);
        const code = fs.readFileSync(path.join(absDir, name), 'utf8');
        const messages = linter.verify(code, [{
            languageOptions: {ecmaVersion: 'latest', sourceType: 'module', globals},
            rules: STATIC_RULES,
        }], relPath);
        for (const msg of messages)
            errors.push(`${relPath}:${msg.line}:${msg.column} [${msg.ruleId}] ${msg.message}`);
    }
    return errors;
}

function parseServedStaticMap() {
    const httpSrc = fs.readFileSync(path.join(ROOT, 'service', 'http.js'), 'utf8');
    const served = new Map();
    for (const match of httpSrc.matchAll(/add\('([^']+)',\s*'([^']+)'/gu))
        served.set(match[1], path.join(ROOT, match[2]));
    const sharedList = httpSrc.match(/for\s*\(const\s+name\s+of\s*\[([^\]]+)\]\)/u);
    if (sharedList) {
        for (const item of sharedList[1].matchAll(/'([^']+)'/gu))
            served.set(`/shared/${item[1]}`, path.join(ROOT, 'shared', item[1]));
    }
    return served;
}

function parseNamedImports(code) {
    const imports = [];
    for (const match of code.matchAll(/import\s*\{([^}]+)\}\s*from\s*'([^']+)'/gu)) {
        const names = match[1]
            .split(',')
            .map(part => part.trim())
            .filter(Boolean)
            .map(part => part.split(/\s+as\s+/u)[0].trim());
        imports.push({specifier: match[2], names});
    }
    return imports;
}

function exportedNames(code) {
    const names = new Set();
    for (const match of code.matchAll(/export\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gu))
        names.add(match[1]);
    for (const match of code.matchAll(/export\s*\{([^}]+)\}/gu)) {
        for (const part of match[1].split(',').map(p => p.trim()).filter(Boolean)) {
            const pieces = part.split(/\s+as\s+/u);
            names.add((pieces[1] ?? pieces[0]).trim());
        }
    }
    return names;
}

test('settings page, service, shared, and desktop JS modules have no undefined references or duplicate declarations', () => {
    const errors = [
        ...lintDir('service/settings-page', BROWSER_GLOBALS),
        ...lintDir('service', GJS_GLOBALS),
        ...lintDir('shared', GJS_GLOBALS),
        ...lintDir('desktop', GJS_GLOBALS),
    ];
    assert.deepEqual(errors, [], `static JS errors found:\n${errors.join('\n')}`);
});

test('every browser import in the settings page is served by http.js and exports every imported name', () => {
    const served = parseServedStaticMap();
    const visited = new Set();
    const checkModule = (urlPath, filePath) => {
        if (visited.has(urlPath))
            return;
        visited.add(urlPath);
        const code = fs.readFileSync(filePath, 'utf8');
        for (const {specifier, names} of parseNamedImports(code)) {
            const resolvedUrl = specifier.startsWith('/')
                ? specifier
                : path.posix.normalize(path.posix.join(path.posix.dirname(urlPath), specifier));
            const targetFile = served.get(resolvedUrl);
            assert.ok(targetFile, `${urlPath} imports ${specifier} (${resolvedUrl}), which is missing from loadStaticFiles`);
            assert.ok(fs.existsSync(targetFile), `${resolvedUrl} points to missing file ${targetFile}`);
            const targetExports = exportedNames(fs.readFileSync(targetFile, 'utf8'));
            for (const name of names)
                assert.ok(targetExports.has(name), `${urlPath} imports "${name}" from ${resolvedUrl}, which does not export it`);
            checkModule(resolvedUrl, targetFile);
        }
    };

    for (const name of fs.readdirSync(SETTINGS_DIR).sort()) {
        if (!name.endsWith('.js'))
            continue;
        const urlPath = `/${name}`;
        assert.ok(served.has(urlPath), `service/settings-page/${name} must be served by loadStaticFiles`);
        checkModule(urlPath, path.join(SETTINGS_DIR, name));
    }
});

test('every command op and setting key referenced by settings.js and lead-sheet.js is valid', () => {
    const schemaSrc = fs.readFileSync(SCHEMA_XML, 'utf8');
    const schemaKeys = new Set([...schemaSrc.matchAll(/<key\s+name="([^"]+)"/gu)].map(m => m[1]));
    assert.ok(schemaKeys.size > 0, 'parsed GSettings schema keys');

    for (const name of ['settings.js', 'lead-sheet.js']) {
        const src = fs.readFileSync(path.join(SETTINGS_DIR, name), 'utf8');
        const ops = [...new Set([...src.matchAll(/\{op:\s*'([a-zA-Z]+)'/gu)].map(m => m[1]))];
        for (const op of ops)
            assert.ok(PAGE_COMMAND_OPS.has(op), `${name} sends command "${op}", which is missing from PAGE_COMMAND_OPS`);

        const keyPatterns = [
            /(?<![.\w])(?:sliderCell|segmentedCell|switchCell|noteCell|activeMonitor|showToggle|set)\('([a-z0-9-]+)'/gu,
            /(?<![.\w])(?:cfgToggle|cfgChoice|cfgSlider)\([^,]+,\s*'([a-z0-9-]+)'/gu,
        ];
        for (const pattern of keyPatterns) {
            for (const match of src.matchAll(pattern))
                assert.ok(schemaKeys.has(match[1]), `${name} references unknown GSettings key "${match[1]}"`);
        }
    }
});

test('settings page switches use aria-checked with accessible labels and timing buttons keep visible labels', () => {
    const settingsJs = fs.readFileSync(path.join(SETTINGS_DIR, 'settings.js'), 'utf8');
    const settingsCss = fs.readFileSync(path.join(SETTINGS_DIR, 'settings.css'), 'utf8');
    const leadSheetJs = fs.readFileSync(path.join(SETTINGS_DIR, 'lead-sheet.js'), 'utf8');

    assert.ok(!settingsCss.includes('button.switch[aria-pressed'),
        'settings.css must style role="switch" via aria-checked, not aria-pressed');
    assert.ok(settingsCss.includes('button.switch[aria-checked="true"]'),
        'settings.css must style checked switches via aria-checked');

    const switchBlock = settingsJs.match(/function createSwitchElement[\s\S]*?\n\}/u);
    assert.ok(switchBlock, 'createSwitchElement definition present');
    assert.ok(!switchBlock[0].includes('aria-pressed'),
        'role="switch" controls must not set aria-pressed');
    assert.ok(switchBlock[0].includes('aria-checked'),
        'role="switch" controls must set aria-checked');
    assert.ok(switchBlock[0].includes("'aria-label'") && switchBlock[0].includes("'aria-hidden': 'true'"),
        'createSwitchElement must wire accessible labels and hide decorative state text');

    // Every instantiated switch on the settings page (outside helper definitions) must have an accessible name.
    const switchCalls = [];
    for (const m of settingsJs.matchAll(/(?<!function\s)sectionSwitchButton\(([^)\n]+)\)/gu)) {
        const args = m[1];
        const prefixMatch = args.match(/^'[^']+',\s*'([^']*)'/u);
        const labelMatch = args.match(/label:\s*'([^']+)'/u);
        const name = (labelMatch?.[1] || prefixMatch?.[1] || '').trim();
        assert.ok(name && name !== 'On' && name !== 'Off', `sectionSwitchButton(${args}) lacks a real accessible name`);
        switchCalls.push(name);
    }
    for (const m of settingsJs.matchAll(/(?<!function\s)switchCell\(([^)\n]+)\)/gu)) {
        const args = m[1];
        const labelMatch = args.match(/^'[^']+',\s*'([^']+)'/u);
        const name = (labelMatch?.[1] || '').trim();
        assert.ok(name && name !== 'On' && name !== 'Off', `switchCell(${args}) lacks a real accessible name`);
        switchCalls.push(name);
    }
    for (const m of settingsJs.matchAll(/(?<!function\s)createSwitchElement\(([^\n]+)\)/gu)) {
        const args = m[1];
        if (args.includes('{prefix, label}') || args.includes('{label}'))
            continue; // inside helper wrappers checked above
        const labelMatch = args.match(/(?:label|prefix):\s*'([^']+)'/u);
        const name = (labelMatch?.[1] || '').trim();
        assert.ok(name && name !== 'On' && name !== 'Off', `createSwitchElement(${args}) lacks a real accessible name`);
        switchCalls.push(name);
    }
    assert.equal(switchCalls.length, 11, `expected all 11 settings-page switches to be named, found ${switchCalls.length}: ${switchCalls.join(', ')}`);

    assert.ok(settingsJs.includes("pressButton('Too fast ("),
        'timing too-fast button must carry a visible explanatory label');
    assert.ok(settingsJs.includes("pressButton('Too slow ("),
        'timing too-slow button must carry a visible explanatory label');

    // Lead-sheet live MIDI playback must clip resumed spans and track audio-plan + score signatures via shared helpers.
    assert.ok(leadSheetJs.includes('schedulePlaybackSpan(')
        && leadSheetJs.includes('midiPlaybackPlanSignature(')
        && leadSheetJs.includes('scorePayloadSignature('),
        'lead-sheet.js must schedule spans via schedulePlaybackSpan and detect replacements via midiPlaybackPlanSignature and scorePayloadSignature');
    assert.ok(!leadSheetJs.includes('function scorePayloadSignature('),
        'lead-sheet.js must import scorePayloadSignature from shared/score-midi.js rather than duplicating it');
    // Same-count lyric replacements and late older answers are checked in the
    // settings-page probe; a dropped forced refresh is too rare to stage there.
    assert.ok(/if \(force\)\s*redrawPending = true;[\s\S]*?const changed = redrawPending \|\|/.test(leadSheetJs),
        'a forced refresh whose answer is dropped must still redraw on the next answer');
    assert.ok(!leadSheetJs.includes('(n.end - n.start) / midiSpeed') && !leadSheetJs.includes('(ch.end - ch.start) / midiSpeed'),
        'lead-sheet.js must not use unclipped full note/chord durations when resuming playback');
});

test('browser probes click and dispatch on elements they found, never through optional chaining', () => {
    // `button?.click()` (or `button.click?.()`) on a missing element does nothing, so the probe checks
    // the wrong state and can pass: lead-sheet header lookups by a class the
    // page never had skipped three steps this way.
    const probes = fs.readdirSync(path.join(ROOT, 'scripts')).filter(name => name.endsWith('.mjs'));
    const silent = probes.flatMap(name => fs.readFileSync(path.join(ROOT, 'scripts', name), 'utf8')
        .split('\n')
        .map((line, i) => ({name, line: i + 1, text: line}))
        .filter(({text}) => /\?\.(click|dispatchEvent)\(|\.(click|dispatchEvent)\?\.\(/.test(text)));
    assert.deepEqual(silent.map(({name, line}) => `${name}:${line}`), []);
});

// Settings writes go only through the page's ordered queue (enqueue): a write
// sent around it (Fit once posted directly) can land before an older queued
// one and be overwritten, and a poll asked before it is not dropped. Checked
// on parsed code, so comments and line breaks change nothing: every fetch is
// in call() or the telemetry send, and the paths that write settings (or a
// prefix of them, as in a built-up path) appear only in their allowed places.
const WRITE_PATHS = ['/api/settings', '/api/settings/reset', '/api/pitch/fit'];
const settingsWriteRule = {
    create(context) {
        const report = (node, message) => context.report({node, message});
        const insideCall = node => {
            for (let up = node.parent; up; up = up.parent) {
                if (up.type === 'FunctionDeclaration' && up.id?.name === 'call')
                    return true;
            }
            return false;
        };
        const queuedPath = node => node.parent?.type === 'Property' && node.parent.key.name === 'path'
            && node.parent.parent?.type === 'ObjectExpression'
            && node.parent.parent.parent?.type === 'CallExpression'
            && node.parent.parent.parent.callee.name === 'enqueue'
            && node.parent.parent.parent.arguments[0] === node.parent.parent;
        const settingsRead = node => node.parent?.type === 'CallExpression' && node.parent.callee.name === 'call'
            && node.parent.arguments[1] === node && node.parent.arguments[0]?.value === 'GET';
        const comparison = node => node.parent?.type === 'BinaryExpression' && node.parent.operator === '===';
        const checkPath = (node, value) => {
            if (typeof value !== 'string')
                return;
            if (WRITE_PATHS.includes(value)) {
                const allowed = queuedPath(node) || (value === '/api/settings' && (settingsRead(node) || comparison(node)));
                if (!allowed)
                    report(node, `${value} outside enqueue`);
            } else if (value.length >= 4 && WRITE_PATHS.some(full => full.startsWith(value))) {
                report(node, `${value} builds a settings path`);
            }
        };
        return {
            CallExpression(node) {
                const name = node.callee.type === 'Identifier' ? node.callee.name : node.callee.property?.name;
                if (name === 'fetch' && !insideCall(node) && node.arguments[0]?.value !== '/api/telemetry')
                    report(node, 'fetch outside call()');
            },
            Literal(node) {
                checkPath(node, node.value);
            },
            // The text before any \${...}: the whole string when there is none.
            TemplateLiteral(node) {
                checkPath(node, node.quasis[0].value.cooked);
            },
        };
    },
};

function settingsWriteBypasses(code) {
    const linter = new Linter();
    return linter.verify(code, [{
        files: ['**/*.js'],
        languageOptions: {ecmaVersion: 'latest', sourceType: 'module'},
        plugins: {guard: {rules: {'settings-writes': settingsWriteRule}}},
        rules: {'guard/settings-writes': 'error'},
    }], {filename: 'page.js'}).map(m => `${m.line}: ${m.message}`);
}

test('the settings-write guard catches bypasses and allows the queue, reads and call()', () => {
    const bad = [
        'post("/api/pitch/fit", {});',
        'async function other(path, init) { await fetch /* c */ (path, init); }',
        "call('POST', '/api/settings', {changes}); // enqueue({path: '/api/settings', body: x})",
        "const target = '/api/' + 'settings'; call('POST', target, {});",
        'call("POST", `/api/settings/reset`, {keys});',
        "window.fetch('/api/settings', {method: 'POST'});",
    ];
    for (const code of bad)
        assert.notDeepEqual(settingsWriteBypasses(code), [], `not caught: ${code}`);
    const good = `
        async function call(method, path, body) { return fetch(path, {method, body}); }
        fetch('/api/telemetry', {method: 'POST'});
        call('GET', '/api/settings');
        const same = op => op.path === '/api/settings';
        enqueue({
            path: '/api/settings/reset',
            body: {keys},
            keys,
        });
        call('GET', \`/api/furigana?text=\${text}\`);
    `;
    assert.deepEqual(settingsWriteBypasses(good), []);
});

test('the settings page writes settings only through its ordered queue', () => {
    const dir = path.join(ROOT, 'service', 'settings-page');
    const found = fs.readdirSync(dir).filter(name => name.endsWith('.js')).flatMap(name =>
        settingsWriteBypasses(fs.readFileSync(path.join(dir, name), 'utf8')).map(line => `${name}:${line}`));
    assert.deepEqual(found, []);
});

test('the song-by-name box uses the song-by-name API, pinned score view, and fixed-column table layout', () => {
    const settingsJs = fs.readFileSync(path.join(SETTINGS_DIR, 'settings.js'), 'utf8');
    const settingsCss = fs.readFileSync(path.join(SETTINGS_DIR, 'settings.css'), 'utf8');
    const leadSheetJs = fs.readFileSync(path.join(SETTINGS_DIR, 'lead-sheet.js'), 'utf8');

    assert.ok(settingsJs.includes("pageSection('song-by-name', 'Sheet from a song name'"),
        'settings.js must mount the Sheet from a song name section');
    assert.ok(settingsJs.includes("'/api/song-by-name/find'") && settingsJs.includes("'/api/song-by-name/sheet'"),
        'settings.js must call both song-by-name endpoints through call()');
    assert.ok(leadSheetJs.includes('/api/score?videoId='),
        'lead-sheet.js must support opening a pinned stored videoId via /api/score?videoId=');
    assert.ok(/\.sbn-table\s*\{[\s\S]*?table-layout:\s*fixed;/u.test(settingsCss),
        'song-by-name candidates table must use table-layout: fixed');
    assert.ok(/\.sbn-table th\.num,\s*\.sbn-table td\.num\s*\{[\s\S]*?tabular-nums;/u.test(settingsCss),
        'song-by-name numeric columns must use tabular-nums');
});
